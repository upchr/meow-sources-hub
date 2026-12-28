#!/usr/bin/env python3
"""同步公共 IPTV 直播源 → docs/iptv/live.m3u（每日 CI）。

目标与边界：
  - 只把「明确、可验证、仍在更新」的公共 IPTV 上游合并进独立的 /iptv/live；
    不触碰 Park 的 docs/live.m3u（短时效签名流，必须每次由引擎重生成）。
  - 上游过期/停更/解析失败时不拿旧列表重新盖章：超过阈值直接不参与本次合并；
    如果所有上游都不可用或合并结果过少，保留仓库内上一次可用产物并标记 degraded。
  - 频道名归一化到固定中文名与分组；同一频道内按 URL 去重；每频道最多保留
    max_lines_per_channel 条线路；输出无时间戳噪音，内容不变时 git diff 为空。
  - 状态写入 docs/iptv/live-status.json（同目录 live-status.json 也是猫窝客户端
    会读取的验活摘要位置；这里只写 sources/channel_count 等元数据，不伪造可播数）。

配置：scripts/live_upstreams.json
"""
from __future__ import annotations

import datetime as dt
import gzip
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import time
import threading
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CONFIG = ROOT / "scripts" / "live_upstreams.json"
OUT_DIR = ROOT / "docs" / "iptv"
OUT_M3U = OUT_DIR / "live.m3u"
OUT_SHORT = OUT_DIR / "live"
OUT_STATUS = OUT_DIR / "live-status.json"
UA = "Mozilla/5.0 (compatible; MeowSourcesHub/1.0; +https://github.com/upchr/meow-sources-hub)"
UTC = dt.timezone.utc


def now_utc() -> dt.datetime:
    return dt.datetime.now(tz=UTC)


def iso(d: dt.datetime | None) -> str | None:
    if d is None:
        return None
    return d.astimezone(UTC).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def parse_iso(s: str | None) -> dt.datetime | None:
    if not s:
        return None
    try:
        v = s.strip()
        if v.endswith("Z"):
            v = v[:-1] + "+00:00"
        d = dt.datetime.fromisoformat(v)
        if d.tzinfo is None:
            d = d.replace(tzinfo=UTC)
        return d.astimezone(UTC)
    except Exception:
        return None


def http_get(url: str, timeout: int = 30) -> tuple[str, dict[str, str], int]:
    req = urllib.request.Request(
        url,
        headers={"User-Agent": UA, "Accept": "*/*"},
    )
    with urllib.request.urlopen(req, timeout=timeout) as r:
        raw = r.read()
        if (r.headers.get("Content-Encoding") or "").lower() == "gzip":
            raw = gzip.decompress(raw)
        text = raw.decode("utf-8-sig", errors="replace")
        hdrs = {k.lower(): v for k, v in r.headers.items()}
        return text, hdrs, getattr(r, "status", 200)


def github_headers() -> dict[str, str]:
    h = {"Accept": "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28"}
    token = os.environ.get("GITHUB_TOKEN") or os.environ.get("GH_TOKEN")
    if token:
        h["Authorization"] = "Bearer " + token
    return h


def github_json(url: str):
    req = urllib.request.Request(url, headers={"User-Agent": UA, **github_headers()})
    with urllib.request.urlopen(req, timeout=20) as r:
        return json.loads(r.read().decode("utf-8", errors="replace"))


def github_update_info(repo: str, path: str, now: dt.datetime) -> tuple[dt.datetime | None, int | None, str]:
    """返回 (该路径最新 commit 时间, 最近 7 天 commit 次数, 错误信息)。"""
    try:
        q = urllib.parse.urlencode({"path": path, "per_page": 1})
        commits = github_json(f"https://api.github.com/repos/{repo}/commits?{q}")
        if not isinstance(commits, list) or not commits:
            return None, None, "no commits"
        c = commits[0].get("commit") or {}
        t = (c.get("committer") or {}).get("date") or (c.get("author") or {}).get("date")
        updated = parse_iso(t)
        since = (now - dt.timedelta(days=7)).strftime("%Y-%m-%dT%H:%M:%SZ")
        q2 = urllib.parse.urlencode({"path": path, "since": since, "per_page": 100})
        recent = github_json(f"https://api.github.com/repos/{repo}/commits?{q2}")
        count = len(recent) if isinstance(recent, list) else None
        return updated, count, ""
    except Exception as e:
        return None, None, str(e)[:180]


def parse_attrs(line: str) -> dict[str, str]:
    return {m.group(1).lower(): m.group(2) for m in re.finditer(r'([\w-]+)="([^"]*)"', line)}


def _add_headers_from_pairs(headers: dict[str, str], raw: str | None) -> None:
    if not raw:
        return
    # 与客户端 applyHeaderPairs 一致：Key: Value|Key2: Value2
    for pair in raw.split("|"):
        if ":" not in pair:
            continue
        k, v = pair.split(":", 1)
        k, v = k.strip(), v.strip()
        if k and v and len(k) <= 64:
            headers[k] = v


