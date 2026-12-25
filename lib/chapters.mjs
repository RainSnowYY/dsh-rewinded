/**
 * 回看 · 章节表（镜头边界）的纯数学部分
 *
 * 和 scan.mjs 一样：这里一行 I/O 都没有。
 * 输入是 10fps 全片扫描出来的 [{t, mean, maxCell}]，输出是切点表和镜头表。
 *
 * 只认「硬切」：一帧之内整幅画面换了。
 * 淡入淡出、溶解、滑变（gradual）认不出来，返回文案里要说清。
 *
 * 三条判定（缺一不可，都是为了在"全屏都在动"的片子里不报假切点）：
 *   1. 绝对够大      mean ≥ cutFloor（默认 22，0~255 的平均差）
 *   2. 相对周围够突出  mean ≥ cutRatio × 邻域中位数（默认 1.6 倍）
 *   3. 前后都要掉回来  mean[i-1] ≤ 0.6 × mean[i] 且 mean[i+1] ≤ 0.6 × mean[i]
 *      第 3 条前一半排"持续运动"的最后一下（前面几帧本来就高），后一半排闪光/闪白/闪黑
 *      （闪光只亮一帧，回来那一帧的差和去的那一帧差不多大）；
 *      真硬切前后都是稳定画面，两个邻居立刻掉到 1~3。
 *      代价：持续 0.3 秒以上的渐变转场、以及紧贴高速运动发生的切点会被这条挡掉
 *      —— 认不出比认错好。
 *
 * 为什么不用 z 分数当主判据（0.1.4 实测改的）：
 *   WRC 那种 2~4 秒切一次机位的片子，10fps 下画面常态差 p50=17.6、p90=34.5。
 *   在这么高的"底噪"里算局部 MAD，sigma 会被高速运动本身撑大，真切点反而 z 低
 *   （实测 240 秒里 59 个真切点，z≥8 只剩 11 个，z≥3 还剩 44 个）。
 *   真正把切点和运动分开的是第 3 条"前后都掉回来"：真切的 spike ≈ 2.6~17，
 *   高速运动里的假峰 ≈ 1.1~1.2。所以 z 只留作可选的弱门槛（cutZ:0 = 关）。
 */

export const CHAPTER_DEFAULTS = {
  fps: 10,
  /* 每块扫多少秒的视频。6 秒 @10fps = 60 帧 ≈ 4 秒墙钟：
     小块是为了让并发的 probe 最多等这一小块，不会一等五分钟。 */
  chunkSec: 6,
  /* 判定 */
  cutFloor: 22,
  cutRatio: 1.6,
  cutZ: 0, // 0 = 不用 z（理由见文件头）；想收紧可以给 3~4
  localWin: 45, // 邻域每边 45 帧 = 9 秒（@10fps）
  skipNear: 3, // 算邻域中位数时挖掉自己 ±3 帧，免得切点把自己抬上去
  minGapSec: 0.25,
  /* 上限 */
  maxFrames: 9000, // 10fps 下 15 分钟；×40ms ≈ 6 分钟墙钟
  maxScanMinutes: 12,
  msPerFrameGuess: 40, // 本机实测 14~27 ms/帧（分段扫，缓存热）；估得保守一点
  /* 列表 */
  listDefault: 40,
  listMax: 200,
}

export const CHAPTER_LIMITS_NOTE = '只认硬切；淡入淡出/溶解不认；闪一帧的闪光会被第 3 条判定挡掉。'

/* ---------------- 基础 ---------------- */

export function frameCount(durationSec, fps) {
  return Math.max(2, Math.floor((Number(durationSec) || 0) * (Number(fps) || 0)))
}

export function clampInt(n, lo, hi) {
  return Math.max(lo, Math.min(hi, Math.round(Number(n) || 0)))
}

function medianOf(arr) {
  if (!arr.length) return 0
  const a = arr.slice().sort((x, y) => x - y)
  const m = a.length >> 1
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2
}

