/**
 * 分镜（lib/storyboard.mjs）与 rewind_watch 工具的测试。
 *
 * 跑法：node --test test/storyboard.test.mjs
 *
 * 前半是纯函数（不碰 ffmpeg）：差分、分配、画板几何。
 * 后半要 ffmpeg/ffprobe：用 lavfi 现场合成一条"静止 → 运动＋弹窗 → 静止"的片子，
 * 真跑一遍分镜与工具；本机没有 ffmpeg 时整段跳过，不算失败。
 * 数据目录指到临时目录，不碰真实的 ~/.dsh。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'rewind-storyboard-'))
process.env.REWIND_HOME = path.join(TMP, 'home') // 必须在 import 之前

const SB = await import(new URL('../lib/storyboard.mjs', import.meta.url).href)
const Ff = await import(new URL('../lib/ffmpeg.mjs', import.meta.url).href)

test.after(() => {
  try {
    fs.rmSync(TMP, { recursive: true, force: true })
  } catch {}
})

/* ---------- 造序列的小工具：每个采样 {t, mean, maxCell}（0..255），可选带指纹 fp ---------- */
function makeSeries({ duration, fps, cuts = [], spikes = [], base = 0.05, baseLocal = 0.1, activeFrom = null, activeTo = null, activeLocal = 40, fpOf = null }) {
  const out = []
  const n = Math.floor(duration * fps)
  for (let i = 1; i < n; i++) {
    const t = +(i / fps).toFixed(3)
    let mean = base
    let maxCell = baseLocal
    if (activeFrom !== null && t >= activeFrom && t < activeTo) {
      mean = 1.5
      maxCell = activeLocal + ((i * 7) % 11) // 带点抖动，别让 MAD 恰好为 0
    }
    for (const c of cuts) if (Math.abs(t - c) < 0.5 / fps) mean = 140
    for (const sp of spikes) if (Math.abs(t - sp.t) < 0.5 / fps) {
      mean = sp.mean ?? mean
      maxCell = sp.maxCell ?? maxCell
    }
    out.push({ t, mean, maxCell, ...(fpOf ? { fp: fpOf(t) } : {}) })
  }
  return out
}

/** 拿「每个像素什么灰度」的函数造一张 64×36 RGB 小图，算它的 8×8 灰度指纹。
 *  测试里的指纹只回答一件事：这帧和那帧看起来是不是同一幅。 */
function fpOfGray(fill) {
  const { w, h } = SB.GRID
  const buf = Buffer.alloc(w * h * 3)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const g = Math.max(0, Math.min(255, Math.round(fill(x, y))))
      const i = (y * w + x) * 3
      buf[i] = g
      buf[i + 1] = g
      buf[i + 2] = g
    }
  }
  return SB.fpFromRgb(buf)
}

/* ---------------- 纯函数 ---------------- */

test('cellDiff：两张一样 → 0；只有一格变 → maxCell = 那一格的差，mean 按面积摊薄', () => {
  const { w, h, gw, gh } = SB.GRID
  const a = Buffer.alloc(w * h * 3, 100)
  assert.deepEqual(SB.cellDiff(a, Buffer.from(a)), { mean: 0, maxCell: 0 })

  const b = Buffer.from(a)
  // 第一格 = 左上角 4×3 像素，全部 +60
  for (let y = 0; y < h / gh; y++) for (let x = 0; x < w / gw; x++) for (let c = 0; c < 3; c++) b[((y * w + x) * 3) + c] += 60
  const d = SB.cellDiff(a, b)
  assert.ok(Math.abs(d.maxCell - 60) < 1e-9)
  assert.ok(Math.abs(d.mean - 60 / (gw * gh)) < 1e-9)
})

test('cellDiff：亮度一样、颜色不同的切换也看得见（RGB，不只看亮度）', () => {
  const { w, h } = SB.GRID
  const orange = Buffer.alloc(w * h * 3)
  const cyan = Buffer.alloc(w * h * 3)
  for (let i = 0; i < w * h; i++) {
    orange.set([255, 165, 0], i * 3)
    cyan.set([0, 255, 255], i * 3)
  }
  assert.ok(SB.cellDiff(orange, cyan).mean > 100)
})

