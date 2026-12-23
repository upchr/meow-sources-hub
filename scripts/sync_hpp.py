#!/usr/bin/env python3
"""聚合多个上游 HGhub 插件集（HPP 1.0），生成猫窝可直接用的 hpp 子仓。

猫窝 hppSources 产物格式（ApiServer.syncHppSources 读取）：
  hpp-sources/index.json = ["4kav.js", "apple.js", ...]   纯文件名数组
  hpp-sources/<id>.js    = 单文件 ES 模块插件（export const meta + export default）

同步动作：
  1. 依次读取 UPSTREAMS 里每个上游的 manifest.json
  2. 下载插件源码，校验：export const meta / export default、protocol=1、
     meta.id 与清单 id 一致、不含 import、≤2 MiB
  3. 过滤掉猫窝 HPP 宿主跑不了的能力（features/requires 声明的 webview、cenc、
     transform.segment 等；network.mode=browser 需要宿主内置浏览器抓取）
  4. 去重：同插件 ID 取版本更高者（同版本按 UPSTREAMS 优先级）；
     同显示名（不同 ID 的同一站点移植）同样按版本/优先级只留一个
  5. 写 docs/packs/hpp/hpp-sources/<id>.js、index.json、config.all.json、meta.json

无第三方依赖，GitHub Actions 直接跑。单个上游/插件失败只跳过并记录在 meta，
不阻断整体；只有「一个插件都没成功」才返回非 0（且不覆盖已有产物）。
"""
import json
import os
import re
import shutil
import sys
import time
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PACK_DIR = ROOT / "docs" / "packs" / "hpp"
OUT_DIR = PACK_DIR / "hpp-sources"
META_FILE = PACK_DIR / "meta.json"
CONFIG_FILE = PACK_DIR / "config.all.json"

# 本仓库发布后的自身地址（子仓配置指向这里；raw 与 park 同口径，不经 Pages CDN）
HPP_SOURCES_URL = (
    "https://raw.githubusercontent.com/upchr/meow-sources-hub/main/docs/packs/hpp/hpp-sources/"
)

# 优先级：同 ID 同版本时靠前者胜出；新近修复/合并仓排前
# （版本号不同一律按版本号比较，优先级只做平局裁决）
UPSTREAMS = [
    {
        "name": "leohenshuai",
        "manifest": "https://raw.githubusercontent.com/leohenshuai/hghub-plugins/main/manifest.json",
    },
    {
        "name": "lionlee0724",
        "manifest": "https://raw.githubusercontent.com/lionlee0724/hghub-plugin/main/manifest.json",
    },
    {
        "name": "poisonhs",
        "manifest": "https://raw.githubusercontent.com/poisonhs/HGhub-Plugin/main/manifest/manifest.json",
    },
    {
        "name": "skfunghk",
        "manifest": "https://raw.githubusercontent.com/skfunghk/hghub-plugins/main/manifest.json",
    },
    {
        "name": "CoderL98",
        "manifest": "https://raw.githubusercontent.com/CoderL98/hghub-plugins/main/manifest.json",
    },
    {
        "name": "davncl-star",
        "manifest": "https://raw.githubusercontent.com/davncl-star/hghub-hongguo-plugins/main/dist/manifest.json",
    },
    {
        "name": "brady2037",
        "manifest": "https://raw.githubusercontent.com/brady2037/hghub-plugin/main/manifest.json",
    },
    {
        "name": "Beihaisir",
        "manifest": "https://raw.githubusercontent.com/Beihaisir/HGhub-plugins/main/manifest.json",
    },
]

# 猫窝 hpp-host 当前实现的能力面（server/drpy/hpp-host.js）
# env.features 只声明 charset.legacy；webview.open 会抛 UNSUPPORTED；
# 无 cenc / transform.segment 宿主补丁。
SUPPORTED_FEATURES = {"charset.legacy"}
SUPPORTED_API_REQUIRES = {
    "http.fetch", "html.parse", "crypto.digest", "crypto.hmac",
    "crypto.aesEncrypt", "crypto.aesDecrypt", "crypto.rsaEncrypt",
    "crypto.randomBytes", "crypto.randomUUID",
    "codec.base64Encode", "codec.base64Decode", "codec.hexEncode",
    "codec.hexDecode", "codec.utf8Encode", "codec.utf8Decode",
    "codec.decodeText", "cookies.get", "cookies.set", "cookies.clear",
    "storage.get", "storage.set", "storage.delete", "storage.keys",
    "storage.clear", "settings.get", "settings.getAll", "endpoint.url",
}

ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
MAX_SOURCE_BYTES = 2 * 1024 * 1024
UA = "meow-hpp-sync/1.0"


