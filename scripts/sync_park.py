#!/usr/bin/env python3
"""从上游 Park 源发布分支同步源脚本，生成猫窝可直接用的 park-sources 产物。

上游 index.json（sources 分支）是带元数据的对象格式：
  {"name":..., "apiVersion":2, "sources":[
     {"key":"chub","url":"https://raw.../chub.js","sha256":"...","category":"...", ...}]}

猫窝 park-sources 产物格式（ApiServer.syncParkSources 读取）：
  park-sources/index.json = ["chub.js", "asmrgay.js", ...]   纯文件名数组
  park-sources/<key>.js    = 源文件（必须含 Park.register）

同步动作：读上游 index -> 下载每个 url -> 校验 sha256 + 含 Park.register
          -> 写 out/park-sources/<key>.js + index.json（文件名数组）
          -> 写 out/meta.json。

无第三方依赖，GitHub Actions 直接跑。单个源失败只跳过并记录在 meta，不阻断整体。
"""
import hashlib
import json
import os
import re
import shutil
import sys
import time
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

# 上游发布分支的 index.json（Raw 直链）
INDEX_URL = (
    "https://raw.githubusercontent.com/twobirdsfly/Hentai-Park/sources/index.json"
)
ROOT = Path(__file__).resolve().parent.parent
OUT_DIR = ROOT / "docs" / "packs" / "park" / "park-sources"
META_FILE = ROOT / "docs" / "packs" / "park" / "meta.json"
LOCAL_INDEX = ROOT / "upstream-index.json"  # 本地调试用；CI 里不存在则走网络


def fetch(url: str, timeout: int = 30, retries: int = 3) -> bytes:
    """带重试：CI 网络抖动时单条超时会静默丢站（实测 cosplaytele 偶发 timeout）。"""
    req = urllib.request.Request(url, headers={"User-Agent": "meow-park-sources/1.0"})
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


def load_index() -> dict:
    if LOCAL_INDEX.exists():
        print(f"[local] 使用本地上游索引: {LOCAL_INDEX}")
        return json.loads(LOCAL_INDEX.read_text(encoding="utf-8"))
    print(f"[fetch] 拉取上游索引: {INDEX_URL}")
    return json.loads(fetch(INDEX_URL, timeout=30).decode("utf-8"))


def write_text_atomic(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_bytes(text.encode("utf-8"))
    os.replace(tmp, path)


def main() -> int:
    try:
        idx = load_index()
    except Exception as exc:  # noqa: BLE001
        print(f"[ERROR] 读取上游索引失败: {exc}", file=sys.stderr)
        return 1

    sources = idx.get("sources")
    if not isinstance(sources, list) or not sources:
        print("[ERROR] 上游索引无 sources，拒绝生成空产物", file=sys.stderr)
        return 1

    names = []
    skipped = []
    files = {}
    # 上游 index 自带显示名（如 "Chub AI"）；站点表用 name，不再拿英文 key 顶
    name_by_key = {}
    for item in sources:
        if not isinstance(item, dict):
            continue
        key = str(item.get("key", "")).strip()
        display = str(item.get("name", "")).strip()
        url = str(item.get("url", "")).strip()
        expect = str(item.get("sha256", "")).strip().lower()
        # 文件名白名单：与 ApiServer.syncParkSources 的 [a-z0-9_-]+\.js 一致，防路径穿越
        if not key or not re.fullmatch(r"[a-z0-9_-]+", key) or not url.startswith("http"):
            skipped.append({"key": key, "reason": "key/url 非法"})
            continue
        filename = f"{key}.js"
        try:
            data = fetch(url)
        except Exception as exc:  # noqa: BLE001
            skipped.append({"key": key, "reason": f"下载失败: {str(exc)[:60]}"})
            continue
        actual = hashlib.sha256(data).hexdigest()
        if expect and actual != expect:
            skipped.append({"key": key, "reason": f"sha256 不符 {actual[:12]}≠{expect[:12]}"})
            continue
        if b"Park.register" not in data:
            skipped.append({"key": key, "reason": "不含 Park.register"})
            continue
        files[filename] = data
        names.append(filename)
        if display:
            name_by_key[key] = display

    if not names:
        print("[ERROR] 无任何可用源，拒绝生成空产物（保留旧 park 子仓）", file=sys.stderr)
        return 1

    names.sort()
    # 原子替换产物目录：全部下载/校验完成后才动旧文件，失败时旧 park 子仓原样保留
    tmp_dir = OUT_DIR.parent / (OUT_DIR.name + ".tmp")
    if tmp_dir.exists():
        shutil.rmtree(tmp_dir)
    tmp_dir.mkdir(parents=True)
    for fn in names:
        (tmp_dir / fn).write_bytes(files[fn])
    (tmp_dir / "index.json").write_bytes(
        (json.dumps(names, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
    )
    if OUT_DIR.exists():
        shutil.rmtree(OUT_DIR)
    tmp_dir.rename(OUT_DIR)

    # 生成 park 子仓配置：每个源一个 park:<key> 站点。
    # parkSources 必须写完整 abs URL —— ApiServer.syncParkSources 直接拼
    # {parkSrc}/index.json，不做相对路径解析；写相对路径会失败。
    # 用固定 GitHub raw 地址（本仓库发布产物所在处），任何部署形态都能拉到。
    PARK_SOURCES_URL = (
        "https://raw.githubusercontent.com/upchr/meow-sources-hub/main/docs/packs/park/park-sources"
    )
    sites = []
    for fn in names:
        key = fn[:-3] if fn.endswith(".js") else fn
        sites.append({"key": key, "name": name_by_key.get(key, key), "type": 3, "api": f"park:{key}", "searchable": 1})
    pack_cfg = {
        "spider": "",
        "sites": sites,
        "lives": [],
        "parses": [],
        "parkSources": PARK_SOURCES_URL,
        "notes": "Park 协议子仓：源脚本每日同步自上游，Park.register 格式，每个已按 sha256 校验",
    }
    pack_file = OUT_DIR.parent / "config.all.json"
    write_text_atomic(pack_file, json.dumps(pack_cfg, ensure_ascii=False, indent=2) + "\n")
    print(f"[OK] 生成子仓配置 {pack_file.relative_to(ROOT)}: {len(sites)} 站")

    meta = {
        # 只写日期：同一天多次 CI 不产生纯时间戳噪音（无变化就不该 commit）
        "synced_date": datetime.now(timezone.utc).strftime("%Y-%m-%d"),
        "upstream_index": INDEX_URL,
        "upstream_source_count": len(sources),
        "synced_count": len(names),
        "skipped": skipped,
        "note": (
            "index.json 为文件名数组，<key>.js 均为 Park.register 格式源脚本，"
            "猫窝 park-sources 规范（ApiServer.syncParkSources）可直接读取；"
            "每个源已按上游 sha256 校验。"
        ),
    }
    write_text_atomic(META_FILE, json.dumps(meta, ensure_ascii=False, indent=2) + "\n")
    print(f"[OK] 同步 {len(names)}/{len(sources)} 个源 -> {OUT_DIR.relative_to(ROOT)}")
    if skipped:
        print(f"[WARN] 跳过 {len(skipped)} 条: {skipped[:3]}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
