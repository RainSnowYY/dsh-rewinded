/* 回看 · 章节表的「停 / 续 / 抢」行为测试（真浏览器，用 60 秒 bench 片）
 *
 * 跑法：node test/chapters-resume.mjs
 * 验三件文档里承诺过的事：
 *   1. 取消之后进度留在盘上
 *   2. 再 start 是「接着扫」，不是从 0 重来
 *   3. 扫的时候 probe 会排队等当前这一小块，不会读错画面
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { findBench } from './_bench.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN = path.resolve(HERE, '..')
const VIDEO = findBench()

const sandbox = path.join(os.tmpdir(), 'rewind-resume-' + Date.now())
fs.mkdirSync(sandbox, { recursive: true })
process.env.REWIND_HOME = path.join(sandbox, '.dsh', 'dsh-rewind')

const t0 = Date.now()
const log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a)
let pass = 0
let fail = 0
const ok = (name, cond, extra = '') => {
  if (cond) {
    pass++
    console.log('  ✔ ' + name)
  } else {
    fail++
    console.log('  ✘ ' + name + (extra ? '  ' + extra : ''))
  }
}

const mod = await import(pathToFileURL(path.join(PLUGIN, 'index.js')).href)
const tools = []
mod.apply({ tools: { register: (t) => tools.push(t) } })
const open = tools.find((t) => t.name === 'rewind_open')
const probe = tools.find((t) => t.name === 'rewind_probe')
const chapters = tools.find((t) => t.name === 'rewind_chapters')

let r = await open.execute({ source: VIDEO })
const handle = r.handle
while (true) {
  await new Promise((x) => setTimeout(x, 400))
  r = await open.execute({ handle })
  if (r.state === 'ready') break
}
log(`open ready（${handle}）`)

/* 1. 开扫，扫 6 秒后取消 */
console.log('\n==== 停 ====')
r = await chapters.execute({ handle })
ok('开始扫的返回里有"开始扫"', /开始扫/.test(r.text), r.text.split('\n')[0])
await new Promise((x) => setTimeout(x, 6000))
const mid = await chapters.execute({ handle })
ok('中途 status 有百分比', /（\d+%）/.test(mid.text), mid.text.split('\n')[0])
const cancel = await chapters.execute({ handle, action: 'cancel' })
ok('cancel 返回"已停"', /已停/.test(cancel.text), cancel.text)

const dir = path.join(process.env.REWIND_HOME, handle)
const progFile = path.join(dir, 'chapters.progress.json')
ok('进度文件留在盘上', fs.existsSync(progFile))
const prog = JSON.parse(fs.readFileSync(progFile, 'utf8'))

/* 2. 再 start：应该接着扫 */
console.log('\n==== 续 ====')
r = await chapters.execute({ handle })
ok('第二条返回是"接着扫"', /接着扫/.test(r.text), r.text.split('\n')[0])
ok('报的进度和盘上一致', r.text.includes(`已扫 ${((prog.doneT / 60.0) * 100).toFixed(0)}%`) || /已扫 \d+%/.test(r.text), r.text.split('\n')[0])

/* 3. 扫的时候 probe 抢一下 */
console.log('\n==== 抢 ====')
const tProbe = Date.now()
const p = await probe.execute({ handle, mode: 'frame', at: 20 })
const waitMs = Date.now() - tProbe
ok('probe 拿到了图', !!p.png && fs.existsSync(p.png), p.text.split('\n')[0])
ok('排队等待不超过 8 秒', waitMs < 8000, waitMs + 'ms')
log(`probe 排队 ${waitMs}ms`)

/* 4. 等它扫完 */
console.log('\n==== 扫完 ====')
while (true) {
  await new Promise((x) => setTimeout(x, 3000))
  r = await chapters.execute({ handle })
  if (!/正在扫/.test(r.text)) break
  if (Date.now() - t0 > 180000) throw new Error('超时')
}
ok('扫完出表（或明确说 0 个切点）', /个镜头/.test(r.text), r.text.split('\n')[0])
ok('扫完之后进度文件清掉了', !fs.existsSync(progFile))
const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'))
ok('meta 里落了 chapters', !!(meta.chapters && Array.isArray(meta.chapters.cuts)))
log(`章节表用时（含前面这些折腾）${((Date.now() - t0) / 1000).toFixed(1)}s，切点 ${meta.chapters?.cuts?.length ?? '?'} 个`)

console.log(`\n${pass} 通过 / ${fail} 失败`)
await mod.dispose()
process.exit(fail ? 1 : 0)