/** 邻域中位数 / MAD，挖掉自己附近 skipNear 帧（切点不能当自己的基线） */
function localStats(v, i, win, skipNear) {
  const lo = Math.max(0, i - win)
  const hi = Math.min(v.length - 1, i + win)
  const buf = []
  for (let j = lo; j <= hi; j++) {
    if (Math.abs(j - i) <= skipNear) continue
    buf.push(v[j])
  }
  const med = medianOf(buf)
  const mad = medianOf(buf.map((x) => Math.abs(x - med)))
  return { med, mad, n: buf.length }
}

/* ---------------- 切点 ---------------- */

/**
 * series: [{ t, mean, maxCell }]，必须按 t 升序、等间隔
 * 返回 [{ t, mean, z, ratio }]
 */
export function detectCuts(series, opts = {}) {
  const o = { ...CHAPTER_DEFAULTS, ...opts }
  const v = series.map((s) => Number(s.mean) || 0)
  const n = v.length
  if (n < 5) return []

  const cands = []
  for (let i = 1; i < n - 1; i++) {
    if (v[i] < o.cutFloor) continue
    /* 局部最大（同分也算，避免平台期漏掉） */
    if (v[i] < v[i - 1] || v[i] < v[i + 1]) continue
    /* 前后都要掉回来：前一半挡持续运动的最后一下，后一半挡闪光 */
    if (v[i - 1] > 0.6 * v[i] || v[i + 1] > 0.6 * v[i]) continue

    const { med, mad } = localStats(v, i, o.localWin, o.skipNear)
    const sigma = Math.max(mad * 1.4826, o.cutFloor * 0.05, 0.05)
    const ratio = v[i] / Math.max(0.5, med)
    const z = (v[i] - med) / sigma
    if (ratio < o.cutRatio) continue
    if (o.cutZ > 0 && z < o.cutZ) continue
    cands.push({ t: series[i].t, mean: +v[i].toFixed(1), z: +z.toFixed(1), ratio: +ratio.toFixed(2) })
  }

  /* 0.25 秒内的只留最突出的一个（同一个切点被相邻两帧各抓一次） */
  cands.sort((a, b) => b.z - a.z)
  const kept = []
  for (const c of cands) {
    if (kept.some((k) => Math.abs(k.t - c.t) < o.minGapSec)) continue
    kept.push(c)
  }
  kept.sort((a, b) => a.t - b.t)
  return kept
}

/* ---------------- 镜头 ---------------- */

/** 切点 → 镜头表：0 开头、时长收尾，相邻首尾相接 */
export function buildShots(cuts, duration) {
  const dur = Math.max(0, Number(duration) || 0)
  const ts = (cuts || [])
    .map((c) => Number(c.t))
    .filter((t) => Number.isFinite(t) && t > 0.08 && t < dur - 0.08)
    .sort((a, b) => a - b)
  const pts = [0, ...ts, dur]
  const shots = []
  for (let i = 0; i < pts.length - 1; i++) {
    const start = pts[i]
    const end = pts[i + 1]
    shots.push({
      index: i + 1,
      start: +start.toFixed(2),
      end: +end.toFixed(2),
      dur: +(end - start).toFixed(2),
    })
  }
  return shots
}

/** 从镜头表里均匀抽最多 n 个（首尾必留）；总览图一格一个镜头用 */
export function sampleShots(shots, n) {
  const list = (shots || []).slice()
  const max = Math.max(1, Math.floor(Number(n)) || 1)
  if (list.length <= max) return list
  const out = []
  const step = list.length / max
  for (let i = 0; i < max; i++) out.push(list[Math.min(list.length - 1, Math.floor(i * step))])
  return out
}

