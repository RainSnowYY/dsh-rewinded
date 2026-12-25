/* 回看 · 章节表端到端（真浏览器、真视频）
 *
 * 跑法：
 *   node test/chapters-e2e.mjs "视频绝对路径" [--fps 10]
 *
 * 默认用**真的**数据目录（~/.dsh/dsh-rewind），这样扫出来的章节表会留在那个视频的 meta 里；
 * 想用临时目录：先设 REWIND_TEST_HOME=1（会重新建 handle、重新索引）。
 *
 * 只是验「能不能用 + 准不准的粗检」，不是基准报告。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN = path.resolve(HERE, '..')

const args = process.argv.slice(2)
const video = args.find((x) => !x.startsWith('--'))
const flag = (name, def) => {
  const i = args.indexOf('--' + name)
  return i >= 0 && args[i + 1] ? Number(args[i + 1]) : def
}
const FPS = flag('fps', 10)

if (!video || !fs.existsSync(video)) {
  console.error('用法：node test/chapters-e2e.mjs "视频绝对路径" [--fps 10]')
  process.exit(2)
}

if (process.env.REWIND_TEST_HOME === '1') {
  const sandbox = path.join(os.tmpdir(), 'rewind-chapters-' + Date.now())
  fs.mkdirSync(sandbox, { recursive: true })
  process.env.REWIND_HOME = path.join(sandbox, '.dsh', 'dsh-rewind')
  console.log('临时数据目录：' + process.env.REWIND_HOME)
}

const t0 = Date.now()
const log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a)

const mod = await import(pathToFileURL(path.join(PLUGIN, 'index.js')).href)
const tools = []
mod.apply({ tools: { register: (t) => tools.push(t) } })
const open = tools.find((t) => t.name === 'rewind_open')
const probe = tools.find((t) => t.name === 'rewind_probe')
const chapters = tools.find((t) => t.name === 'rewind_chapters')
if (!chapters) throw new Error('没有注册 rewind_chapters')

/* ---- 1. open ---- */
let r = await open.execute({ source: video })
console.log(r.text)
if (!r.handle) throw new Error('open 没给 handle')
const handle = r.handle

const tOpen = Date.now()
while (true) {
  await new Promise((ok) => setTimeout(ok, 500))
  r = await open.execute({ handle })
  if (r.state === 'ready') break
  if (r.ok === false) throw new Error('索引失败：' + r.text)
  if (Date.now() - tOpen > 240000) throw new Error('索引超时')
}
log(`open → ready：${((Date.now() - tOpen) / 1000).toFixed(1)} 秒`)
console.log(r.text.split('\n').slice(0, 8).join('\n'))

/* ---- 2. 开章节表 ---- */
console.log('\n==== 章节表 ====')
r = await chapters.execute({ handle, fps: FPS, force: true, action: 'start' })
console.log(r.text)
if (!r.ok) throw new Error('章节表没开起来')

/* ---- 3. 等扫完 ---- */
const tScan = Date.now()
let lastPct = -1
while (true) {
  await new Promise((ok) => setTimeout(ok, 15000))
  r = await chapters.execute({ handle })
  if (!r.ok) throw new Error('扫描失败：' + r.text)
  const m = /（(\d+)%）/.exec(r.text)
  const pct = m ? Number(m[1]) : 100
  if (pct !== lastPct) {
    lastPct = pct
    log(r.text.split('\n').slice(0, 2).join(' / '))
  }
  if (!/正在扫/.test(r.text)) break
  if (Date.now() - tScan > 20 * 60 * 1000) throw new Error('章节表超时')
}
console.log(r.text)

/* ---- 4. 粗检：镜头表自洽吗 ---- */
const shots = []
const re = /^\s+(\d+)\s+(\d+):(\d+\.\d)\s+([\d.]+)s/gm
let mm
while ((mm = re.exec(r.text))) {
  shots.push({ index: +mm[1], start: +mm[2] * 60 + Number(mm[3]), dur: Number(mm[4]) })
}
console.log('\n==== 粗检 ====')
console.log('表里列出的镜头：' + (shots.length || '（0 个切点的情况）'))

/* 用 probe 的 mosaic 看第一个切点前后——证明表能和画面接上 */
if (shots.length > 1) {
  const second = shots[1]
  const p = await probe.execute({
    handle,
    mode: 'mosaic',
    from: Math.max(0, second.start - 0.6),
    to: second.start + 0.6,
    grid: '2x2',
  })
  console.log('切点处抽 4 格：' + p.text.split('\n')[0])
  console.log('图：' + p.png)
}

console.log(`\n总耗时 ${((Date.now() - t0) / 1000).toFixed(1)} 秒`)
await mod.dispose()
process.exit(0)