def parse_m3u(text: str) -> tuple[str, list[dict]]:
    epg = ""
    entries: list[dict] = []
    cur: dict | None = None
    lines = text.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    for raw in lines:
        s = raw.strip()
        if not s:
            continue
        if s.startswith("#EXTM3U"):
            a = parse_attrs(s)
            epg = a.get("x-tvg-url") or a.get("url-tvg") or a.get("tvg-url") or ""
            continue
        if s.startswith("#EXTINF"):
            if cur and cur.get("url"):
                entries.append(cur)
            a = parse_attrs(s)
            label = s.split(",", 1)[1].strip() if "," in s else ""
            cur = {
                "name": a.get("tvg-name") or label,
                "raw_name": label or a.get("tvg-name") or "",
                "attrs": a,
                "opts": {},
                "group": a.get("group-title", ""),
                "logo": a.get("tvg-logo", ""),
                "epg_id": a.get("tvg-id", ""),
                "url": None,
            }
            continue
        if s.startswith("#EXTVLCOPT:"):
            if cur is not None:
                opt = s.split(":", 1)[1]
                if "=" in opt:
                    k, v = opt.split("=", 1)
                    cur["opts"][k.strip().lower()] = v.strip()
            continue
        if s.startswith("#EXTGRP:"):
            if cur is not None:
                cur["group"] = s.split(":", 1)[1].strip()
            continue
        if s.startswith("#"):
            continue
        if cur is not None:
            cur["url"] = s
            h: dict[str, str] = {}
            a = cur["attrs"]
            o = cur["opts"]
            ua = o.get("http-user-agent") or a.get("http-user-agent") or a.get("user-agent")
            ref = o.get("http-referrer") or o.get("http-referer") or a.get("http-referrer") or a.get("http-referer") or a.get("referrer")
            org = o.get("http-origin") or a.get("http-origin")
            cookie = o.get("http-cookie") or a.get("http-cookie")
            if ua:
                h["User-Agent"] = ua
            if ref:
                h["Referer"] = ref
            if org:
                h["Origin"] = org
            if cookie:
                h["Cookie"] = cookie
            _add_headers_from_pairs(h, o.get("http-header") or a.get("http-header") or a.get("http-headers"))
            cur["headers"] = h
            entries.append(cur)
            cur = None
    if cur and cur.get("url"):
        entries.append(cur)
    return epg, entries


def clean_name(raw: str) -> str:
    s = (raw or "").replace("\ufeff", "").strip()
    s = re.sub(r"\[[^\]]*\]|\([^)]*\)|（[^）]*）", "", s).strip()
    while True:
        ns = re.sub(r"(?i)\s*(?:高清|超清|标清|蓝光|4K|8K|FHD|UHD|HD|SD)$", "", s).strip()
        if ns == s:
            break
        s = ns
    return s


def compact(s: str) -> str:
    return re.sub(r"[\s\-_·.]+", "", s).upper()


# CCTV 名称后允许出现的说明词（避免 CCTV4EUO 之类误映射到 CCTV4）
CCTV_SUFFIXES = (
    "", "综合", "财经", "综艺", "中文国际", "国际", "体育", "体育赛事", "体育频道",
    "电影", "国防军事", "军事", "电视剧", "纪录", "记录", "科教", "戏曲", "社会与法",
    "新闻", "少儿", "音乐", "奥林匹克", "农业农村",
)
CGTN_ALIASES = {
    "": "cgtn",
    "法语": "cgtn_fr", "法语频道": "cgtn_fr",
    "西语": "cgtn_es", "西班牙语": "cgtn_es",
    "阿语": "cgtn_ar", "阿拉伯语": "cgtn_ar",
    "纪录": "cgtn_doc", "记录": "cgtn_doc",
}


INVALID_NAME_RE = re.compile(r"^\d{4}[-/]\d{1,2}[-/]\d{1,2}(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?$")


def normalize_group(raw: str, aliases: dict) -> str:
    g = re.sub(r"[^\u4e00-\u9fffA-Za-z0-9]+", "", str(raw or "")).strip()
    if not g:
        return ""
    return aliases.get(g, g)


