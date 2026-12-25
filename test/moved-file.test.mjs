/* 回看 · moved-file 测试：视频挪了目录，同一个 handle 要把 source 更新成新路径
 *
 * 跑法：node test/moved-file.test.mjs
 * 需要：能开浏览器的环境（index 走 Edge 页）；whisper 没有也能跑（listen 那段会跳过）。
 *
 * 背景（2026-11-14 实机）：视频从 记录中心\ 挪进 记录中心\痕迹与回看\ 后，
 * open 按内容认回了旧 handle，但 meta.source 还是老路径 → rewind_listen 报"源文件不在了"。
 * 0.2.2 起：open 认回旧 handle 时，如果传进来的新路径存在且指纹一致，就更新 meta.source。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN = path.resolve(HERE, '..')

/* 必须先设 REWIND_HOME 再 import 会加载 store.mjs 的模块。 */
const sandbox = path.join(os.tmpdir(), 'rewind-moved-' + Date.now())
fs.mkdirSync(sandbox, { recursive: true })
process.env.REWIND_HOME = path.join(sandbox, '.dsh', 'dsh-rewind')

let pass = 0
let fail = 0
const ok = (cond, msg) => {
  console.log((cond ? '  [通过] ' : '  [失败] ') + msg)
  cond ? pass++ : fail++
}

const mod = await import(pathToFileURL(path.join(PLUGIN, 'index.js')).href)
const tools = []
mod.apply({ tools: { register: (t) => tools.push(t) } })
const open = tools.find((t) => t.name === 'rewind_open')
const probe = tools.find((t) => t.name === 'rewind_probe')
const listen = tools.find((t) => t.name === 'rewind_listen')

const srcDir = path.join(sandbox, 'a')
const dstDir = path.join(sandbox, 'b')
fs.mkdirSync(srcDir, { recursive: true })
fs.mkdirSync(dstDir, { recursive: true })
const src = path.join(srcDir, 'clip.mp4')
const dst = path.join(dstDir, 'clip-moved.mp4')
fs.copyFileSync(path.join(HERE, 'speech.mp4'), src)

const waitReady = async (handle, limitMs = 120000) => {
  const started = Date.now()
  while (Date.now() - started < limitMs) {
    await new Promise((r) => setTimeout(r, 300))
    const s = await open.execute({ handle })
    if (s.state === 'ready') return s
    if (s.state === 'failed' || s.ok === false) return s
  }
  return { ok: false, text: '超时' }
}

/* ---- 1. 第一次打开，meta 记的就是 a 路径 ---- */
let r = await open.execute({ source: src, quick: true })
ok(!!r.handle, 'open 接单（' + (r.handle || '无 handle') + '）')
const w = await waitReady(r.handle)
ok(w.state === 'ready', 'open 就绪')
const handle = r.handle
const metaFile = path.join(process.env.REWIND_HOME, handle, 'meta.json')
let meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'))
ok(path.resolve(meta.source) === path.resolve(src), '第一次 meta.source 是老路径')

/* ---- 2. 把视频挪到 b/，再用新路径 open（不加 force） ---- */
fs.renameSync(src, dst)
ok(!fs.existsSync(src), '老路径已经不存在了')
const r2 = await open.execute({ source: dst, quick: true })
ok(r2.state === 'ready' && r2.handle === handle, '挪走后用新路径 open：认回同一个 handle')
meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'))
ok(path.resolve(meta.source) === path.resolve(dst), 'meta.source 已更新成新路径（0.2.2 修复点）')
const w2 = await open.execute({ handle })
ok(String(w2.text).includes(dst), 'open 回显的源就是新路径')

/* ---- 3. 画面工具按新路径能读到文件（不再"源文件不在了"） ---- */
const p = await probe.execute({ handle, mode: 'frame', at: 1, scale: 0.5 })
ok(p.ok !== false && String(p.text).includes('图：'), 'probe 按新路径抽帧成功')

/* ---- 4. 有 whisper 的话，listen 也能按新路径跑（没装就跳过） ---- */
const { findFfmpeg } = await import(pathToFileURL(path.join(PLUGIN, 'lib', 'ffmpeg.mjs')).href)
const { findPython } = await import(pathToFileURL(path.join(PLUGIN, 'lib', 'asr.mjs')).href)
const ff = findFfmpeg()
const py = await findPython()
if (ff && py) {
  const l = await listen.execute({ handle, from: 0, to: 3, model: 'small' })
  ok(l.ok === true, 'listen 按新路径转写成功（不再报 SOURCE_MOVED）')
} else {
  console.log('  [跳过] 没有 ffmpeg/faster-whisper，listen 那段不跑')
}

console.log(`\n${pass} 通过 / ${fail} 失败`)
process.exit(fail ? 1 : 0)
