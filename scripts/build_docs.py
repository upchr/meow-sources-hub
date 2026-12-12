#!/usr/bin/env python3
"""生成 GitHub Pages 发布目录 docs/（CI 与本地共用）。

docs/ 是 Pages 根，只放入口文件：
  vod / live / config.all.json / live.m3u / index.html（index.html 由 stats.py 生成）
packs/ 留在仓库根：配置里的子仓地址用绝对 raw URL 引用，
Pages 域下没有 packs/ 也能拉到（后端已支持相对路径，但旧版客户端不解析）。
"""
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DOCS = ROOT / "docs"
BASE = "https://raw.githubusercontent.com/upchr/meow-sources-hub/main"
LIVE_PLACEHOLDER = "#EXTM3U\n# 直播源占位：接入后填充频道，CI 统计会自动计入 README\n"


def main() -> int:
    DOCS.mkdir(exist_ok=True)

    cfg = {
        "urls": [
            {"name": "LunaTV源", "url": f"{BASE}/packs/lunatv/config.all.json"},
            {"name": "Park源", "url": f"{BASE}/packs/park/config.all.json"},
            {"name": "肥猫", "url": "http://肥猫.net"},
        ],
        "notes": (
            "聚合源 hub：LunaTV源/Park源为每日自动同步的子仓（绝对 raw 地址，"
            "GitHub Pages 与 raw 均可用），肥猫为外部源直接挂载。"
            "导入时只加载第一个仓，其余在设置页切仓。直播源见 /live（占位）"
        ),
    }
    text = json.dumps(cfg, ensure_ascii=False, indent=2) + "\n"
    (DOCS / "config.all.json").write_text(text, encoding="utf-8")
    (DOCS / "vod").write_text(text, encoding="utf-8")

    live_file = DOCS / "live.m3u"
    if not live_file.exists():
        live_file.write_text(LIVE_PLACEHOLDER, encoding="utf-8")
    (DOCS / "live").write_text(live_file.read_text(encoding="utf-8"), encoding="utf-8")

    print(f"[OK] docs/ 已生成: {sorted(p.name for p in DOCS.iterdir())}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
