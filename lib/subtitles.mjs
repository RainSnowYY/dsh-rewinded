/**
 * 回看 · 字幕索引
 *
 * 目标：让模型能「按台词找秒」——不用翻整片，也不用 ASR。
 *
 * 字幕从哪来：
 *   1. 视频旁边的同名 sidecar：movie.mp4 旁边有 movie.srt / movie.vtt / movie.ass / movie.ssa；
 *   2. 视频内嵌的第一条文本字幕轨（ffmpeg -map 0:s:0 取出来）。
 *
 * 统一成 cues = [{ start, end, text }]（秒），按时间排序。
 * 这里只做纯解析 / 搜索，不 spawn、不落盘；取字幕由 index.js 调 ffmpeg 后把文本递进来。
 */

import fs from 'node:fs'
import path from 'node:path'

export const SIDECAR_EXTS = ['.srt', '.vtt', '.ass', '.ssa']

/* ---------------- 时间 ---------------- */

/** "00:00:05,000" / "00:00:05.000" / "00:05.000" / "00:00:05" → 秒 */
export function parseTimestamp(raw) {
  const s = String(raw || '').trim()
  if (!s) return NaN
  const m = /^(\d{1,3}):(\d{1,2})(?::(\d{1,2}))?[.,]?(\d{0,3})$/.exec(s)
  if (!m) return NaN
  const a = Number(m[1])
  const b = Number(m[2])
  const c = m[3] == null ? null : Number(m[3])
  const ms = Number((m[4] || '0').padEnd(3, '0').slice(0, 3))
  const sec = c == null ? a * 60 + b : a * 3600 + b * 60 + c
  return +(sec + ms / 1000).toFixed(3)
}

/* ---------------- 编码 ---------------- */

/** 字幕文件编码很杂：UTF-8 / UTF-16 / GBK(GB18030) / Big5 都见过。
 *  先看 BOM，再按严格 UTF-8 → GB18030 → Big5 依次试；全失败才退回 UTF-8 替换模式。
 *  返回实际用的编码，索引导出时能写清"为什么没乱码"。 */
export function decodeSubtitleBufferInfo(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || [])
  if (b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) {
    return { text: new TextDecoder('utf-8').decode(b.subarray(3)), encoding: 'utf-8' }
  }
  if (b.length >= 2 && b[0] === 0xff && b[1] === 0xfe) {
    return { text: new TextDecoder('utf-16le').decode(b.subarray(2)), encoding: 'utf-16le' }
  }
  if (b.length >= 2 && b[0] === 0xfe && b[1] === 0xff) {
    return { text: new TextDecoder('utf-16be').decode(b.subarray(2)), encoding: 'utf-16be' }
  }
  for (const enc of ['utf-8', 'gb18030', 'big5']) {
    try {
      return { text: new TextDecoder(enc, { fatal: true }).decode(b), encoding: enc }
    } catch {
      /* 试下一种 */
    }
  }
  return { text: b.toString('utf8'), encoding: 'utf-8-replace' }
}

export function decodeSubtitleBuffer(buf) {
  return decodeSubtitleBufferInfo(buf).text
}

export function readSubtitleFile(file) {
  return readSubtitleFileInfo(file).text
}

/* E1：sidecar 字幕全量读进内存前先设上限（02A E1）——16MB 是正常字幕的几百倍，超过必然是病态文件。 */
const SUBTITLE_MAX_BYTES = 16 * 1024 * 1024

export function readSubtitleFileInfo(file) {
  const st = fs.statSync(file)
  if (st.size > SUBTITLE_MAX_BYTES) {
    throw Object.assign(new Error('SUBTITLE_TOO_BIG: ' + st.size + ' bytes > 16MB'), { code: 'SUBTITLE_TOO_BIG' })
  }
  return decodeSubtitleBufferInfo(fs.readFileSync(file))
}

/* ---------------- 解析 ---------------- */

