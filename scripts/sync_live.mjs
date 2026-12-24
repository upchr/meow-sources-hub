#!/usr/bin/env node
/**
 * CI 用：用 Park 引擎刷新直播清单 → docs/live.m3u（及短路径 docs/live）。
 *
 * 为什么必须每次重生成：4 个 Park 直播源（stripchat_asia / xlovecam / cam4 / sinparty）
 * 的流地址带短时效签名（pkey / 签名路径 / session UUID），静态快照放一天就大面积
 * 404 或返回 Invalid data（实测 12-22 快照到 12-24 仅 10/114 可播；现生成 119/126 可播）。
 *
 * 依赖（与 probe_park.mjs 相同）：
 *   PARK_ENGINE    park-engine.js 路径（CI 里是 checkout 的主仓 meow-src/server/drpy）
 *   PARKRT_SOURCES park-sources 目录（本仓 docs/packs/park/park-sources）
 *
 * 失败策略：引擎缺失 / 调用异常 / 结果过少时保留仓库内上一次可用文件，不让每日同步中断。
 */
import { createRequire } from 'module'
import fs from 'fs'
import path from 'path'

const require = createRequire(import.meta.url)
const enginePath = process.env.PARK_ENGINE || path.resolve('meow-src/server/drpy/park-engine.js')
const sourcesDir = process.env.PARKRT_SOURCES || path.resolve('docs/packs/park/park-sources')
process.env.PARKRT_SOURCES = sourcesDir

const OUT = 'docs/live.m3u'
const OUT_SHORT = 'docs/live'

function countChannels(text) {
  return (String(text || '').match(/^#EXTINF/gm) || []).length
}

function keepOld(reason) {
  console.error('[WARN] 直播清单刷新失败，保留已有 live.m3u: ' + reason)
  if (!fs.existsSync(OUT)) {
    console.error('[ERROR] 仓库内没有可保留的 docs/live.m3u')
    process.exit(1)
  }
  process.exit(0)
}

if (!fs.existsSync(enginePath)) keepOld('找不到 Park 引擎: ' + enginePath)

let body = ''
try {
  const { liveM3u } = require(enginePath)
  if (typeof liveM3u !== 'function') throw new Error('park-engine 没有导出 liveM3u')
  body = await liveM3u()
} catch (e) {
  keepOld(String((e && e.message) || e))
}

const n = countChannels(body)
if (!String(body || '').startsWith('#EXTM3U') || n < 20) {
  keepOld('结果异常（channels=' + n + '）')
}

fs.mkdirSync('docs', { recursive: true })
const text = String(body).endsWith('\n') ? String(body) : String(body) + '\n'
const tmp = OUT + '.tmp'
fs.writeFileSync(tmp, text, 'utf8')
fs.renameSync(tmp, OUT)
fs.writeFileSync(OUT_SHORT, text, 'utf8')
console.log('[OK] 直播清单已刷新: ' + n + ' 个频道 → docs/live.m3u')
