# 猫窝聚合源服务

> 本仓库所有源内容均来源于网络，仅作聚合整理，版权归各上游作者所有。

本仓库把多个源聚合为猫窝 Meow 可直接导入的**多仓索引**：导入后在设置页「源」里按需切仓，同一时刻一个仓生效。仓库**自包含**——所有子仓配置与源脚本都在本仓库内，由 CI 从上游同步更新。

<!-- STATS:START -->
| 指标 | 数量 |
|---|---|
| 源仓（多仓索引） | 9 |
| 点播站（各子仓合计） | 557 |
| 实测可用（直连+引擎） | 224/322（lunatv 56/69 · park 52/85 · hpp 83/129 · fndepot 33/39） · 2026-12-23 |
| 直播频道 | 114 |

子仓明细：
- `肥猫单仓`：外部源
- `肥猫多仓`：外部源
- `scripts`：136 条
- `hpp`：129 条（上游：[leohenshuai/hghub-plugins](https://github.com/leohenshuai/hghub-plugins)、[lionlee0724/hghub-plugin](https://github.com/lionlee0724/hghub-plugin)、[poisonhs/HGhub-Plugin](https://github.com/poisonhs/HGhub-Plugin)、[skfunghk/hghub-plugins](https://github.com/skfunghk/hghub-plugins)、[CoderL98/hghub-plugins](https://github.com/CoderL98/hghub-plugins)、[davncl-star/hghub-hongguo-plugins](https://github.com/davncl-star/hghub-hongguo-plugins)、[brady2037/hghub-plugin](https://github.com/brady2037/hghub-plugin)、[Beihaisir/HGhub-plugins](https://github.com/Beihaisir/HGhub-plugins)）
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

`/vod` / `/live` 是短路径；导入后是多仓结构，读取时列出全部仓，挑一个导入，同一时刻只有一个仓生效。CDN 缓存约 5~10 分钟，加 `?t=时间戳` 可取最新。

## 怎么用

1. 复制上面的导入地址。
2. 猫窝 → 设置 → 源 → 配置源 → 粘贴 → 导入。多源在「源」里切仓；
3. 直播源到「直播 → 源管理 → 添加」。

## 许可

GPL-3.0-only。各子仓源内容版权归各自上游作者，详见对应上游仓库。