test('planFrames：没有序列 → 均匀抽，并如实标 uniform', () => {
  const r = SB.planFrames({ duration: 60, series: [], budget: 6 })
  assert.equal(r.mode, 'uniform')
  assert.equal(r.frames.length, 6)
  assert.ok(r.frames.every((f) => f.why === 'uniform'))
})

test('planFrames：整片一动不动 → 只抽一张，不拿重复帧凑数', () => {
  const series = makeSeries({ duration: 20, fps: 5 })
  const r = SB.planFrames({ duration: 20, series, budget: 12 })
  assert.equal(r.frames.length, 1)
  assert.equal(r.frames[0].why, 'shot')
})

test('planFrames：每个镜头都有一张；活动的镜头多一张"结尾"；静止镜头只一张', () => {
  const series = makeSeries({ duration: 40, fps: 5, cuts: [6, 16, 30], activeFrom: 6, activeTo: 16, activeLocal: 40 })
  const r = SB.planFrames({ duration: 40, series, budget: 12 })
  assert.equal(r.shots.length, 4)
  for (let i = 0; i < 4; i++) assert.ok(r.frames.some((f) => f.shot === i), `镜头 ${i} 没有图`)
  assert.ok(r.frames.some((f) => f.why === 'end' && f.shot === 1), '活动镜头缺结尾')
  assert.equal(r.frames.filter((f) => f.shot === 0).length, 1, '静止的片头只该有一张')
  assert.equal(r.frames.filter((f) => f.shot === 3).length, 1, '静止的片尾只该有一张')
})

test('planFrames：整幅平均变化的突发（弹窗）→ 抽到"变完之后"那一刻', () => {
  const series = makeSeries({ duration: 30, fps: 5, activeFrom: 0, activeTo: 30, spikes: [{ t: 12, mean: 7, maxCell: 90 }] })
  const r = SB.planFrames({ duration: 30, series, budget: 8 })
  const ev = r.frames.find((f) => f.why === 'event')
  assert.ok(ev, '没抽到事件')
  assert.ok(ev.t > 12 && ev.t < 13.2, `事件帧时刻不对：${ev.t}`)
})

test('planFrames：只有一小块闪一下（整幅几乎不变）也抓得到——单格通道', () => {
  const series = makeSeries({ duration: 40, fps: 5, spikes: [{ t: 20, mean: 0.5, maxCell: 70 }] })
  const r = SB.planFrames({ duration: 40, series, budget: 12 })
  const ev = r.frames.find((f) => f.why === 'event')
  assert.ok(ev && ev.t > 20 && ev.t < 21.2, JSON.stringify(r.frames))
})

test('planFrames：镜头比名额多 → 均匀挑，首尾必在，永远不超预算', () => {
  const cuts = Array.from({ length: 39 }, (_, i) => i + 1)
  const series = makeSeries({ duration: 40, fps: 5, cuts })
  const r = SB.planFrames({ duration: 40, series, budget: 12 })
  assert.ok(r.frames.length <= 12)
  assert.ok(r.frames[0].t < 1.5)
  assert.ok(r.frames[r.frames.length - 1].t > 38)
})

test('planFrames：结果按时间排序、都在片内、相邻不重复', () => {
  const series = makeSeries({ duration: 50, fps: 5, cuts: [10, 20], activeFrom: 20, activeTo: 50, spikes: [{ t: 33, mean: 8, maxCell: 100 }] })
  for (const budget of [4, 8, 12, 24]) {
    const r = SB.planFrames({ duration: 50, series, budget })
    assert.ok(r.frames.length <= budget && r.frames.length >= 1)
    for (let i = 0; i < r.frames.length; i++) {
      assert.ok(r.frames[i].t >= 0 && r.frames[i].t <= 50)
      if (i) assert.ok(r.frames[i].t - r.frames[i - 1].t >= 0.2, `太近：${JSON.stringify(r.frames.slice(i - 1, i + 1))}`)
    }
  }
})

