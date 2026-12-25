/* 回看 · 全片转写（rewind_listen 的 M2）真链路测试
 *
 * 跑法：node test/listen-full.test.mjs [带语音的视频] [长视频]
 * 默认：speech.mp4（10s 已知中文语音）、long-speech.mp4（130s：开头 10s 语音 + 后面静音）、noaudio.mp4。
 *
 * 验：
 *   1. 全片转写（单块）能跑完：start → 轮询 → 出全文，命中已知句子
 *   2. 转写完听某一段命中缓存（cached:true、秒回）
 *   3. 无音轨 → NO_AUDIO
 *   4. 多块 + 断点续听：cancel 后重新 start，从断点接着听，不丢已听的部分
 *
 * 需要：本机 ffmpeg + 能跑 faster-whisper 的 Python。缺了就跳过（不算失败）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN = path.resolve(HERE, '..')

/* 必须先设 REWIND_HOME 再 import 任何会加载 store.mjs 的模块：
   store.mjs 在模块加载时就把 HOME 读死了，设晚了会用真实的 ~/.dsh/dsh-rewind。 */
const sandbox = path.join(os.tmpdir(), 'rewind-listenfull-' + Date.now())
fs.mkdirSync(sandbox, { recursive: true })
process.env.REWIND_HOME = path.join(sandbox, '.dsh', 'dsh-rewind')

const { findFfmpeg } = await import(pathToFileURL(path.join(PLUGIN, 'lib', 'ffmpeg.mjs')).href)
const { findPython } = await import(pathToFileURL(path.join(PLUGIN, 'lib', 'asr.mjs')).href)
const ff = findFfmpeg()
const py = await findPython()
if (!ff || !py) {
  console.log('跳过：缺 ffmpeg（' + (ff ? '有' : '无') + '）或 faster-whisper 的 Python（' + (py ? '有' : '无') + '）。')
  process.exit(0)
}

const speech = process.argv[2] || path.join(HERE, 'speech.mp4')
const long = process.argv[3] || path.join(HERE, 'long-speech.mp4')
const noaudio = path.join(HERE, 'noaudio.mp4')
const silence = path.join(HERE, 'silence.mp4')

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
const probe = tools.find((t) => t.name === 'rewind_probe')
if (!open || !listen || !probe) throw new Error('没注册 rewind_open / rewind_listen / rewind_probe')

async function openReady(source) {
  let r = await open.execute({ source, quick: true })
  if (!r.handle) throw new Error('open 没返回 handle: ' + r.text)
  const started = Date.now()
  while (Date.now() - started < 120000) {
    await new Promise((r2) => setTimeout(r2, 400))
    const s = await open.execute({ handle: r.handle })
    if (s.state === 'ready') return r.handle
    if (s.state === 'failed' || s.ok === false) throw new Error('open failed: ' + (s.text || ''))
  }
  throw new Error('open 超时')
}

const progFile = (short) => path.join(process.env.REWIND_HOME, short, 'transcript.progress.json')
const txFile = (short) => path.join(process.env.REWIND_HOME, short, 'transcript.jsonl')

/* 只看转写正文（`  [镜头 #n] 0:12.3  文字` 这种行）——表头里也有"回看"两个字，
   拿整段 text 去匹配会永远通过（0.2.0 验收时发现的老测试假阳性）。 */
