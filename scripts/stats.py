#!/usr/bin/env python3
"""统计聚合仓内容，更新 README 统计块 + 生成 docs/index.html（Pages 面板）。

统计口径：
  - 源仓：docs/config.all.json 的 urls 数量
  - 点播站：docs/packs/*/config.all.json 的 sites 数量（fatcat 为外部挂载，不计入）
  - 直播频道：docs/live.m3u 的频道行（非 # 开头）
  - 网页直播频道：docs/live-web.m3u 的频道行（webview:// 页面源）
  - 公共 IPTV 直播频道：docs/iptv/live.m3u 的去重频道名（#EXTINF 行）
  - 实测可用：docs/health.json（scripts/probe.py 本地生成；没有就省略该行）
"""
import datetime as dt
import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
README = ROOT / "README.md"
DOCS = ROOT / "docs"
WEB = ROOT / "web" / "index.html"
START = "<!-- STATS:START -->"
END = "<!-- STATS:END -->"
NL = chr(10)


def count_sites(path: Path) -> int:
    try:
        d = json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return 0
    sites = d.get("sites")
    if isinstance(sites, list):
        return len(sites)
    urls = d.get("urls")
    if isinstance(urls, list):
        return len(urls)
    return 0


def count_live_channels() -> int:
    total = 0
    # live 是 live.m3u 的短路径副本，内容相同，只数一个避免重复
    for f in (DOCS / "live.m3u", DOCS / "live.txt"):
        if not f.exists():
            continue
        for line in f.read_text(encoding="utf-8", errors="replace").splitlines():
            line = line.strip()
            if line and not line.startswith("#"):
                total += 1
    return total


def count_live_web_channels() -> int:
    f = DOCS / "live-web.m3u"
    if not f.exists():
        return 0
    total = 0
    for line in f.read_text(encoding="utf-8", errors="replace").splitlines():
        line = line.strip()
        if line and not line.startswith("#"):
            total += 1
    return total


def count_iptv_channels() -> int:
    f = DOCS / "iptv" / "live.m3u"
    if not f.exists():
        return 0
    names = set()
    for line in f.read_text(encoding="utf-8", errors="replace").splitlines():
        line = line.strip()
        if line.startswith("#EXTINF") and "," in line:
            name = line.rsplit(",", 1)[1].strip()
            if name:
                names.add(name)
    return len(names)


def iptv_probe_line() -> str:
    """README 统计块里的 GitHub Actions 探活摘要（有 live-status.json 才输出）。"""
    sp = DOCS / "iptv" / "live-status.json"
    if not sp.exists():
        return ""
    try:
        st = json.loads(sp.read_text(encoding="utf-8"))
    except Exception:
        return ""
    probe = (st.get("merge") or {}).get("probe") or {}
    if not probe.get("enabled") or probe.get("ok") is None or probe.get("candidates") is None:
        return ""
    parts = [str(probe.get("ok")) + "/" + str(probe.get("candidates")) + " 通过"]
    elapsed = probe.get("elapsed_seconds")
    if isinstance(elapsed, (int, float)):
        parts.append("用时 " + (f"{elapsed / 60:.1f} 分钟" if elapsed >= 60 else f"{elapsed:.0f} 秒"))
    upd = st.get("updated")
    if upd:
        try:
            t = dt.datetime.fromisoformat(str(upd).replace("Z", "+00:00"))
            t = t.astimezone(dt.timezone(dt.timedelta(hours=8)))
            parts.append(t.strftime("%m-%d %H:%M"))
        except Exception:
            pass
    return "| GitHub Actions 探活 | " + " · ".join(parts) + " |" + NL


def health_line() -> str:
    hp = DOCS / "health.json"
    if not hp.exists():
        return ""
    try:
        h = json.loads(hp.read_text(encoding="utf-8"))
    except Exception:
        return ""
    if not h.get("total"):
        return ""
    parts = []
    for k, v in (h.get("packs") or {}).items():
        parts.append(k + " " + str(v.get("usable")) + "/" + str(v.get("total")))
    detail = ("（" + " · ".join(parts) + "）") if parts else ""
    return ("| 实测可用（直连+引擎） | " + str(h["usable"]) + "/" + str(h["total"]) + detail
            + " · " + str(h.get("probed_at", ""))[:10] + " |" + NL)


def gh_slug(url: str) -> str:
    """从 GitHub raw / 仓库地址提取 owner/repo（取不到就返回空串）。"""
    u = str(url or "").strip()
    m = re.match(r"https?://raw\.githubusercontent\.com/([^/]+/[^/]+)/", u)
    if not m:
        m = re.match(r"https?://github\.com/([^/]+/[^/#?]+)", u)
    return m.group(1) if m else ""


