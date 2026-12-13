# 猫窝聚合源服务

点播 + 直播，一个地址全搞定。导入一次，换设备不用再配。

本仓库把多个源聚合为猫窝 Meow 可直接导入的**多仓索引**：导入后在设置页「源」里按需切仓，同一时刻一个仓生效。仓库**自包含**——所有子仓配置与源脚本都在本仓库内，由每日 CI 从上游同步更新，无需依赖任何第三方中转仓库。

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

`/vod` / `/live` 是短路径；另提供相对路径版 `/vod-relative`（入口与子仓同域）。导入后是多仓结构：读取会列出全部仓并探测，挑一个仓导入；同一时刻只有一个仓生效。

Pages 与 raw 都有 CDN 缓存（约 5~10 分钟），要即时拿最新版可在地址后加 `?t=$(date +%s)`。

> **代理边界**：导入时的读取、子仓配置和 jar 下载由**猫窝后端**发起，后端代理会生效；
> 浏览器打开本说明页或直接访问 GitHub Pages 属于前端网络，应用内代理管不到。
> Pages / raw 都不通时，改用 `chrplus/meow-sources` 镜像或自建。

## 子仓说明

| 子仓 | 内容 | 上游 |
|---|---|---|
| `packs/lunatv/` | 69 个苹果CMS直连站（`type:1`，无需 jar） | 每日同步自 [hafrey1/LunaTV-config](https://github.com/hafrey1/LunaTV-config) |
| `packs/park/` | 85 个 Park 协议源（`park:<key>` + 本仓 `park-sources/`） | 每日同步自 [twobirdsfly/Hentai-Park](https://github.com/twobirdsfly/Hentai-Park) `sources` 分支，每个源按 sha256 校验 |
| `packs/fatcat/` | 肥猫单仓，外部直接挂载（实测 41 站） | http://肥猫.net |
| `https://6296.kstore.vip/%E5%A4%9A%E4%BB%93` | 肥猫多仓（6 个子仓），外部直接挂载 | https://6296.kstore.vip/多仓（URL 需编码） |
| `docs/live.m3u` | 直播源占位，暂不填充 | — |

## 仓库结构（根目录洁净，代码/资产分目录）

```
docs/                              GitHub Pages 发布根（入口由 CI 生成）
  vod                              点播·Pages 绝对路径版（导入入口）
  vod-raw                          点播·raw 绝对路径版（hub 直链专用）
  vod-relative                     点播·相对路径版（新版本应用）
  config.all.json                  = vod（兼容别名）
  live / live.m3u                  直播源（占位）
  index.html                       说明页（由 web/index.html 注入统计生成）
  packs/                           子仓产物
    lunatv/config.all.json         苹果CMS直连站
    park/config.all.json           Park 协议子仓配置
    park/park-sources/             Park 源脚本（index.json + <key>.js）
    fatcat/config.all.json         肥猫外部挂载
scripts/                           同步与构建脚本
  sync_lunatv.py                   拉上游 LunaTV-config → docs/packs/lunatv
  sync_park.py                     拉上游 Park 源 → docs/packs/park（sha256 校验 + 重试）
  build_docs.py                    生成 docs/ 入口（三种点播形态 + 直播）
  stats.py                         更新 README 统计 + 生成 docs/index.html
web/index.html                     面板模板
.github/workflows/sync.yml         CI
```

`docs/` 既是 Pages 根，也是 raw 的 `main/docs/`，入口与 `packs/` 同域自包含。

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
