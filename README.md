# 猫窝聚合源服务

点播 + 直播，一个地址全搞定。导入一次，换设备不用再配。

本仓库把多个源聚合为猫窝 Meow 可直接导入的**多仓索引**：导入后在设置页「源」里按需切仓，同一时刻一个仓生效。仓库**自包含**——所有子仓配置与源脚本都在本仓库内，由每日 CI 从上游同步更新，无需依赖任何第三方中转仓库。

<!-- STATS:START -->
| 指标 | 数量 |
|---|---|
| 源仓（多仓索引） | 3 |
| 点播站（LunaTV + Park） | 153 |
| 直播频道 | 0（占位，未填充） |

子仓明细：
- `fatcat`：1 条
- `lunatv`：69 条
- `park`：84 条
<!-- STATS:END -->

## 直接导入

点播源一键导入地址（推荐）——把下面地址填进猫窝「配置源」即可，无需下载文件：

```
https://raw.githubusercontent.com/upchr/meow-sources-hub/main/vod
```

直播源地址（占位，接入后可用）：

```
https://raw.githubusercontent.com/upchr/meow-sources-hub/main/live
```

- **Web / PC**：设置 → 搜索与源 → 配置源 → 粘贴点播地址 → 导入；直播在「直播 → 源管理 → 添加」粘贴直播地址。
- **TV**：设置 → 本机执行 → 配置地址填点播 URL → 点「导入到本机」。

`/vod` / `/live` 是短路径（分别与 `/config.all.json`、`/live.m3u` 内容相同，对齐源导入镜像的短路径约定）；带扩展名的原文件保留为兼容别名。

raw.githubusercontent.com 有 CDN 缓存（约 5 分钟），要即时拿最新版可在地址后加 `?t=$(date +%s)`。

导入后是**多仓结构**，只加载第一个仓，其余在「多仓探测」里点「切到这个仓」使用。

## 子仓说明

| 子仓 | 内容 | 上游 |
|---|---|---|
| `packs/lunatv/` | 69 个苹果CMS直连站（`type:1`，无需 jar） | 每日同步自 [hafrey1/LunaTV-config](https://github.com/hafrey1/LunaTV-config) |
| `packs/park/` | 84 个 Park 协议源（`park:<key>` + 本仓 `park-sources/`） | 每日同步自 [twobirdsfly/Hentai-Park](https://github.com/twobirdsfly/Hentai-Park) `sources` 分支，每个源按 sha256 校验 |
| `packs/fatcat/` | 肥猫源，外部直接挂载 | http://肥猫.net |
| `live.m3u` | 直播源占位，暂不填充 | — |

## 目录结构（对齐源导入镜像）

```
/vod                               点播源短路径（= /config.all.json）
/live                              直播源短路径（= /live.m3u）
/live.m3u                          直播源文件（兼容别名）
/config.all.json                   多仓索引（导入入口，与 /vod 相同）
/index.html                        说明页（GitHub Pages 首页）
/packs/<仓名>/config.all.json      各子仓配置
/packs/park/park-sources/          Park 源脚本（index.json + <key>.js，本仓产物）
/sync_lunatv.py /sync_park.py      每日同步脚本（从上游拉取并生成本仓产物）
/stats.py                          统计脚本（更新本页统计块）
```

## 更新机制

`.github/workflows/sync.yml`：每天 UTC 00:17（北京 08:17）运行一次（也支持手动触发）：

1. `sync_lunatv.py` — 拉取 LunaTV-config 的 `api_site`，转成 `packs/lunatv/config.all.json`（69 个 `type:1` 站）。
2. `sync_park.py` — 拉取上游 `sources` 清单，下载 84 个 `Park.register` 源脚本并按 sha256 校验，生成 `packs/park/park-sources/` + 子仓配置。
3. `stats.py` — 统计子仓站点/直播频道数，更新本页统计块。
4. 产物有变化才 commit，无变化不产生噪音。

脚本均无第三方依赖，也可本地直接跑（把上游 JSON 放到仓库根目录为 `LunaTV-config.json` / `upstream-index.json` 则优先用本地文件，CI 里不存在则走网络）。

## 怎么用（猫窝）

1. 复制上面的「一键导入地址」。
2. 猫窝 → 设置 → 源 → 配置源 → 粘贴 → 导入。
3. 在「源」里切到想要的仓；直播源接入后到「直播 → 源管理」添加。

## 许可

GPL-3.0-only。各子仓源内容版权归各自上游作者，详见对应上游仓库。
