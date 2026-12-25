/* 章节表的纯数学单测（不碰浏览器、不碰磁盘）
 *
 * 跑法：node test/chapters.test.mjs
 * 这里只验"给定一串帧差，切点判得对不对"——真实视频的端到端在 chapters-e2e.mjs。
 */
import assert from 'node:assert/strict'
import {
  CHAPTER_DEFAULTS,
  detectCuts,
  buildShots,
  summarize,
  sampleShots,
  formatTable,
  mergeSeries,
  frameCount,
  estimate,
  progressLine,
  fmtTime,
} from '../lib/chapters.mjs'
import { mergeClose } from '../lib/scan.mjs'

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

/* 造一串 10fps 的帧差：base 是常态（默认 1.5±0.4），overrides 指定某几秒的 mean */
function makeSeries(duration, { base = () => 1.2 + Math.random() * 0.6, cuts = [], flash = null } = {}) {
  const out = []
  const n = Math.floor(duration * 10)
  for (let i = 1; i < n; i++) {
    const time = +(i / 10).toFixed(1)
    let mean = base(i)
    for (const c of cuts) if (Math.abs(time - c.t) < 0.001) mean = c.mean
    if (flash && Math.abs(time - flash.t) < 0.001) mean = flash.mean
    out.push({ t: time, mean: +mean.toFixed(2), maxCell: +(mean * 2.2).toFixed(2) })
  }
  return out
}

console.log('章节表 · 纯数学')

t('静态片子里一个硬切：判出来，而且只有这一个', () => {
  const s = makeSeries(30, { cuts: [{ t: 12.4, mean: 84 }] })
  const cuts = detectCuts(s)
  assert.equal(cuts.length, 1)
  assert.equal(cuts[0].t, 12.4)
})

t('整屏都在动（游戏/跟拍）：不报假切点', () => {
  const s = makeSeries(30, { base: () => 14 + Math.random() * 10 })
  assert.deepEqual(detectCuts(s), [])
})

t('闪光：只亮一帧、下一帧还在亮 → 不算切点', () => {
  const s = makeSeries(20, { flash: { t: 8, mean: 92 } })
  s.find((x) => x.t === 8).mean = 92
  s.find((x) => x.t === 8.1).mean = 86 // 回来的那一帧，差和去的那一帧差不多大
  assert.deepEqual(detectCuts(s), [])
})

t('持续 0.5 秒的高差（快速推近/拉远）不算切点', () => {
  const s = makeSeries(20, {})
  for (const sec of [6, 6.1, 6.2, 6.3, 6.4]) s.find((x) => x.t === sec).mean = 55
  assert.deepEqual(detectCuts(s), [])
})

t('两个相隔 1 秒的切点都保住', () => {
  const s = makeSeries(20, { cuts: [{ t: 5, mean: 70 }, { t: 6, mean: 75 }] })
  assert.deepEqual(detectCuts(s).map((c) => c.t), [5, 6])
})

t('相邻两帧各抓一个切点 → 0.25 秒内只留一个', () => {
  const s = makeSeries(20, {})
  s.find((x) => x.t === 9.5).mean = 70
  s.find((x) => x.t === 9.7).mean = 65
  assert.equal(detectCuts(s).length, 1)
})

t('切点太靠近开头也要判出来（第一秒就切）', () => {
  const s = makeSeries(20, { cuts: [{ t: 0.5, mean: 80 }] })
  assert.deepEqual(detectCuts(s).map((c) => c.t), [0.5])
})

t('镜头表：首尾相接、加起来等于时长', () => {
  const cuts = [{ t: 5 }, { t: 12.5 }]
  const shots = buildShots(cuts, 20)
  assert.equal(shots.length, 3)
  assert.equal(shots[0].start, 0)
  assert.equal(shots[2].end, 20)
  const total = shots.reduce((a, s) => a + s.dur, 0)
  assert.ok(Math.abs(total - 20) < 0.02, '总时长 ' + total)
})

t('镜头表：紧贴开头/结尾的切点会被丢掉（不制造 0.0 秒的镜头）', () => {
  const shots = buildShots([{ t: 0.01 }, { t: 19.99 }], 20)
  assert.equal(shots.length, 1)
})

