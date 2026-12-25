/**
 * 回看 · ffmpeg 后端
 *
 * 有了 ffmpeg，抽单帧 / 裁剪可以精确到帧（不依赖浏览器 seek 的关键帧），
 * 而且 frame/crop 不再需要启动浏览器。这里只做「抽一帧 → PNG dataURL」这一件事，
 * 返回结构和 browser.mjs 的 W.frame / W.crop 对齐，调用方无感知。
 *
 * 输出走 stdout（-f image2pipe -c:v png -），不落临时文件——
 * 本机某些目录（Documents/Temp 等）ffmpeg 会写不进去，落盘不可靠。
 *
 * 探测顺序：REWIND_FFMPEG 环境变量 → PATH 里的 ffmpeg → ~/ffmpeg/bin
 * 找不到就返回 null，调用方回退浏览器。
 */

import { spawn, spawnSync } from 'node:child_process'
import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'

let ffmpegPath

function even(n) {
  return n - (n % 2)
}

/** 探测本机 ffmpeg：找到返回可执行路径，找不到返回 null。结果缓存。 */
export function findFfmpeg() {
  if (ffmpegPath !== undefined) return ffmpegPath
  const candidates = []
  if (process.env.REWIND_FFMPEG) candidates.push(process.env.REWIND_FFMPEG)
  candidates.push('ffmpeg')
  if (process.platform === 'win32') {
    candidates.push(path.join(os.homedir(), 'ffmpeg', 'bin', 'ffmpeg.exe'))
  } else {
    candidates.push(path.join('/usr', 'local', 'bin', 'ffmpeg'))
    candidates.push(path.join('/usr', 'bin', 'ffmpeg'))
  }
  for (const c of candidates) {
    try {
      /* B3：模块加载期同步探测阻塞启动，候选全挂时 ffmpeg+ffprobe 各叠一次。超时 3000→1500：
         正常候选 <100ms 返回，砍半只是收紧坏候选的兜底（02A B3 的最小改法，不动惰性化）。 */
      const r = spawnSync(c, ['-version'], { encoding: 'utf8', timeout: 1500, windowsHide: true })
      if (r.status === 0 && /ffmpeg version/i.test(r.stdout || '')) {
        ffmpegPath = c
        return c
      }
    } catch {
      /* 试下一个 */
    }
  }
  ffmpegPath = null
  return null
}

let ffprobeChecked

/** 探测同目录的 ffprobe：只有 ffmpeg 没有 ffprobe 的机器上，没宽高时就读不出分辨率。 */
export function findFfprobe() {
  if (ffprobeChecked !== undefined) return ffprobeChecked
  const ff = findFfmpeg()
  if (!ff) {
    ffprobeChecked = null
    return null
  }
  const name = process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe'
  const beside = path.isAbsolute(ff) ? path.join(path.dirname(ff), name) : null
  const candidates = beside ? [beside, 'ffprobe'] : ['ffprobe']
  for (const c of candidates) {
    try {
      const r = spawnSync(c, ['-version'], { encoding: 'utf8', timeout: 1500, windowsHide: true })
      if (r.status === 0 && /ffprobe version/i.test(r.stdout || '')) {
        ffprobeChecked = c
        return c
      }
    } catch {
      /* 试下一个 */
    }
  }
  ffprobeChecked = null
  return null
}

const ffprobePath = () => findFfprobe()