def upstream_note(pack: str) -> str:
    """hpp / park / lunatv 在子仓明细后补充上游来源（来自各自 meta.json）。"""
    if pack not in ("hpp", "park", "lunatv"):
        return ""
    mf = DOCS / "packs" / pack / "meta.json"
    if not mf.exists():
        return ""
    try:
        meta = json.loads(mf.read_text(encoding="utf-8"))
    except Exception:
        return ""
    if pack == "hpp":
        # 只写应用生态主仓库（HGhub 宿主 + 插件协议），不铺开各插件仓
        return "（上游：[Minireel/HGhub](https://github.com/Minireel/HGhub)）"
    slug = gh_slug(meta.get("upstream") or meta.get("upstream_index") or "")
    if slug:
        return "（上游：[" + slug + "](https://github.com/" + slug + ")）"
    return ""


def main() -> int:
    root_cfg = json.loads((DOCS / "config.all.json").read_text(encoding="utf-8"))
    depot_count = len(root_cfg.get("urls", []))

    packs = []
    for cfg in sorted((DOCS / "packs").glob("*/config.all.json")):
        packs.append((cfg.parent.name, count_sites(cfg)))

    vod_sites = sum(n for name, n in packs if name != "fatcat")
    live_channels = count_live_channels()
    live_web_channels = count_live_web_channels()
    iptv_channels = count_iptv_channels()

    block = START + NL
    block += "| 指标 | 数量 |" + NL
    block += "|---|---|" + NL
    block += "| 源仓（多仓索引） | " + str(depot_count) + " |" + NL
    block += "| 点播站（各子仓合计） | " + str(vod_sites) + " |" + NL
    block += health_line()
    block += "| 直播频道 | " + str(live_channels) + " |" + NL
    if iptv_channels:
        block += "| 公共 IPTV 直播频道 | " + str(iptv_channels) + " |" + NL
        block += iptv_probe_line()
    if live_web_channels:
        block += "| 网页直播频道 | " + str(live_web_channels) + " |" + NL
    block += NL + "子仓明细：" + NL
    # 排序：外部肥猫双仓置顶 → 按站点数降序；18no（2 站）自然落在最下
    for name in ('肥猫单仓', '肥猫多仓'):
        block += "- `" + name + "`：外部源" + NL
    for name, n in sorted(packs, key=lambda x: -x[1]):
        # fatcat 仓在聚合索引里只是"肥猫单仓"外部挂载的占位（1 条），
        # 明细已在顶部列出，这里跳过避免重复
        if name == 'fatcat':
            continue
        block += "- `" + name + "`：" + str(n) + " 条" + upstream_note(name) + NL
    block += END

    text = README.read_text(encoding="utf-8")
    if START not in text or END not in text:
        print("[ERROR] README 缺少 STATS 标记", flush=True)
        return 1
    new = re.sub(re.escape(START) + r".*?" + re.escape(END), block, text, flags=re.S)
    if new != text:
        README.write_bytes(new.encode("utf-8"))
        print("[OK] README 统计块已更新")
    else:
        print("[OK] README 统计无变化")

    if WEB.exists():
        html = WEB.read_text(encoding="utf-8")
        html = re.sub(r'(id="s-live">)\d+(<)', r'\g<1>' + str(live_channels) + r'\g<2>', html)
        html = re.sub(r'(id="s-iptv">)\d+(<)', r'\g<1>' + str(iptv_channels) + r'\g<2>', html)
        html = re.sub(r'(id="s-live-web">)\d+(<)', r'\g<1>' + str(live_web_channels) + r'\g<2>', html)
        html = re.sub(r'(id="s-vod">)\d+(<)', r'\g<1>' + str(vod_sites) + r'\g<2>', html)
        html = re.sub(r'(id="s-repos">)\d+(<)', r'\g<1>' + str(depot_count) + r'\g<2>', html)
        DOCS.mkdir(exist_ok=True)
        out = DOCS / "index.html"
        if not out.exists() or out.read_text(encoding="utf-8") != html:
            out.write_text(html, encoding="utf-8")
            print("[OK] docs/index.html 已生成")
        else:
            print("[OK] docs/index.html 无变化")
    else:
        print("[WARN] web/index.html 模板不存在，跳过面板生成")

    print("[STATS] 源仓=" + str(depot_count) + " 点播站=" + str(vod_sites) + " 直播=" + str(live_channels)
          + " 公共IPTV=" + str(iptv_channels) + " 网页直播=" + str(live_web_channels))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
