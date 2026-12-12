#!/usr/bin/env python3
"""统计聚合仓内容，更新 README 统计块 + 生成 docs/index.html（Pages 面板）。

统计口径：
  - 源仓：docs/config.all.json 的 urls 数量
  - 点播站：docs/packs/*/config.all.json 的 sites 数量（fatcat 为外部挂载，不计入）
  - 直播频道：docs/live.m3u 的频道行（非 # 开头）
"""
import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
README = ROOT / "README.md"
DOCS = ROOT / "docs"
WEB = ROOT / "web" / "index.html"
START = "<!-- STATS:START -->"
END = "<!-- STATS:END -->"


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
    for f in (DOCS / "live.m3u", DOCS / "live", DOCS / "live.txt"):
        if not f.exists():
            continue
        for line in f.read_text(encoding="utf-8", errors="replace").splitlines():
            line = line.strip()
            if line and not line.startswith("#"):
                total += 1
    return total


def main() -> int:
    root_cfg = json.loads((DOCS / "config.all.json").read_text(encoding="utf-8"))
    depot_count = len(root_cfg.get("urls", []))

    packs = []
    for cfg in sorted((DOCS / "packs").glob("*/config.all.json")):
        packs.append((cfg.parent.name, count_sites(cfg)))

    vod_sites = sum(n for name, n in packs if name != "fatcat")
    live_channels = count_live_channels()

    block = f"""{START}
| 指标 | 数量 |
|---|---|
| 源仓（多仓索引） | {depot_count} |
| 点播站（LunaTV + Park） | {vod_sites} |
| 直播频道 | {live_channels}（占位，未填充） |

子仓明细：
"""
    for name, n in packs:
        block += f"- `{name}`：{n} 条\n"

    text = README.read_text(encoding="utf-8")
    if START not in text or END not in text:
        print("[ERROR] README 缺少 STATS 标记", flush=True)
        return 1
    new = re.sub(re.escape(START) + r".*?" + re.escape(END), block + END, text, flags=re.S)
    if new != text:
        README.write_text(new, encoding="utf-8", newline="\n")
        print("[OK] README 统计块已更新")
    else:
        print("[OK] README 统计无变化")

    # Pages 面板：模板 + 统计注入。统一 LF，避免本地 CRLF 与 CI LF 反复产生纯行尾 diff。
    if WEB.exists():
        html = "\n".join(WEB.read_text(encoding="utf-8").splitlines())
        html = re.sub(r'(id="s-live">)\d+(<)', rf'\g<1>{live_channels}\g<2>', html)
        html = re.sub(r'(id="s-vod">)\d+(<)', rf'\g<1>{vod_sites}\g<2>', html)
        html = re.sub(r'(id="s-repos">)\d+(<)', rf'\g<1>{depot_count}\g<2>', html)
        DOCS.mkdir(exist_ok=True)
        out = DOCS / "index.html"
        if not out.exists() or out.read_text(encoding="utf-8") != html:
            out.write_text(html, encoding="utf-8", newline="\n")
            print("[OK] docs/index.html 已生成")
        else:
            print("[OK] docs/index.html 无变化")
    else:
        print("[WARN] web/index.html 模板不存在，跳过面板生成")

    print(f"[STATS] 源仓={depot_count} 点播站={vod_sites} 直播={live_channels}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