export function summarize(shots) {
  if (!shots || !shots.length) {
    return { count: 0, median: 0, mean: 0, min: null, max: null, under1s: 0 }
  }
  const durs = shots.map((s) => s.dur)
  const total = durs.reduce((a, b) => a + b, 0)
  let min = shots[0]
  let max = shots[0]
  for (const s of shots) {
    if (s.dur < min.dur) min = s
    if (s.dur > max.dur) max = s
  }
  return {
    count: shots.length,
    median: +medianOf(durs).toFixed(2),
    mean: +(total / shots.length).toFixed(2),
    min,
    max,
    under1s: durs.filter((d) => d < 1).length,
  }
}

/* ---------------- 文案 ---------------- */

export function fmtTime(t) {
  const s = Math.max(0, Number(t) || 0)
  const m = Math.floor(s / 60)
  const r = s - m * 60
  return `${m}:${r < 10 ? '0' : ''}${r.toFixed(1)}`
}

export function fmtDuration(sec) {
  const s = Math.max(0, Number(sec) || 0)
  if (s < 90) return `${s.toFixed(0)} 秒`
  return `${Math.floor(s / 60)} 分 ${Math.round(s % 60)} 秒`
}

/**
 * 表体：一行一个镜头。
 * 默认最多 listDefault 行；from/to 只列这一段里的镜头（但镜头编号仍是全片的）。
 */
export function formatTable(shots, { from, to, limit } = {}) {
  const lo = Number.isFinite(Number(from)) ? Number(from) : null
  const hi = Number.isFinite(Number(to)) ? Number(to) : null
  const pick = (shots || []).filter((s) => (lo == null || s.end > lo) && (hi == null || s.start < hi))
  const max = clampInt(limit ?? CHAPTER_DEFAULTS.listDefault, 1, CHAPTER_DEFAULTS.listMax)
  const shown = pick.slice(0, max)
  const lines = shown.map(
    (s) => `  ${String(s.index).padStart(3, ' ')}  ${fmtTime(s.start).padStart(6, ' ')}   ${s.dur.toFixed(1)}s`,
  )
  return {
    lines,
    shown: shown.length,
    total: (shots || []).length,
    matched: pick.length,
    truncated: pick.length > shown.length,
  }
}

/** 扫之前给个诚实的预估 */
export function estimate({ frames, msPerFrame }) {
  const ms = frames * (msPerFrame || CHAPTER_DEFAULTS.msPerFrameGuess)
  return { seconds: Math.round(ms / 1000), text: fmtDuration(Math.round(ms / 1000)) }
}

/** 增量合并 series：按 t 去重、保序（断点续扫和跨块拼接都用它） */
export function mergeSeries(target, incoming, { afterT = -Infinity, eps = 1e-6 } = {}) {
  let added = 0
  let lastT = target.length ? target[target.length - 1].t : afterT
  for (const p of incoming || []) {
    if (!p || !Number.isFinite(p.t)) continue
    if (p.t <= afterT + eps) continue
    if (p.t <= lastT + eps) continue
    target.push({ t: +Number(p.t).toFixed(3), mean: Number(p.mean) || 0, maxCell: Number(p.maxCell) || 0 })
    lastT = p.t
    added++
  }
  return added
}

/** 扫的时候每隔几块报一次，这是那一行 */
export function progressLine({ doneT, duration, elapsedMs, framesDone, msPerFrame }) {
  const pct = duration > 0 ? Math.min(100, (doneT / duration) * 100) : 0
  const remainFrames = Math.max(0, frameCount(duration, CHAPTER_DEFAULTS.fps) - framesDone)
  const remainSec = msPerFrame > 0 ? (remainFrames * msPerFrame) / 1000 : 0
  return (
    `扫到 ${fmtTime(doneT)} / ${fmtTime(duration)}（${pct.toFixed(0)}%）` +
    ` · 已用 ${fmtDuration(elapsedMs / 1000)}` +
    (msPerFrame > 0 ? ` · 约 ${msPerFrame.toFixed(0)} ms/帧，预计还剩 ${fmtDuration(remainSec)}` : '')
  )
}
