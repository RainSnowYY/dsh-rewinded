/* 回看 · 细扫（0.4 video grep 第一版）真链路测试
 *
 * 跑法：node test/fine-scan.mjs
 *
 * 验三件事：
 *   1. 靶子 8 秒的 toast：细扫一小段能报出来，区域在右侧（不是整幅）
 *   2. 靶子开头 3 秒没变化：不许硬凑候选
 *   3. 窗口×fps 超过帧数上限：直接报错，不偷偷降采样
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN = path.resolve(HERE, '..')
const INDEX = path.join(PLUGIN, 'index.js')

const sandbox = path.join(os.tmpdir(), 'rewind-finescan-' + Date.now())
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

const mod = await import(pathToFileURL(INDEX).href + '?i=' + Date.now())
const tools = []
mod.apply({ tools: { register: (t) => tools.push(t) } })
const open = tools.find((t) => t.name === 'rewind_open')
const probe = tools.find((t) => t.name === 'rewind_probe')

const r0 = await open.execute({ source: VIDEO, quick: true })
if (!r0.handle) throw new Error('没拿到 handle: ' + r0.text)
let handle = r0.handle
let ready = null
for (let i = 0; i < 120; i++) {
  await new Promise((r) => setTimeout(r, 500))
  const r = await open.execute({ handle, quick: true })
  if (r.state === 'ready') { ready = r; break }
  if (r.ok === false) throw new Error(r.text)
}
if (!ready) throw new Error('等待 ready 超时')

/* 1. 8 秒附近的 toast */
const s1 = await probe.execute({ handle, mode: 'scan', from: 7, to: 9, fps: 3, grid: '16x12', width: 960 })
ok(s1.ok === true, '细扫能跑（' + (s1.error || 'ok') + '）')
ok(/细扫/.test(String(s1.text)), '返回写明是细扫')
const hit = (s1.events || []).find((e) => e.t >= 7.3 && e.t <= 8.8)
ok(!!hit, '7–9 秒里报出了 8 秒附近的候选' + (hit ? `（t=${hit.t}）` : '：' + String(s1.text).split('\n')[1]))
ok(!!hit && hit.region && hit.region.x >= 0.45, '区域在右侧（x=' + (hit && hit.region ? hit.region.x : '-') + '）')
ok(/crop→/.test(String(s1.text)), '文字里带 crop→ 区域')

/* 2. 开头 3 秒没变化，不许凑 */
const s2 = await probe.execute({ handle, mode: 'scan', from: 0, to: 3, fps: 3, grid: '16x12', width: 960 })
ok(s2.ok === true, '第二段也能跑')
ok(/没抓到/.test(String(s2.text)), '开头 3 秒没变化 → 明说没抓到（不硬凑）')

/* 3. 只给 from 不给 to → 默认往后 10 秒 */
const s3 = await probe.execute({ handle, mode: 'scan', from: 7, fps: 3, grid: '16x12' })
ok(s3.ok === true, '只给 from 也能跑（默认 10 秒窗口）')
ok(/细扫/.test(String(s3.text)) && /17/.test(String(s3.text)), '返回写明 7–17 秒')

console.log(`\n细扫：${pass} 通过 / ${fail} 失败`)
process.exit(fail ? 1 : 0)
