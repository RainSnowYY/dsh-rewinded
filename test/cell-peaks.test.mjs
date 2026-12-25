/* 三路判定（0.3.0）的纯数学单测：不碰浏览器、不碰磁盘。
 *
 * 跑法：node test/cell-peaks.test.mjs
 *
 * 这里只验三件事：
 *   1. "某一格比自己平时"能不能在静态片里挑出来，且不多报；
 *   2. "某一块比周围突出"能不能在整屏都在动的片子里挑出来；
 *   3. 去重、区域合成、合并时别把区域弄丢。
 */
import assert from 'node:assert/strict'
import {
  pickCellPeaks,
  pickFinePeaks,
  fineFrameBudget,
  dedupePeaks,
  regionOf,
  hottestCell,
  mergeClose,
  buildEvents,
} from '../lib/scan.mjs'

let pass = 0
let fail = 0
function t(name, fn) {
  try {
    fn()
    pass++
    console.log('  ✔ ' + name)
  } catch (e) {
    fail++
    console.log('  ✘ ' + name + '\n      ' + String(e.message || e).split('\n')[0])
  }
}

const GW = 6
const GH = 4
const N = GW * GH

/** 造一串带分格数据的帧差。base(k) 是每一格的常态差。 */
function makeSeries(frames, { base = () => 0.02, at = {} } = {}) {
  const out = []
  for (let i = 0; i < frames; i++) {
    const t = i
    const cells = []
    for (let k = 0; k < N; k++) cells.push(base(k))
    for (const [time, patch] of Object.entries(at)) {
      if (Number(time) !== t) continue
      for (const [k, v] of Object.entries(patch)) cells[Number(k)] = v
    }
    const maxCell = Math.max(...cells)
    const mean = cells.reduce((a, b) => a + b, 0) / N
    out.push({ t, cells, maxCell: +maxCell.toFixed(3), mean: +mean.toFixed(3) })
  }
  return out
}

console.log('三路判定 · 纯数学')

t('静态片：某一格跳一下 → 抓到它，并给出能直接 crop 的区域', () => {
  const s = makeSeries(60, { at: { 30: { 13: 9 } } })
  const peaks = pickCellPeaks(s, { gridW: GW, gridH: GH })
  assert.equal(peaks.length, 1)
  assert.equal(peaks[0].t, 30)
  assert.equal(peaks[0].kind, 'cell')
  assert.equal(peaks[0].cell, 13)
  /* 13 → 第 3 行第 2 列：x=(1-0.5)/6，y=(2-0.5)/4，w=2/6，h=2/4 */
  assert.equal(peaks[0].region.x, 0.083)
  assert.equal(peaks[0].region.y, 0.375)
  assert.equal(peaks[0].region.w, 0.333)
  assert.equal(peaks[0].region.h, 0.5)
})

t('静态片：一直不动 → 0 个候选（不制造假事件）', () => {
  const s = makeSeries(120)
  assert.deepEqual(pickCellPeaks(s, { gridW: GW, gridH: GH }), [])
})

t('整屏都在动：某一块突然突出 → 也能抓到（老一路这里会全静音）', () => {
  const s = makeSeries(60, {
    base: (k) => 12 + (k % 4) * 2,
    at: { 25: Object.fromEntries([7].map((k) => [k, 120])) },
  })
  const peaks = pickCellPeaks(s, { gridW: GW, gridH: GH })
  assert.ok(peaks.length >= 1, '应该有候选')
  const hit = peaks.find((p) => p.t === 25)
  assert.ok(hit, '25 秒要有候选：' + JSON.stringify(peaks))
  assert.ok(hit.region && hit.region.w > 0 && hit.region.h > 0)
})

t('没有分格数据 → 直接返回空（老数据也能跑）', () => {
  const s = [{ t: 1, mean: 1, maxCell: 2 }]
  assert.deepEqual(pickCellPeaks(s, { gridW: GW, gridH: GH }), [])
  assert.deepEqual(pickCellPeaks([], {}), [])
})

t('去重：同一时刻优先保留"整体变化"，而且不超过上限', () => {
  const a = dedupePeaks([
    { t: 10, kind: 'cell', z: 50 },
    { t: 10.4, kind: 'change', z: 7 },
    { t: 20, kind: 'lead', z: 9 },
  ])
  assert.equal(a.length, 2)
  assert.equal(a[0].kind, 'change')
  assert.equal(a[1].kind, 'lead')

  const many = Array.from({ length: 60 }, (_, i) => ({ t: i * 3, kind: 'cell', z: i }))
  assert.equal(dedupePeaks(many).length, 40)
})

t('区域合成：单格四周留半格；相邻热格并成一块', () => {
  /* 取靠中间的一格（第 2 行第 2 列），四周都留得下半格 */
  const one = new Array(N).fill(0)
  one[7] = 10
  const r1 = regionOf(one, GW, GH, 10)
  assert.deepEqual(r1, { x: 0.083, y: 0.125, w: 0.333, h: 0.5 })

  const two = new Array(N).fill(0)
  two[7] = 10
  two[8] = 10
  const r2 = regionOf(two, GW, GH, 10)
  assert.equal(r2.x, 0.083)
  assert.equal(r2.w, 0.5)
})