/** 跑一个子进程，收 stdout（二进制）。用异步 spawn：同步版会把 DSH 主线程卡住最长 60 秒。 */
function run(ff, args, { timeout = 60000, maxBytes = 64 * 1024 * 1024, text = false } = {}) {
  return new Promise((resolve, reject) => {
    let p
    try {
      p = spawn(ff, args, { windowsHide: true })
    } catch (e) {
      return reject(new Error('FFMPEG_SPAWN_FAILED: ' + String((e && e.message) || e)))
    }
    const out = []
    let size = 0
    let err = ''
    let settled = false
    const finish = (fn, v) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      fn(v)
    }
    const timer = setTimeout(() => {
      try {
        p.kill('SIGKILL')
      } catch {}
      finish(reject, new Error('FFMPEG_TIMEOUT'))
    }, timeout)
    p.stdout.on('data', (d) => {
      size += d.length
      if (size > maxBytes) {
        try {
          p.kill('SIGKILL')
        } catch {}
        finish(reject, new Error('FFMPEG_TOO_BIG'))
        return
      }
      out.push(d)
    })
    p.stderr.on('data', (d) => {
      if (err.length < 8192) err += String(d)
    })
    p.on('error', (e) => finish(reject, new Error('FFMPEG_FAILED: ' + String((e && e.message) || e))))
    p.on('close', (code) => {
      if (code !== 0) {
        const tail = String(err || '').split('\n').find((l) => l.trim()) || 'exit ' + code
        return finish(reject, new Error('FFMPEG_FAILED: ' + tail.slice(0, 200)))
      }
      const buf = Buffer.concat(out)
      finish(resolve, text ? buf.toString('utf8') : buf)
    })
  })
}

/** 抽一帧 PNG。失败抛 FFMPEG_FAILED。 */
async function runPng(ff, args) {
  const buf = await run(ff, args)
  if (!buf || !buf.length) throw new Error('FFMPEG_FAILED: empty stdout')
  return buf
}

const probeCache = new Map()

/** 用 ffprobe 读分辨率（带缓存，key = 路径 + size + mtime）。 */
export async function probe(file) {
  const fp = ffprobePath()
  if (!fp) throw Object.assign(new Error('FFPROBE_MISSING'), { code: 'FFPROBE_MISSING' })
  let key = file
  try {
    const st = fs.statSync(file)
    key = `${file}|${st.size}|${st.mtimeMs}`
  } catch {}
  if (probeCache.has(key)) return probeCache.get(key)
  let out = ''
  try {
    out = await run(
      fp,
      ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'default=noprint_wrappers=1', file],
      { timeout: 15000, text: true },
    )
  } catch (e) {
    if (String(e.message).includes('FFPROBE')) throw e
    throw Object.assign(new Error('FFPROBE_FAILED: ' + String(e.message || e)), { code: 'FFPROBE_FAILED' })
  }
  const w = /width=(\d+)/.exec(out)
  const h = /height=(\d+)/.exec(out)
  const info = { width: w ? Number(w[1]) : 0, height: h ? Number(h[1]) : 0 }
  if (info.width && info.height) probeCache.set(key, info)
  return info
}

/** 抽一帧。scale 相对原分辨率（和浏览器 W.frame 一致）。width/height 缺省时用 ffprobe 探测。 */
export async function frame(file, { at, scale = 1, width = 0, height = 0 }) {
  const ff = findFfmpeg()
  if (!ff) throw Object.assign(new Error('FFMPEG_MISSING'), { code: 'FFMPEG_MISSING' })
  const info = width && height ? { width, height } : await probe(file)
  const w = Math.max(2, even(Math.round(info.width * scale)))
  const h = Math.max(2, even(Math.round(info.height * scale)))
  const buf = await runPng(ff, ['-ss', String(at), '-i', file, '-frames:v', '1', '-vf', `scale=${w}:${h}`, '-f', 'image2pipe', '-c:v', 'png', '-'])
  return { dataUrl: `data:image/png;base64,${buf.toString('base64')}`, width: w, height: h }
}

/** 裁一块。region 是 0~1 比例（和浏览器 W.crop 一致），输出像素源区域在 source 里。 */
export async function crop(file, { at, region, scale = 1, width = 0, height = 0 }) {
  const ff = findFfmpeg()
  if (!ff) throw Object.assign(new Error('FFMPEG_MISSING'), { code: 'FFMPEG_MISSING' })
  const info = width && height ? { width, height } : await probe(file)
  const vw = info.width
  const vh = info.height
  const sx = Math.max(0, Math.min(vw - 2, even(Math.round(region.x * vw))))
  const sy = Math.max(0, Math.min(vh - 2, even(Math.round(region.y * vh))))
  const sw = Math.max(2, even(Math.min(vw - sx, Math.round(region.w * vw))))
  const sh = Math.max(2, even(Math.min(vh - sy, Math.round(region.h * vh))))
  const dw = Math.max(2, even(Math.round(sw * scale)))
  const dh = Math.max(2, even(Math.round(sh * scale)))
  const buf = await runPng(ff, ['-ss', String(at), '-i', file, '-frames:v', '1', '-vf', `crop=${sw}:${sh}:${sx}:${sy},scale=${dw}:${dh}`, '-f', 'image2pipe', '-c:v', 'png', '-'])
  return { dataUrl: `data:image/png;base64,${buf.toString('base64')}`, width: dw, height: dh, source: { x: sx, y: sy, w: sw, h: sh } }
}

