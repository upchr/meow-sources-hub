#!/usr/bin/env node
/**
 * CI 用：直接用 meow 的 HPP 引擎探测 HPP 子仓站点，输出 docs/health-hpp.json。
 *
 * 为什么走 worker_threads：hpp-engine 的同步 HTTP（sync-http / sync-fetch）会阻塞
 * 线程，在同一进程里 Promise.all 并不会并行；每个 worker 各自 require 一份引擎
 * 才能真并发（默认 6 并发）。
 *
 * 依赖：
 *   HPP_ENGINE    hpp-engine.js 路径（CI 里是 checkout 的主仓 meow-src/server/drpy）
 *   HPPRT_SOURCES hpp-sources 目录（本仓 docs/packs/hpp/hpp-sources）
 */
import { Worker } from 'worker_threads'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { fileURLToPath } from 'url'

const here = path.dirname(fileURLToPath(import.meta.url))
const enginePath = path.resolve(process.env.HPP_ENGINE || 'meow-src/server/drpy/hpp-engine.js')
const sourcesDir = path.resolve(process.env.HPPRT_SOURCES || 'docs/packs/hpp/hpp-sources')
const workerFile = path.join(here, 'probe_hpp_worker.mjs')

if (!fs.existsSync(enginePath)) {
  console.error(`[ERROR] 找不到 HPP 引擎: ${enginePath}`)
  process.exit(1)
}
if (!fs.existsSync(path.join(sourcesDir, 'index.json'))) {
  console.error(`[ERROR] 找不到 ${sourcesDir}/index.json（先跑 sync_hpp.py）`)
  process.exit(1)
}

const config = JSON.parse(fs.readFileSync('docs/packs/hpp/config.all.json', 'utf8'))
const sites = (config.sites || []).filter((s) => s && s.key && String(s.api || '').startsWith('hpp:'))
const tasks = sites.map((s) => ({
  key: s.key,
  name: s.name || s.key,
  id: String(s.api).slice(4),
}))

const CONCURRENCY = Math.max(1, Number(process.env.PROBE_CONCURRENCY || 6))
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meow-hpp-probe-'))
const cacheDir = path.join(stateDir, 'cache')
fs.mkdirSync(cacheDir, { recursive: true })

const out = []
let cursor = 0

function makeWorker() {
  return new Worker(workerFile, {
    workerData: { enginePath, sourcesDir, stateDir, cacheDir },
  })
}

await new Promise((resolveAll) => {
  let remaining = tasks.length
  if (!remaining) {
    resolveAll()
    return
  }
  const workers = []
  let finished = false

  function finishOne(task, row) {
    out.push(row)
    remaining--
    if (remaining <= 0 && !finished) {
      finished = true
      for (const w of workers) w.terminate()
      resolveAll()
    }
  }

  function dispatch(w, task) {
    w._current = task
    w.postMessage(task)
  }

  function spawnWorker() {
    let w
    try {
      w = makeWorker()
    } catch (e) {
      // 连 worker 都起不来：把剩余任务直接标记失败，避免挂死
      while (cursor < tasks.length) {
        const t = tasks[cursor++]
        finishOne(t, { key: t.key, name: t.name, pack: 'hpp', ok: false, n: 0, ms: 0, msg: String(e).slice(0, 70) })
      }
      return null
    }
    workers.push(w)
    w.on('message', (row) => {
      const task = w._current
      w._current = null
      const elapsed = row && row.ms ? row.ms : 0
      finishOne(task, {
        key: task.key,
        name: task.name,
        pack: 'hpp',
        ok: !!(row && row.ok),
        n: Number((row && row.n) || 0),
        ms: elapsed,
        msg: String((row && row.msg) || ''),
      })
      if (cursor < tasks.length) {
        dispatch(w, tasks[cursor++])
      } else {
        w.terminate()
      }
    })
    w.on('error', (e) => {
      const task = w._current
      if (task) {
        w._current = null
        finishOne(task, { key: task.key, name: task.name, pack: 'hpp', ok: false, n: 0, ms: 0, msg: String(e.message || e).slice(0, 70) })
        if (cursor < tasks.length) dispatch(w, tasks[cursor++])
      }
    })
    w.on('exit', () => {
      const task = w._current
      if (task) {
        w._current = null
        finishOne(task, { key: task.key, name: task.name, pack: 'hpp', ok: false, n: 0, ms: 0, msg: 'worker 退出' })
        if (cursor < tasks.length) {
          const nw = spawnWorker()
          if (nw && !nw._current) dispatch(nw, tasks[cursor++])
        }
      }
    })
    if (cursor < tasks.length) dispatch(w, tasks[cursor++])
    return w
  }

  const n = Math.min(CONCURRENCY, tasks.length)
  for (let i = 0; i < n; i++) spawnWorker()
})

try {
  fs.rmSync(stateDir, { recursive: true, force: true })
} catch (_) { /* 临时目录清理失败不影响结果 */ }

out.sort((a, b) => a.key.localeCompare(b.key))
const usable = out.filter((r) => r.ok).length
const result = {
  probed_at: new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
  total: out.length,
  usable,
  packs: { hpp: { total: out.length, usable } },
  sites: out,
}
fs.mkdirSync('docs', { recursive: true })
fs.writeFileSync('docs/health-hpp.json', JSON.stringify(result, null, 1) + '\n')
console.log(`[OK] HPP 可用 ${usable}/${out.length} → docs/health-hpp.json`)
process.exit(0)