test('planFrames：采样率不同（5fps / 10fps），镜头与事件的结论一致', () => {
  const mk = (fps) => makeSeries({ duration: 40, fps, cuts: [6, 16, 30], activeFrom: 6, activeTo: 30, spikes: [{ t: 26, mean: 8, maxCell: 80 }] })
  const a = SB.planFrames({ duration: 40, series: mk(5), budget: 12 })
  const b = SB.planFrames({ duration: 40, series: mk(10), budget: 12 })
  assert.equal(a.shots.length, b.shots.length)
  assert.equal(a.events.length, b.events.length)
  assert.deepEqual(
    a.frames.filter((f) => f.why === 'event').map((f) => Math.round(f.t)),
    b.frames.filter((f) => f.why === 'event').map((f) => Math.round(f.t)),
  )
})

test('planFrames：窗口越短抽得越细（7 秒要 8 格，别只给 4 格）', () => {
  const series = makeSeries({ duration: 7, fps: 10, activeFrom: 0, activeTo: 7 })
  const r = SB.planFrames({ duration: 7, series, budget: 8 })
  assert.ok(r.frames.length >= 6, `只给了 ${r.frames.length} 格`)
})

/* ---- fill 重复格闸门（0.7.1）：镜头一直在动、但没有新信息时，fill 不许拿重复帧凑数 ---- */

test('指纹小工具：fpFromRgb 每次一样；fpDiff 同图 0、差异越大值越大、灰度差按 0..1 报', () => {
  const a = fpOfGray((x, y) => 30 + ((x + y) % 20))
  const b = fpOfGray((x, y) => 30 + ((x + y) % 20))
  assert.equal(a, b)
  assert.equal(SB.fpDiff(a, a), 0)
  const c = fpOfGray(() => 30)
  const d = fpOfGray(() => 30 + 12)
  const dDiff = SB.fpDiff(c, d)
  assert.ok(dDiff > 0 && Math.abs(dDiff - 12 / 255) < 0.01, `指纹差不对：${dDiff}`)
  const big = SB.fpDiff(fpOfGray(() => 10), fpOfGray(() => 220))
  assert.ok(big > 0.5, `黑对白该差一大截：${big}`)
  assert.equal(SB.fpDiff('not-fp', a), null, '不是指纹要报 null，别让调用方当数字用')
})

test('planFrames：低信息量高变化（暗场噪声）→ fill 一格都不补，fillSkipped 如实报', () => {
  // 每帧都在大变（activity 远高过 fillPerSec），但结构 20 秒不变（指纹全同）
  const series = makeSeries({ duration: 20, fps: 5, activeFrom: 0, activeTo: 20, activeLocal: 40, fpOf: () => fpOfGray(() => 30) })
  const r = SB.planFrames({ duration: 20, series, budget: 12 })
  assert.equal(r.frames.filter((f) => f.why === 'fill').length, 0, JSON.stringify(r.frames))
  assert.equal(r.fillSkipped, 1, `唯一的镜头补格被拦，要如实报：${r.fillSkipped}`)
  assert.ok(r.frames.length <= 3, `不该拿重复帧凑满预算：${JSON.stringify(r.frames)}`)
})

test('planFrames：没有指纹数据（旧缓存 / 外部序列）→ 闸门不生效，行为与从前一致', () => {
  const series = makeSeries({ duration: 20, fps: 5, activeFrom: 0, activeTo: 20, activeLocal: 40 })
  const r = SB.planFrames({ duration: 20, series, budget: 12 })
  assert.ok(r.frames.filter((f) => f.why === 'fill').length >= 5, '没有指纹时不该拦 fill')
  assert.equal(r.fillSkipped, 0)
})

test('planFrames：多镜头正常片 → 带不带指纹，格子、镜头、时间点完全一致（闸门不许打扰好行为）', () => {
  // 活动镜头里是「整块在动」的内容：指纹随时间平移，任何相隔一格以上的时刻都差得远
  const fpOf = (t) => fpOfGray((x, y) => 60 + (((x * 9 + t * 60) % 180) + ((y * 7 + t * 45) % 120)) / 2)
  const withFp = makeSeries({ duration: 40, fps: 5, cuts: [6, 16, 30], activeFrom: 6, activeTo: 16, activeLocal: 40, fpOf })
  const withoutFp = withFp.map(({ t, mean, maxCell }) => ({ t, mean, maxCell }))
  const a = SB.planFrames({ duration: 40, series: withFp, budget: 12 })
  const b = SB.planFrames({ duration: 40, series: withoutFp, budget: 12 })
  assert.deepEqual(a.frames, b.frames)
  assert.deepEqual(a.shots, b.shots)
  assert.deepEqual(a.events, b.events)
  assert.equal(a.fillSkipped, 0)
  assert.ok(a.frames.some((f) => f.why === 'fill'), '这条片子本来就该有 fill，不然测了个寂寞')
})