class ChannelMatcher:
    def __init__(self, cfg: dict):
        channels = cfg.get("channels") or []
        self.by_id = {c["id"]: c for c in channels}
        self.zh: dict[str, str] = {}
        for c in channels:
            cid = c["id"]
            if cid.startswith("cctv") or cid.startswith("cgtn"):
                continue
            keys = [c["name"]] + list(c.get("aliases") or [])
            for k in keys:
                self.zh[compact(clean_name(k))] = cid
        self.include_unknown = bool(cfg.get("include_unknown_channels", False))
        self.ignore_groups = {str(x).strip() for x in (cfg.get("ignore_groups") or []) if str(x).strip()}
        self.ignore_names = {str(x).strip() for x in (cfg.get("ignore_names") or []) if str(x).strip()}
        self.group_aliases = dict(cfg.get("group_aliases") or {})
        self._extra_seen: dict[str, dict] = {}

    def match(self, raw_name: str) -> str | None:
        cleaned = clean_name(raw_name)
        s = compact(cleaned)
        if s.startswith("CCTV"):
            m = re.match(r"^CCTV0?(\d{1,2})(\+|PLUS|P)?(.*)$", s)
            if not m:
                return None
            num = int(m.group(1))
            plus = bool(m.group(2))
            rest = m.group(3)
            if rest not in CCTV_SUFFIXES:
                return None
            if num < 1 or num > 17:
                return None
            if num == 5 and plus:
                return "cctv5p"
            return f"cctv{num}"
        if s.startswith("CGTN"):
            suffix = s[4:]
            cid = CGTN_ALIASES.get(suffix)
            if cid and cid in self.by_id:
                return cid
            return None
        cid = self.zh.get(s)
        if cid:
            return cid
        return None

    def resolve(self, raw_name: str, raw_group: str = "") -> dict | None:
        """已知频道走固定白名单；未知频道在 include_unknown_channels 时按清洗后名称动态归组。"""
        cid = self.match(raw_name)
        if cid:
            return self.by_id[cid]
        if not self.include_unknown:
            return None
        g_raw = str(raw_group or "").strip()
        if g_raw in self.ignore_groups:
            return None
        cleaned = clean_name(raw_name)
        if not cleaned or cleaned in self.ignore_names or INVALID_NAME_RE.match(cleaned):
            return None
        g = normalize_group(g_raw, self.group_aliases)
        if g in self.ignore_groups:
            return None
        if not g or g in ("未分组", "General", "News", "其它", "Update", "更新时间"):
            if cleaned.endswith("卫视"):
                g = "卫视频道"
            elif cleaned.upper().startswith("CCTV"):
                g = "央视频道"
            elif "电影" in cleaned or "影视" in cleaned or "剧场" in cleaned:
                g = "电影频道"
            elif "少儿" in cleaned or "卡通" in cleaned:
                g = "儿童频道"
            else:
                g = "其他"
        key = "x_" + compact(cleaned)
        meta = self._extra_seen.get(key)
        if meta is None:
            meta = {"id": key, "name": cleaned, "group": g, "extra": True}
            self._extra_seen[key] = meta
        return meta


def content_hash(entries: list[dict]) -> str:
    """只对「频道名 + URL + 请求头」做 hash，忽略文件头/生成时间戳等噪音。"""
    rows = sorted(
        (
            clean_name(e.get("name", "")),
            (e.get("url") or "").strip(),
            tuple(sorted((e.get("headers") or {}).items())),
        )
        for e in entries
    )
    h = hashlib.sha256()
    for row in rows:
        h.update(json.dumps(row, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))
        h.update(b"\n")
    return h.hexdigest()


def load_prev_status() -> dict:
    try:
        return json.loads(OUT_STATUS.read_text(encoding="utf-8"))
    except Exception:
        return {}


def prev_source_map(prev: dict) -> dict[str, dict]:
    out = {}
    for s in prev.get("sources") or []:
        if isinstance(s, dict) and s.get("id"):
            out[str(s["id"])] = s
    return out


def _preserve_prev(st: dict, prev_src: dict | None) -> None:
    """失败状态也保留上一次内容 hash / 变更时间 / 最近成功上游时间，避免状态重置。"""
    if not prev_src:
        return
    for k in ("content_hash", "last_changed_at"):
        if prev_src.get(k) and k not in st:
            st[k] = prev_src[k]
    if prev_src.get("upstream_updated_at") and "upstream_updated_at" not in st:
        st["last_good_upstream_updated_at"] = prev_src.get("upstream_updated_at")


def m3u_channel_count(text: str) -> int:
    names = set()
    for line in text.splitlines():
        line = line.strip()
        if line.startswith("#EXTINF") and "," in line:
            names.add(line.rsplit(",", 1)[1].strip())
    return len(names)


def probe_enabled(cfg: dict) -> bool:
    env = os.environ.get("IPTV_PROBE")
    if env is not None:
        return env.strip().lower() not in ("", "0", "false", "no", "off")
    return bool((cfg.get("probe") or {}).get("enabled", False))


def _probe_headers(headers: dict) -> list[str]:
    ua = ""
    ref = ""
    extra = []
    for k, v in (headers or {}).items():
        kl = str(k).lower()
        if kl == "user-agent":
            ua = str(v)
        elif kl in ("referer", "referrer"):
            ref = str(v)
        else:
            extra.append(f"{k}: {v}")
    args: list[str] = []
    if ua:
        args += ["-user_agent", ua]
    if ref:
        args += ["-referer", ref]
    if extra:
        args += ["-headers", "\r\n".join(extra) + "\r\n"]
    return args


