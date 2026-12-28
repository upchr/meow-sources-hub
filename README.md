# 猫窝聚合源服务

> 本仓库所有源内容均来源于网络与第三方上游仓库，仅作格式转换与聚合整理，版权归各上游作者所有。

本仓库把多个源聚合为猫窝 Meow 可直接导入的**多仓索引**：导入后在设置页「源」里按需切仓，同一时刻一个仓生效。仓库**自包含**——所有子仓配置与源脚本都在本仓库内，由 CI 从上游同步更新。

## 边界声明

- **不托管内容**：本仓库只做地址与配置的聚合、格式转换，不存储、不转码、不代理任何视频内容。
- **不审核内容**：所有条目来自第三方上游，本仓库不对其内容做审核、筛选或背书。
- **不保证可用**：源站时效性极强，地址随时可能失效；本仓库不保证任何条目可用、稳定或合规。

## 免责声明

本仓库按「现状」提供，不提供任何明示或暗示的担保。使用者应自行判断所导入内容的合法性与适用性，并自行承担使用风险；因使用本仓库内容产生的任何直接或间接损失，仓库维护者不承担责任。请遵守你所在地区的法律法规及源站服务条款。

## 内容来源

本仓库内容全部来自公开的第三方上游，按子仓整理如下（上游仅表示数据来源，不代表本仓库或猫窝认可其内容）：

| 子仓 | 上游 |
|---|---|
| 肥猫单仓 / 肥猫多仓 | 外部源（`https://xn--z7x900a.net/`、`https://6296.kstore.vip/多仓`），直接挂载，本仓不修改 |
| scripts | 公开脚本源（由上游整理） |
| hpp | [Minireel/HGhub](https://github.com/Minireel/HGhub) 及 HGHub 插件生态上游 |
| aiwex | 公开源包（由上游整理） |
| park | [twobirdsfly/Hentai-Park](https://github.com/twobirdsfly/Hentai-Park) |
| lunatv | [hafrey1/LunaTV-config](https://github.com/hafrey1/LunaTV-config) |
| fndepot | 公开源包（由上游整理） |
| 18no | 公开源包（由上游整理） |
| 直播 / 网页直播清单 | 公开上游整理（Park 引擎直播源、`Newbox_webview` 网页条目等） |
| 公共 IPTV 直播 | [vbskycn/iptv](https://github.com/vbskycn/iptv)（GPL-3.0，主源：地方台/影视回放/卫视等）、[best-fan/iptv-sources](https://github.com/best-fan/iptv-sources)（许可证未声明，补充源：央视频道与卫视多线路）、[kimwang1978/collect-txt](https://github.com/kimwang1978/collect-txt)（bbxx365_lite.m3u，许可证未声明；直接参与合并，仅按 GitHub Actions 探活结果保留线路）；由 CI 每日合并去重并探活 |

各上游可能随时变更或停止维护，本仓库仅跟随同步，不对其内容与可用性负责。

## 侵权处理

本仓库只存放配置与地址索引，不存储任何影视内容。如权利人认为本仓库的某个条目侵犯其合法权益，请通过 [Issues](https://github.com/upchr/meow-sources-hub/issues) 提交，注明具体子仓与条目；核实后我们会尽快移除对应条目或整个子仓。

<!-- STATS:START -->
| 指标 | 数量 |
|---|---|
| 源仓（多仓索引） | 9 |
| 点播站（各子仓合计） | 569 |
| 实测可用（直连+引擎） | 232/334（lunatv 55/69 · park 53/85 · hpp 91/141 · fndepot 33/39） · 2026-12-28 |
| 直播频道 | 128 |
| 公共 IPTV 直播频道 | 720 |
| GitHub Actions 探活 | 2227/7203 通过 · 用时 4.0 分钟 · 12-28 17:28 |
| 网页直播频道 | 496 |

子仓明细：
- `肥猫单仓`：外部源
- `肥猫多仓`：外部源
- `hpp`：141 条（上游：[Minireel/HGhub](https://github.com/Minireel/HGhub)）
- `scripts`：136 条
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
| 公共 IPTV 直播 · Pages | 推荐 | `https://upchr.github.io/meow-sources-hub/iptv/live` |
| 公共 IPTV 直播 · hub 直链 | Pages 不可达 | `https://raw.githubusercontent.com/upchr/meow-sources-hub/main/docs/iptv/live.m3u` |
| 网页直播 · Pages | 推荐（HTML 网页源） | `https://upchr.github.io/meow-sources-hub/live-web` |
| 网页直播 · hub 直链 | Pages 不可达 | `https://raw.githubusercontent.com/upchr/meow-sources-hub/main/docs/live-web.m3u` |
| 直播 · Pages | 推荐 | `https://upchr.github.io/meow-sources-hub/live` |
| 直播 · hub 直链 | Pages 不可达 | `https://raw.githubusercontent.com/upchr/meow-sources-hub/main/docs/live.m3u` |

`/vod` / `/live` / `/iptv/live` / `/live-web` 是短路径；导入后是多仓结构，读取时列出全部仓，挑一个导入，同一时刻只有一个仓生效。CDN 缓存约 5~10 分钟，加 `?t=时间戳` 可取最新。

`/iptv/live` 是公共 IPTV 直播源（央视、卫视、地方台、影视/春晚回放等，独立于 Park 的短时效直播流），由 CI 每日从 `vbskycn/iptv`、`best-fan/iptv-sources` 与 `kimwang_lite` 拉取，在 GitHub Actions 上用 ffprobe 对所有候选线路探活，仅保留可播线路并按频道合并去重；`vbskycn` / `best-fan` 仍校验上游新鲜度，`kimwang_lite` 只看探活结果直接参与；上游异常或探活失败时保留上次可用产物并在同目录 `live-status.json` 标记 `degraded`。可与 `/live`、`/live-web` 在「直播 → 源管理」同时添加、按需启用。

`/live-web` 是 HTML 网页直播源（`webview://` 页面地址，上游整理自 Newbox_webview.txt 的网页条目并补充官方网页入口），需猫窝端内网页播放出口；可与 `/live` 在「直播 → 源管理」同时添加、按需启用。网页频道能否播放取决于页面自身的登录/VIP/地区限制和 WebView 兼容性。

## 怎么用

1. 复制上面的导入地址。
2. 猫窝 → 设置 → 源 → 配置源 → 粘贴 → 导入。多源在「源」里切仓；
3. 直播源（含网页直播源）到「直播 → 源管理 → 添加」，可同时启用多个源。

## 更新机制

由 CI 每日定时从上游同步并重建索引，无人工审核环节；上游变更即随动。公共 IPTV 直播源每次同步在 GitHub Actions 上用 ffprobe 对全部候选线路探活，只输出可播线路；`vbskycn` / `best-fan` 校验上游更新时间与最近更新活跃度，`kimwang_lite` 只看探活结果直接参与；探活后按统一频道名去重并保留全部活线路，同频道内按分辨率档位、H.264 优先、首包耗时排序（只排序不剔除）；若单轮探活通过频道数低于上次的 40%，保留上次产物并标 degraded（连续第二轮仍低则接受新结果）。

## 许可

GPL-3.0-only（仅指本仓库的脚本与索引结构）；各子仓源内容版权归各自上游作者，详见对应上游仓库。
