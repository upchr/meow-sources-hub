#!/usr/bin/env python3
"""把 hafrey1/LunaTV-config 的 api_site 转成猫窝可直接导入的 config.sites.json。

上游每天更新一次（每日检测 API 存活），本脚本由 GitHub Actions 定时触发：
拉取最新 LunaTV-config.json -> 转换 -> 输出到 out/config.sites.json（供导入）。

上游格式:  {"api_site": {"<域名>": {"name": "...", "api": "...", "detail": "..."}}}
猫窝格式:  {"spider": "", "sites": [{"key","name","type":1,"api"}], "lives": [], "parses": []}

映射:
  key  <- api_site 的键（域名）
  name <- name（保留上游的 emoji 前缀，便于辨认）
  type <- 固定 1（苹果CMS 直连，猫窝 CmsSource 原生支持，不需要 jar）
  api  <- api（原样保留，含非标准路径；猫窝按 http 前缀 + 非脚本判据分派，不强制 api.php/provide/vod）

不引入第三方依赖，仅用标准库，便于在 GitHub Actions 直接跑。
"""
import json
import sys
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

UPSTREAM = (
    "https://raw.githubusercontent.com/hafrey1/LunaTV-config/"
    "main/LunaTV-config.json"
)
ROOT = Path(__file__).resolve().parent.parent
OUT_DIR = ROOT / "docs" / "packs" / "lunatv"
OUT_FILE = OUT_DIR / "config.all.json"
META_FILE = OUT_DIR / "meta.json"
LOCAL_INPUT = ROOT / "LunaTV-config.json"  # 本地调试用；CI 里不存在则走网络


def fetch_upstream() -> str:
    if LOCAL_INPUT.exists():
        print(f"[local] 使用本地输入: {LOCAL_INPUT}")
        return LOCAL_INPUT.read_text(encoding="utf-8")
    print(f"[fetch] 拉取上游: {UPSTREAM}")
    req = urllib.request.Request(UPSTREAM, headers={"User-Agent": "meow-lunatv-converter/1.0"})
    with urllib.request.urlopen(req, timeout=60) as resp:
        return resp.read().decode("utf-8")


def convert(raw: str) -> tuple[dict, dict]:
    data = json.loads(raw)
    api_site = data.get("api_site")
    if not isinstance(api_site, dict) or not api_site:
        raise ValueError("上游缺少 api_site 或为空，拒绝生成空产物")

    sites = []
    seen = set()
    skipped = []
    for key, item in api_site.items():
        if not isinstance(item, dict):
            skipped.append({"key": key, "reason": "条目不是对象"})
            continue
        api = str(item.get("api", "")).strip()
        name = str(item.get("name", "")).strip() or key
        if not api.startswith("http"):
            skipped.append({"key": key, "reason": f"api 非 http: {api[:40]}"})
            continue
        # 去重：同名 api 只保留一条
        if api in seen:
            skipped.append({"key": key, "reason": "api 重复"})
            continue
        seen.add(api)
        sites.append({
            "key": key,
            "name": name,
            "type": 1,
            "api": api,
        })

    if not sites:
        raise ValueError("转换后无任何可用站点，拒绝生成空产物")

    # 猫窝导入格式：顶层 spider/sites/lives/parses 九字段的子集
    meow = {
        "spider": "",
        "sites": sites,
        "lives": [],
        "parses": [],
    }

    standard = sum(1 for s in sites if "/api.php/provide/vod" in s["api"])
    meta = {
        # 只写日期：同一天多次 CI 不产生纯时间戳噪音（无变化就不该 commit）
        "synced_date": datetime.now(timezone.utc).strftime("%Y-%m-%d"),
        "upstream": UPSTREAM,
        "upstream_cache_time": data.get("cache_time"),
        "sites_total": len(sites),
        "sites_standard_cms_path": standard,
        "sites_nonstandard_path": len(sites) - standard,
        "skipped": skipped,
        "note": (
            "type=1 苹果CMS直连，猫窝 CmsSource 原生支持，无需 spider.jar。"
            "非标准 api 路径只要返回苹果CMS JSON（list 数组）即可用；"
            "上游 CORS 中转是给浏览器直连的，猫窝后端拉取不需要。"
        ),
    }
    return meow, meta


def main() -> int:
    try:
        raw = fetch_upstream()
        meow, meta = convert(raw)
    except Exception as exc:  # noqa: BLE001 - CI 里需要明确失败原因
        print(f"[ERROR] 转换失败: {exc}", file=sys.stderr)
        return 1

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    OUT_FILE.write_text(
        json.dumps(meow, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    META_FILE.write_text(
        json.dumps(meta, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    print(f"[OK] 生成 {OUT_FILE.relative_to(ROOT)}: {meta['sites_total']} 站 "
          f"(标准CMS {meta['sites_standard_cms_path']} / 非标准 {meta['sites_nonstandard_path']})")
    if meta["skipped"]:
        print(f"[WARN] 跳过 {len(meta['skipped'])} 条: {meta['skipped'][:3]}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