def _probe_one(ffprobe: str, url: str, headers: dict, timeout_s: float) -> dict:
    t0 = time.time()
    elapsed = lambda: int((time.time() - t0) * 1000)

    def fail() -> dict:
        return {"ok": False, "elapsed_ms": elapsed()}

    cmd = [
        ffprobe, "-v", "error", "-hide_banner",
        "-rw_timeout", str(int(timeout_s * 1000000)),
        "-probesize", "1200000", "-analyzeduration", "2500000",
    ]
    cmd += _probe_headers(headers)
    cmd += ["-select_streams", "v:0", "-show_entries", "stream=codec_name,width,height", "-of", "json", url]
    try:
        p = subprocess.run(
            cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            timeout=timeout_s + 1.5, check=False,
        )
        if p.returncode != 0 or not p.stdout.strip():
            return fail()
        j = json.loads(p.stdout.decode("utf-8", errors="replace"))
        streams = j.get("streams") or []
        if not streams:
            return fail()
        st = streams[0] or {}
        codec = str(st.get("codec_name") or "").lower()
        try:
            width = int(st.get("width") or 0)
        except Exception:
            width = 0
        try:
            height = int(st.get("height") or 0)
        except Exception:
            height = 0
        if not (width or codec):
            return fail()
        return {"ok": True, "codec": codec, "width": width, "height": height, "elapsed_ms": elapsed()}
    except Exception:
        return fail()


def _line_sort_key(item: tuple[int, dict]) -> tuple:
    """探活成功后仅做排序：分辨率档位 → H.264 优先 → 分辨率 → 首包耗时 → 原顺序。"""
    idx, line = item
    p = (line.get("probe") or {}) if isinstance(line, dict) else {}
    codec = str(p.get("codec") or "").lower()
    codec_rank = 0 if codec in ("h264", "avc1") else 1 if codec in ("hevc", "h265") else 2 if codec else 3
    try:
        h = int(p.get("height") or 0)
    except Exception:
        h = 0
    res_rank = 0 if h >= 1000 else 1 if h >= 700 else 2 if h >= 500 else 3 if h > 0 else 4
    try:
        ms = int(p.get("elapsed_ms") or 10**9)
    except Exception:
        ms = 10**9
    return (res_rank, codec_rank, -h, ms, idx)


