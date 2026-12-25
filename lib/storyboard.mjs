/**
 * 分镜（storyboard）—— "先看一眼"：覆盖优先，而不是变化优先。
 *
 * 为什么要有它：
 *   回看现在的入口是 rewind_open——先算"哪里的像素变了"，再让模型顺着候选去看。
 *   这对"找一件已知的事"很好用，但对"这条视频讲了什么"不友好：
 *     · 候选是像素变化，不是语义；谈话类、慢节奏的片子几乎没有候选；
 *     · 模型要自己编排 9 种取法，才拼得出一个整体印象；
 *     · 均匀抽样会把静止的片头片尾抽三遍，却漏掉一闪而过的弹窗。
 *   这里换一个顺序：先给一张按镜头 + 活动量分配的分镜图（12 格上下），
 *   每格都带时间、说明为什么抽它；看完整体，再用 probe/zoom 细看。
 *
 * 只靠 ffmpeg（+ 可选 tesseract），不开浏览器，不依赖 rewind_open 的索引。
 * 也因此 mkv/avi 这类浏览器解不了的容器它照样能看。
 *
 * 三条诚实（写在返回里，不是设置项）：
 *   1. 它是离散抽样，不是连续观看：没抽到的时刻看不到。
 *   2. 分镜图里的小字读不出来：要读字走 zoom（at + region）。
 *   3. 抽帧理由只有 shot / event / end / fill 四种；找不到值得再抽的就少抽，不用重复帧凑数。
 */

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

import { robustSigma } from './scan.mjs'
import * as Ff from './ffmpeg.mjs'

export const STORYBOARD_DEFAULTS = {
  budget: 12,
  maxBudget: 24,
  cellW: 400, // 单格宽；格子多时自动收窄，使整张图宽度约 1600
  sheetW: 1600,
  cutMean: 0.15, // 整幅平均变化 ≥ 此值（0..1，即 /255）= 硬切
  eventZ: 8, // 非切点的"突然变了一下"：相对本镜头平时的跳动，鲁棒 z ≥ 此值
  eventMeanFloor: 0.012, // 通道一：整幅平均变化（弹窗、提示条这种占画面几个百分点的）
  meanSigmaFloor: 0.002,
  eventLocalFloor: 0.05, // 通道二：变得最凶的那一格（占画面不到 1% 的小块闪一下）
  localSigmaFloor: 0.01,
  minShotSec: 1.0, // 比这更近的两个切点只留分高的
  settleSec: 0.4, // 取镜头开头后的这一小段，避开转场的糊帧
  eventAfterSec: 0.4, // 事件发生后多久取"变完之后"的样子
  minGapSec: 0.8, // 两张图至少隔这么远，更近的算重复
  minFillSecPerFrame: 2.0, // fill 不许把一个镜头切得比这更碎
  fillPerSec: 0.03, // 每秒活动量低于此值，不往这个镜头里追加
  fillDupDiff: 0.05, // fill 候补点和这个镜头已选格子的 8×8 灰度指纹「逐格最大差」低于此值（≈13/255）＝看起来同一幅，不补。
  // 口径是 fpMaxDiff（R1，2026-11-18）：64 格里差得最凶的那一格。上一轮用平均差（fpDiff），
  // 小面积的真实运动会被整幅摊薄：60×60 的块只占画面 1.6%，平均差只有 0.0115–0.0120，被 0.02 误杀
  // （12 秒正常片 fill 4→0）。换逐格最大差就分得开：暗场噪声片任意两采样 ≤0.0118，被拦的移动红块候选
  // 0.204–0.212。阈值 0.05 ≈ 噪声的 4.2 倍、红块的 1/4，两边都有余量（实测数字见 test/storyboard.test.mjs 真指纹测试）。
  // 指纹由 detectCells 顺路算（fpFromRgb），没有指纹数据（旧缓存、外部序列）时闸门不生效。设 0 关掉闸门。
  staticPerSec: 0.01, // 镜头里每秒的"平时活动量"低于此值 = 一动不动（片头片尾），只取一张
  endMinShotSec: 3.0, // 不静止、且至少这么长的镜头，结尾再取一张"变完之后"
  maxSec: 3 * 3600,
}

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n))
const even = (n) => n - (n % 2)
const r2 = (n) => Math.round(n * 100) / 100

/* ------------------------------------------------------------------ */
/* 1. 逐帧"变了多少"：缩成 64×36 的 RGB 小图，在 Node 里算全局 + 分格         */
/* ------------------------------------------------------------------ */

export const GRID = { w: 64, h: 36, gw: 16, gh: 12 }