t('统计：中位数/最长/最短/短于 1 秒的数量', () => {
  const shots = buildShots([{ t: 1 }, { t: 2 }, { t: 12 }], 20)
  const s = summarize(shots)
  assert.equal(s.count, 4)
  assert.equal(s.min.dur, 1)
  assert.equal(s.max.dur, 10)
  assert.equal(s.under1s, 0)
})

t('总览抽样：镜头比格子多时均匀抽，首尾都在，不是只画前半段', () => {
  const shots = buildShots(Array.from({ length: 116 }, (_, i) => ({ t: i + 1 })), 200)
  const picked = sampleShots(shots, 64)
  assert.equal(picked.length, 64)
  assert.equal(picked[0].index, 1)
  assert.ok(picked[picked.length - 1].index > 100, '最后一个抽样点要落在后半段：' + picked[picked.length - 1].index)
  const gaps = picked.slice(1).map((s, i) => s.index - picked[i].index)
  assert.ok(Math.max(...gaps) - Math.min(...gaps) <= 3, '间隔要均匀：' + gaps.join(','))
})

t('总览抽样：镜头比格子少时全给，不补空格', () => {
  const shots = buildShots([{ t: 2 }, { t: 4 }], 6)
  assert.equal(sampleShots(shots, 64).length, 3)
})

t('列表：limit 截断、from/to 过滤，但编号还是全片的', () => {
  const shots = buildShots([1, 2, 3, 4, 5].map((t) => ({ t })), 10)
  const a = formatTable(shots, { limit: 3 })
  assert.equal(a.shown, 3)
  assert.equal(a.total, 6)
  assert.equal(a.truncated, true)
  const b = formatTable(shots, { from: 3.5, to: 5.5, limit: 10 })
  assert.equal(b.matched, 3)
  assert.ok(b.lines[0].includes('  4 '), b.lines[0])
})

t('mergeSeries：跨块拼接去重、保序', () => {
  const target = [{ t: 5.8, mean: 1, maxCell: 1 }]
  const added = mergeSeries(target, [
    { t: 5.8, mean: 9, maxCell: 9 },
    { t: 5.9, mean: 2, maxCell: 2 },
    { t: 6.0, mean: 3, maxCell: 3 },
  ])
  assert.equal(added, 2)
  assert.deepEqual(target.map((x) => x.t), [5.8, 5.9, 6.0])
  assert.equal(target[0].mean, 1, '已有的点不许被覆盖')
})

t('预估：帧数 × 每帧毫秒', () => {
  const e = estimate({ frames: 5100, msPerFrame: 63 })
  assert.ok(e.seconds > 300 && e.seconds < 340, String(e.seconds))
  assert.ok(e.text.includes('分'), e.text)
})

t('进度行：百分比与剩余', () => {
  const line = progressLine({ doneT: 250, duration: 500, elapsedMs: 120000, framesDone: 2500, msPerFrame: 63 })
  assert.ok(line.includes('50%'), line)
  assert.ok(line.includes('还剩'), line)
})

t('时间格式：0:05.3 / 8:31.0', () => {
  assert.equal(fmtTime(5.3), '0:05.3')
  assert.equal(fmtTime(511), '8:31.0')
})

t('默认参数：10fps、6 秒一块、上限 9000 帧', () => {
  assert.equal(CHAPTER_DEFAULTS.fps, 10)
  assert.equal(CHAPTER_DEFAULTS.chunkSec, 6)
  assert.equal(CHAPTER_DEFAULTS.maxFrames, 9000)
  assert.equal(frameCount(511.7, 10), 5117)
})

t('mergeClose：合并时 to 只许往后扩，不许收缩（评审 2026-11-14）', () => {
  const r = mergeClose([
    { id: 'E1', t: 37, from: 37, to: 40, refined: true, z: 10 },
    { id: 'E2', t: 38, z: 12 },
  ])
  assert.equal(r.length, 1)
  assert.equal(r[0].from, 37)
  assert.equal(r[0].to, 40)
  assert.equal(r[0].z, 12)
})

console.log(`\n${pass} 通过 / ${fail} 失败`)
process.exit(fail ? 1 : 0)