def fetch(url: str, timeout: int = 30, retries: int = 3) -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    last = None
    for i in range(retries):
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return resp.read()
        except Exception as exc:  # noqa: BLE001
            last = exc
            if i + 1 < retries:
                time.sleep(2 * (i + 1))
    raise last  # type: ignore[misc]


def version_key(v: str) -> tuple:
    nums = [int(x) for x in re.findall(r"\d+", str(v or ""))]
    return tuple(nums[:4]) if nums else (0,)


def extract_meta_block(src: str) -> str:
    """取 export const meta = { ... }; 的文本（大文件里 meta 也可能靠后）。"""
    i = src.find("export const meta")
    if i < 0:
        return ""
    rest = src[i:i + 6000]
    m = re.search(r"export\s+const\s+meta\s*=\s*\{([\s\S]*?)\n\};", rest)
    return m.group(1) if m else rest


def str_field(block: str, key: str) -> str:
    m = re.search(r"\b" + re.escape(key) + r"""\s*:\s*(['"])(.*?)\1""", block, flags=re.S)
    return m.group(2).strip() if m else ""


def list_field(block: str, key: str) -> list:
    m = re.search(r"\b" + re.escape(key) + r"\s*:\s*\[([^\]]*)\]", block)
    if not m:
        return []
    return [a or b for a, b in re.findall(r"'([^']+)'|\"([^\"]+)\"", m.group(1))]


def validate_and_read(source: bytes, want_id: str):
    """校验单个插件；通过返回 meta dict 否则抛 ValueError(reason)。"""
    if len(source) > MAX_SOURCE_BYTES:
        raise ValueError(f"源码 {len(source)}B 超过 2 MiB")
    text = source.decode("utf-8", "replace")
    if "export const meta" not in text or "export default" not in text:
        raise ValueError("缺少 export const meta / export default")
    if re.search(r"^\s*import\s", text, flags=re.M):
        raise ValueError("含 import（协议要求单文件自包含）")
    # 与 hpp-engine 的 esmToCjs 同一套判据：只允许 default / function / class / const/let/var
    esm = re.sub(r"^\s*export\s+default\s+", "module.exports.default = ", text, flags=re.M)
    esm = re.sub(r"^\s*export\s+default\s+", "module.exports.default = ", esm, flags=re.M)
    esm = re.sub(r"^\s*export\s+(async\s+)?function\s+", r"\1function ", esm, flags=re.M)
    esm = re.sub(r"^\s*export\s+(const|let|var)\s+", r"\1 ", esm, flags=re.M)
    esm = re.sub(r"^\s*export\s+class\s+", "class ", esm, flags=re.M)
    if re.search(r"^\s*export\s+", esm, flags=re.M):
        raise ValueError("含不支持的 export 形式")

    block = extract_meta_block(text)
    if not block:
        raise ValueError("找不到 meta 定义")
    mid = str_field(block, "id")
    name = str_field(block, "name")
    version = str_field(block, "version")
    proto_m = re.search(r"\bprotocol\s*:\s*(\d+)", block)
    proto = int(proto_m.group(1)) if proto_m else 0
    if mid != want_id:
        raise ValueError(f"meta.id({mid or '?'}) 与清单 id({want_id}) 不一致")
    if proto != 1:
        raise ValueError(f"protocol={proto} 不是 1")
    if not name or not version:
        raise ValueError("meta.name / meta.version 缺失")

    # 能力声明：features / requires / network.mode
    feats = list_field(block, "features")
    bad = [f for f in feats if f not in SUPPORTED_FEATURES]
    req_block = re.search(r"\brequires\s*:\s*\[([\s\S]*?)\]", block)
    if req_block:
        for typ, nm in re.findall(
            r"type\s*:\s*['\"]([^'\"]+)['\"]\s*,\s*name\s*:\s*['\"]([^'\"]+)['\"]",
            req_block.group(1),
        ):
            if typ == "feature" and nm not in SUPPORTED_FEATURES:
                bad.append(f"requires:{nm}")
            elif typ == "api" and nm not in SUPPORTED_API_REQUIRES:
                bad.append(f"requires:{nm}")
    net_m = re.search(r"""\bnetwork\s*:\s*\{[^}]*\bmode\s*:\s*['"]([^'"]+)['"]""", block)
    if net_m and net_m.group(1) == "browser":
        bad.append("network.mode=browser")
    if bad:
        raise ValueError("宿主不支持: " + ", ".join(sorted(set(bad))))

    return {
        "id": mid,
        "name": name,
        "version": version,
        "mature": bool(re.search(r"\bmature\s*:\s*true\b", block)),
        "features": feats,
    }