test('planFrames：整片静止 + 指纹恒定 → 仍只抽一张（闸门不改变静止镜头的行为）', () => {
  const series = makeSeries({ duration: 20, fps: 5, fpOf: () => fpOfGray(() => 25) })
  const r = SB.planFrames({ duration: 20, series, budget: 12 })
  assert.equal(r.frames.length, 1)
  assert.equal(r.frames[0].why, 'shot')
  assert.equal(r.fillSkipped, 0)
})

test('画板几何：格数→列数，整图宽度不超过约 1600，竖屏格子是竖的', () => {
  assert.deepEqual([1, 3, 4, 6, 7, 12, 13, 24].map(SB.colsFor), [1, 3, 3, 3, 4, 4, 5, 5])
  const g = SB.sheetGeometry(12, 1280, 720)
  assert.equal(g.cols, 4)
  assert.equal(g.rows, 3)
  assert.ok(g.width <= 1600)
  const p = SB.sheetGeometry(4, 720, 1280)
  assert.ok(p.cellH > p.cellW)
  assert.ok(g.cellW % 2 === 0 && g.cellH % 2 === 0)
})

test('小工具：字体路径转义、标签不含冒号和百分号、带旋转的宽高对调', () => {
  assert.equal(SB.escapeFontPath('C:\\Windows\\Fonts\\arial.ttf'), 'C\\:/Windows/Fonts/arial.ttf')
  assert.ok(!/[:%]/.test(SB.labelOf(2, 12.34)))
  assert.equal(SB.labelOf(2, 12.34), '#3  12.3s')
  assert.deepEqual(SB.displaySize({ width: 1280, height: 720 }, 90), { vw: 720, vh: 1280 })
  assert.deepEqual(SB.displaySize({ width: 1280, height: 720 }, 270), { vw: 720, vh: 1280 })
  assert.deepEqual(SB.displaySize({ width: 1280, height: 720 }, 0), { vw: 1280, vh: 720 })
  assert.deepEqual([30, 300, 1000, 3000].map(SB.scanFpsFor), [10, 5, 2, 1])
})

/* ---------------- 真 ffmpeg ---------------- */

const hasFf = !!(Ff.findFfmpeg() && Ff.findFfprobe())
const maybe = hasFf ? test : test.skip

const VIDEO = path.join(TMP, 'story.mp4')
const NOISE_FILE = path.join(TMP, 'noise.mp4')

/* 造视频一律走 stdout 管道，由 Node 落盘：本机 ffmpeg 直写文件会被拦（Permission denied，
 * 任意目录、含 Temp——lib/ffmpeg.mjs 头注释「本机某些目录 ffmpeg 会写不进去，落盘不可靠」说的就是它），
 * 管道输出不受影响。mp4 输出不可 seek，得用 empty_moov 的分片封装，ffprobe 照常读得到时长。 */
function makeVideo() {
  // A 0–4s 静止深色；B 4–10s 浅色底＋红块匀速横移，B 的第 3~4 秒（全片 7~8s）右上角闪一个黑框（对比度要够：白框放在浅色底上几乎看不出来，本来就不该被抓到）；C 10–12s 静止绿
  const fc = [
    'color=c=0x203040:size=640x360:rate=10:duration=4[a]',
    'color=c=0xcfe8f5:size=640x360:rate=10:duration=6[bg]',
    'color=c=red:size=60x60:rate=10:duration=6[blk]',
    "[bg][blk]overlay=x='t*80':y=150,drawbox=x=480:y=20:w=130:h=40:color=black:t=fill:enable='between(t,3,4)'[b]",
    'color=c=0x206040:size=640x360:rate=10:duration=2[c]',
    '[a][b][c]concat=n=3:v=1[v]',
  ].join(';')
  const r = spawnSync(
    Ff.findFfmpeg(),
    [
      '-y',
      '-loglevel',
      'error',
      '-filter_complex',
      fc,
      '-map',
      '[v]',
      '-pix_fmt',
      'yuv420p',
      '-c:v',
      'libx264',
      '-movflags',
      'frag_keyframe+empty_moov+default_base_moof',
      '-f',
      'mp4',
      '-',
    ],
    { encoding: 'buffer', maxBuffer: 256 * 1024 * 1024 },
  )
  assert.equal(r.status, 0, r.stderr.toString())
  fs.writeFileSync(VIDEO, r.stdout)
}

