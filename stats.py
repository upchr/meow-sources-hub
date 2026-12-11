#!/usr/bin/env python3
"""统计聚合仓内容并更新 README 的统计块（CI 在 packs/、live/ 变动时调用）。

统计口径：
  - 多仓源：config.all.json 的 urls 数量（子仓数）+ 各 packs/*/config.all.json 的 sites 数量
  - 直播源：live/ 下 *.m3u / *.txt 的频道行数量（当前占位=0）
更新 README 中 <!-- STATS:START --> / <!-- STATS:END --> 之间的内容。
"""
import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parent
README = ROOT / "README.md"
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
    """根目录 live.m3u 是 /live 短路径的单一文件（m3u 频道行 = 非注释行）。"""
    total = 0
    for f in (ROOT / "live.m3u", ROOT / "live.txt"):
        if not f.exists():
            continue
        for line in f.read_text(encoding="utf-8", errors="replace").splitlines():
            line = line.strip()
            if line and not line.startswith("#"):
                total += 1
    return total


def main() -> int:
    # 顶层多仓索引
    root_cfg = json.loads((ROOT / "config.all.json").read_text(encoding="utf-8"))
    depot_count = len(root_cfg.get("urls", []))

    # 各子仓
    packs = []
    for cfg in sorted((ROOT / "packs").glob("*/config.all.json")):
        name = cfg.parent.name
        n = count_sites(cfg)
        packs.append((name, n))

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
    new = re.sub(
        re.escape(START) + r".*?" + re.escape(END), block + END, text, flags=re.S
    )
    if new != text:
        README.write_text(new, encoding="utf-8")
        print("[OK] README 统计块已更新")
    else:
        print("[OK] 统计无变化")
    print(f"[STATS] 源仓={depot_count} 点播站={vod_sites} 直播={live_channels}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
