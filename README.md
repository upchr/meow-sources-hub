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

点播源一键导入地址（GitHub Pages，推荐）——把下面地址填进猫窝「配置源」即可，无需下载文件：

```
https://upchr.github.io/meow-sources-hub/vod
```

直播源地址（占位，接入后可用）：

```
https://upchr.github.io/meow-sources-hub/live
```

Pages 不可达时用 raw 备用地址（路径多一层 `docs/`）：

```
https://raw.githubusercontent.com/upchr/meow-sources-hub/main/docs/vod
```

- **Web / PC**：设置 → 搜索与源 → 配置源 → 粘贴点播地址 → 导入；直播在「直播 → 源管理 → 添加」粘贴直播地址。
- **TV**：设置 → 本机执行 → 配置地址填点播 URL → 点「导入到本机」。

`/vod` / `/live` 是短路径（分别与 `/config.all.json`、`/live.m3u` 内容相同，对齐源导入镜像的短路径约定）；带扩展名的原文件保留为兼容别名。

> 旧地址 `.../main/vod` 已迁移到 `docs/` 下（根目录保持洁净），会 404；请改用上面的 Pages 地址或 `.../main/docs/vod`。

Pages 与 raw 都有 CDN 缓存（约 5~10 分钟），要即时拿最新版可在地址后加 `?t=$(date +%s)`。

导入后是**多仓结构**，只加载第一个仓，其余在「多仓探测」里点「切到这个仓」使用。

## 子仓说明

| 子仓 | 内容 | 上游 |
|---|---|---|
| `packs/lunatv/` | 69 个苹果CMS直连站（`type:1`，无需 jar） | 每日同步自 [hafrey1/LunaTV-config](https://github.com/hafrey1/LunaTV-config) |
| `packs/park/` | 84 个 Park 协议源（`park:<key>` + 本仓 `park-sources/`） | 每日同步自 [twobirdsfly/Hentai-Park](https://github.com/twobirdsfly/Hentai-Park) `sources` 分支，每个源按 sha256 校验 |
| `packs/fatcat/` | 肥猫源，外部直接挂载 | http://肥猫.net |
| `docs/live.m3u` | 直播源占位，暂不填充 | — |

## 仓库结构（根目录洁净，代码/资产分目录）

```
docs/                              GitHub Pages 发布根（CI 生成，勿手改）
  vod                              点播源短路径（= config.all.json）
  live                             直播源短路径（= live.m3u）
  config.all.json                  多仓索引（导入入口）
  live.m3u                         直播源文件（兼容别名）
  index.html                       说明页（由 web/index.html 注入统计生成）
packs/                             子仓产物
  lunatv/config.all.json           苹果CMS直连站
  park/config.all.json             Park 协议子仓配置
  park/park-sources/               Park 源脚本（index.json + <key>.js）
  fatcat/config.all.json           肥猫外部挂载
scripts/                           同步与构建脚本
  sync_lunatv.py                   拉上游 LunaTV-config → packs/lunatv
  sync_park.py                     拉上游 Park 源 → packs/park（sha256 校验 + 重试）
  build_docs.py                    生成 docs/ 发布目录
  stats.py                         更新 README 统计 + 生成 docs/index.html
web/index.html                     面板模板
.github/workflows/sync.yml         CI
```

`docs/` 是 Pages 根，只放入口文件；`packs/` 留在仓库根，配置里用绝对 raw 地址引用（Pages 域下没有 `packs/` 也能拉到）。

## 更新机制

`.github/workflows/sync.yml`：每天 UTC 01:43 / 13:43（北京 09:43 / 21:43）各跑一次，也支持手动触发：

1. `scripts/sync_lunatv.py` — 拉取 LunaTV-config 的 `api_site`，转成 `packs/lunatv/config.all.json`。
2. `scripts/sync_park.py` — 拉取上游 `sources` 清单，下载 `Park.register` 源脚本并按 sha256 校验（单条失败重试 3 次），生成 `packs/park/park-sources/` + 子仓配置。
3. `scripts/build_docs.py` — 生成 `docs/` 发布目录（Pages 根）。
4. `scripts/stats.py` — 更新本页统计块 + 生成 `docs/index.html`。
5. 产物有变化才 commit，无变化不产生噪音；Pages 随 push 自动发布。

为什么不用 UTC 0 点：那是全球 cron 洪峰，GitHub 的 `schedule` 事件会被延迟甚至丢弃；双时段互为兜底。

脚本均无第三方依赖，也可本地直接跑（把上游 JSON 放到仓库根目录为 `LunaTV-config.json` / `upstream-index.json` 则优先用本地文件，CI 里不存在则走网络）。

## 怎么用（猫窝）

1. 复制上面的「一键导入地址」。
2. 猫窝 → 设置 → 源 → 配置源 → 粘贴 → 导入。
3. 在「源」里切到想要的仓；直播源接入后到「直播 → 源管理」添加。

## 许可

GPL-3.0-only。各子仓源内容版权归各自上游作者，详见对应上游仓库。