t('区域合成：分散在两头的热格不合成整幅，只框最热那一片', () => {
  const far = new Array(N).fill(0)
  far[1] = 10 /* 上排中间 */
  far[22] = 9 /* 下排最右，跟它不挨着 */
  const r = regionOf(far, GW, GH, 10)
  assert.deepEqual(r, { x: 0.083, y: 0, w: 0.333, h: 0.375 })
})

t('区域锚点：按"z 最大的格"框，不被"值最大但平时就很大"的格带偏', () => {
  const cells = new Array(N).fill(0)
  cells[5] = 30 /* 值最大，但在另一头（第 1 行第 6 列） */
  cells[12] = 10 /* z 最大，真正该框的（第 3 行第 1 列） */
  const r = regionOf(cells, GW, GH, 30, 12)
  assert.deepEqual(r, { x: 0, y: 0.375, w: 0.25, h: 0.5 })
})

t('局部变化的 region 跟着事件报的那一格（评审 P2-2）', () => {
  const frames = []
  for (let i = 0; i < 20; i++) {
    const cells = new Array(N).fill(0)
    /* 格 5 平时就抖得厉害（0/40 交替）→ z 低，但值最大 */
    cells[5] = i % 2 ? 40 : 0
    /* 格 12 平时全 0，第 10 帧跳一下 → z 爆 */
    cells[12] = i === 10 ? 10 : 0
    frames.push({ t: i, mean: 20, maxCell: Math.max(...cells), cells })
  }
  const peaks = pickCellPeaks(frames, { gridW: GW, gridH: GH })
  const hit = peaks.find((p) => p.t === 10)
  assert.ok(hit, '第 10 帧应有候选：' + JSON.stringify(peaks))
  assert.equal(hit.cell, 12)
  assert.deepEqual(hit.region, { x: 0, y: 0.375, w: 0.25, h: 0.5 })
})

t('最大格定位：返回下标，不是值', () => {
  const cells = new Array(N).fill(0)
  cells[22] = 33
  assert.equal(hottestCell(cells), 22)
})

t('合并事件时：后一个带区域就接过来，别丢', () => {
  const r = mergeClose([
    { id: 'E1', t: 37, z: 10 },
    { id: 'E2', t: 38, z: 12, region: { x: 0.5, y: 0.75, w: 0.33, h: 0.25 }, cell: 22 },
  ])
  assert.equal(r.length, 1)
  assert.equal(r[0].region.x, 0.5)
  assert.equal(r[0].cell, 22)
})

t('buildEvents：区域和格号跟着事件走', () => {
  const ev = buildEvents([{ t: 3, kind: 'cell', score: 2, z: 6, cell: 4, region: { x: 0, y: 0, w: 0.33, h: 0.25 } }], 10)
  assert.equal(ev[0].id, 'E1')
  assert.equal(ev[0].region.w, 0.33)
  assert.equal(ev[0].cell, 4)
})

t('细扫（16×12）：小格里的一次跳动 → 报出来，区域就是那一小格', () => {
  const GW2 = 16
  const GH2 = 12
  const N2 = GW2 * GH2
  const frames = []
  for (let i = 0; i < 24; i++) {
    const cells = new Array(N2).fill(0.02)
    if (i === 15) cells[100] = 20
    const maxCell = Math.max(...cells)
    const mean = cells.reduce((a, b) => a + b, 0) / N2
    frames.push({ t: +(i / 3).toFixed(3), cells, maxCell: +maxCell.toFixed(3), mean: +mean.toFixed(3) })
  }
  const peaks = pickFinePeaks(frames, { gridW: GW2, gridH: GH2 })
  assert.equal(peaks.length, 1, JSON.stringify(peaks))
  assert.equal(peaks[0].kind, 'cell')
  assert.equal(peaks[0].cell, 100)
  /* 100 → 第 7 行第 5 列：四周各留半格，所以宽高是 2 格 */
  assert.deepEqual(peaks[0].region, { x: 0.219, y: 0.458, w: 0.125, h: 0.167 })
})

t('细扫：整帧均值跳一下 → 标 scene、不附区域（框一块会误导）', () => {
  const GW2 = 16
  const GH2 = 12
  const N2 = GW2 * GH2
  const frames = []
  for (let i = 0; i < 24; i++) {
    const cells = new Array(N2).fill(0.02)
    const mean = i === 12 ? 30 : 0.02
    frames.push({ t: +(i / 3).toFixed(3), cells, maxCell: 0.02, mean })
  }
  const peaks = pickFinePeaks(frames, { gridW: GW2, gridH: GH2 })
  assert.equal(peaks.length, 1, JSON.stringify(peaks))
  assert.equal(peaks[0].kind, 'scene')
  assert.equal(peaks[0].region, undefined)
  assert.equal(peaks[0].t, 4)
})

t('细扫帧数预算：窗口×fps 超上限 → over，并给出还能用的 fps', () => {
  const b = fineFrameBudget(0, 200, 6)
  assert.equal(b.frames, 1200)
  assert.equal(b.over, true)
  assert.ok(b.maxFps >= 2.3 && b.maxFps <= 2.4, 'maxFps=' + b.maxFps)
  const fine = fineFrameBudget(0, 60, 3)
  assert.equal(fine.over, false)
  assert.equal(fine.frames, 180)
})

console.log(`\n${pass} 通过 / ${fail} 失败`)
process.exit(fail ? 1 : 0)