def load_upstream(up: dict, priority: int):
    """返回 (records, skipped)。records 每个含 source bytes 与 meta。"""
    manifest_url = up["manifest"]
    out, skipped = [], []
    try:
        raw = fetch(manifest_url, timeout=30)
        manifest = json.loads(raw.decode("utf-8"))
    except Exception as exc:  # noqa: BLE001
        skipped.append({"upstream": up["name"], "reason": f"manifest 拉取失败: {str(exc)[:80]}"})
        return out, skipped
    entries = manifest.get("plugins") if isinstance(manifest, dict) else None
    if not isinstance(entries, list):
        skipped.append({"upstream": up["name"], "reason": "manifest 无 plugins 数组"})
        return out, skipped
    def fetch_one(entry: dict):
        pid = str(entry.get("id", "")).strip()
        url = str(entry.get("url", "")).strip() or f"plugins/{pid}.js"
        if not pid or not ID_RE.fullmatch(pid):
            return None, {"upstream": up["name"], "id": pid, "reason": "id 非法"}
        abs_url = urllib.parse.urljoin(manifest_url, url)
        try:
            src = fetch(abs_url, timeout=30)
            meta = validate_and_read(src, pid)
        except Exception as exc:  # noqa: BLE001
            return None, {"upstream": up["name"], "id": pid, "reason": str(exc)[:120]}
        return {
            "id": pid,
            "name": meta["name"],
            "version": meta["version"],
            "mature": meta["mature"],
            "features": meta["features"],
            "upstream": up["name"],
            "priority": priority,
            "url": abs_url,
            "source": src,
        }, None

    # 插件下载并发 8（串行 180+ 个 raw 请求在 CI 上要两分钟）
    tasks = [e for e in entries if isinstance(e, dict)]
    with ThreadPoolExecutor(max_workers=8) as pool:
        results = list(pool.map(fetch_one, tasks))
    for rec, skip in results:
        if rec:
            out.append(rec)
        elif skip:
            skipped.append(skip)
    return out, skipped


def pick_better(a: dict, b: dict) -> dict:
    """同 ID / 同名冲突：先比版本号，再比上游优先级。"""
    ka, kb = version_key(a["version"]), version_key(b["version"])
    if kb != ka:
        return a if ka > kb else b
    return a if a["priority"] <= b["priority"] else b


