/**
 * probe_hpp.mjs 的 worker：独占一份 hpp-engine（同步 HTTP 必须多线程才能并发）。
 */
import { parentPort, workerData } from 'worker_threads'
import { createRequire } from 'module'

const require = createRequire(import.meta.url)
process.env.HPPRT_SOURCES = workerData.sourcesDir
process.env.HPPRT_STATE = workerData.stateDir
process.env.HPPRT_CACHE = workerData.cacheDir
process.env.HPPRT_TIMEOUT_MS = process.env.HPPRT_TIMEOUT_MS || '7000'

const engine = require(workerData.enginePath)

parentPort.on('message', async (task) => {
  const t0 = Date.now()
  let ok = false
  let n = 0
  let msg = ''
  try {
    const r = await engine.handle(task.id, 'home', {})
    let d = r
    if (typeof d === 'string') d = JSON.parse(d)
    let list = (d && d.list) || []
    n = list.length
    ok = n > 0
    if (!ok && d && Array.isArray(d.class) && d.class[0] && d.class[0].type_id != null) {
      // 有些源首页不出列表（只有分类），用第一个分类兜底
      try {
        const c = await engine.handle(task.id, 'category', {
          tid: String(d.class[0].type_id),
          pg: 1,
        })
        let cd = c
        if (typeof cd === 'string') cd = JSON.parse(cd)
        const clist = (cd && cd.list) || []
        if (clist.length > 0) {
          ok = true
          n = clist.length
          msg = ''
        } else {
          msg = String((cd && (cd.msg || cd.error)) || '首页与分类均为空').slice(0, 70)
        }
      } catch (e2) {
        msg = String((e2 && e2.message) || e2).slice(0, 70)
      }
    } else if (!ok) {
      msg = String((d && (d.msg || d.error)) || '空列表').slice(0, 70)
    }
  } catch (e) {
    msg = String((e && e.message) || e).slice(0, 70)
  }
  parentPort.postMessage({ ok, n, ms: Date.now() - t0, msg })
})
