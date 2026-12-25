/* 回看 · 缓存版本测试（0.3.1 评审 P2-1；不依赖具体版本号，升级也能跑）
 *
 * 跑法：node test/cache-version.mjs
 *
 * 验的是"升级后旧索引不会冒充新结果"：
 *   1. 新扫出来的 meta 里记了 version
 *   2. 把盘上 meta 的 version 改成旧版 → 换一个模块实例 open，会重扫并明说
 *   3. 重扫后 version 回到当前版本，候选带 region
 *   4. 再换一个实例 open → 直接 ready（不会每次都重扫）
 *
 * 用 quick 模式扫，单次约 3 秒。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN = path.resolve(HERE, '..')
const INDEX = path.join(PLUGIN, 'index.js')

const sandbox = path.join(os.tmpdir(), 'rewind-cachever-' + Date.now())
fs.mkdirSync(sandbox, { recursive: true })
process.env.REWIND_HOME = path.join(sandbox, '.dsh', 'dsh-rewind')

const { findBench } = await import('./_bench.mjs')
const VIDEO = findBench()

let pass = 0
let fail = 0
const ok = (cond, msg) => {
  console.log((cond ? '  [通过] ' : '  [失败] ') + msg)
  cond ? pass++ : fail++
}

async function load(instance) {
  const mod = await import(pathToFileURL(INDEX).href + '?i=' + instance)
  const tools = []
  mod.apply({ tools: { register: (t) => tools.push(t) } })
  return tools.find((t) => t.name === 'rewind_open')
}

async function waitReady(open, handle, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 500))
    const r = await open.execute({ handle, quick: true })
    if (r.state === 'ready') return r
    if (r.ok === false) throw new Error(r.text)
  }
  throw new Error('等待 ready 超时')
}

const metaPath = (short) => path.join(process.env.REWIND_HOME, short, 'meta.json')

/* ---- 1. 第一次扫 ---- */
const open1 = await load(1)
let r = await open1.execute({ source: VIDEO, quick: true })
if (!r.handle) throw new Error('没拿到 handle: ' + r.text)
const handle = r.handle
const ready1 = await waitReady(open1, handle)
const m1 = JSON.parse(fs.readFileSync(metaPath(handle), 'utf8'))
const ver = String(m1.version || '')
ok(/^0\.\d+\.\d+/.test(ver), '新索引的 meta 里记了 version=' + ver)

/* ---- 2. 把盘上版本改成旧版，换模块实例打开 ---- */
m1.version = '0.2.2'
fs.writeFileSync(metaPath(handle), JSON.stringify(m1))

const open2 = await load(2)
const r2 = await open2.execute({ handle, quick: true })
ok(r2.state === 'indexing', '旧版本索引：新实例 open 会重扫（state=' + r2.state + '）')
ok(/重扫/.test(String(r2.text)), '旧版本索引：返回里明说要重扫')

/* ---- 3. 重扫完成后是新结果 ---- */
const ready2 = await waitReady(open2, handle)
const m2 = JSON.parse(fs.readFileSync(metaPath(handle), 'utf8'))
ok(m2.version === ver, '重扫后版本回到 ' + ver)
ok((m2.events || []).length >= 3, '重扫后还有候选（' + (m2.events || []).length + ' 个）')
ok((m2.events || []).some((e) => e.region), '重扫后候选带 region')

/* ---- 4. 再换实例：不再重扫 ---- */
const open3 = await load(3)
const r3 = await open3.execute({ handle, quick: true })
ok(r3.state === 'ready', '版本一致：直接 ready（state=' + r3.state + '）')
ok(!/开始扫/.test(String(r3.text)), '版本一致：不会又扫一遍')

console.log(`\n${pass} 通过 / ${fail} 失败`)
process.exit(fail ? 1 : 0)
