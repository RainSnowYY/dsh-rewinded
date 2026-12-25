/**
 * 回看 · 数据落在哪
 *
 * 两样东西分开放（方案第七节）：
 *   中间产物（拼图 / crop / 缩略图）→ cache\   7 天自动清
 *   观看日志（rewind_note 写的）    → notes.jsonl  不清，跟着 handle 走
 *
 * handle 由**文件内容指纹**生成：大小 ＋ 头 1MB ＋ 尾 1MB 的 sha256。
 * 换路径、挪目录都能认回来；内容变了就是一个新 handle。
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const HOME = process.env.REWIND_HOME || path.join(os.homedir(), '.dsh', 'dsh-rewind')
export const CACHE_KEEP_DAYS = 7
const HEAD = 1024 * 1024
const SHORT_RE = /^[0-9a-f]{8}$/i

function safeShort(short) {
  const value = String(short || '')
  return SHORT_RE.test(value) ? value.toLowerCase() : null
}

export function ensureDirs() {
  fs.mkdirSync(HOME, { recursive: true })
}

export function handleDir(short) {
  const s = safeShort(short)
  if (!s) throw new Error('INVALID_HANDLE')
  const root = path.resolve(HOME)
  const dir = path.resolve(root, s)
  if (path.dirname(dir) !== root) throw new Error('INVALID_HANDLE')
  /* A1：句柄目录若被人换成符号链接（Windows 上 junction 同样被 lstat 视作 symlink），
     后续 mkdir/write 会写穿到链接目标。这里 lstat 一次：存在且是链接 → 拒绝。
     HOME 本身若是链接不拦（用户级搬迁数据目录是合法场景），只拦句柄目录这一层。 */
  let st = null
  try { st = fs.lstatSync(dir) } catch {}
  if (st && st.isSymbolicLink()) {
    throw Object.assign(new Error('INVALID_HANDLE: handle dir is a symlink/junction'), { code: 'INVALID_HANDLE' })
  }
  return dir
}
export function cacheDir(short) {
  return path.join(handleDir(short), 'cache')
}
export function notesFile(short) {
  return path.join(handleDir(short), 'notes.jsonl')
}
export function metaFile(short) {
  return path.join(handleDir(short), 'meta.json')
}

/* 章节表扫到一半的东西：进度 ＋ 已经扫出来的逐帧差。
   断点续扫靠这两个文件；扫完了就删掉。 */
export function chaptersProgressFile(short) {
  return path.join(handleDir(short), 'chapters.progress.json')
}
export function chaptersSeriesFile(short) {
  return path.join(handleDir(short), 'chapters.series.jsonl')
}

/* 全片转写（耳朵 M2）的落盘：transcript.jsonl 存每句 {t,end,text}，
   transcript.progress.json 存断点续听状态。 */
export function transcriptFile(short) {
  return path.join(handleDir(short), 'transcript.jsonl')
}
export function transcriptProgressFile(short) {
  return path.join(handleDir(short), 'transcript.progress.json')
}

/* 字幕索引（0.5.0）：sidecar 或内嵌字幕轨解析出的 cues，按 handle 缓存。
   版本或 sidecar 变了就重取，避免旧字幕冒充新文件。 */
export function subtitlesFile(short) {
  return path.join(handleDir(short), 'subtitles.json')
}

/* 索引 JSON v1（导出/交换格式）：不是运行时 meta，是给别的工具读的快照。 */
export function indexFile(short) {
  return path.join(handleDir(short), 'index.json')
}

/** 只读头尾各 1MB，10 分钟的视频也不用把整个文件读一遍 */
export function fingerprint(file) {
  const st = fs.statSync(file)
  const fd = fs.openSync(file, 'r')
  try {
    const headLen = Math.min(HEAD, st.size)
    const head = Buffer.allocUnsafe(headLen)
    fs.readSync(fd, head, 0, headLen, 0)

    const tailLen = Math.min(HEAD, Math.max(0, st.size - headLen))
    const tail = Buffer.allocUnsafe(tailLen)
    if (tailLen) fs.readSync(fd, tail, 0, tailLen, st.size - tailLen)

    const h = crypto.createHash('sha256')
    h.update(String(st.size))
    h.update(head)
    h.update(tail)
    return { full: h.digest('hex'), size: st.size, headLen, tailLen }
  } finally {
    fs.closeSync(fd)
  }
}

export function shortOf(full) {
  return full.slice(0, 8)
}

/* ---------------- meta ---------------- */

