/* 回看 · 耳朵（rewind_listen）真链路测试：真浏览器 + 真 ffmpeg + 真 whisper
 *
 * 跑法：node test/listen.test.mjs [带语音的视频绝对路径]
 * 默认用 test/speech.mp4（黑底 + 一段已知中文语音）；无音轨用 test/noaudio.mp4。
 *
 * 验：
 *   1. open 就绪后 listen 能返回 events（非空，且命中已知句子里的词）
 *   2. events 的 t 落在 [from,to] 内（时间戳对齐视频时间轴）
 *   3. 无音轨视频 → NO_AUDIO
 *   4. from/to 越界 → BAD_RANGE
 *
 * 需要：本机 ffmpeg + 能跑 faster-whisper 的 Python。缺了就跳过（不算失败）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN = path.resolve(HERE, '..')

/* 必须先设 REWIND_HOME 再 import 会加载 store.mjs 的模块（见 listen-full.test.mjs 的说明）。 */
const sandbox = path.join(os.tmpdir(), 'rewind-listen-' + Date.now())
fs.mkdirSync(sandbox, { recursive: true })
process.env.REWIND_HOME = path.join(sandbox, '.dsh', 'dsh-rewind')

/* 依赖预检：ffmpeg 和 python 都没有就跳过 */
const { findFfmpeg } = await import(pathToFileURL(path.join(PLUGIN, 'lib', 'ffmpeg.mjs')).href)
const { findPython } = await import(pathToFileURL(path.join(PLUGIN, 'lib', 'asr.mjs')).href)
const ff = findFfmpeg()
const py = await findPython()
if (!ff || !py) {
  console.log('跳过：缺 ffmpeg（' + (ff ? '有' : '无') + '）或 faster-whisper 的 Python（' + (py ? '有' : '无') + '）。')
  process.exit(0)
}

const speech = process.argv[2] || path.join(HERE, 'speech.mp4')
const noaudio = path.join(HERE, 'noaudio.mp4')
if (!fs.existsSync(speech)) {
  console.error('找不到带语音的视频：' + speech)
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
const listen = tools.find((t) => t.name === 'rewind_listen')
if (!open || !listen) throw new Error('没注册 rewind_open / rewind_listen')

const waitReady = async (handle, limitMs = 120000) => {
  const started = Date.now()
  while (Date.now() - started < limitMs) {
    await new Promise((r) => setTimeout(r, 400))
    const r = await open.execute({ handle })
    if (r.state === 'ready') return r
    if (r.state === 'failed' || r.ok === false) return r
  }
  return { text: '超时' }
}

/* ---- 1. open 带语音的片 ---- */
let r = await open.execute({ source: speech, quick: true })
log('open → ' + r.state + ' ' + r.handle)
ok(!!r.handle, 'open 接单了')
const w = await waitReady(r.handle)
ok(w.state === 'ready', 'open 就绪')
const handle = r.handle

/* ---- 2. listen 转出非空文字，且命中已知句子 ---- */
let lr = await listen.execute({ handle, from: 0, to: 10 })
log('listen(0~10) ok=' + lr.ok + (lr.error ? ' err=' + lr.error : ' events=' + (lr.events || []).length))
ok(lr.ok === true, 'listen 返回 ok')
ok(Array.isArray(lr.events) && lr.events.length > 0, 'listen 转出了文字（events 非空）')
const joined = (lr.events || []).map((e) => e.text).join('')
ok(/回看|公园|天气|语音|散步/.test(joined), '转写命中已知句子里的词（实际：' + joined.slice(0, 40) + '…）')
ok(
  (lr.events || []).every((e) => e.t >= -0.05 && e.t <= 10.05),
  'events 的 t 都落在 [0,10] 内（时间戳对齐视频）',
)

/* ---- 3. 无音轨 → NO_AUDIO ---- */
if (fs.existsSync(noaudio)) {
  let r2 = await open.execute({ source: noaudio, quick: true })
  if (r2.handle) {
    const w2 = await waitReady(r2.handle)
    if (w2.state === 'ready') {
      const l2 = await listen.execute({ handle: r2.handle, from: 0, to: 3 })
      log('listen(无音轨) err=' + l2.error)
      ok(l2.ok === false && l2.error === 'NO_AUDIO', '无音轨 → NO_AUDIO')
    }
  }
} else {
  console.log('  [跳过] 没有 noaudio.mp4')
}

/* ---- 4. from 越界 → BAD_RANGE ---- */
const l3 = await listen.execute({ handle, from: 999, to: 1000 })
log('listen(from=999) err=' + l3.error)
ok(l3.ok === false && l3.error === 'BAD_RANGE', 'from 越界 → BAD_RANGE')

console.log('\n' + pass + ' 通过 / ' + fail + ' 失败')
process.exit(fail ? 1 : 0)
