# 猫窝聚合源服务

> 本仓库所有源内容均来源于网络，仅作聚合整理，版权归各上游作者所有。

点播 + 直播，一个地址全搞定。导入一次，换设备不用再配。

本仓库把多个源聚合为猫窝 Meow 可直接导入的**多仓索引**：导入后在设置页「源」里按需切仓，同一时刻一个仓生效。仓库**自包含**——所有子仓配置与源脚本都在本仓库内，由 CI 从上游同步更新。

<!-- STATS:START -->
| 指标 | 数量 |
|---|---|
| 源仓（多仓索引） | 8 |
| 点播站（各子仓合计） | 428 |
| 实测可用（LunaTV+Park） | 109/154（lunatv 57/69 · park 52/85） · 2026-12-13 |
| 直播频道 | 114 |

子仓明细：
- `18no`：2 条
- `aiwex`：97 条
- `fatcat`：1 条
- `fndepot`：39 条
- `lunatv`：69 条
- `park`：85 条
- `scripts`：136 条
- `肥猫单仓`：外部源
- `肥猫多仓`：外部源
<!-- STATS:END -->

## 直接导入

| 类型 | 场景 | 地址 |
|---|---|---|
| 点播 · Pages | 推荐 | `https://upchr.github.io/meow-sources-hub/vod` |
| 点播 · hub 直链 | Pages 不可达 | `https://raw.githubusercontent.com/upchr/meow-sources-hub/main/docs/vod-raw` |
| 直播 · Pages | 推荐 | `https://upchr.github.io/meow-sources-hub/live` |
| 直播 · hub 直链 | Pages 不可达 | `https://raw.githubusercontent.com/upchr/meow-sources-hub/main/docs/live.m3u` |

- **Web / PC**：设置 → 搜索与源 → 配置源 → 粘贴点播地址 → 导入；直播在「直播 → 源管理 → 添加」粘贴直播地址。
- **TV**：设置 → 本机执行 → 配置地址填点播 URL → 点「导入到本机」。

`/vod` / `/live` 是短路径；导入后是多仓结构，读取时列出全部仓，挑一个导入，同一时刻只有一个仓生效。CDN 缓存约 5~10 分钟，加 `?t=时间戳` 可取最新。

## 怎么用

1. 复制上面的导入地址。
2. 猫窝 → 设置 → 源 → 配置源 → 粘贴 → 导入。
3. 在「源」里切仓；直播源到「直播 → 源管理 → 添加」。

## 许可

GPL-3.0-only。各子仓源内容版权归各自上游作者，详见对应上游仓库。
