/* 回看 · 快看模式（真浏览器、真视频）
 *
 * 跑法：node test/quick-open.mjs ["视频绝对路径"]
 * 默认用 核验\数据\bench-1080p.mp4（60 秒）。
 *
 * 验三件：
 *   1. quick:true 能就绪，文案写明"快看模式"，且没有内容分型（省掉那 12 秒抽样）
 *   2. 再 open 一次不带 quick → 会重扫成完整版（不是直接返回旧结果）
 *   3. 两次都给同一个 handle（同一个文件）
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { findBench } from './_bench.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN = path.resolve(HERE, '..')
const sandbox = path.join(os.tmpdir(), 'rewind-quick-' + Date.now())
fs.mkdirSync(sandbox, { recursive: true })
process.env.REWIND_HOME = path.join(sandbox, '.dsh', 'dsh-rewind')

const video = process.argv[2] || findBench()
if (!fs.existsSync(video)) {
  console.error('找不到视频：' + video)
  process.exit(2)
}

let pass = 0
let fail = 0
const ok = (cond, msg) => {
  console.log((cond ? '  [通过] ' : '  [失败] ') + msg)
  cond ? pass++ : fail++
}
const t0 = Date.now()
const log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a)

const mod = await import(pathToFileURL(path.join(PLUGIN, 'index.js')).href)
const tools = []
mod.apply({ tools: { register: (t) => tools.push(t) } })
const open = tools.find((t) => t.name === 'rewind_open')
if (!open) throw new Error('没有注册 rewind_open')

const waitReady = async (handle, limitMs = 120000) => {
  const started = Date.now()
  while (Date.now() - started < limitMs) {
    await new Promise((ok) => setTimeout(ok, 500))
    const r = await open.execute({ handle })
    if (r.state === 'ready') return { r, ms: Date.now() - started }
    if (r.state === 'failed' || r.ok === false) return { r, ms: Date.now() - started, failed: true }
  }
  return { r: { text: '超时' }, ms: Date.now() - started, failed: true }
}

/* ---- 1. 快看 ---- */
let r = await open.execute({ source: video, quick: true })
log('quick open → ' + r.state + ' ' + r.handle)
ok(r.ok && r.handle, '快看：open 接单了')
let w = await waitReady(r.handle)
ok(!w.failed && w.r.state === 'ready', '快看：扫完就绪（' + (w.ms / 1000).toFixed(1) + 's）')
ok(String(w.r.text).includes('快看模式'), '快看：文案写明快看模式')
ok(!String(w.r.text).includes('内容分型：'), '快看：没有内容分型（那一步被跳过了）')
const quickMs = w.ms
const handle = r.handle

/* ---- 2. 再要完整版：应该重扫，不是直接给旧结果 ---- */
r = await open.execute({ source: video })
log('full open → ' + r.state)
ok(r.ok && r.handle === handle, '完整版：同一个 handle')
w = await waitReady(handle)
ok(!w.failed && w.r.state === 'ready', '完整版：扫完就绪（' + (w.ms / 1000).toFixed(1) + 's）')
ok(!String(w.r.text).includes('快看模式'), '完整版：文案不再是快看模式')
ok(String(w.r.text).includes('内容分型') || String(w.r.text).includes('变化候选'), '完整版：有内容分型/候选表')
log(`快看 ${(quickMs / 1000).toFixed(1)}s vs 完整 ${(w.ms / 1000).toFixed(1)}s`)

console.log('\n' + pass + ' 通过 / ' + fail + ' 失败')
process.exit(fail ? 1 : 0)