def write_text_atomic(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_bytes(text.encode("utf-8"))
    os.replace(tmp, path)


def main() -> int:
    all_recs, all_skipped, upstream_stats = [], [], []
    for idx, up in enumerate(UPSTREAMS):
        try:
            recs, skipped = load_upstream(up, idx)
        except Exception as exc:  # noqa: BLE001
            # 单个上游出现意外异常只跳过它，其余上游照常聚合并重建子仓
            recs, skipped = [], [{"upstream": up["name"], "reason": f"处理异常: {str(exc)[:100]}"}]
        all_recs.extend(recs)
        all_skipped.extend(skipped)
        upstream_stats.append({
            "name": up["name"],
            "manifest": up["manifest"],
            "candidate": len(recs),
            "skipped": len(skipped),
        })
        print(f"[sync] {up['name']}: 通过 {len(recs)}，跳过 {len(skipped)}")

    if not all_recs:
        print("[ERROR] 所有上游都没有可用插件，拒绝生成空产物（保留旧 hpp 子仓）", file=sys.stderr)
        return 1

    # 第一轮：同插件 ID 去重（高版本优先，平局按上游优先级）
    by_id = {}
    id_dropped = []
    for rec in all_recs:
        cur = by_id.get(rec["id"])
        if not cur:
            by_id[rec["id"]] = rec
            continue
        win = pick_better(cur, rec)
        lose = rec if win is cur else cur
        id_dropped.append({
            "id": rec["id"], "upstream": lose["upstream"], "version": lose["version"],
            "reason": f"同 ID 已被 {win['upstream']}@{win['version']} 取代",
        })
        by_id[rec["id"]] = win

    # 第二轮：同显示名去重（不同 ID 的同一站点移植，如 huangguo / zhenguojian.huangguo）
    by_name = {}
    name_dropped = []
    for rec in by_id.values():
        key = re.sub(r"\s+", "", rec["name"]).lower()
        cur = by_name.get(key)
        if not cur:
            by_name[key] = rec
            continue
        win = pick_better(cur, rec)
        lose = rec if win is cur else cur
        name_dropped.append({
            "id": lose["id"], "name": lose["name"], "upstream": lose["upstream"],
            "reason": f"同名站点已保留 {win['id']}（{win['upstream']}@{win['version']}）",
        })
        by_name[key] = win

    selected = sorted(by_name.values(), key=lambda r: r["id"].lower())
    names = [f"{r['id']}.js" for r in selected]

    # 全部下载/校验完成后再原子替换产物目录（失败时旧 hpp 子仓原样保留）
    PACK_DIR.mkdir(parents=True, exist_ok=True)
    tmp_dir = PACK_DIR / (OUT_DIR.name + ".tmp")
    if tmp_dir.exists():
        shutil.rmtree(tmp_dir)
    tmp_dir.mkdir(parents=True)
    for rec in selected:
        (tmp_dir / f"{rec['id']}.js").write_bytes(rec["source"])
    (tmp_dir / "index.json").write_bytes(
        (json.dumps(names, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
    )
    if OUT_DIR.exists():
        shutil.rmtree(OUT_DIR)
    tmp_dir.rename(OUT_DIR)

    sites = [
        {
            "key": f"hpp_{r['id']}",
            "name": r["name"],
            "type": 3,
            "api": f"hpp:{r['id']}",
            "searchable": 1,
        }
        for r in selected
    ]
    cfg = {
        "spider": "",
        "sites": sites,
        "lives": [],
        "parses": [],
        "hppSources": HPP_SOURCES_URL,
        "notes": (
            "HPP 1.0 子仓：聚合多个上游 HGhub 插件集，按插件 ID/显示名去重取高版本，"
            "过滤猫窝宿主不支持的能力；插件由 CI 每日同步到 hpp-sources/"
        ),
    }
    write_text_atomic(CONFIG_FILE, json.dumps(cfg, ensure_ascii=False, indent=2) + "\n")

    meta = {
        "synced_date": datetime.now(timezone.utc).strftime("%Y-%m-%d"),
        "output": "hpp-sources/index.json 为文件名数组，<id>.js 均为 HPP 1.0 单文件插件；"
                  "meta.id 与文件名一致，猫窝 ApiServer.syncHppSources 可直接读取。",
        "upstreams": upstream_stats,
        "candidate_total": len(all_recs),
        "selected_total": len(selected),
        "duplicate_id_dropped": len(id_dropped),
        "duplicate_name_dropped": len(name_dropped),
        "skipped": all_skipped,
        "dedup_dropped": id_dropped + name_dropped,
    }
    write_text_atomic(META_FILE, json.dumps(meta, ensure_ascii=False, indent=2) + "\n")
    print(f"[OK] HPP 子仓: {len(selected)} 站（候选 {len(all_recs)}，"
          f"ID 去重 {len(id_dropped)}，同名去重 {len(name_dropped)}，过滤/失败 {len(all_skipped)}）")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
