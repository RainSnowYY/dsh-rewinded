/* 临时诊断/调参：扫一段真视频，把 series 存下来，再看不同的切点门槛各认多少个
 * 跑法：node test/tune-cuts.mjs "视频" 60 300
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Decoder } from '../lib/browser.mjs'
import * as C from '../lib/chapters.mjs'

const [video, fromArg, toArg] = process.argv.slice(2)
const from = Number(fromArg || 0)
const to = Number(toArg || from + 120)

const d = new Decoder()
const t0 = Date.now()
await d.open('diag', video)
const r = await d.scan('diag', { fps: 10, w: 320, h: 180, gw: 6, gh: 4, from, to })
await d.close()
const series = r.series
const cacheFile = path.join(os.tmpdir(), `rewind-series-${from}-${to}.json`)
fs.writeFileSync(cacheFile, JSON.stringify(series))
console.log(`扫了 ${series.length} 帧 / ${r.frames}，用时 ${((Date.now() - t0) / 1000).toFixed(1)}s，series 存在 ${cacheFile}`)

const v = series.map((s) => s.mean)
const sorted = v.slice().sort((a, b) => a - b)
const q = (p) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]
console.log(`mean：p50=${q(0.5).toFixed(1)} p90=${q(0.9).toFixed(1)} p99=${q(0.99).toFixed(1)} max=${sorted[sorted.length - 1].toFixed(1)}`)
console.log(`每 ${(to - from).toFixed(0)} 秒里 mean≥40 的局部峰：${v.filter((x) => x >= 40).length}`)

/* 关键：切点的"尖峰比" = 本帧 / 前后两帧均值。真切点 >>1，快速运动 ≈1 */
const spikes = []
for (let i = 2; i < v.length - 2; i++) {
  if (v[i] < v[i - 1] || v[i] < v[i + 1]) continue
  const nb = (v[i - 1] + v[i + 1]) / 2
  const drop = v[i - 1] / v[i] <= 0.6 && v[i + 1] / v[i] <= 0.6
  if (v[i] >= 20) spikes.push({ t: series[i].t, mean: v[i], spike: v[i] / Math.max(0.5, nb), drop })
}
spikes.sort((a, b) => b.mean - a.mean)
console.log(`局部峰（mean≥20）：${spikes.length} 个；其中前后都掉回来(≤0.6)：${spikes.filter((s) => s.drop).length} 个`)
for (const s of spikes.filter((x) => x.drop).slice(0, 40)) {
  console.log(`  ✔ t=${s.t.toFixed(1)} mean=${s.mean.toFixed(1)} spike=${s.spike.toFixed(1)}`)
}

/* 门槛矩阵：看不同参数各认多少个 */
console.log('\n门槛矩阵（个数）：')
for (const cutRatio of [1.5, 1.8, 2.0, 2.5, 3.0]) {
  const row = []
  for (const cutZ of [3, 4, 6, 8]) {
    const cuts = C.detectCuts(series, { cutRatio, cutZ, cutFloor: 22 })
    row.push(`z${cutZ}:${String(cuts.length).padStart(3, ' ')}`)
  }
  console.log(`  ratio=${cutRatio.toFixed(1)}  ${row.join('  ')}`)
}
