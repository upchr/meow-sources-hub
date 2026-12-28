#!/usr/bin/env python3
"""生成 GitHub Pages 发布目录 docs/（CI 与本地共用）。

docs/ 是 Pages 根，同时也是 raw 的 `main/docs/`，所有产物同域自包含：
  vod            点播·绝对路径版，指向 Pages 域（旧版应用可用）
  vod-raw        点播·绝对路径版，指向 raw 域（raw 直链专用）
  vod-relative   点播·相对路径版（新版本应用支持，旧版不解析）
  config.all.json 与 vod 相同（兼容别名）
  live / live.m3u 直播（Park 引擎生成）
  iptv/live / iptv/live.m3u 公共 IPTV 直播（vbskycn + best-fan 每日合并）
  live-web / live-web.m3u 网页直播（HTML 页面源，webview://）
  index.html     说明页（由 stats.py 生成）
  packs/         子仓产物（scripts/aiwex/park/hpp/lunatv/fndepot/18no/fatcat），与入口同域
"""
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DOCS = ROOT / "docs"
PAGES = "https://upchr.github.io/meow-sources-hub"
RAW = "https://raw.githubusercontent.com/upchr/meow-sources-hub/main/docs"
LIVE_PLACEHOLDER = "#EXTM3U\n# 直播源占位：接入后填充频道，CI 统计会自动计入 README\n"

# (pack 目录名, 多仓显示名, 是否跟随 base/relative 前缀)
# scripts/aiwex/fndepot/18no 历史固定指 Pages；park/hpp/lunatv 跟随 vod-raw / vod-relative
PACK_DEFS = [
    ("scripts", "脚本源", False),
    ("hpp", "HPP源", True),
    ("aiwex", "aiwex", False),
    ("park", "Park源", True),
    ("lunatv", "LunaTV源", True),
    ("fndepot", "Fndepot来源", False),
    ("18no", "18no", False),
]

NOTES = (
    "聚合源 hub：LunaTV源/Park源/HPP源为每日自动同步的子仓，肥猫单仓/肥猫多仓为外部源直接挂载（肥猫单仓走 HTTPS 直连，避开 http→https 跳转；多仓路径需 URL 编码）。"
    "读取会列出全部仓并探测，导入时选一个仓，同一时刻一个仓生效。直播源见 /live，网页直播源见 /live-web"
)


def site_count(pack: str) -> int:
    try:
        d = json.loads((DOCS / "packs" / pack / "config.all.json").read_text(encoding="utf-8"))
        return len(d.get("sites") or [])
    except Exception:
        return 0


def cfg(base: str, relative: bool = False) -> dict:
    def u(path: str) -> str:
        return path if relative else f"{base}/{path}"

    # 排序：肥猫双仓置顶 → 其余按各子仓站点数降序（18no 2 站自然最下）
    ordered = sorted(
        enumerate(PACK_DEFS),
        key=lambda item: (-site_count(item[1][0]), item[0]),
    )
    packs = [
        {
            "name": name,
            "url": u(f"packs/{pack}/config.all.json") if follows_base else f"{PAGES}/packs/{pack}/config.all.json",
        }
        for _, (pack, name, follows_base) in ordered
    ]
    return {
        "urls": [
            {"name": "肥猫单仓", "url": "https://xn--z7x900a.net/"},
            # /多仓 必须 URL 编码：原样中文路径服务端 404（实测）
            {"name": "肥猫多仓", "url": "https://6296.kstore.vip/%E5%A4%9A%E4%BB%93"},
        ] + packs,
        "notes": NOTES,
    }


def dump(obj: dict) -> str:
    return json.dumps(obj, ensure_ascii=False, indent=2) + "\n"


def main() -> int:
    DOCS.mkdir(exist_ok=True)

    pages_text = dump(cfg(PAGES))
    (DOCS / "vod").write_text(pages_text, encoding="utf-8")
    (DOCS / "config.all.json").write_text(pages_text, encoding="utf-8")

    (DOCS / "vod-raw").write_text(dump(cfg(RAW)), encoding="utf-8")
    (DOCS / "vod-relative").write_text(dump(cfg("", relative=True)), encoding="utf-8")

    live_file = DOCS / "live.m3u"
    if not live_file.exists():
        live_file.write_text(LIVE_PLACEHOLDER, encoding="utf-8")
    (DOCS / "live").write_text(live_file.read_text(encoding="utf-8"), encoding="utf-8")

    web_live_file = DOCS / "live-web.m3u"
    if web_live_file.exists():
        (DOCS / "live-web").write_bytes(web_live_file.read_bytes())

    print(f"[OK] docs/ 已生成: {sorted(p.name for p in DOCS.iterdir())}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