/**
 * 相邻两张小图的差：{ mean, maxCell }，都是 0..255 上的平均绝对差。
 *   mean     整幅平均 —— 换镜头时很大
 *   maxCell  变得最凶的那一格（16×12 格，每格 4×3 像素）—— 弹窗、提示条、闪一下的小块在这里才看得见
 * 用 RGB 三个通道，不只看亮度：亮度一样、颜色不同的切换也算数。
 */
export function cellDiff(prev, cur, { w = GRID.w, h = GRID.h, gw = GRID.gw, gh = GRID.gh } = {}) {
  const cw = Math.floor(w / gw)
  const ch = Math.floor(h / gh)
  const cells = new Float64Array(gw * gh)
  let total = 0
  for (let y = 0; y < h; y++) {
    const cy = Math.min(gh - 1, Math.floor(y / ch))
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 3
      const d = (Math.abs(cur[i] - prev[i]) + Math.abs(cur[i + 1] - prev[i + 1]) + Math.abs(cur[i + 2] - prev[i + 2])) / 3
      total += d
      cells[cy * gw + Math.min(gw - 1, Math.floor(x / cw))] += d
    }
  }
  let maxCell = 0
  for (let k = 0; k < cells.length; k++) {
    const v = cells[k] / (cw * ch)
    if (v > maxCell) maxCell = v
  }
  return { mean: total / (w * h), maxCell }
}

/** 一串等长的 RGB 小图 → 差分序列 [{t, mean, maxCell}]（第 i 项是第 i 帧相对前一帧）。 */
export function seriesFromFrames(frames, fps) {
  const out = []
  for (let i = 1; i < frames.length; i++) {
    const d = cellDiff(frames[i - 1], frames[i])
    out.push({ t: +(i / fps).toFixed(3), mean: d.mean, maxCell: d.maxCell })
  }
  return out
}

/* ------------------------------------------------------------------ */
/* 1b. 重复格闸门：每帧顺手算一张 8×8 灰度指纹                            */
/* ------------------------------------------------------------------ */

export const FP = { size: 8 }

/**
 * 一帧 64×36 RGB 小图 → 8×8 灰度指纹：64 格各自平均灰度（Rec.601 亮度，0..255 一字节），
 * 行优先 64 字节，base64 收进逐帧序列。
 * 指纹只回答一个问题：「这两张画面是不是同一幅」——8×8 够分清内容，又小到能塞进每帧数据
 * 跟着 watch 缓存走；逐帧的噪声在格内被平均掉（合成暗场噪声片上任意两帧的指纹差实测：
 * 平均 ≤0.0044、逐格最大 ≤0.0118，见 test/storyboard.test.mjs），所以「每帧都在变、画面没变」的镜头在这里现形。
 */
export function fpFromRgb(buf, { w = GRID.w, h = GRID.h, size = FP.size } = {}) {
  const acc = new Float64Array(size * size)
  const cnt = new Float64Array(size * size)
  for (let y = 0; y < h; y++) {
    const cy = Math.min(size - 1, Math.floor((y * size) / h))
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 3
      const k = cy * size + Math.min(size - 1, Math.floor((x * size) / w))
      acc[k] += 0.299 * buf[i] + 0.587 * buf[i + 1] + 0.114 * buf[i + 2]
      cnt[k]++
    }
  }
  const out = Buffer.alloc(size * size)
  for (let k = 0; k < out.length; k++) out[k] = Math.round(acc[k] / Math.max(1, cnt[k]))
  return out.toString('base64')
}

/** 两个指纹的平均绝对灰度差（0..1）。输入不是同长度的指纹返回 null——调用方当「没有指纹」处理。 */
export function fpDiff(a, b) {
  const x = Buffer.from(String(a || ''), 'base64')
  const y = Buffer.from(String(b || ''), 'base64')
  if (!x.length || x.length !== y.length) return null
  let s = 0
  for (let k = 0; k < x.length; k++) s += Math.abs(x[k] - y[k])
  return s / (x.length * 255)
}

/** 两个指纹的「逐格最大差」（0..1）：64 格里差得最凶的那一格。R1 的闸门口径——
 *  小面积的真实运动（弹窗、移动的小块）只动少数几格，平均差会被整幅摊薄（60×60 的块平均下来
 *  只有 0.012，被当成「同一幅」）；最大差盯住变化的那几格，噪声（每格都在轻微抖）和真实运动
 *  在这里分得开：暗场噪声 ≤0.0118、移动红块候选 0.204–0.212。
 *  输入不是同长度的指纹返回 null——调用方当「没有指纹」处理。 */
