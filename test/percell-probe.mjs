/**
 * 诊断用：把一条视频按插件的分格算法解开，看"每一格自己"的波动。
 *
 * 目的：在改检测器之前，先量清楚——
 *   1. 现在的判定（全片取"变化最大的那一格"再归一化）为什么在整屏运动的片子上全静音；
 *   2. 每一格自己跟自己比，能不能在那些格子里看出"平时安静、某一秒突变"。
 *
 * 用法：
 *   node test/percell-probe.mjs "视频绝对路径" --fps 1 --from 0 --to 70
 *
 * 它只读视频、只打印，不写任何数据。
 */

import { spawn } from 'node:child_process'
import path from 'node:path'
import fs from 'node:fs'

const W = 320
const H = 180
const GW = 6
const GH = 4
const CH = W / GW
const CW = H / GH

/* ---- 参数 ---- */
const argv = process.argv.slice(2)
const file = argv.find((a) => !a.startsWith('--'))
if (!file) {
  console.error('用法：node test/percell-probe.mjs "视频绝对路径" [--fps 1] [--from 0] [--to 70]')
  process.exit(2)
}
const opt = (name, dflt) => {
  const i = argv.indexOf('--' + name)
  return i >= 0 && argv[i + 1] != null ? argv[i + 1] : dflt
}
const fps = Number(opt('fps', 1))
const from = Number(opt('from', 0))
const to = opt('to', null)
const FFMPEG = process.env.REWIND_FFMPEG || 'ffmpeg'

if (!fs.existsSync(path.resolve(file))) {
  console.error('找不到文件：' + file)
  process.exit(2)
}

/* ---- 和 scan.mjs 同款的鲁棒统计 ---- */
const median = (values) => {
  const a = values.filter((x) => Number.isFinite(x)).slice().sort((x, y) => x - y)
  if (!a.length) return 0
  const m = a.length >> 1
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2
}
const robustSigma = (values, { floor = 0.02, rel = 0.004 } = {}) => {
  const med = median(values)
  const mad = median(values.map((x) => Math.abs(x - med)))
  const max = values.reduce((m, x) => (Number.isFinite(x) ? Math.max(m, Math.abs(x)) : m), 0)
  return { med, sigma: Math.max(mad * 1.4826, rel * max, floor) }
}

/* ---- 解帧 ---- */
const cellOf = new Int32Array(W * H)
for (let y = 0; y < H; y++) {
  const cy = Math.min(GH - 1, Math.floor(y / CW))
  for (let x = 0; x < W; x++) {
    const cx = Math.min(GW - 1, Math.floor(x / CH))
    cellOf[y * W + x] = cy * GW + cx
  }
}
const cellCount = new Float64Array(GW * GH)
for (let i = 0; i < cellOf.length; i++) cellCount[cellOf[i]]++

