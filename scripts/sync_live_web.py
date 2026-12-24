#!/usr/bin/env python3
"""同步 HTML 网页直播源 → docs/live-web.m3u（及短路径 docs/live-web）。

上游：Newbox_webview.txt 里用 `webview://` 明确标记的网页频道；
只保留网页条目（不收录上游里的直播流 URL），按原有分组顺序输出 M3U。
另外补充少量官方网页入口（例如广东荔枝网）。

失败策略：上游抓取/解析失败时保留仓库内上一次可用文件，不让每日同步中断。
"""
import re
import sys
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DOCS = ROOT / "docs"
OUT = DOCS / "live-web.m3u"
OUT_SHORT = DOCS / "live-web"
UPSTREAM = "https://14286.kstore.space/zb/yings/zy/Newbox_webview.txt"
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36"
TIMEOUT = 25

# 上游列表之外的官方网页补充（去重后追加；当前央视频/荔枝网示例已在上游列表中）
EXTRA = []

HEADER = (
    "#EXTM3U\n"
    "# 网页直播频道（HTML 页面源）：上游 Newbox_webview.txt 的 webview:// 条目 + 官方补充\n"
    "# 仅聚合网页地址；能否播放取决于页面自身（登录/VIP/地区限制/WebView 兼容等）\n"
)


def fetch(url: str) -> str:
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    with urllib.request.urlopen(req, timeout=TIMEOUT) as r:
        data = r.read()
    return data.decode("utf-8-sig", errors="replace")


def parse_webview(text: str):
    entries = []
    seen = set()
    group = ""
    for raw in text.splitlines():
        line = raw.strip()
        if not line:
            continue
        if line.endswith(",#genre#"):
            group = line[: -len(",#genre#")].strip()
            continue
        i = line.find(",")
        if i <= 0:
            continue
        name = line[:i].strip()
        url = line[i + 1 :].strip()
        if not name or not re.match(r"^webview://https?://", url, re.I):
            continue
        if not group:
            group = "未分组"
        key = (group, name, url)
        if key in seen:
            continue
        seen.add(key)
        entries.append({"group": group, "name": name, "url": url})
    return entries, seen


def main() -> int:
    try:
        text = fetch(UPSTREAM)
        entries, seen = parse_webview(text)
        if len(entries) < 100:
            raise ValueError("上游网页频道数量异常: " + str(len(entries)))
        for item in EXTRA:
            key = (item["group"], item["name"], item["url"])
            if key not in seen:
                seen.add(key)
                entries.append(item)
    except Exception as e:
        print("[WARN] 网页直播上游同步失败，保留已有 live-web.m3u: " + str(e), flush=True)
        if not OUT.exists():
            print("[ERROR] 仓库内没有可保留的 docs/live-web.m3u", flush=True)
            return 1
        entries = None

    if entries is not None:
        lines = [HEADER]
        for item in entries:
            name = item["name"].replace(",", "，").replace("\n", " ").strip()
            group = item["group"].replace('"', "'").replace("\n", " ").strip()
            lines.append('#EXTINF:-1 group-title="' + group + '",' + name + "\n")
            lines.append(item["url"].strip() + "\n")
        out = "".join(lines)
        DOCS.mkdir(exist_ok=True)
        OUT.write_text(out, encoding="utf-8", newline="\n")
        OUT_SHORT.write_text(out, encoding="utf-8", newline="\n")
        print("[OK] docs/live-web.m3u 已更新: " + str(len(entries)) + " 个网页频道", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())