export function fpMaxDiff(a, b) {
  const x = Buffer.from(String(a || ''), 'base64')
  const y = Buffer.from(String(b || ''), 'base64')
  if (!x.length || x.length !== y.length) return null
  let m = 0
  for (let k = 0; k < x.length; k++) m = Math.max(m, Math.abs(x[k] - y[k]))
  return m / 255
}

function run(bin, args, { timeout = 120000, maxBytes = 64 * 1024 * 1024, text = false } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    const chunks = []
    let size = 0
    let err = ''
    let done = false
    const finish = (fn, v) => {
      if (done) return
      done = true
      clearTimeout(timer)
      fn(v)
    }
    const timer = setTimeout(() => {
      try {
        p.kill()
      } catch {}
      finish(reject, Object.assign(new Error('FFMPEG_TIMEOUT'), { code: 'FFMPEG_TIMEOUT' }))
    }, timeout)
    p.stdout.on('data', (d) => {
      size += d.length
      if (size > maxBytes) {
        try {
          p.kill()
        } catch {}
        return finish(reject, Object.assign(new Error('FFMPEG_OUTPUT_TOO_LARGE'), { code: 'FFMPEG_FAILED' }))
      }
      chunks.push(d)
    })
    p.stderr.on('data', (d) => {
      if (err.length < 8192) err += String(d)
    })
    p.on('error', (e) => finish(reject, Object.assign(new Error('FFMPEG_FAILED: ' + String((e && e.message) || e)), { code: 'FFMPEG_FAILED' })))
    p.on('close', (code) => {
      if (code !== 0) {
        const tail = err.split('\n').find((l) => l.trim()) || 'exit ' + code
        return finish(reject, Object.assign(new Error('FFMPEG_FAILED: ' + tail.slice(0, 200)), { code: 'FFMPEG_FAILED' }))
      }
      const buf = Buffer.concat(chunks)
      finish(resolve, text ? buf.toString('utf8') : buf)
    })
  })
}

/** 时长（秒）。读不到返回 0。 */
export async function probeDuration(file) {
  const fp = Ff.findFfprobe()
  if (!fp) return 0
  try {
    const out = await run(fp, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', file], {
      timeout: 15000,
      text: true,
    })
    const n = Number(String(out).trim())
    return Number.isFinite(n) && n > 0 ? n : 0
  } catch {
    return 0
  }
}

/**
 * 逐帧变化序列。fps 越低越快，时间分辨率也越粗。
 * ffmpeg 把画面缩成 64×36 RGB 从 stdout 流出来，边收边算，不整段缓存。
 */
