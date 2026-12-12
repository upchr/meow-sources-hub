#!/usr/bin/env node
/**
 * CI 用：直接用 Park 引擎探测 Park 站，输出 docs/health-park.json。
 *
 * 为什么不走后端：CI 里没有 Java 后端；park-engine 本身就能 handle(key,action)。
 * 依赖：
 *   PARK_ENGINE   park-engine.js 路径（CI 里是 checkout 的主仓 meow-src/server/drpy）
 *   PARKRT_SOURCES park-sources 目录（本仓 docs/packs/park/park-sources）
 */
import { createRequire } from 'module'
import fs from 'fs'
import path from 'path'

const require = createRequire(import.meta.url)
const enginePath = process.env.PARK_ENGINE || path.resolve('meow-src/server/drpy/park-engine.js')
const sourcesDir = process.env.PARKRT_SOURCES || path.resolve('docs/packs/park/park-sources')
process.env.PARKRT_SOURCES = sourcesDir

if (!fs.existsSync(enginePath)) {
  console.error(`[ERROR] 找不到 Park 引擎: ${enginePath}`)
  process.exit(1)
}
const { handle } = require(enginePath)

const config = JSON.parse(fs.readFileSync('docs/packs/park/config.all.json', 'utf8'))
const sites = (config.sites || []).filter((s) => s && s.key)
const out = []
let cursor = 0

async function worker() {
  while (cursor < sites.length) {
    const s = sites[cursor++]
    const t0 = Date.now()
    const row = { key: s.key, name: s.name || s.key, pack: 'park', ok: false, n: 0, ms: 0, msg: '' }
    try {
      const r = await handle(s.key, 'home', { page: 1 })
      const d = typeof r === 'string' ? JSON.parse(r) : r
      const list = (d && d.list) || []
      row.ok = list.length > 0
      row.n = list.length
      row.msg = row.ok ? '' : String((d && d.msg) || '空列表').slice(0, 70)
    } catch (e) {
      row.msg = String((e && e.message) || e).slice(0, 70)
    }
    row.ms = Date.now() - t0
    out.push(row)
  }
}

const CONCURRENCY = Math.max(1, Number(process.env.PROBE_CONCURRENCY || 8))
await Promise.all(Array.from({ length: CONCURRENCY }, worker))

out.sort((a, b) => a.key.localeCompare(b.key))
const usable = out.filter((r) => r.ok).length
const result = {
  probed_at: new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
  total: out.length,
  usable,
  packs: { park: { total: out.length, usable } },
  sites: out,
}
fs.mkdirSync('docs', { recursive: true })
fs.writeFileSync('docs/health-park.json', JSON.stringify(result, null, 1) + '\n')
console.log(`[OK] Park 可用 ${usable}/${out.length} → docs/health-park.json`)