def probe_url_health(url_headers: dict[str, dict], cfg: dict) -> dict[str, dict]:
    """GitHub Actions 上对候选线路执行 ffprobe 探活，返回可播 URL -> 探活信息。"""
    probe_cfg = cfg.get("probe") or {}
    timeout_s = float(probe_cfg.get("timeout_seconds", 8))
    workers = max(1, int(probe_cfg.get("workers", 128)))
    ffprobe = shutil.which("ffprobe")
    if not ffprobe:
        raise RuntimeError("ffprobe not found (需要 ffmpeg/ffprobe 才能探活)")
    items = list(url_headers.items())
    total = len(items)
    if total == 0:
        return {}
    print(f"[probe] start: {total} unique urls, workers={workers}, timeout={timeout_s}s", flush=True)
    healthy: dict[str, dict] = {}
    done = 0
    t0 = time.time()
    step = max(1, total // 20)
    with ThreadPoolExecutor(max_workers=workers) as ex:
        futs = {ex.submit(_probe_one, ffprobe, url, headers, timeout_s): url for url, headers in items}
        for fut in as_completed(futs):
            url = futs[fut]
            done += 1
            try:
                info = fut.result()
                if isinstance(info, dict) and info.get("ok"):
                    healthy[url] = info
            except Exception:
                pass
            if done == total or done % step == 0:
                print(f"[probe] {done}/{total} ok={len(healthy)} ({time.time() - t0:.0f}s)", flush=True)
    return healthy


def process_upstream(up: dict, cfg: dict, prev_src: dict | None, now: dt.datetime) -> tuple[dict, list[dict]]:
    """处理单个上游；返回 (状态记录, 用于合并的 entries 列表)。"""
    st: dict = {
        "id": up["id"],
        "name": up.get("name") or up["id"],
        "url": up.get("url", ""),
        "homepage": up.get("homepage", ""),
        "license": up.get("license", "unknown"),
        "role": up.get("role", "supplement"),
        "priority": int(up.get("priority", 100)),
    }
    entries: list[dict] = []
    fetched_text = ""
    fetched_headers: dict[str, str] = {}
    urls = [up.get("url", "")] + list(up.get("fallback_urls") or [])
    last_err = ""
    used_url = ""
    for u in urls:
        if not u:
            continue
        try:
            text, hdrs, code = http_get(u)
            st["fetch_status"] = code
            if not text.strip().startswith("#EXTM3U"):
                last_err = "not #EXTM3U"
                continue
            fetched_text, fetched_headers, used_url = text, hdrs, u
            break
        except Exception as e:
            last_err = str(e)[:180]
    if not fetched_text:
        st["status"] = "fetch_error"
        st["accepted"] = False
        st["note"] = last_err
        _preserve_prev(st, prev_src)
        return st, []

    st["used_url"] = used_url
    probe_only = bool(up.get("probe_only", False))
    raw_bytes = len(fetched_text.encode("utf-8", errors="replace"))
    st["bytes"] = raw_bytes
    if not probe_only and raw_bytes > int(cfg.get("max_bytes", 1048576)):
        st["status"] = "too_large"
        st["accepted"] = False
        st["note"] = f"{raw_bytes} > max_bytes"
        _preserve_prev(st, prev_src)
        return st, []

    epg, entries = parse_m3u(fetched_text)
    st["entries"] = len(entries)
    if not entries:
        st["status"] = "parse_error"
        st["accepted"] = False
        st["note"] = "no #EXTINF entries"
        _preserve_prev(st, prev_src)
        return st, []
    if not probe_only and len(entries) > int(cfg.get("max_entries", 2000)):
        st["status"] = "too_large"
        st["accepted"] = False
        st["note"] = f"entries={len(entries)} > max_entries"
        _preserve_prev(st, prev_src)
        return st, []

    valid = [
        e for e in entries
        if (e.get("url") or "").strip().startswith(("http://", "https://"))
    ]
    ratio = len(valid) / max(1, len(entries))
    st["valid_urls"] = len(valid)
    st["valid_url_ratio"] = round(ratio, 3)
    if ratio < float(cfg.get("min_valid_url_ratio", 0.8)):
        st["status"] = "parse_error"
        st["accepted"] = False
        st["note"] = f"valid_url_ratio={ratio:.2f}"
        _preserve_prev(st, prev_src)
        return st, []

    if probe_only:
        # 该上游只看 GitHub Actions 探活结果，不做时间/体积/条目数/活跃度门槛
        st["status"] = "probe_only"
        st["accepted"] = True
        st["note"] = "仅按 GitHub Actions 探活筛选"
        st["epg"] = epg
        st["content_hash"] = content_hash(entries)
        return st, valid

    # ── 更新时间：文件声明优先，GitHub commit 兜底/主判据 ────────────
    fresh_cfg = up.get("freshness") or {}
    kind = fresh_cfg.get("kind", "")
    updated: dt.datetime | None = None
    updated_source = ""
    if kind == "m3u_date":
        rx = fresh_cfg.get("regex") or r"^#DATE:\s*(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})"
        m = re.search(rx, fetched_text, re.M)
        if m:
            try:
                tz_h = int(fresh_cfg.get("tz_offset_hours", 8))
                d = dt.datetime.strptime(m.group(1), fresh_cfg.get("format", "%Y-%m-%d %H:%M:%S"))
                updated = d.replace(tzinfo=dt.timezone(dt.timedelta(hours=tz_h))).astimezone(UTC)
                updated_source = "m3u_date"
            except Exception:
                updated = None
    # GitHub commit 信息同时给出最新更新时间与 7 天活跃度
    commits_7d: int | None = None
    gh_repo = up.get("github_repo")
    gh_path = up.get("github_path")
    gh_err = ""
    if gh_repo and gh_path:
        gh_updated, commits_7d, gh_err = github_update_info(gh_repo, gh_path, now)
        if kind == "github_commit" and gh_updated is not None:
            updated = gh_updated
            updated_source = "github_commit"
        elif updated is None and gh_updated is not None:
            # 文件里没有可验证时间时，用 commit 时间兜底
            updated = gh_updated
            updated_source = "github_commit"
    if updated is None:
        # 最后尝试 HTTP Last-Modified（不稳定，只作兜底）
        lm = fetched_headers.get("last-modified")
        if lm:
            try:
                from email.utils import parsedate_to_datetime
                updated = parsedate_to_datetime(lm).astimezone(UTC)
                updated_source = "http_last_modified"
            except Exception:
                pass
    st["upstream_updated_at"] = iso(updated)
    st["updated_source"] = updated_source
    st["commits_7d"] = commits_7d
    if gh_err:
        st["github_note"] = gh_err

    if updated is None:
        st["status"] = "timestamp_unknown"
        st["accepted"] = False
        st["note"] = "no verifiable upstream timestamp"
        _preserve_prev(st, prev_src)
        return st, []

    age_h = (now - updated).total_seconds() / 3600.0
    st["age_hours"] = round(age_h, 1)
    st["epg"] = epg

    # 内容 hash + 最近一次内容变化时间（跨运行保存在 live-status.json）
    chash = content_hash(entries)
    st["content_hash"] = chash
    prev_changed = parse_iso((prev_src or {}).get("last_changed_at"))
    if prev_src and prev_src.get("content_hash") == chash and prev_changed is not None:
        changed_at = prev_changed
    else:
        changed_at = now
    st["last_changed_at"] = iso(changed_at)
    unchanged_days = (now - changed_at).total_seconds() / 86400.0

    # ── 准入门槛 ───────────────────────────────────────────────
    if age_h <= float(cfg.get("fresh_hours", 24)):
        status = "fresh"
    elif age_h <= float(cfg.get("max_age_hours", 48)):
        status = "delayed"
    elif age_h <= float(cfg.get("grace_hours", 72)):
        status = "stale"
    else:
        status = "rejected_stale"

    if status in ("fresh", "delayed"):
        if commits_7d is not None and commits_7d < int(cfg.get("min_commits_7d", 3)):
            status = "low_activity"
            st["note"] = f"commits_7d={commits_7d}"
        elif unchanged_days > float(cfg.get("unchanged_reject_days", 7)):
            status = "stale_content"
            st["note"] = f"content unchanged {unchanged_days:.1f}d"

    st["status"] = status
    # 48–72h 属于宽限降级：保留上游列表并标 stale，超过 72h 才真正剔除；
    # 这样一次漏更能继续出流，但不会被当成“新鲜源”，也不会刷新鲜时间。
    st["accepted"] = status in ("fresh", "delayed", "stale")
    if not st["accepted"] and "note" not in st:
        st["note"] = f"age={age_h:.1f}h"
    return st, (valid if st["accepted"] else [])


def merge_sources(cfg: dict, accepted: list[tuple[dict, list[dict]]], matcher: ChannelMatcher, now: dt.datetime) -> tuple[str, int, int, dict]:
    """合并已采纳上游，返回 (m3u文本, 频道数, 线路数, 统计信息)。"""
    # 频道键 -> {meta, lines: [line], logo, seq}
    channels: dict[str, dict] = {}
    url_to_cid: dict[str, str] = {}
    stats = {"ignored_channels": 0, "ignored_urls": 0, "dropped_conflicts": 0, "duplicate_lines": 0, "per_source_channels": {}}

    # 上游按 priority 升序（数字越小越优先）；同一优先级保持配置顺序
    for up, entries in sorted(accepted, key=lambda x: int(x[0].get("priority", 100))):
        sid = up["id"]
        used_c = set()
        for e in entries:
            url = (e.get("url") or "").strip()
            if not url.startswith(("http://", "https://")):
                stats["ignored_urls"] += 1
                continue
            meta = matcher.resolve(
                e.get("name") or e.get("raw_name") or "",
                e.get("group") or "",
            )
            if not meta:
                stats["ignored_channels"] += 1
                continue
            cid = meta["id"]
            # 同 URL 出现在不同频道下：保留先到（更高优先级）的频道，记录冲突
            prev_cid = url_to_cid.get(url)
            if prev_cid and prev_cid != cid:
                stats["dropped_conflicts"] += 1
                continue
            url_to_cid[url] = cid
            cm = channels.get(cid)
            if cm is None:
                cm = {"meta": meta, "lines": [], "urls": {}, "logo": "", "seq": len(channels)}
                channels[cid] = cm
            if not cm["logo"] and e.get("logo"):
                cm["logo"] = e["logo"]
            if url in cm["urls"]:
                stats["duplicate_lines"] += 1
                # 同 URL 重复：优先保留带请求头的版本；不改变原有顺序
                old = cm["urls"][url]
                if (e.get("headers") or {}) and not old.get("headers"):
                    old["headers"] = dict(e["headers"])
                    old["source_id"] = sid
                continue
            line = {"url": url, "headers": dict(e.get("headers") or {}), "source_id": sid}
            cm["urls"][url] = line
            cm["lines"].append(line)
            used_c.add(cid)
        stats["per_source_channels"][sid] = len(used_c)

    max_lines_default = int(cfg.get("max_lines_per_channel", 4))
    max_lines_after_probe = int(cfg.get("max_lines_per_channel_after_probe", 0))
    out_lines = []
    channel_count = 0
    line_count = 0
    known_cfgs = cfg.get("channels") or []
    known_by_group: dict[str, list[dict]] = {}
    known_ids = set()
    for ch in known_cfgs:
        known_by_group.setdefault(ch.get("group", "其他"), []).append(ch)
        known_ids.add(ch["id"])

    group_order = list(cfg.get("group_order") or [])
    for c in known_cfgs:
        g = c.get("group", "其他")
        if g not in group_order:
            group_order.append(g)
    for cm in channels.values():
        g = cm["meta"].get("group", "其他")
        if g not in group_order:
            group_order.append(g)
    if "其他" not in group_order:
        group_order.append("其他")

    # 输出顺序：固定分组顺序；每组先是已知核心频道（按配置顺序），再是动态频道（按首次出现顺序）
    ordered_metas: list[tuple[dict, dict]] = []
    do_probe = probe_enabled(cfg)
    probe_stats = {"enabled": do_probe}
    if do_probe:
        url_headers = {}
        for cm in channels.values():
            for l in cm["lines"]:
                url_headers.setdefault(l["url"], l.get("headers") or {})
        t_probe = time.time()
        try:
            healthy = probe_url_health(url_headers, cfg)
        except Exception as e:
            print(f"[ERROR] probe failed: {e}", flush=True)
            raise
        probe_elapsed = round(time.time() - t_probe, 1)
        for cm in channels.values():
            kept = []
            for l in cm["lines"]:
                info = healthy.get(l["url"])
                if info:
                    l["probe"] = info
                    kept.append(l)
            # 只排序不剔除：同一频道内把更高质量的活线路排前面
            ordered = sorted(enumerate(kept), key=_line_sort_key)
            cm["lines"] = [l for _, l in ordered]
        probe_stats.update({
            "candidates": len(url_headers),
            "ok": len(healthy),
            "failed": len(url_headers) - len(healthy),
            "timeout_seconds": float((cfg.get("probe") or {}).get("timeout_seconds", 8)),
            "workers": int((cfg.get("probe") or {}).get("workers", 128)),
            "elapsed_seconds": probe_elapsed,
            "sort": "resolution_codec_latency",
        })
        per_source_channels = {}
        per_source_lines = {}
        quality = {
            "res_1080p_plus": 0, "res_720p": 0, "res_576p": 0, "res_sd_other": 0, "res_unknown": 0,
            "codec_h264": 0, "codec_hevc": 0, "codec_other": 0, "codec_unknown": 0,
        }
        for cid, cm in channels.items():
            ch_sources = set()
            for l in cm["lines"]:
                sid = l.get("source_id")
                if sid:
                    ch_sources.add(sid)
                    per_source_lines[sid] = per_source_lines.get(sid, 0) + 1
                info = l.get("probe") or {}
                try:
                    h = int(info.get("height") or 0)
                except Exception:
                    h = 0
                if h >= 1000:
                    quality["res_1080p_plus"] += 1
                elif h >= 700:
                    quality["res_720p"] += 1
                elif h >= 500:
                    quality["res_576p"] += 1
                elif h > 0:
                    quality["res_sd_other"] += 1
                else:
                    quality["res_unknown"] += 1
                codec = str(info.get("codec") or "").lower()
                if codec in ("h264", "avc1"):
                    quality["codec_h264"] += 1
                elif codec in ("hevc", "h265"):
                    quality["codec_hevc"] += 1
                elif codec:
                    quality["codec_other"] += 1
                else:
                    quality["codec_unknown"] += 1
            for sid in ch_sources:
                per_source_channels[sid] = per_source_channels.get(sid, 0) + 1
        stats["per_source_channels"] = per_source_channels
        stats["per_source_lines"] = per_source_lines
        probe_stats["quality"] = quality
    stats["probe"] = probe_stats

    for g in group_order:
        for ch in known_by_group.get(g, []):
            cm = channels.get(ch["id"])
            if cm and cm["lines"]:
                ordered_metas.append((ch, cm))
        extras = [
            (cid, cm) for cid, cm in channels.items()
            if cid not in known_ids and cm["meta"].get("group", "其他") == g and cm["lines"]
        ]
        extras.sort(key=lambda item: item[1].get("seq", 0))
        for _, cm in extras:
            ordered_metas.append((cm["meta"], cm))

    max_lines = max_lines_after_probe if do_probe and "max_lines_per_channel_after_probe" in cfg else max_lines_default
    for ch_cfg, cm in ordered_metas:
        lines = cm["lines"][:max_lines] if max_lines > 0 else cm["lines"]
        if not lines:
            continue
        channel_count += 1
        attrs = []
        if ch_cfg.get("epg_id"):
            attrs.append(f'tvg-id="{ch_cfg["epg_id"]}"')
        if cm["logo"]:
            logo = str(cm["logo"]).replace('"', "%22")
            attrs.append(f'tvg-logo="{logo}"')
        attrs.append(f'tvg-name="{ch_cfg["name"]}"')
        attrs.append(f'group-title="{ch_cfg["group"]}"')
        for line in lines:
            out_lines.append("#EXTINF:-1 " + " ".join(attrs) + "," + ch_cfg["name"])
            for hk, hv in (line.get("headers") or {}).items():
                hv = str(hv).replace("\n", " ").replace("\r", " ")
                lk = hk.lower()
                if lk == "user-agent":
                    out_lines.append(f"#EXTVLCOPT:http-user-agent={hv}")
                elif lk == "referer":
                    out_lines.append(f"#EXTVLCOPT:http-referrer={hv}")
                elif lk == "origin":
                    out_lines.append(f"#EXTVLCOPT:http-origin={hv}")
                elif lk == "cookie":
                    out_lines.append(f"#EXTVLCOPT:http-cookie={hv}")
                else:
                    out_lines.append(f"#EXTVLCOPT:http-header={hk}: {hv}")
            out_lines.append(line["url"])
            line_count += 1

    epg_url = cfg.get("epg_url", "")
    header = "#EXTM3U"
    if epg_url:
        header += f' x-tvg-url="{epg_url}"'
    text = header + "\n" + "# 猫窝聚合源 · 公共 IPTV 直播（由 CI 自动合并去重，请勿手工修改）\n" + "\n".join(out_lines) + ("\n" if out_lines else "")
    stats["upstream_channel_count"] = channel_count
    stats["line_count"] = line_count
    stats["epg_url"] = epg_url
    return text, channel_count, line_count, stats


def write_if_changed(path: Path, text: str) -> bool:
    path.parent.mkdir(parents=True, exist_ok=True)
    try:
        if path.exists() and path.read_text(encoding="utf-8") == text:
            return False
    except Exception:
        pass
    path.write_text(text, encoding="utf-8")
    return True


def main() -> int:
    cfg = json.loads(CONFIG.read_text(encoding="utf-8"))
    now = now_utc()
    prev = load_prev_status()
    prev_map = prev_source_map(prev)
    matcher = ChannelMatcher(cfg)

    source_states: list[dict] = []
    accepted: list[tuple[dict, list[dict]]] = []
    for up in cfg.get("upstreams") or []:
        if not up.get("enabled", True):
            st = {"id": up.get("id"), "name": up.get("name"), "url": up.get("url"), "status": "disabled", "accepted": False}
            source_states.append(st)
            continue
        print(f"[fetch] {up.get('id')} ...", flush=True)
        st, entries = process_upstream(up, cfg, prev_map.get(up["id"]), now)
        source_states.append(st)
        if st.get("accepted"):
            accepted.append((up, entries))
            print(f"[ok] {up['id']}: status={st['status']} age={st.get('age_hours')}h entries={st.get('entries')} commits7d={st.get('commits_7d')}", flush=True)
        else:
            print(f"[skip] {up['id']}: status={st['status']} note={st.get('note', '')}", flush=True)

    text, channel_count, line_count, stats = merge_sources(cfg, accepted, matcher, now)
    min_output = int(cfg.get("min_output_channels", 20))
    any_issue = any(
        s.get("status") not in ("fresh", "delayed", "disabled", "probe_only")
        for s in source_states
    )
    status_doc = {
        "updated": iso(now),
        "mode": "fresh" if (channel_count >= min_output and not any_issue) else "degraded",
        "channel_count": channel_count,
        "line_count": line_count,
        "epg_url": cfg.get("epg_url", ""),
        "sources": source_states,
        "merge": stats,
    }

    # 瞬时故障（抓取/解析/时间无法验证/活跃度异常）或合并结果过少：
    # 保留上一次可用产物，不拿旧数据重新刷“新鲜”。
    # 超过 72h 的 rejected_stale 会正常进入下面重建流程，从而真正剔除过期上游。
    fallback_statuses = {
        "fetch_error", "parse_error", "too_large", "timestamp_unknown",
        "low_activity", "stale_content",
    }
    probe_summary = stats.get("probe") or {}
    probe_finished = bool(probe_summary.get("enabled")) and "ok" in probe_summary
    enough_output = channel_count >= min_output or (probe_finished and channel_count > 0)
    prev_channels = int(prev.get("channel_count") or 0)
    if prev_channels <= 0 and OUT_M3U.exists():
        prev_channels = m3u_channel_count(OUT_M3U.read_text(encoding="utf-8", errors="replace"))
    min_ratio = float(cfg.get("probe_min_ratio_of_prev", 0.4))
    probe_cliff = False
    cliff_ratio = None
    if probe_finished and prev_channels >= min_output and min_ratio > 0 and not prev.get("probe_cliff"):
        cliff_ratio = channel_count / max(1, prev_channels)
        if cliff_ratio < min_ratio:
            probe_cliff = True
            status_doc["probe_cliff"] = {
                "previous_channels": prev_channels,
                "new_channels": channel_count,
                "ratio": round(cliff_ratio, 4),
                "min_ratio": min_ratio,
            }
    need_fallback = any(s.get("status") in fallback_statuses for s in source_states) or not enough_output or probe_cliff
    if need_fallback:
        if OUT_M3U.exists():
            old = OUT_M3U.read_text(encoding="utf-8", errors="replace")
            status_doc["mode"] = "degraded"
            status_doc["fallback_kept"] = True
            if probe_cliff:
                status_doc["fallback_reason"] = "probe_cliff"
            elif any(s.get("status") in fallback_statuses for s in source_states):
                status_doc["fallback_reason"] = "source_issue"
            status_doc["attempt"] = {
                "channel_count": channel_count,
                "line_count": line_count,
                "merge": stats,
            }
            if isinstance(prev.get("merge"), dict):
                status_doc["merge"] = prev["merge"]
            status_doc["channel_count"] = m3u_channel_count(old)
            status_doc["line_count"] = sum(
                1 for ln in old.splitlines() if ln.strip().startswith(("http://", "https://"))
            )
            write_if_changed(OUT_STATUS, json.dumps(status_doc, ensure_ascii=False, indent=2) + "\n")
            if probe_cliff:
                print(f"[WARN] 探活结果断崖下降（{channel_count}/{prev_channels}={cliff_ratio:.2f} < {min_ratio:.2f}），保留已有 {OUT_M3U} 并标 degraded", flush=True)
            else:
                print(f"[WARN] 上游异常/结果过少（channels={channel_count}, min={min_output}），保留已有 {OUT_M3U}", flush=True)
            return 0
        print(f"[ERROR] 无可写出的频道（channels={channel_count}, min={min_output}）", flush=True)
        return 1

    changed_m3u = write_if_changed(OUT_M3U, text)
    changed_short = write_if_changed(OUT_SHORT, text)
    write_if_changed(OUT_STATUS, json.dumps(status_doc, ensure_ascii=False, indent=2) + "\n")
    print(f"[OK] 公共 IPTV 直播: {channel_count} 个频道 / {line_count} 条线路 → {OUT_M3U} (changed={changed_m3u or changed_short})", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())