export async function detectCells(file, { fps = 5, from = 0, to = 0, timeout = 240000 } = {}) {
  const ff = Ff.findFfmpeg()
  if (!ff) throw Object.assign(new Error('FFMPEG_MISSING'), { code: 'FFMPEG_MISSING' })
  const frameBytes = GRID.w * GRID.h * 3
  const vf = `fps=${fps},scale=${GRID.w}:${GRID.h}:flags=area,format=rgb24`
  /* 只扫一段：-ss/-t 放在 -i 前面（快速定位）；序列里的时间从这一段的开头起算 */
  const win = Number(from) > 0 || Number(to) > 0 ? ['-ss', String(Math.max(0, Number(from) || 0)), ...(Number(to) > Number(from) ? ['-t', String(Number(to) - (Number(from) || 0))] : [])] : []
  const args = ['-hide_banner', '-nostats', '-v', 'error', ...win, '-i', file, '-an', '-sn', '-vf', vf, '-f', 'rawvideo', '-']
  return await new Promise((resolve, reject) => {
    const p = spawn(ff, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    const series = []
    let pending = Buffer.alloc(0)
    let prev = null
    let n = 0
    let err = ''
    let done = false
    const finish = (fn, v) => {
      if (done) return
      done = true
      clearTimeout(timer)
      fn(v)
    }
    const timer = setTimeout(() => {
      try {
        p.kill()
      } catch {}
      finish(reject, Object.assign(new Error('FFMPEG_TIMEOUT'), { code: 'FFMPEG_TIMEOUT' }))
    }, timeout)
    p.stdout.on('data', (d) => {
      pending = pending.length ? Buffer.concat([pending, d]) : d
      while (pending.length >= frameBytes) {
        const cur = pending.subarray(0, frameBytes)
        pending = pending.subarray(frameBytes)
        if (prev) {
          const dd = cellDiff(prev, cur)
          series.push({ t: +(n / fps).toFixed(3), mean: dd.mean, maxCell: dd.maxCell, fp: fpFromRgb(cur) })
        }
        prev = Buffer.from(cur) // subarray 会随 pending 被回收，留一份拷贝
        n++
      }
    })
    p.stderr.on('data', (d) => {
      if (err.length < 8192) err += String(d)
    })
    p.on('error', (e) => finish(reject, Object.assign(new Error('FFMPEG_FAILED: ' + String((e && e.message) || e)), { code: 'FFMPEG_FAILED' })))
    p.on('close', (code) => {
      if (code !== 0 && !series.length) {
        const tail = err.split('\n').find((l) => l.trim()) || 'exit ' + code
        return finish(reject, Object.assign(new Error('FFMPEG_FAILED: ' + tail.slice(0, 200)), { code: 'FFMPEG_FAILED' }))
      }
      finish(resolve, series)
    })
  })
}

/** 扫的长度越长扫得越稀：一分钟内 10fps（细看一小段），10 分钟内 5fps，30 分钟内 2fps，再长 1fps。 */
export function scanFpsFor(seconds) {
  return seconds <= 60 ? 10 : seconds <= 600 ? 5 : seconds <= 1800 ? 2 : 1
}

/* ------------------------------------------------------------------ */
/* 2. 分配：抽哪几个时刻（纯函数）                                      */
/* ------------------------------------------------------------------ */

/**
 * 输入：时长 + 逐帧 scene 分；输出：要抽的时刻（带理由）、镜头表、事件表。
 *
 *   shot  每个镜头开头取一张（镜头太多就均匀挑）
 *   end   有过变化、又够长的镜头，结尾再取一张
 *   event 非切点的"突然变了一下"（弹窗、提示条），取变完之后的样子
 *   fill  还有名额时，优先给"活动量大、已有图少"的镜头补；静止镜头不补
 */
export function planFrames({ duration, series, budget, opts } = {}) {
  const o = { ...STORYBOARD_DEFAULTS, ...(opts || {}) }
  const D = Number(duration)
  const N = clamp(Math.round(Number(budget) || o.budget), 1, o.maxBudget)
  if (!(D > 0)) return { frames: [], shots: [], events: [], fillSkipped: 0, mode: 'none' }
  /* 最小间隔随"每格平均管多少秒"缩放：整片 40 秒 / 12 格 ≈ 3.3 秒一格，保持默认；
     只看 7 秒 / 8 格 ≈ 0.9 秒一格，间隔就得跟着变细，不然要了 8 格只给 4 格 */
  const per = D / N
  const minGap = Math.min(o.minGapSec, Math.max(0.2, per * 0.5))
  const fillGap = Math.min(o.minFillSecPerFrame, Math.max(0.4, per * 0.8))

  /* 序列是 [{t, mean, maxCell, fp?}]（0..255 的平均绝对差），这里统一换成 0..1；指纹原样带上 */
  const s = (Array.isArray(series) ? series : [])
    .filter((x) => x && Number.isFinite(x.t) && Number.isFinite(x.mean) && Number.isFinite(x.maxCell) && x.t >= 0 && x.t <= D + 0.5)
    .map((x) => ({ t: x.t, mean: x.mean / 255, local: x.maxCell / 255, fp: typeof x.fp === 'string' && x.fp.length ? x.fp : null }))
    .sort((a, b) => a.t - b.t)

  /* 没有任何 scene 数据（ffmpeg 没跑成）：退回均匀抽，并如实标出来 */
  if (s.length < 3) {
    const frames = []
    for (let i = 0; i < N; i++) frames.push({ t: r2(((i + 0.5) / N) * D), why: 'uniform', shot: 0 })
    return { frames, shots: [{ a: 0, b: D, activity: 0 }], events: [], fillSkipped: 0, mode: 'uniform' }
  }

  /* ---- 切点：scene 分够高；太近的只留分高的 ---- */
  let cuts = s.filter((x) => x.mean >= o.cutMean && x.t > 0.3 && x.t < D - 0.3)
  const keptCuts = []
  for (const c of cuts.slice().sort((a, b) => b.mean - a.mean)) {
    if (keptCuts.some((k) => Math.abs(k.t - c.t) < o.minShotSec)) continue
    keptCuts.push(c)
  }
  cuts = keptCuts.sort((a, b) => a.t - b.t)
  const edges = [0, ...cuts.map((c) => c.t), D]
  const shots = []
  for (let i = 0; i < edges.length - 1; i++) shots.push({ a: edges[i], b: edges[i + 1], activity: 0 })

  /* ---- 事件：不是切点、但比"这个镜头平时的跳动"突出得多 ----
     基线按镜头各算各的（片头的"平静"和小球满屏跑的"平静"不是一回事）；镜头太短就用全片基线。
     两个通道并用：整幅平均抓"弹窗/提示条"，单格最大抓"小块闪一下"。 */
  const cutTimes = cuts.map((c) => c.t)
  const nearCut = (t, sec) => cutTimes.some((ct) => Math.abs(ct - t) < sec)
  const shotOf = (t) => shots.findIndex((q) => t >= q.a && t < q.b)
  const usable = s.map((x, i) => i).filter((i) => !nearCut(s[i].t, 0.15))
  const groups = shots.map(() => [])
  for (const i of usable) {
    const k = shotOf(s[i].t)
    if (k >= 0) groups[k].push(i)
  }
  const baseOf = (idxs, field, floor) => robustSigma(idxs.map((i) => s[i][field]), { floor, rel: 0 })
  const gMean = baseOf(usable, 'mean', o.meanSigmaFloor)
  const gLocal = baseOf(usable, 'local', o.localSigmaFloor)
  const evAll = []
  const isEvent = new Set()
  groups.forEach((idxs) => {
    const bm = idxs.length >= 10 ? baseOf(idxs, 'mean', o.meanSigmaFloor) : gMean
    const bl = idxs.length >= 10 ? baseOf(idxs, 'local', o.localSigmaFloor) : gLocal
    for (const i of idxs) {
      const x = s[i]
      if (x.t <= 0.3 || x.t >= D - 0.2 || x.mean >= o.cutMean) continue
      const zm = (x.mean - bm.med) / bm.sigma
      const zl = (x.local - bl.med) / bl.sigma
      const byMean = zm >= o.eventZ && x.mean >= o.eventMeanFloor
      const byLocal = zl >= o.eventZ && x.local >= o.eventLocalFloor
      if (!byMean && !byLocal) continue
      isEvent.add(i)
      evAll.push({ t: x.t, z: Math.max(byMean ? zm : 0, byLocal ? zl : 0), by: byMean && byLocal ? 'both' : byMean ? 'mean' : 'local', mean: x.mean, local: x.local })
    }
  })
  evAll.sort((a, b) => b.z - a.z)
  const events = []
  for (const e of evAll) {
    if (events.some((k) => Math.abs(k.t - e.t) < 2.0)) continue
    events.push(e)
  }
  const nEvents = Math.min(events.length, Math.floor(N / 3))
  const eventPick = events.slice(0, nEvents).sort((a, b) => a.t - b.t)

  /* ---- 活动量：镜头里"平时"的变化（事件和切点自己不算，免得一次弹窗把整个镜头判成活跃） ----
     按采样率折算到 5fps 的口径：同一段画面，10fps 的采样点多一倍，总和不该跟着翻倍。 */
  const dts = []
  for (let i = 1; i < s.length; i++) dts.push(s[i].t - s[i - 1].t)
  dts.sort((a, b) => a - b)
  const fpsEst = dts.length && dts[dts.length >> 1] > 0 ? 1 / dts[dts.length >> 1] : 5
  const fpsScale = 5 / Math.max(0.5, fpsEst)
  groups.forEach((idxs, k) => {
    let sum = 0
    for (const i of idxs) if (!isEvent.has(i)) sum += s[i].local
    shots[k].activity = +(sum * fpsScale).toFixed(4)
  })

  /* ---- 取：先镜头，再事件，再补 ---- */
  const frames = []
  /* 候选点 t 处的指纹（离 t 最近的那帧采样）。没有指纹数据（旧缓存、外部序列）时返回 null，
     后面的重复闸门因此全部短路——行为和从前一致。 */
  const hasFp = s.some((x) => x.fp)
  const fpOfT = (t) => {
    if (!hasFp) return null
    let lo = 0
    let hi = s.length - 1
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1
      if (s[mid].t <= t) lo = mid
      else hi = mid
    }
    const c = Math.abs(s[lo].t - t) <= Math.abs(s[hi].t - t) ? s[lo] : s[hi]
    return c && c.fp ? c.fp : null
  }
  const add = (t, why, shotIdx) => {
    const tt = r2(clamp(t, 0, Math.max(0, D - 0.1)))
    /* 同一个镜头里才按 minGapSec 判重复；隔着切点的两张（上一镜头的结尾、下一镜头的开头）
       本来就是两个画面，只要别近到几乎同一帧。留一点浮点余量，别被 0.7999999 误杀。 */
    if (frames.some((f) => Math.abs(f.t - tt) < (f.shot === shotIdx ? minGap - 1e-6 : 0.25))) return false
    frames.push({ t: tt, why, shot: shotIdx, fp: fpOfT(tt) })
    return true
  }
  const shotAt = (t) => {
    const i = shots.findIndex((q) => t >= q.a && t < q.b)
    return i < 0 ? shots.length - 1 : i
  }

  const shotBudget = Math.max(1, N - eventPick.length)
  let shotIdxs = shots.map((_, i) => i)
  if (shotIdxs.length > shotBudget) {
    /* 镜头比名额多：均匀挑，首尾必在 */
    const pick = new Set()
    for (let k = 0; k < shotBudget; k++) pick.add(Math.round((k * (shots.length - 1)) / Math.max(1, shotBudget - 1)))
    shotIdxs = [...pick].sort((a, b) => a - b)
  }
  for (const i of shotIdxs) {
    const sh = shots[i]
    add(sh.a + Math.min(o.settleSec, (sh.b - sh.a) / 2), 'shot', i)
  }
  for (const e of eventPick) add(e.t + o.eventAfterSec, 'event', shotAt(e.t))

  /* end：镜头里有过变化、又够长，就取结尾一张——进度条走完、列表加载完、弹窗关掉之后的样子。
     只看开头那张，模型会以为这个镜头"停在了 0%"。静止镜头开头和结尾一样，不取。 */
  for (let i = 0; i < shots.length && frames.length < N; i++) {
    const sh = shots[i]
    if (sh.b - sh.a < o.endMinShotSec || sh.activity / (sh.b - sh.a) < o.staticPerSec) continue
    add(sh.b - o.settleSec, 'end', i)
  }

  /* fill：边际收益 = 活动量 / (已有图数 + 1)；静止镜头、已经够碎的镜头不补。
     补格闸门（0.7.1）：镜头一直在动、但没有新信息时（暗场噪声、缓慢平移的纯色），
     按活动量补出来的格子会几乎一样——实机 17 秒暗场片「12 格里 7 格几乎一样」就是这个病。
     现在补之前先看指纹：这个镜头已选的格子里有和候补点看起来同一幅的（逐格最大差 < fillDupDiff）
     → 这镜头这一轮记为「拦下」，换别的镜头试；全都拦下就少抽，不拿重复帧凑数。
     只有 fill 过闸门：镜头开头 / 结尾 / 事件的优先级不变。 */
  const countIn = (i) => frames.filter((f) => f.shot === i).length
  const looksSame = (t, shotIdx) => {
    const fp = fpOfT(t)
    if (!fp) return false
    for (const f of frames) {
      if (f.shot !== shotIdx || !f.fp) continue
      const d = fpMaxDiff(f.fp, fp)
      if (d != null && d < o.fillDupDiff) return true
    }
    return false
  }
  const largestGapMid = (i) => {
    const sh = shots[i]
    const pts = [sh.a, ...frames.filter((f) => f.shot === i).map((f) => f.t), sh.b].sort((a, b) => a - b)
    let gi = 0
    for (let k = 0; k < pts.length - 1; k++) if (pts[k + 1] - pts[k] > pts[gi + 1] - pts[gi]) gi = k
    return (pts[gi] + pts[gi + 1]) / 2
  }
  const blocked = new Set()
  let fillSkipped = 0
  while (frames.length < N) {
    let best = -1
    let bestGain = 0
    let bestMid = 0
    for (let i = 0; i < shots.length; i++) {
      const sh = shots[i]
      const len = sh.b - sh.a
      if (len <= 0) continue
      if (sh.activity / len < o.fillPerSec) continue
      const n = countIn(i)
      if (len / (n + 1) < fillGap) continue
      const gain = sh.activity / (n + 1)
      if (gain <= bestGain) continue
      const mid = largestGapMid(i)
      if (blocked.has(i) || looksSame(mid, i)) {
        if (!blocked.has(i)) {
          blocked.add(i)
          fillSkipped++
        }
        continue
      }
      bestGain = gain
      best = i
      bestMid = mid
    }
    if (best < 0) break
    if (!add(bestMid, 'fill', best)) break
  }

  frames.sort((a, b) => a.t - b.t)
  return {
    /* 指纹是内部数据，不漏进对外结果 */
    frames: frames.map(({ t, why, shot }) => ({ t, why, shot })),
    shots: shots.map((q) => ({ a: r2(q.a), b: r2(q.b), activity: q.activity })),
    events: events.slice(0, 6).map((e) => ({ t: r2(e.t), by: e.by, z: +e.z.toFixed(1) })),
    fillSkipped, // 被指纹闸门拦下补格的镜头数；预算里没用掉的名额 = budget − frames.length
    mode: 'planned',
  }
}