const bodyOf = (text) =>
  String(text || '')
    .split('\n')
    .filter((l) => /^\s+(\[镜头 #\d+\] )?\d+:\d+\.\d+\s/.test(l))
    .join('\n')

/* 进度文件可能还没写出来（第一块还在转），读不到就当 null */
const readProg = (short) => {
  try {
    return JSON.parse(fs.readFileSync(progFile(short), 'utf8'))
  } catch {
    return null
  }
}

/* 轮询到全片转写结束（status→list 自动切换）。返回最终结果。 */
async function waitDone(handle, limitMs = 180000) {
  const started = Date.now()
  while (Date.now() - started < limitMs) {
    await new Promise((r) => setTimeout(r, 500))
    const r = await listen.execute({ handle })
    if (!r.ok) return r // failed（带 error code）
    if (String(r.text).includes('句（模型')) return r // done（list 的表头）
  }
  return { ok: false, text: '转写超时' }
}

/* ---- 1. 全片转写（单块，10s speech.mp4）---- */
{
  const handle = await openReady(speech)
  log('open speech → ' + handle)
  let r = await listen.execute({ handle })
  ok(r.ok === true && r.state === 'running', 'start 返回 running')
  const done = await waitDone(handle)
  ok(done.ok === true, '全片转写完（单块）')
  ok(/回看|公园|天气|语音|散步|插件/.test(bodyOf(done.text)), '全文命中已知句子（只看转写正文）')
  ok(!/\uFFFD/.test(String(done.text)), '转写文字没有乱码（U+FFFD）')
  ok(!String(done.text).includes('正在听'), '最终返回的是全文不是进度')

  /* 转写完听某一段 → 命中缓存 */
  const w = await listen.execute({ handle, from: 0, to: 5 })
  ok(w.ok === true && w.cached === true, '听一段命中缓存（cached:true）')
  ok((w.events || []).length > 0, '缓存窗口里也有文字')
  log('缓存窗口 events=' + (w.events || []).length)

  /* 0.3.0：转写按词找句子（真转写结果上验，不靠假数据） */
  const f1 = await listen.execute({ handle, action: 'find', q: '天气' })
  ok(f1.ok === true && f1.total >= 1, '按词找：命中"天气"')
  ok((f1.hits || []).length > 0 && String(f1.text).includes('天气'), '按词找：正文里给出命中句')
  const f2 = await listen.execute({ handle, action: 'find', q: '天气|公园' })
  ok(f2.ok === true && f2.total >= f1.total, '按词找：| 任一说法都算（命中数不少于单查）')
  const f3 = await listen.execute({ handle, action: 'find', q: '根本不存在的词' })
  ok(f3.ok === true && f3.total === 0 && String(f3.text).includes('没有一句命中'), '按词找：找不到也正常返回，说清楚')
  const f4 = await listen.execute({ handle, q: '公园' })
  ok(f4.ok === true && f4.total >= 1, '只给 q、不给 action 也能找')
  const f5 = await listen.execute({ handle, action: 'find' })
  ok(f5.ok === false && f5.error === 'BAD_QUERY', '按词找：没给 q → BAD_QUERY')

  /* 0.6.x：统一检索把转写结果并进 probe 的 text 模式 */
  const pt = await probe.execute({ handle, mode: 'text', q: '天气' })
  ok(pt.ok === true && pt.asrTotal >= 1, 'text 模式能搜到转写命中（asr=' + pt.asrTotal + '）')
  ok((pt.hits || []).some((h) => h.source === 'asr') && /\[转写\]/.test(String(pt.text)), 'text 命中标注 [转写]')
}

/* ---- 2. 无音轨 → NO_AUDIO ---- */
{
  const handle = await openReady(noaudio)
  log('open noaudio → ' + handle)
  const r = await listen.execute({ handle })
  ok(r.ok === true && r.state === 'running', '无音轨：start 先接单（后台发现没音轨再报）')
  const done = await waitDone(handle)
  ok(done.ok === false && done.error === 'NO_AUDIO', '无音轨 → NO_AUDIO')
}

/* ---- 3. 多块 + 断点续听（130s long-speech.mp4）---- */
{
  const handle = await openReady(long)
  log('open long → ' + handle)
  let r = await listen.execute({ handle })
  ok(r.ok === true && r.state === 'running', '多块：start 返回 running')

  /* 等第一块（0~120s）扫完，进度文件 doneT >= 120 */
  let waited = false
  const started = Date.now()
  while (Date.now() - started < 60000) {
    await new Promise((r2) => setTimeout(r2, 500))
    const p = readProg(handle)
    if (p && Number(p.doneT) >= 120) {
      waited = true
      break
    }
  }
  ok(waited, '第一块（0~120s）已扫完（进度落盘）')

  /* cancel，再重新 start → 应接着听 */
  await listen.execute({ handle, action: 'cancel' })
  r = await listen.execute({ handle })
  ok(r.ok === true && /接着听/.test(r.text), 'cancel 后重新 start 显示"接着听"（断点续听）')

  const done = await waitDone(handle)
  ok(done.ok === true, '续听后全片转写完')
  ok(/回看|公园|天气|语音|散步|插件/.test(bodyOf(done.text)), '续听后全文里仍命中开头的语音（不丢已听部分）')
  log('续听后全文句数参考：' + String(done.text).split('\n')[0])
}

/* ---- 4. 有音轨但整片没人声：0 句也要算完成，别每次调用都重转 ---- */
if (fs.existsSync(silence)) {
  const handle = await openReady(silence)
  log('open silence → ' + handle)
  let r = await listen.execute({ handle })
  ok(r.ok === true && r.state === 'running', '静音片：start 返回 running')
  const done = await waitDone(handle)
  ok(done.ok === true && /0 句/.test(String(done.text)), '静音片：转完 0 句也算完成（不是"还没转"）')
  const again = await listen.execute({ handle })
  ok(
    again.ok === true && /0 句/.test(String(again.text)) && !('state' in again),
    '静音片：再问一次返回全文（0 句），不会重新开转',
  )
} else {
  console.log('  [跳过] 没有 silence.mp4')
}

console.log('\n' + pass + ' 通过 / ' + fail + ' 失败')
process.exit(fail ? 1 : 0)