/* 造一条「一直在动、但没有新信息」的片子：暗底 + 每帧重撒的噪声（无损编码，别让 x264 把噪声抹平）。
 * 每帧的差都够大（fill 会一直想补），但画面结构从头到尾没变——正是实机上 17 秒暗场片
 * 「12 格里 7 格几乎一样」的那种内容，fill 重复格闸门（fillDupDiff）要治的就是它。 */
function makeNoiseVideo() {
  const r = spawnSync(
    Ff.findFfmpeg(),
    [
      '-y',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'nullsrc=s=320x180:r=10:d=18,format=yuv420p,geq=lum=\'18+random(0)*32\':cb=\'128\':cr=\'128\'',
      '-pix_fmt',
      'yuv420p',
      '-c:v',
      'libx264',
      '-qp',
      '0',
      '-movflags',
      'frag_keyframe+empty_moov+default_base_moof',
      '-f',
      'mp4',
      '-',
    ],
    { encoding: 'buffer', maxBuffer: 256 * 1024 * 1024 },
  )
  assert.equal(r.status, 0, r.stderr.toString())
  fs.writeFileSync(NOISE_FILE, r.stdout)
}

maybe('真视频：分镜找到 3 个镜头、弹窗那一刻、活动镜头的结尾，并画出合法 JPEG', async () => {
  makeVideo()
  const r = await SB.storyboard(VIDEO, { budget: 12 })
  assert.ok(Math.abs(r.duration - 12) < 0.3)
  assert.equal(r.shots.length, 3, JSON.stringify(r.shots))
  assert.ok(Math.abs(r.shots[1].a - 4) < 0.4 && Math.abs(r.shots[2].a - 10) < 0.4)
  for (let i = 0; i < 3; i++) assert.ok(r.frames.some((f) => f.shot === i))
  const ev = r.frames.find((f) => f.why === 'event')
  assert.ok(ev && ev.t > 7 && ev.t < 8.6, `弹窗帧不对：${JSON.stringify(r.frames)}`)
  assert.ok(r.frames.some((f) => f.why === 'end' && f.shot === 1), '缺活动镜头的结尾')
  assert.ok(r.frames.length <= 12)
  assert.equal(r.jpg[0], 0xff)
  assert.equal(r.jpg[1], 0xd8)
  assert.ok(r.jpg.length > 3000)
})

maybe('真视频：只看一段（窗口）时，时间是整片的绝对秒数', async () => {
  makeVideo()
  const r = await SB.storyboard(VIDEO, { from: 6, to: 9, budget: 6 })
  assert.deepEqual(r.window, { from: 6, to: 9 })
  assert.ok(r.frames.length >= 2)
  assert.ok(r.frames.every((f) => f.t >= 6 && f.t <= 9), JSON.stringify(r.frames))
  assert.ok(r.frames.some((f) => f.t > 7 && f.t < 8.6 && f.why === 'event'), '窗口里没抽到弹窗')
})

