/**
 * 回看 · 转写（耳朵）的纯数学部分
 *
 * 和 chapters.mjs 一样：这里一行 I/O 都没有。
 * 只做两件纯事：把全片切成一段段（planChunks）、把转写句和镜头表对上（fuseWithShots）。
 * 真正抽音轨、调 whisper、写盘的活都在 index.js / asr.mjs / ffmpeg.mjs。
 */

import { fmtTime } from './chapters.mjs'

export const TRANSCRIBE_DEFAULTS = {
  /* 每段转写多少秒。120s 对齐 rewind_listen 单窗上限；更小续听更细、更费模型加载。 */
  chunkSec: 120,
  /* 全片转写结果最多存多少句（防超长，超出截断并报 truncated） */
  maxSegments: 2000,
  /* 列表默认/上限 */
  listDefault: 80,
  listMax: 500,
  /* 每段墙钟估多少秒（含抽音轨 + 模型加载 + 转写）。保守估。 */
  secPerChunk: { tiny: 8, base: 14, small: 45 },
}

/** 按实际用的模型生成边界说明（0.2.1 验收时发现写死了 base）。 */
export function limitsNote(model = 'base') {
  const m = String(model || 'base')
  return (
    `本地 whisper ${m} 模型，中文/日文都够用但不完美（谐音会误听）；` +
    '引擎声、音乐、多人同时说话会变差或漏；分块边界处的一句话可能被截成两截。'
  )
}

/** 旧常量保留给老引用（默认模型）。新代码用 limitsNote(model)。 */
export const TRANSCRIBE_LIMITS_NOTE = limitsNote('base')

/** 把 [0, duration] 切成不重叠的 [from, to] 块。 */
export function planChunks(duration, chunkSec = TRANSCRIBE_DEFAULTS.chunkSec) {
  const dur = Math.max(0, Number(duration) || 0)
  const cs = Math.max(10, Number(chunkSec) || TRANSCRIBE_DEFAULTS.chunkSec)
  const out = []
  for (let from = 0; from < dur - 0.05; from += cs) {
    out.push({ from: +from.toFixed(2), to: +Math.min(dur, from + cs).toFixed(2) })
  }
  return out
}

/** 段数 + 模型 → 墙钟预估（秒）。chunks 给数组或数量都行。 */
export function estimate(chunks, model = 'base') {
  const n = Array.isArray(chunks) ? chunks.length : Math.max(0, Math.floor(Number(chunks)) || 0)
  const per = TRANSCRIBE_DEFAULTS.secPerChunk[model] || TRANSCRIBE_DEFAULTS.secPerChunk.base
  return Math.round(n * per)
}

/** 把转写句按时间对到镜头表：每句标出它落在第几个镜头（-1 = 对不上）。 */
export function fuseWithShots(segments, shots) {
  const segs = (segments || []).slice().sort((a, b) => a.t - b.t)
  const sh = (shots || []).slice().sort((a, b) => a.start - b.start)
  let p = 0
  return segs.map((seg) => {
    while (p < sh.length && sh[p].end <= seg.t) p++
    const shot = p < sh.length && seg.t >= sh[p].start - 0.01 ? sh[p] : null
    return { ...seg, shot: shot ? shot.index : null, shotStart: shot ? shot.start : null }
  })
}

/** 一行转写句：`  [镜头 #12] 0:40.2  文字…`（没有镜头表就省掉镜头那截）。 */
export function fmtLine(seg, withShot = false) {
  const t = fmtTime(seg.t).padStart(6, ' ')
  const tag = withShot && seg.shot != null ? `[镜头 #${seg.shot}] ` : ''
  return `  ${tag}${t}  ${seg.text}`
}

/** 全片转写的进度文案（和 chapters 的 progressLine 一个调性）。 */
export function progressLine({ doneT, duration, elapsedMs, chunksDone, chunksTotal }) {
  const pct = duration > 0 ? Math.min(100, (doneT / duration) * 100) : 0
  const left = Math.max(0, chunksTotal - chunksDone)
  return (
    `转写进度 ${fmtTime(doneT)} / ${fmtTime(duration)}（${pct.toFixed(0)}%）` +
    ` · 还剩 ${left} 段` +
    ` · 已用 ${Math.round(elapsedMs / 1000)} 秒`
  )
}

/**
 * 按词找句子（0.3.0）。
 *
 * 规则很简单，写在文案里让人能预期：
 *   - 空格分开 = 同一句里都要有（AND）；
 *   - `|` 分开 = 任一说法命中就算（OR）；
 *   - 不分大小写，中文按字面包含。
 * 例：`开始` / `开始 第` / `开始|启动|开局`
 */
export function matchSegments(segments, q) {
  const text = String(q || '').trim()
  if (!text) return []
  const alts = text
    .split('|')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((alt) => alt.split(/\s+/).filter(Boolean).map((t) => t.toLowerCase()))
  if (!alts.length) return []
  return (segments || []).filter((seg) => {
    const hay = String(seg.text || '').toLowerCase()
    if (!hay) return false
    return alts.some((tokens) => tokens.every((t) => hay.includes(t)))
  })
}
