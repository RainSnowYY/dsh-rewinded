/* 只看粗扫分数：top 10 在哪一秒，和真值对得上几个 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Decoder } from '../lib/browser.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
import { findBench } from './_bench.mjs'

const VIDEO = findBench()

const TRUTH = [
  { id: 'E1', t: 8.2, d: 0.5 },
  { id: 'E2', t: 21.7, d: 1.0 },
  { id: 'E3', t: 35.4, d: 1.2 },
  { id: 'E4', t: 47.9, d: 0.3 },
  { id: 'E5', t: 56.1, d: 1.9 },
]

const d = new Decoder()
const t0 = Date.now()
await d.open('dbg', VIDEO)
const r = await d.scan('dbg', { fps: 1, w: 320, h: 180, gw: 6, gh: 4 })
console.log(`扫 ${r.frames} 帧，${r.ms} ms，总 ${((Date.now() - t0) / 1000).toFixed(1)}s`)

const top = r.series.slice().sort((a, b) => b.maxCell - a.maxCell).slice(0, 12)
console.log('top12（t, maxCell, mean）：')
for (const x of top) console.log(`  ${x.t.toFixed(1)}s  ${x.maxCell.toFixed(1)}  ${x.mean.toFixed(2)}`)

const near = (t) => TRUTH.find((e) => t >= e.t - 0.6 && t <= e.t + e.d + 0.6)
console.log('真值命中（top12 内）：' + [...new Set(top.map((x) => near(x.t)?.id).filter(Boolean))].join(','))

console.log('56~60 秒逐帧：')
console.log(r.series.filter((x) => x.t >= 55 && x.t <= 59.5).map((x) => `${x.t.toFixed(0)}:${x.maxCell.toFixed(1)}`).join('  '))

await d.close()
process.exit(0)