maybe('真视频：窗口小于 1 秒 → BAD_RANGE；没有视频流 → NO_VIDEO', async () => {
  makeVideo()
  await assert.rejects(SB.storyboard(VIDEO, { from: 5, to: 5.4 }), (e) => e.code === 'BAD_RANGE')
  const mp3 = path.join(TMP, 'a.mp3')
  const r3 = spawnSync(Ff.findFfmpeg(), ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', '-f', 'mp3', '-'], { encoding: 'buffer', maxBuffer: 16 * 1024 * 1024 })
  if (r3.status === 0) fs.writeFileSync(mp3, r3.stdout)
  if (r3.status === 0) await assert.rejects(SB.storyboard(mp3), (e) => e.code === 'NO_VIDEO')
})

maybe('真视频：暗场噪声片（一直在动、没新信息）→ 闸门把重复 fill 拦下来；detectCells 顺路带指纹', async () => {
  makeNoiseVideo()
  const series = await SB.detectCells(NOISE_FILE, { fps: 5 })
  assert.ok(series.length >= 60, `扫出来的采样太少：${series.length}`)
  assert.ok(series.every((x) => typeof x.fp === 'string' && x.fp.length > 0), 'detectCells 没带指纹')

  /* 数一数：已选格子里有多少对「看起来同一幅」（指纹差 < fillDupDiff）。
     total 数全部格对，fillOnly 只数 fill-fill 对——镜头开头 / 结尾不受闸门管，它们俩相似是正常的。 */
  const fpNear = (t) => {
    let lo = 0
    let hi = series.length - 1
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1
      if (series[mid].t <= t) lo = mid
      else hi = mid
    }
    return (Math.abs(series[lo].t - t) <= Math.abs(series[hi].t - t) ? series[lo] : series[hi]).fp
  }
  const dupPairs = (plan) => {
    const fs = plan.frames
    let n = 0
    let fillOnly = 0
    for (let i = 0; i < fs.length; i++)
      for (let j = i + 1; j < fs.length; j++) {
        const d = SB.fpDiff(fpNear(fs[i].t), fpNear(fs[j].t))
        if (d != null && d < SB.STORYBOARD_DEFAULTS.fillDupDiff) {
          n++
          if (fs[i].why === 'fill' && fs[j].why === 'fill') fillOnly++
        }
      }
    return { n, fillOnly }
  }

  /* 修前口径：把闸门关掉（fillDupDiff: 0），fill 会一路补到底、补出一片几乎一样的格子 */
  const before = SB.planFrames({ duration: 18, series, budget: 12, opts: { fillDupDiff: 0 } })
  assert.ok(before.frames.filter((f) => f.why === 'fill').length >= 5, '造出来的片子连 fill 都不补，测不到闸门（噪声强度不够，先修测试视频）')
  assert.ok(dupPairs(before).n >= 3, `关掉闸门也该有重复对：${JSON.stringify(dupPairs(before))}`)

  const after = SB.planFrames({ duration: 18, series, budget: 12 })
  assert.equal(after.frames.filter((f) => f.why === 'fill').length, 0, `闸门后不该再有 fill：${JSON.stringify(after.frames)}`)
  assert.equal(dupPairs(after).fillOnly, 0, `闸门后不该有 fill-fill 重复对：${JSON.stringify(dupPairs(after))}`)
  assert.ok(dupPairs(after).n < dupPairs(before).n, '总重复对要真的变少')
  assert.ok(after.fillSkipped >= 1)
  assert.ok(after.frames.length <= 3, `不该拿重复帧凑满预算：${JSON.stringify(after.frames)}`)
  /* 指纹是内部数据，不该漏进对外结果 */
  assert.ok(after.frames.every((f) => !('fp' in f)))
})

maybe('真视频：三镜头正常片用真指纹 → 带不带 fp 的计划逐项一致，fill 不被闸门误杀（R1）', async () => {
  /* 用 detectCells 在真片上现算指纹（上一轮那条合成 fpOf 的测试测不出这个病：
     60×60 的红块只占画面 1.6%，「64 格平均差」只有 0.0115–0.0120，被 0.02 当成同一幅拦掉，
     实测 fill 从 4 格掉到 0 格；「逐格最大差」口径下红块候选是 0.204–0.212，分得开） */
  makeVideo()
  const series = await SB.detectCells(VIDEO, { fps: 5 })
  assert.ok(series.length >= 50, `采样太少：${series.length}`)
  assert.ok(series.every((x) => typeof x.fp === 'string' && x.fp.length > 0), 'detectCells 没带指纹')
  const withFp = SB.planFrames({ duration: 12, series, budget: 12 })
  const withoutFp = SB.planFrames({ duration: 12, series: series.map(({ t, mean, maxCell }) => ({ t, mean, maxCell })), budget: 12 })
  /* 这条片本来就该补格（红块横移的镜头活动量够） */
  assert.ok(withoutFp.frames.filter((f) => f.why === 'fill').length >= 1, `无 fp 都不补格，片子造得不对：${JSON.stringify(withoutFp.frames)}`)
  assert.ok(withFp.frames.filter((f) => f.why === 'fill').length >= 1, `真指纹把 fill 全拦了（R1 要治的病）：${JSON.stringify(withFp.frames)}`)
  assert.deepEqual(withFp.frames, withoutFp.frames)
  assert.deepEqual(withFp.shots, withoutFp.shots)
  assert.deepEqual(withFp.events, withoutFp.events)
  assert.equal(withFp.fillSkipped, 0)
})