const args = ['-v', 'error', '-ss', String(from)]
if (to != null) args.push('-t', String(Number(to) - from))
args.push('-i', path.resolve(file), '-vf', `fps=${fps},scale=${W}:${H}`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-')

const frameBytes = W * H * 3
const series = []
let prev = null
let chunk = Buffer.alloc(0)
let t = from

const p = spawn(FFMPEG, args, { stdio: ['ignore', 'pipe', 'inherit'] })
p.stdout.on('data', (buf) => {
  chunk = Buffer.concat([chunk, buf])
  while (chunk.length >= frameBytes) {
    const d = chunk.subarray(0, frameBytes)
    chunk = chunk.subarray(frameBytes)
    if (prev) {
      const acc = new Float64Array(GW * GH)
      for (let pi = 0, idx = 0; pi < cellOf.length; pi++, idx += 3) {
        const k = cellOf[pi]
        acc[k] += Math.abs(d[idx] - prev[idx]) + Math.abs(d[idx + 1] - prev[idx + 1]) + Math.abs(d[idx + 2] - prev[idx + 2])
      }
      const cells = []
      let maxCell = 0
      let sumCell = 0
      for (let k = 0; k < acc.length; k++) {
        const v = acc[k] / (cellCount[k] * 3)
        cells.push(+v.toFixed(3))
        if (v > maxCell) maxCell = v
        sumCell += v
      }
      series.push({ t: +t.toFixed(2), cells, maxCell: +maxCell.toFixed(3), mean: +(sumCell / acc.length).toFixed(3) })
      t += 1 / fps
    }
    prev = Buffer.from(d)
  }
})
p.on('close', () => report())

function report() {
  if (!series.length) {
    console.log('没解出帧。')
    return
  }
  const dur = series[series.length - 1].t
  console.log(`\n=== ${path.basename(file)} ===`)
  console.log(`解出 ${series.length} 帧 · ${dur.toFixed(1)} 秒 · ${fps}fps · ${W}×${H} 分 ${GW}×${GH} 格\n`)

  console.log('每一格自己的波动（0~255 平均差，越大越"一直在动"）：')
  console.log('  格  位置        中位    p95     最大     说明')
  const cellStats = []
  for (let k = 0; k < GW * GH; k++) {
    const v = series.map((s) => s.cells[k])
    const med = median(v)
    const p95 = v.slice().sort((a, b) => a - b)[Math.floor(v.length * 0.95)] || 0
    const max = Math.max(...v)
    const { sigma } = robustSigma(v)
    const row = Math.floor(k / GW)
    const col = k % GW
    cellStats.push({ k, med, p95, max, sigma, row, col })
    const where = `r${row + 1}c${col + 1}`.padEnd(5)
    console.log(
      `  ${String(k).padStart(2)}  ${where} ${med.toFixed(2).padStart(8)} ${p95.toFixed(2).padStart(7)} ${max.toFixed(2).padStart(7)}   ${med < 1 ? '平时很静' : med < 5 ? '偶有动静' : '一直在动'}`,
    )
  }

  /* 当前算法：全片 maxCell 归一化 */
  const globalZ = (() => {
    const v = series.map((s) => s.maxCell)
    const { med, sigma } = robustSigma(v)
    return v.map((x) => (x - med) / sigma)
  })()
  const nowPeaks = series.filter((s, i) => globalZ[i] >= 6 && s.maxCell >= 0.3).length
  const nowMed = median(series.map((s) => s.maxCell))
  console.log(`\n当前判定：maxCell 中位 ${nowMed.toFixed(2)} · 超门槛的帧 ${nowPeaks} 个`)

  /* 第三路：同一时刻，"最突出的那一格"比"同时刻所有格的中位"高多少。
     全屏运动时所有格一起动，这个比值低；某块 UI/弹窗/字幕单独出现时，比值高。 */
  const ratioSeries = series.map((s, i) => {
    if (i === 0) return 0
    const vals = s.cells.slice().sort((a, b) => a - b)
    const medCell = vals[Math.floor(vals.length / 2)]
    return +(s.maxCell / Math.max(0.05, medCell)).toFixed(2)
  })
  const rMed = median(ratioSeries.slice(1))
  const rSort = ratioSeries.slice(1).slice().sort((a, b) => a - b)
  const r95 = rSort[Math.floor(rSort.length * 0.95)] || 0
  const rMax = rSort[rSort.length - 1] || 0
  console.log(`\n空间突出度（最大格 ÷ 同时刻中位格）：中位 ${rMed.toFixed(2)} · p95 ${r95.toFixed(2)} · 最大 ${rMax.toFixed(2)}`)

  /* 更稳的一版：最大格 ÷ 第二大的格。全屏一起动时接近 1；某一块单独变时明显 >1。 */
  const top2Series = series.map((s) => {
    const vals = s.cells.slice().sort((a, b) => b - a)
    return +(vals[0] / Math.max(0.05, vals[1] || 0.05)).toFixed(2)
  })
  const tMed = median(top2Series.slice(1))
  const tSort = top2Series.slice(1).slice().sort((a, b) => a - b)
  const t95 = tSort[Math.floor(tSort.length * 0.95)] || 0
  const tMax = tSort[tSort.length - 1] || 0
  console.log(`领先度（最大格 ÷ 第二大格）：中位 ${tMed.toFixed(2)} · p95 ${t95.toFixed(2)} · 最大 ${tMax.toFixed(2)}`)

  const ratioZ = (() => {
    const { med, sigma } = robustSigma(ratioSeries.slice(1))
    return ratioSeries.map((x) => (x - med) / sigma)
  })()
  const isoPeaks = []
  for (let i = 1; i < series.length; i++) {
    if (series[i].t < 2) continue
    if (ratioZ[i] < 4) continue
    if (ratioSeries[i] < 2.2) continue
    if (series[i].maxCell < 1.5) continue
    const prevR = ratioSeries[i - 1]
    const nextR = i < series.length - 1 ? ratioSeries[i + 1] : -1
    if (ratioSeries[i] < Math.max(prevR, nextR)) continue
    let bestK = 0
    for (let k = 1; k < GW * GH; k++) if (series[i].cells[k] > series[i].cells[bestK]) bestK = k
    isoPeaks.push({ t: series[i].t, k: bestK, ratio: ratioSeries[i], v: series[i].cells[bestK], z: +ratioZ[i].toFixed(2) })
  }
  isoPeaks.sort((a, b) => b.ratio - a.ratio)
  const isoKept = []
  for (const c of isoPeaks) {
    if (isoKept.length >= 40) break
    if (isoKept.some((x) => Math.abs(x.t - c.t) < 1.5)) continue
    isoKept.push(c)
  }
  isoKept.sort((a, b) => a.t - b.t)
  console.log(`\n空间突出候选（比值 z≥4 且比值≥2.2）：${isoKept.length} 个`)
  for (const c of isoKept.slice(0, 30)) {
    console.log(
      `  ${c.t.toFixed(1).padStart(6)}s  r${Math.floor(c.k / GW) + 1}c${(c.k % GW) + 1}  比值=${String(c.ratio).padStart(5)}  差=${String(c.v).padStart(6)}  z=${c.z}`,
    )
  }
  if (isoKept.length > 30) console.log(`  ……还有 ${isoKept.length - 30} 个`)

  /* 用"领先度"挑候选：要求比值 ≥1.8、比值 z≥3、并且绝对差至少到这片子常态的 1/4 */
  const top2Z = (() => {
    const { med, sigma } = robustSigma(top2Series.slice(1))
    return top2Series.map((x) => (x - med) / sigma)
  })()
  const floorAbs = Math.max(1.0, nowMed * 0.25)
  const leadPeaks = []
  for (let i = 1; i < series.length; i++) {
    if (series[i].t < 2) continue
    if (top2Series[i] < 1.8 || top2Z[i] < 3) continue
    if (series[i].maxCell < floorAbs) continue
    const prevL = top2Series[i - 1]
    const nextL = i < series.length - 1 ? top2Series[i + 1] : -1
    if (top2Series[i] < Math.max(prevL, nextL)) continue
    let bestK = 0
    for (let k = 1; k < GW * GH; k++) if (series[i].cells[k] > series[i].cells[bestK]) bestK = k
    leadPeaks.push({ t: series[i].t, k: bestK, lead: top2Series[i], v: series[i].cells[bestK], z: +top2Z[i].toFixed(2) })
  }
  leadPeaks.sort((a, b) => b.z - a.z)
  const leadKept = []
  for (const c of leadPeaks) {
    if (leadKept.length >= 40) break
    if (leadKept.some((x) => Math.abs(x.t - c.t) < 1.5)) continue
    leadKept.push(c)
  }
  leadKept.sort((a, b) => a.t - b.t)
  console.log(`\n领先度候选（领先≥1.8 · z≥3 · 绝对差≥${floorAbs.toFixed(1)}）：${leadKept.length} 个`)
  for (const c of leadKept.slice(0, 30)) {
    console.log(
      `  ${c.t.toFixed(1).padStart(6)}s  r${Math.floor(c.k / GW) + 1}c${(c.k % GW) + 1}  领先=${String(c.lead).padStart(5)}  差=${String(c.v).padStart(7)}  z=${c.z}`,
    )
  }
  if (leadKept.length > 30) console.log(`  ……还有 ${leadKept.length - 30} 个`)

  /* 第四路：整幅平均（mean）自己跟自己比 —— 大招/闪光/整屏切换那种 */
  const meanZ = (() => {
    const v = series.map((s) => s.mean)
    const { med, sigma } = robustSigma(v)
    return v.map((x) => (x - med) / sigma)
  })()
  const meanPeaks = series
    .map((s, i) => ({ t: s.t, mean: s.mean, z: +meanZ[i].toFixed(2) }))
    .filter((s, i) => i > 0 && s.t >= 2 && s.z >= 6 && s.mean >= 5)
  console.log(`\n整幅平均候选（z≥6 且 mean≥5）：${meanPeaks.length} 个`)
  for (const c of meanPeaks.slice(0, 10)) console.log(`  ${c.t.toFixed(1).padStart(6)}s  mean=${c.mean}  z=${c.z}`)

  /* 候选：每一格自己跟自己比 */
  const zByCell = cellStats.map((st) => {
    const v = series.map((s) => s.cells[st.k])
    const { sigma } = robustSigma(v)
    return { k: st.k, sigma, z: v.map((x) => (x - st.med) / sigma) }
  })
  const cand = []
  for (let i = 0; i < series.length; i++) {
    if (series[i].t < 2) continue // 和插件一样丢开头 2 秒
    let best = null
    for (const cz of zByCell) {
      const z = cz.z[i]
      if (z >= 6 && series[i].cells[cz.k] >= 0.3 && (!best || z > best.z)) best = { k: cz.k, z: +z.toFixed(2), v: series[i].cells[cz.k] }
    }
    if (!best) continue
    const vals = series[i].cells.slice().sort((a, b) => a - b)
    const medCell = vals[Math.floor(vals.length / 2)]
    const ratio = medCell > 0.05 ? best.v / medCell : Infinity
    const prevV = i > 0 ? series[i - 1].cells[best.k] : -1
    const nextV = i < series.length - 1 ? series[i + 1].cells[best.k] : -1
    if (series[i].cells[best.k] < Math.max(prevV, nextV)) continue // 只留局部最大
    cand.push({ t: series[i].t, k: best.k, z: best.z, v: +best.v.toFixed(2), ratio: +ratio.toFixed(1) })
  }
  /* 间隔 1.5 秒内只留最强的 */
  cand.sort((a, b) => b.z - a.z)
  const kept = []
  for (const c of cand) {
    if (kept.length >= 40) break
    if (kept.some((x) => Math.abs(x.t - c.t) < 1.5)) continue
    kept.push(c)
  }
  kept.sort((a, b) => a.t - b.t)

  console.log(`\n候选判定（每一格自己跟自己比，z≥6）：${kept.length} 个`)
  for (const c of kept.slice(0, 30)) {
    const row = Math.floor(c.k / GW) + 1
    const col = (c.k % GW) + 1
    console.log(`  ${c.t.toFixed(1).padStart(6)}s  r${row}c${col}  z=${String(c.z).padStart(6)}  差=${String(c.v).padStart(5)}  占同时刻中位 ${c.ratio === Infinity ? '∞' : c.ratio + '×'}`)
  }
  if (kept.length > 30) console.log(`  ……还有 ${kept.length - 30} 个`)
  console.log('')
}