export function readMeta(short) {
  try {
    if (!safeShort(short)) return null
    const raw = fs.readFileSync(metaFile(short), 'utf8')
    const m = JSON.parse(raw)
    if (!m || typeof m !== 'object' || !m.full) return null
    return m
  } catch {
    return null
  }
}

export function writeMeta(short, meta) {
  ensureDirs()
  fs.mkdirSync(handleDir(short), { recursive: true })
  const tmp = metaFile(short) + '.' + crypto.randomBytes(4).toString('hex') + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(meta, null, 2))
  fs.renameSync(tmp, metaFile(short))
}

/** 进程重启后按指纹把 handle 认回来 */
export function findByFull(full) {
  ensureDirs()
  for (const name of fs.readdirSync(HOME)) {
    const m = readMeta(name)
    if (m && m.full === full) return m
  }
  return null
}

export function findByShort(short) {
  const s = String(short || '')
  if (!/^[0-9a-f]{6,64}$/i.test(s)) return null
  const m = readMeta(s)
  if (m) return m
  /* 评审 2026-11-14：注释说"允许只给前几位"，但以前只有 8 位（文件名）和 64 位（完整）
     能命中，中间长度会 miss。这里补上任意 6~63 位前缀匹配。 */
  if (s.length === 64) return findByFull(s) || null
  ensureDirs()
  const want = s.toLowerCase()
  for (const name of fs.readdirSync(HOME)) {
    const mm = readMeta(name)
    if (mm && typeof mm.full === 'string' && mm.full.toLowerCase().startsWith(want)) return mm
  }
  return null
}

/* ---------------- 缓存 ---------------- */

export function sweepCache(maxAgeDays = CACHE_KEEP_DAYS) {
  ensureDirs()
  const cutoff = Date.now() - maxAgeDays * 86400000
  let removed = 0
  for (const name of fs.readdirSync(HOME)) {
    if (!safeShort(name)) continue
    const dir = cacheDir(name)
    let ents = []
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of ents) {
      if (!e.isFile()) continue
      const p = path.join(dir, e.name)
      try {
        if (fs.statSync(p).mtimeMs < cutoff) {
          fs.rmSync(p, { force: true })
          removed++
        }
      } catch {}
    }
  }
  return removed
}

export function cacheBytes(short) {
  const dir = cacheDir(short)
  let total = 0
  try {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.isFile()) total += fs.statSync(path.join(dir, e.name)).size
    }
  } catch {}
  return total
}

/** dataURL → 文件。返回实际字节数 */
export function savePng(short, name, dataUrl) {
  const dir = cacheDir(short)
  fs.mkdirSync(dir, { recursive: true })
  const b64 = String(dataUrl).replace(/^data:image\/png;base64,/, '')
  const buf = Buffer.from(b64, 'base64')
  const p = path.join(dir, safeName(name) + '.png')
  fs.writeFileSync(p, buf)
  return { path: p, bytes: buf.length }
}

function safeName(s) {
  return String(s)
    .replace(/[\\/:*?"<>|\s]+/g, '_')
    .slice(0, 80)
}

/* ---------------- 观看日志 ---------------- */

export function appendNote(short, rec) {
  ensureDirs()
  fs.mkdirSync(handleDir(short), { recursive: true })
  fs.appendFileSync(notesFile(short), JSON.stringify(rec) + '\n')
}

export function readNotes(short) {
  try {
    return fs
      .readFileSync(notesFile(short), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        try {
          return JSON.parse(l)
        } catch {
          return null
        }
      })
      .filter(Boolean)
  } catch {
    return []
  }
}

export function forget(short) {
  const s = safeShort(short)
  if (!s) return { removed: false }
  const dir = handleDir(s)
  if (!fs.existsSync(dir)) return { removed: false }
  fs.rmSync(dir, { recursive: true, force: true })
  return { removed: true }
}

/* ---------------- 小文件读写（章节表的进度/序列） ---------------- */

export function readJson(file) {
  try {
    const m = JSON.parse(fs.readFileSync(file, 'utf8'))
    return m && typeof m === 'object' ? m : null
  } catch {
    return null
  }
}

/** 先写临时文件再 rename：中途被杀不会留半个 JSON */
export function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = file + '.' + crypto.randomBytes(4).toString('hex') + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(obj))
  fs.renameSync(tmp, file)
}

export function appendJsonl(file, rows) {
  if (!rows || !rows.length) return
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.appendFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n')
}

export function readJsonl(file) {
  try {
    return fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        try {
          return JSON.parse(l)
        } catch {
          return null
        }
      })
      .filter((x) => x && Number.isFinite(x.t))
  } catch {
    return []
  }
}

export function removeFile(file) {
  try {
    fs.rmSync(file, { force: true })
  } catch {}
}