maybe('工具 rewind_watch：整体 → 缓存 → 一段 → 放大；错误给得清楚', async () => {
  makeVideo()
  const { WATCH } = await import(new URL('../index.js', import.meta.url).href)
  const watchDir = path.join(process.env.REWIND_HOME, 'watch')

  const a = await WATCH.execute({ source: VIDEO })
  assert.equal(a.ok, true, a.text)
  assert.ok(fs.existsSync(a.path) && a.path.startsWith(watchDir))
  assert.match(a.text, /格子对照/)
  assert.match(a.text, /read_image/)
  assert.match(a.text, /离散抽样/)
  const caches = fs.readdirSync(watchDir).filter((n) => n.endsWith('.json'))
  assert.equal(caches.length, 1)
  const stamp = fs.statSync(path.join(watchDir, caches[0])).mtimeMs

  const b = await WATCH.execute({ source: VIDEO, budget: 6 })
  assert.equal(b.ok, true)
  assert.equal(fs.statSync(path.join(watchDir, caches[0])).mtimeMs, stamp, '第二次不该重写缓存')

  const w = await WATCH.execute({ source: VIDEO, from: 6, to: 9, budget: 6 })
  assert.equal(w.ok, true, w.text)
  assert.match(w.text, /6\.0–9\.0s/)

  const z = await WATCH.execute({ source: VIDEO, at: 7.5, region: { x: 0.7, y: 0.04, w: 0.28, h: 0.14 } })
  assert.equal(z.ok, true, z.text)
  assert.ok(fs.existsSync(z.path) && z.path.endsWith('.png'))
  assert.equal(fs.readFileSync(z.path).subarray(1, 4).toString(), 'PNG')

  const bad = [
    [{}, 'BAD_SOURCE'],
    [{ source: path.join(TMP, 'nope.mp4') }, 'SOURCE_MOVED'],
    [{ source: VIDEO, at: 999 }, 'BAD_RANGE'],
    [{ source: VIDEO, at: 1, region: { x: 0.9, y: 0, w: 0.5, h: 0.1 } }, 'BAD_RANGE'],
    [{ source: VIDEO, from: 3, to: 3.2 }, 'BAD_RANGE'],
  ]
  for (const [args, code] of bad) {
    const r = await WATCH.execute(args)
    assert.equal(r.ok, false)
    assert.equal(r.error, code, JSON.stringify(args))
  }
})

maybe('工具 rewind_watch：同一内容换了路径，缓存按内容指纹仍然命中', async () => {
  makeVideo()
  const { WATCH } = await import(new URL('../index.js', import.meta.url).href)
  const copy = path.join(TMP, 'copy-of-story.mp4')
  fs.copyFileSync(VIDEO, copy)
  const watchDir = path.join(process.env.REWIND_HOME, 'watch')
  await WATCH.execute({ source: VIDEO })
  const before = fs.readdirSync(watchDir).filter((n) => n.endsWith('.json')).length
  await WATCH.execute({ source: copy })
  assert.equal(fs.readdirSync(watchDir).filter((n) => n.endsWith('.json')).length, before)
})

test('工具注册：index.js 导出了 WATCH，且旧的六个工具名一个没丢', async () => {
  const m = await import(new URL('../index.js', import.meta.url).href)
  const names = [m.OPEN, m.PROBE, m.NOTE, m.FORGET, m.CHAPTERS, m.LISTEN, m.WATCH].map((t) => t.name)
  assert.deepEqual(names, ['rewind_open', 'rewind_probe', 'rewind_note', 'rewind_forget', 'rewind_chapters', 'rewind_listen', 'rewind_watch'])
  const reg = []
  m.apply({ tools: { register: (t) => reg.push(t.name) } })
  assert.equal(reg.length, 7)
})
