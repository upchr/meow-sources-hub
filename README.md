# 猫窝聚合源服务

> 本仓库所有源内容均来源于网络，仅作聚合整理，版权归各上游作者所有。

本仓库把多个源聚合为猫窝 Meow 可直接导入的**多仓索引**：导入后在设置页「源」里按需切仓，同一时刻一个仓生效。仓库**自包含**——所有子仓配置与源脚本都在本仓库内，由 CI 从上游同步更新。

<!-- STATS:START -->
| 指标 | 数量 |
|---|---|
| 源仓（多仓索引） | 9 |
| 点播站（各子仓合计） | 559 |
| 实测可用（直连+引擎） | 226/324（lunatv 56/69 · park 53/85 · hpp 84/131 · fndepot 33/39） · 2026-12-25 |
| 直播频道 | 131 |
| 网页直播频道 | 496 |

子仓明细：
- `肥猫单仓`：外部源
- `肥猫多仓`：外部源
- `scripts`：136 条
- `hpp`：131 条（上游：[Minireel/HGhub](https://github.com/Minireel/HGhub)）
- `aiwex`：97 条
- `park`：85 条（上游：[twobirdsfly/Hentai-Park](https://github.com/twobirdsfly/Hentai-Park)）
- `lunatv`：69 条（上游：[hafrey1/LunaTV-config](https://github.com/hafrey1/LunaTV-config)）
- `fndepot`：39 条
- `18no`：2 条
<!-- STATS:END -->

## 直接导入

| 类型 | 场景 | 地址 |
|---|---|---|
| 点播 · Pages | 推荐 | `https://upchr.github.io/meow-sources-hub/vod` |
| 点播 · hub 直链 | Pages 不可达 | `https://raw.githubusercontent.com/upchr/meow-sources-hub/main/docs/vod-raw` |
| 直播 · Pages | 推荐 | `https://upchr.github.io/meow-sources-hub/live` |
| 直播 · hub 直链 | Pages 不可达 | `https://raw.githubusercontent.com/upchr/meow-sources-hub/main/docs/live.m3u` |
| 网页直播 · Pages | 推荐（HTML 网页源） | `https://upchr.github.io/meow-sources-hub/live-web` |
| 网页直播 · hub 直链 | Pages 不可达 | `https://raw.githubusercontent.com/upchr/meow-sources-hub/main/docs/live-web.m3u` |

`/vod` / `/live` / `/live-web` 是短路径；导入后是多仓结构，读取时列出全部仓，挑一个导入，同一时刻只有一个仓生效。CDN 缓存约 5~10 分钟，加 `?t=时间戳` 可取最新。

`/live-web` 是 HTML 网页直播源（`webview://` 页面地址，上游整理自 Newbox_webview.txt 的网页条目并补充官方网页入口），需猫窝端内网页播放出口；可与 `/live` 在「直播 → 源管理」同时添加、按需启用。网页频道能否播放取决于页面自身的登录/VIP/地区限制和 WebView 兼容性。

## 怎么用

1. 复制上面的导入地址。
2. 猫窝 → 设置 → 源 → 配置源 → 粘贴 → 导入。多源在「源」里切仓；
3. 直播源（含网页直播源）到「直播 → 源管理 → 添加」，可同时启用多个源。

## 许可

GPL-3.0-only。各子仓源内容版权归各自上游作者，详见对应上游仓库。