/** 这个视频有没有音轨：true 有 / false 没有 / null 探不到（ffprobe 缺失或读不了）。
 *  供 rewind_listen 在抽音轨前先判断，没音轨就干净地报 NO_AUDIO。 */
export async function probeAudio(file) {
  const fp = ffprobePath()
  if (!fp) return null
  try {
    const out = await run(
      fp,
      ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', file],
      { timeout: 15000, text: true },
    )
    return /audio/i.test(out)
  } catch {
    return null
  }
}

/** 抽 [from, to] 这一段音轨，输出 16k 单声道 WAV 的 Buffer（走 stdout，不落盘）。
 *  -ss 在 -i 前是输入 seek（音频上样本级准确），-t 是输出时长，两者一起正好框住 [from,to]。 */
export async function extractAudio(file, { from, to }) {
  const ff = findFfmpeg()
  if (!ff) throw Object.assign(new Error('FFMPEG_MISSING'), { code: 'FFMPEG_MISSING' })
  const dur = Math.max(0.2, Number(to) - Number(from))
  const args = ['-ss', String(from), '-i', file, '-t', String(dur), '-vn', '-ac', '1', '-ar', '16000', '-f', 'wav', '-']
  const timeout = Math.max(30000, Math.round(dur * 1000) * 5)
  let buf
  try {
    buf = await run(ff, args, { timeout, maxBytes: 64 * 1024 * 1024 })
  } catch (e) {
    const msg = String((e && e.message) || e)
    /* 没有音轨时 ffmpeg 会报 "does not contain any stream" / "Output file does not contain any stream"，
       统一归到 NO_AUDIO，别让模型看到一堆 ffmpeg 原文。 */
    if (/does not contain any stream|at least one output|Stream map|no audio/i.test(msg)) {
      throw Object.assign(new Error('NO_AUDIO'), { code: 'NO_AUDIO' })
    }
    throw e
  }
  if (!buf || buf.length < 44) throw Object.assign(new Error('NO_AUDIO'), { code: 'NO_AUDIO' })
  return buf
}

/** 文本字幕编码名（ffprobe 的 codec_name）。图形字幕（PGS/DVD/DVB）不在里面。 */
const TEXT_SUBTITLE_CODECS = new Set([
  'subrip',
  'srt',
  'ass',
  'ssa',
  'mov_text',
  'webvtt',
  'text',
  'hdmv_text_subtitle',
  'microdvd',
  'subviewer',
  'subviewer1',
  'sami',
  'realtext',
  'jacosub',
  'mpl2',
  'pjs',
  'vplayer',
])

export function isTextSubtitleCodec(codec) {
  const c = String(codec || '').toLowerCase()
  return TEXT_SUBTITLE_CODECS.has(c) || /text|subrip|ass|ssa|mov_text|webvtt/.test(c)
}

/** 读源视频标称帧率。读不到返回 null，不猜。 */
export async function probeFps(file) {
  const fp = ffprobePath()
  if (!fp) return null
  try {
    const out = await run(
      fp,
      ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=r_frame_rate,avg_frame_rate', '-of', 'csv=p=0', file],
      { timeout: 15000, text: true },
    )
    /* V3 修复①（对照小D验收 §1.5.1）：优先 avg_frame_rate（真实平均帧率）——
     * 旧版取 csv 第一列 r_frame_rate，VFR 片会虚高/虚低（59 帧的片报 240）。
     * r_frame_rate 只当回退。 */
    const cols = String(out || '').split('\n')[0].trim().split(',')
    const pick = (s) => {
      const m = /^(\d+)\s*\/\s*(\d+)$/.exec(String(s || '').trim())
      if (m && Number(m[2]) > 0) {
        const v = Number(m[1]) / Number(m[2])
        if (Number.isFinite(v) && v > 0) return +v.toFixed(3)
      }
      const n = Number(s)
      return Number.isFinite(n) && n > 0 ? +n.toFixed(3) : null
    }
    const avg = pick(cols[1])
    if (avg != null) return avg
    return pick(cols[0])
  } catch {
    return null
  }
}