/* ------------------------------------------------------------------ */
/* 3. 画：把这几个时刻拼成一张图（一次 ffmpeg 调用）                     */
/* ------------------------------------------------------------------ */

/** 找一个能给 drawtext 用的字体。找不到就不贴时间标签（说明文字里仍有对照表）。 */
export function findFont() {
  const cands = []
  if (process.env.REWIND_FONT) cands.push(process.env.REWIND_FONT)
  if (process.platform === 'win32') {
    const w = process.env.WINDIR || 'C:\\Windows'
    cands.push(path.join(w, 'Fonts', 'arial.ttf'), path.join(w, 'Fonts', 'segoeui.ttf'), path.join(w, 'Fonts', 'msyh.ttc'))
  } else if (process.platform === 'darwin') {
    cands.push('/System/Library/Fonts/Supplemental/Arial.ttf', '/System/Library/Fonts/Helvetica.ttc', '/Library/Fonts/Arial.ttf')
  } else {
    cands.push(
      '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
      '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
      '/usr/share/fonts/dejavu/DejaVuSans.ttf',
      '/usr/share/fonts/TTF/DejaVuSans.ttf',
      '/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf',
    )
  }
  for (const c of cands) {
    try {
      if (fs.statSync(c).isFile()) return c
    } catch {}
  }
  return null
}