function stripTags(s) {
  return String(s || '')
    .replace(/\{\\[^}]*\}/g, '') // ASS 覆盖标签 {\an8}、{\pos(...)}
    .replace(/<[^>]+>/g, '') // SRT/VTT 的 <i> <b> <c.foo>
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
}

function parseBlocks(text) {
  const src = String(text || '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
  const cues = []
  for (const block of src.split(/\n{2,}/)) {
    const lines = block.split('\n').filter((l) => l.trim() !== '')
    if (!lines.length) continue
    const ti = lines.findIndex((l) => l.includes('-->'))
    if (ti < 0) continue
    const [rawStart, rawEnd] = lines[ti].split('-->')
    const start = parseTimestamp(rawStart)
    const end = parseTimestamp(String(rawEnd || '').trim().split(/\s+/)[0])
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue
    const textLines = lines
      .slice(ti + 1)
      .map(stripTags)
      .filter(Boolean)
    if (!textLines.length) continue
    cues.push({ start, end, text: textLines.join(' ') })
  }
  cues.sort((x, y) => x.start - y.start || x.end - y.end)
  return cues
}

/** SRT / ASS（ffmpeg 转出来的 SRT 同格式）→ cues */
export function parseSrt(text) {
  return parseBlocks(text)
}

/** WebVTT → cues（WEBVTT 头、NOTE/STYLE 块没有 -->，会被跳过） */
export function parseVtt(text) {
  return parseBlocks(text)
}

/* ---------------- 查找 ---------------- */

function tokensOf(q) {
  return String(q || '')
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .map((t) => t.split('|').map((x) => x.trim()).filter(Boolean))
    .filter((alts) => alts.length)
}

/**
 * 按词找字幕。
 * 空格 = 同一句里都要有；| = 任一说法（和 listen find 一致）。
 * from/to 给了就只看与这段有重叠的字幕。
 */
export function searchCues(cues, q, { limit = 12, from = null, to = null } = {}) {
  const tokens = tokensOf(q)
  const all = Array.isArray(cues) ? cues : []
  const pool = all.filter(
    (c) => (from == null || c.end >= from) && (to == null || c.start <= to),
  )
  if (!tokens.length) return { total: 0, hits: [], tokens: [] }
  const matched = pool.filter((c) => {
    const hay = c.text.toLowerCase()
    return tokens.every((alts) => alts.some((alt) => hay.includes(alt)))
  })
  const lim = Math.max(1, Math.min(50, Math.round(Number(limit) || 12)))
  return { total: matched.length, hits: matched.slice(0, lim), tokens }
}

/* ---------------- 文件 ---------------- */

/** 视频旁边有没有同名字幕：movie.mp4 → movie.srt（优先 srt > vtt > ass > ssa）。 */
export function findSidecar(videoPath) {
  let dir
  let base
  try {
    dir = path.dirname(videoPath)
    base = path.basename(videoPath, path.extname(videoPath)).toLowerCase()
    const names = fs.readdirSync(dir)
    for (const ext of SIDECAR_EXTS) {
      const want = base + ext
      const hit = names.find((n) => n.toLowerCase() === want)
      if (hit) {
        const p = path.join(dir, hit)
        const st = fs.statSync(p)
        if (st.isFile() && st.size > 0) return { path: p, ext, size: st.size, mtimeMs: st.mtimeMs }
      }
    }
  } catch {
    /* 目录读不了就当没有 */
  }
  return null
}

/** 缓存失效判据：版本一致，且 sidecar 没换过（没有 sidecar 时 stamp 为空）。 */
export function sidecarStamp(sidecar) {
  return sidecar ? `${sidecar.path}|${sidecar.size}|${sidecar.mtimeMs}` : ''
}

/* ---------------- 展示 ---------------- */

/** 秒 → "mm:ss.s"（超过 1 小时带小时） */
export function clock(sec) {
  const s = Math.max(0, Number(sec) || 0)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const ss = s % 60
  const ssText = ss < 10 ? '0' + ss.toFixed(1) : ss.toFixed(1)
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ssText}` : `${m}:${ssText}`
}