/** 数一数容器里到底有几条字幕轨，并给每条轨的序号 / 编码 / 语言 / 是不是文本。
 *  给 subtitle 的"只读了第 N 条轨（共 M 条）"和「按轨选」用：
 *  只有 1 条就不提；2 条以上必须说——不然"这条轨里没有"会被说成"片子里没有"。
 *  读不到（没 ffprobe / 读不了）就返回 null：宁可不说，也不能说错。 */
const subtitleTrackCache = new Map()
export async function probeSubtitleTracks(file) {
  const fp = ffprobePath()
  if (!fp) return null
  let key = file
  try {
    const st = fs.statSync(file)
    key = `${file}|${st.size}|${st.mtimeMs}`
  } catch {}
  if (subtitleTrackCache.has(key)) return subtitleTrackCache.get(key)
  let out = ''
  try {
    out = await run(
      fp,
      ['-v', 'error', '-select_streams', 's', '-show_streams', '-of', 'json', file],
      { timeout: 15000, text: true },
    )
  } catch {
    return null
  }
  let streams = []
  try {
    streams = JSON.parse(out).streams || []
  } catch {
    return null
  }
  const tracks = streams.map((s, ord) => ({
    ord,
    streamIndex: Number.isFinite(Number(s.index)) ? Number(s.index) : null,
    codec: String(s.codec_name || ''),
    lang: String(s.tags?.language || ''),
    title: String(s.tags?.title || ''),
    text: isTextSubtitleCodec(s.codec_name),
  }))
  const info = {
    count: tracks.length,
    textCount: tracks.filter((t) => t.text).length,
    firstText: tracks.findIndex((t) => t.text),
    tracks,
  }
  subtitleTrackCache.set(key, info)
  return info
}

/** 取内嵌字幕轨的第 track 条（0 开始），输出 SRT 文本（走 stdout）。
 *  没有字幕轨统一归到 NO_SUBTITLE；图形字幕归 NO_TEXT_SUBTITLE，别让模型看到 ffmpeg 原文。 */
export async function extractSubtitleStream(file, { track = 0, timeout = 60000 } = {}) {
  const ff = findFfmpeg()
  if (!ff) throw Object.assign(new Error('FFMPEG_MISSING'), { code: 'FFMPEG_MISSING' })
  const ord = Math.max(0, Math.round(Number(track) || 0))
  try {
    return await run(
      ff,
      ['-v', 'error', '-i', file, '-map', `0:s:${ord}`, '-c:s', 'srt', '-f', 'srt', '-'],
      { timeout, text: true, maxBytes: 16 * 1024 * 1024 },
    )
  } catch (e) {
    const msg = String((e && e.message) || e)
    if (/Subtitle encoding currently only possible from text to text or bitmap to bitmap/i.test(msg)) {
      throw Object.assign(new Error('NO_TEXT_SUBTITLE'), { code: 'NO_TEXT_SUBTITLE' })
    }
    if (/matches no streams|does not contain any stream|Stream map|no subtitle|Subtitle encoding/i.test(msg)) {
      throw Object.assign(new Error('NO_SUBTITLE'), { code: 'NO_SUBTITLE' })
    }
    throw e
  }
}

/** 把一个字幕文件（srt/vtt/ass/ssa）转成 SRT 文本（走 stdout）。 */
export async function convertSubtitleFile(file, { timeout = 30000 } = {}) {
  const ff = findFfmpeg()
  if (!ff) throw Object.assign(new Error('FFMPEG_MISSING'), { code: 'FFMPEG_MISSING' })
  return run(ff, ['-v', 'error', '-i', file, '-c:s', 'srt', '-f', 'srt', '-'], {
    timeout,
    text: true,
    maxBytes: 16 * 1024 * 1024,
  })
}

export const __internal = { findFfmpeg, findFfprobe, probe, probeAudio, extractAudio }
