/**
 * 回看 · 索引 JSON v1
 *
 * 目的：把一次索引从「插件私有缓存」变成「别的工具也能读的交换格式」。
 * 只装检索需要的东西：源身份、媒体信息、粗扫参数、镜头、字幕、候选事件。
 *
 * 约定写死：
 *   - 时间统一秒（浮点）；region 统一 0~1；metadata 用 UTC ISO；
 *   - 旧缓存不迁移、不猜；读到 version 不认识就拒绝事件；
 *   - v1 内加字段不升版本，读方忽略不认识的字段；破坏性变更才 v2。
 */

export const INDEX_SCHEMA = 'dsh-rewind.index'
export const INDEX_VERSION = 1
export const FINGERPRINT_SCOPE = 'size+head1MB+tail1MB'

const num = (v, fallback = null) => {
  const n = Number(v)
  return Number.isFinite(n) ? +n.toFixed(3) : fallback
}

function regionOf(r) {
  if (!r) return null
  const x = num(r.x)
  const y = num(r.y)
  const w = num(r.w)
  const h = num(r.h)
  if ([x, y, w, h].some((v) => v == null) || w <= 0 || h <= 0) return null
  return { x, y, w, h }
}

function subtitleBlock(idx) {
  if (!idx) {
    return { status: 'not_checked', source: 'none', file: null, track: null, encoding: null, tracks: null, cues: [] }
  }
  const cues = (Array.isArray(idx.cues) ? idx.cues : [])
    .map((c) => ({ start: num(c.start), end: num(c.end), text: String(c.text || '') }))
    .filter((c) => c.start != null && c.end != null && c.text)
  const status =
    cues.length > 0
      ? 'ready'
      : idx.reason === 'NO_FFMPEG' || idx.reason === 'NOT_TEXT'
        ? 'unavailable'
        : 'none'
  return {
    status,
    source: idx.source || 'none',
    file: idx.sidecar || null,
    track: idx.track == null ? null : Number(idx.track),
    encoding: idx.encoding || null,
    tracks: idx.tracks ? { count: Number(idx.tracks.count) || 0, textCount: Number(idx.tracks.textCount) || 0 } : null,
    cues,
  }
}

function shotsBlock(meta, chapters) {
  const ch = chapters || meta.chapters
  if (ch && Array.isArray(ch.cuts)) {
    return {
      status: 'ready',
      fps: num(ch.fps, 10),
      cuts: ch.cuts.map((x) => num(x)).filter((x) => x != null),
    }
  }
  return { status: 'not_generated', fps: 10, cuts: [] }
}

/**
 * @param {object} meta 插件 meta.json 的当前内容
 * @param {object} opts
 * @param {object|null} opts.subtitles loadSubtitleIndex 的结果
 * @param {object|null} opts.chapters meta.chapters
 * @param {string} opts.generatedAt
 * @param {string} opts.generator 例如 dsh-rewinded/0.6.0
 */
export function buildIndexJson(meta, { subtitles = null, chapters = null, generatedAt = new Date().toISOString(), generator = '' } = {}) {
  const m = meta || {}
  const events = (Array.isArray(m.events) ? m.events : []).map((ev, i) => ({
    id: ev.id || `E${i + 1}`,
    start: num(ev.from ?? ev.start ?? ev.t),
    end: num(ev.to ?? ev.end ?? ev.t),
    t: num(ev.t ?? ev.from ?? ev.start),
    kind: ev.kind || 'change',
    z: num(ev.z),
    refined: !!ev.refined,
    region: regionOf(ev.region),
  }))
  const a = m.analysis
  return {
    schema: INDEX_SCHEMA,
    version: INDEX_VERSION,
    generatedAt,
    generator,
    source: {
      handle: m.short || '',
      fingerprint: m.full || '',
      fingerprintScope: FINGERPRINT_SCOPE,
      path: m.source || '',
      size: Number.isFinite(Number(m.size)) ? Number(m.size) : null,
      mtimeMs: Number.isFinite(Number(m.mtimeMs)) ? Math.round(Number(m.mtimeMs)) : null,
    },
    video: {
      duration: num(m.duration),
      width: num(m.width),
      height: num(m.height),
      fps: num(m.fps),
    },
    index: {
      sampledFps: num(m.sampledFps, 1),
      frames: num(m.frames, 0),
      quick: !!m.quick,
    },
    analysis: a
      ? {
          type: a.type || 'unknown',
          median: num(a.median),
          probedSec: num(a.probedSec),
          sampled: !!a.sampled,
          cuts: num(a.cuts),
        }
      : null,
    shots: shotsBlock(m, chapters),
    subtitles: subtitleBlock(subtitles),
    events,
  }
}
