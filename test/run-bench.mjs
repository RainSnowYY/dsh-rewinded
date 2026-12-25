/* 回看 · 真加载 + 真跑一遍（在 bench-1080p.mp4 上）
 *
 * 跑法：
 *   node test/run-bench.mjs
 * 数据集是本机自造的 60 秒 1080p h264，里面埋了 5 个事件；
 * 这一步只验「能不能用」，不验「检得全不全」（那是另一份核验报告的事）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { findBench } from './_bench.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN = path.resolve(HERE, '..')
const VIDEO = findBench()

/* 数据目录先指到临时的，别动他真用着的（只改 REWIND_HOME，不动 USERPROFILE —— 动了 Edge 会起不来） */
const REAL_HOME = os.homedir()
const SANDBOX = path.join(os.tmpdir(), 'rewind-test-home-' + Date.now())
fs.mkdirSync(SANDBOX, { recursive: true })
process.env.REWIND_HOME = path.join(SANDBOX, '.dsh', 'dsh-rewind')

const t0 = Date.now()
const log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a)

const mod = await import(pathToFileURL(path.join(PLUGIN, 'index.js')).href)

console.log('模块导出：' + ['name', 'inject', 'apply'].map((k) => `${k}=${mod[k] ? '有' : '缺'}`).join(' '))
console.log('插件名 ' + mod.name + ' / inject ' + JSON.stringify(mod.inject))

const registered = []
mod.apply({ tools: { register: (t) => registered.push(t) } })
console.log('注册到 ' + registered.length + ' 个工具：' + registered.map((t) => t.name).join(', '))
for (const t of registered) {
  const p = t.parameters
  const okSchema = p && p.type === 'object' && p.properties && Array.isArray(p.required)
  const okOut = t.output && typeof t.output.render === 'function' && typeof t.execute === 'function'
  console.log(`  ${t.name}：parameters ${okSchema ? '合规' : '不合规'} / output.render ${okOut ? '在' : '缺'} / 描述 ${t.description.length} 字`)
}

const open = registered.find((t) => t.name === 'rewind_open')
const probe = registered.find((t) => t.name === 'rewind_probe')
const note = registered.find((t) => t.name === 'rewind_note')
const forget = registered.find((t) => t.name === 'rewind_forget')

const call = async (tool, args) => tool.execute(args)

/* ---------------- 1. 打不开的东西 ---------------- */
console.log('\n==== 1. 错误路径 ====')
console.log('不存在：' + (await call(open, { source: 'C:/nope/none.mp4' })).text.split('\n')[0])
fs.writeFileSync(path.join(SANDBOX, 'fake.mkv'), 'x')
console.log('mkv：' + (await call(open, { source: path.join(SANDBOX, 'fake.mkv') })).text)
console.log('无 handle：' + (await call(probe, { handle: 'deadbeef' })).text)

/* ---------------- 2. open ---------------- */
console.log('\n==== 2. rewind_open ====')
const tOpen = Date.now()
const o1 = await call(open, { source: VIDEO })
console.log(o1.text)
if (!o1.handle) throw new Error('没拿到 handle')
const handle = o1.handle

let ready = null
const deadline = Date.now() + 180000
while (Date.now() < deadline) {
  await new Promise((r) => setTimeout(r, 500))
  const r = await call(open, { handle })
  if (r.state === 'ready') {
    ready = r
    break
  }
  if (r.ok === false) {
    console.log(r.text)
    throw new Error('索引失败')
  }
}
if (!ready) throw new Error('索引超时')
console.log('open → ready 用时 ' + ((Date.now() - tOpen) / 1000).toFixed(1) + ' 秒')
console.log(ready.text)

/* ---------------- 3. crop 端到端 ---------------- */
console.log('\n==== 3. crop（要读出 E-4031 的那一步）====')
const tCrop = Date.now()
const crop = await call(probe, {
  handle,
  mode: 'crop',
  from: 8.05,
  region: { x: 1150 / 1920, y: 280 / 1080, w: 660 / 1920, h: 170 / 1080 },
})
console.log('crop 用时 ' + ((Date.now() - tCrop) / 1000).toFixed(2) + ' 秒')
console.log(crop.text)
console.log('PNG 存在：' + fs.existsSync(crop.png) + ' / ' + fs.statSync(crop.png).size + ' 字节')

/* 留一份图给外面看（数据目录最后会被 forget 掉） */
const OUT = path.join(os.tmpdir(), 'rewind-test-out')
fs.mkdirSync(OUT, { recursive: true })
fs.copyFileSync(crop.png, path.join(OUT, 'crop.png'))

/* ---------------- 4. mosaic ---------------- */
console.log('\n==== 4. mosaic ====')
const mos = await call(probe, { handle, mode: 'mosaic', from: 6, to: 12, grid: '3x3' })
console.log(mos.text)
console.log('PNG 存在：' + fs.existsSync(mos.png) + ' / ' + fs.statSync(mos.png).size + ' 字节')
fs.copyFileSync(mos.png, path.join(OUT, 'mosaic.png'))

/* ---------------- 5. frame ---------------- */
console.log('\n==== 5. frame ====')
const fr = await call(probe, { handle, mode: 'frame', from: 35.4 })
console.log(fr.text.split('\n').slice(0, 4).join('\n'))

/* ---------------- 6. diff ---------------- */
console.log('\n==== 6. diff（带 refine）====')
const df = await call(probe, { handle, mode: 'diff', from: 7, to: 9, refine: true })
console.log(df.text.split('\n').slice(0, 4).join('\n'))

/* ---------------- 6.5 浏览器被关掉之后还能自己爬起来 ---------------- */
console.log('\n==== 6.5 关掉浏览器再 probe（自动重开）====')
await mod.dispose()
const fr2 = await call(probe, { handle, mode: 'frame', from: 21.7 })
console.log(fr2.ok ? '重开后还能取帧：' + fr2.png.split('\\').pop() : '失败：' + fr2.text)

/* ---------------- 7. note ---------------- */
console.log('\n==== 7. note ====')
console.log(
  (
    await call(note, {
      handle,
      at: 8.05,
      obs: '红色 toast：导出失败 / 权限不足：当前账号没有导出权限代码 E-4031',
      conf: 0.95,
      question: '为什么导出被拒',
      verdict: '账号缺导出权限',
    })
  ).text,
)
console.log((await call(note, { handle, action: 'list' })).text)

/* ---------------- 8. 重启后还能认回来 ---------------- */
console.log('\n==== 8. 重启（换一个模块实例）还能认回来 ====')
const mod2 = await import(pathToFileURL(path.join(PLUGIN, 'index.js')).href + '?again=' + Date.now())
const open2 = (() => {
  const arr = []
  mod2.apply({ tools: { register: (t) => arr.push(t) } })
  return arr.find((t) => t.name === 'rewind_open')
})()
const back = await call(open2, { handle })
console.log(back.state + ' / ' + back.text.split('\n')[0])

/* ---------------- 9. forget ---------------- */
console.log('\n==== 9. forget ====')
console.log((await call(forget, { handle })).text)
console.log((await call(forget, { handle, confirm: true })).text)
console.log('目录还在吗：' + fs.existsSync(path.join(SANDBOX, '.dsh', 'dsh-rewind', handle)))

console.log('\n总耗时 ' + ((Date.now() - t0) / 1000).toFixed(1) + ' 秒')
console.log('测试数据目录：' + SANDBOX)
console.log('留样图：' + path.join(os.tmpdir(), 'rewind-test-out'))

await mod.dispose()
await mod2.dispose()
process.exit(0)