/** drawtext 的 fontfile 参数转义：反斜杠换斜杠，冒号前加反斜杠。
 *  B1（02A）：单引号按 filtergraph 规则转义（结束引号 + 转义引号的写法）——旧实现不转义引号，
 *  REWIND_FONT 带引号时 fontfile 的引号配对会破，滤镜串整段错位。 */
export function escapeFontPath(p) {
  return String(p).replace(/\\/g, '/').replace(/'/g, "'\\''").replace(/:/g, '\\:')
}

export function labelOf(i, t) {
  /* 注意：不放冒号和百分号，省得再转义 */
  return `#${i + 1}  ${t.toFixed(1)}s`
}

/** 格子怎么排：格数 → 列数。 */
export function colsFor(n) {
  return n <= 3 ? Math.max(1, n) : n <= 6 ? 3 : n <= 12 ? 4 : 5
}

/** 画板尺寸。vw/vh 是"显示方向"的宽高（带旋转的片子要先对调）。 */
export function sheetGeometry(n, vw, vh, { cellW = STORYBOARD_DEFAULTS.cellW, sheetW = STORYBOARD_DEFAULTS.sheetW, pad = 4 } = {}) {
  const cols = colsFor(n)
  const rows = Math.ceil(n / cols)
  const w = Math.max(160, even(Math.min(cellW, Math.floor((sheetW - pad * (cols - 1)) / cols))))
  const h = Math.max(90, even(Math.round((w * (vh || 9)) / (vw || 16))))
  return { cols, rows, cellW: w, cellH: h, pad, width: cols * w + (cols - 1) * pad, height: rows * h + (rows - 1) * pad }
}

/**
 * 拼分镜图，返回 JPEG Buffer。
 * 用 ffmpeg 的 xstack 一次拼完；贴时间标签用 drawtext，失败（没 libfreetype／字体坏了）
 * 就不带标签重来一次——标签是方便，不是必需，说明文字里有"第几格 = 第几秒"。
 */
export async function renderSheet(file, frames, { vw, vh, cellW, font = findFont(), timeout = 120000 } = {}) {
  const ff = Ff.findFfmpeg()
  if (!ff) throw Object.assign(new Error('FFMPEG_MISSING'), { code: 'FFMPEG_MISSING' })
  if (!frames.length) throw Object.assign(new Error('NO_FRAMES'), { code: 'NO_FRAMES' })
  const g = sheetGeometry(frames.length, vw, vh, { cellW })

  const build = (withLabels) => {
    const args = ['-hide_banner', '-nostats', '-v', 'error']
    const parts = []
    frames.forEach((f, i) => {
      args.push('-ss', String(f.t), '-i', file)
      let chain = `[${i}:v]scale=${g.cellW}:${g.cellH}`
      if (withLabels && font) {
        const fs_ = Math.max(12, Math.round(g.cellW / 17))
        chain += `,drawtext=fontfile='${escapeFontPath(font)}':text='${labelOf(i, f.t)}':x=6:y=6:fontsize=${fs_}:fontcolor=white:box=1:boxcolor=black@0.65:boxborderw=4`
      }
      parts.push(`${chain}[v${i}]`)
    })
    let last = 'v0'
    if (frames.length > 1) {
      const layout = frames.map((_, i) => `${(i % g.cols) * (g.cellW + g.pad)}_${Math.floor(i / g.cols) * (g.cellH + g.pad)}`).join('|')
      parts.push(`${frames.map((_, i) => `[v${i}]`).join('')}xstack=inputs=${frames.length}:layout=${layout}:fill=black[out]`)
      last = 'out'
    }
    args.push('-filter_complex', parts.join(';'), '-map', `[${last}]`, '-frames:v', '1', '-pix_fmt', 'yuvj420p', '-c:v', 'mjpeg', '-q:v', '3', '-f', 'image2pipe', '-')
    return args
  }

  let labeled = !!font
  let buf
  try {
    buf = await run(ff, build(labeled), { timeout })
  } catch (e) {
    if (!labeled) throw e
    labeled = false
    buf = await run(ff, build(false), { timeout })
  }
  if (!buf || !buf.length) throw Object.assign(new Error('FFMPEG_FAILED: empty sheet'), { code: 'FFMPEG_FAILED' })
  return { jpg: buf, labeled, ...g }
}

/* ------------------------------------------------------------------ */
/* 4. 总装                                                              */
/* ------------------------------------------------------------------ */

/** 显示方向的宽高：ffprobe 给的是编码宽高，带 90/270 度旋转的要对调。 */
export function displaySize(info, rotation) {
  const r = Math.abs(Number(rotation) || 0) % 360
  return r === 90 || r === 270 ? { vw: info.height, vh: info.width } : { vw: info.width, vh: info.height }
}

/**
 * 分镜总装：探测 → 逐帧 scene 分 → 分配 → 拼图。
 * 返回 { jpg, frames[], shots[], events[], duration, mode, labeled, cols, rows, scanFps, ms }。
 */
export async function storyboard(file, { budget, from, to, rotation = 0, series: given, detect = detectCells, render = renderSheet, cellW } = {}) {
  const t0 = Date.now()
  const total = await probeDuration(file)
  if (!(total > 0)) throw Object.assign(new Error('NO_DURATION'), { code: 'NO_DURATION' })
  if (total > STORYBOARD_DEFAULTS.maxSec) throw Object.assign(new Error('DURATION_TOO_LONG'), { code: 'DURATION_TOO_LONG' })

  /* 只看一段：时间窗夹进 [0, total]，planFrames 在窗内按 0 起算，出来再加回偏移 */
  const hasWin = Number.isFinite(Number(from)) || Number.isFinite(Number(to))
  const w0 = hasWin ? clamp(Number(from) || 0, 0, total) : 0
  const w1 = hasWin ? clamp(Number.isFinite(Number(to)) ? Number(to) : total, 0, total) : total
  if (hasWin && !(w1 - w0 >= 1)) throw Object.assign(new Error('BAD_RANGE'), { code: 'BAD_RANGE' })
  const span = w1 - w0

  const info = await Ff.probe(file)
  if (!(info.width > 0 && info.height > 0)) throw Object.assign(new Error('NO_VIDEO'), { code: 'NO_VIDEO' })
  const { vw, vh } = displaySize(info, rotation)

  const scanFps = scanFpsFor(span)
  let series = given || []
  let scanError = ''
  if (!given) {
    try {
      series = await detect(file, hasWin ? { fps: scanFps, from: w0, to: w1 } : { fps: scanFps })
    } catch (e) {
      scanError = String((e && e.message) || e).slice(0, 160)
    }
  }
  const plan = planFrames({ duration: span, series, budget })
  const off = (t) => +(t + w0).toFixed(2)
  const frames = plan.frames.map((f) => ({ ...f, t: off(f.t) }))
  const shots = plan.shots.map((q) => ({ ...q, a: off(q.a), b: off(q.b) }))
  const events = plan.events.map((e) => ({ ...e, t: off(e.t) }))
  const sheet = await render(file, frames, { vw, vh, cellW })
  return {
    ...plan,
    frames,
    shots,
    events,
    series,
    jpg: sheet.jpg,
    labeled: sheet.labeled,
    cols: sheet.cols,
    rows: sheet.rows,
    duration: total,
    window: hasWin ? { from: w0, to: w1 } : null,
    scanFps,
    scanError,
    width: vw,
    height: vh,
    ms: Date.now() - t0,
  }
}

/** 清理：watch 目录里超过 days 天的文件。 */
export function sweepDir(dir, days = 7) {
  try {
    const limit = Date.now() - days * 86400000
    for (const n of fs.readdirSync(dir)) {
      const p = path.join(dir, n)
      try {
        const st = fs.statSync(p)
        if (st.isFile() && st.mtimeMs < limit) fs.unlinkSync(p)
      } catch {}
    }
  } catch {}
}

