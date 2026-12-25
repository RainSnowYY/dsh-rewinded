/**
 * dsh-rewinded —— 回看
 *
 * 让模型能"回到任意一秒、放大任意一块"地看视频，而不是拿到一堆互不相干的截图。
 *
 * 架构三段（方案第四节，缺一不可）：
 *   粗扫  —— 全片 1fps、320×180、6×4 分格最大差，找候选窗口
 *   精扫  —— 只在候选窗口 ±2 秒内加密，确认起止时刻
 *   读取  —— 按原分辨率 crop 一块 PNG，交给宿主 read_image
 *
 * 三条写死在代码里的诚实：
 *   1. 拼图读不出字。crop 是必经步骤，不是可选。
 *   2. 小面积文字变化抓不到。每次返回都自报这个盲区。
 *   3. 时间只有一个时钟：video.currentTime。不引入第二套。
 *
 * 本机没有 ffmpeg，解码走一个看不见的 Edge 页面（见 lib/browser.mjs）。
 */

import fs from 'node:fs'
import path from 'node:path'

import { Decoder } from './lib/browser.mjs'
import { FfmpegDecoder, pickDecoder } from './lib/decode-ffmpeg.mjs'
import * as S from './lib/scan.mjs'
import * as C from './lib/chapters.mjs'
import * as Store from './lib/store.mjs'
import * as Ff from './lib/ffmpeg.mjs'
import * as Asr from './lib/asr.mjs'
import * as Tx from './lib/transcript.mjs'
import * as Sub from './lib/subtitles.mjs'
import * as Ocr from './lib/ocr.mjs'
import * as Idx from './lib/indexJson.mjs'
import * as SB from './lib/storyboard.mjs'
import { detectRotation, SUPPORTED_EXT, REJECT_EXT } from './lib/rotate.mjs'

export const name = 'dsh-rewinded'
export const inject = ['tools']

const VERSION = '0.8.0'
const BAD = {
  NO_SOURCE: 'BAD_SOURCE',
  MOVED: 'SOURCE_MOVED',
  BAD_HANDLE: 'HANDLE_NOT_FOUND',
  INDEXING: 'INDEXING',
  BAD_RANGE: 'BAD_RANGE',
  RANGE_TOO_LARGE: 'RANGE_TOO_LARGE',
  UNSUPPORTED: 'UNSUPPORTED_FORMAT',
  ROTATED: 'ROTATED_VIDEO',
  SEEK: 'SEEK_FAILED',
  BROWSER: 'BROWSER_MISSING',
  TOO_LONG: 'DURATION_TOO_LONG',
  BUSY: 'BUSY',
  CH_TOO_LONG: 'CHAPTERS_TOO_LONG',
  CH_MISSING: 'CHAPTERS_MISSING',
  NO_AUDIO: 'NO_AUDIO',
  AUDIO_UNSUPPORTED: 'AUDIO_UNSUPPORTED',
  WHISPER_MISSING: 'WHISPER_MISSING',
}

/** 本机有没有 ffmpeg：有的话 frame/crop 走它（精确到帧、不依赖浏览器），没有回退浏览器。
    ffprobe 单独探一次——只有 ffmpeg、没有 ffprobe 的机器上，没给宽高就读不出分辨率（评审 2026-11-14 的 P2）。 */
const ffmpeg = Ff.findFfmpeg()
const ffprobe = ffmpeg ? Ff.findFfprobe() : null
/** 解码后端（R2 接线）：选择集中在 lib/decode-ffmpeg.mjs 的 pickDecoder（可单测）。
    默认仍走看不见的 Edge（lib/browser.mjs，= 0.7.0 行为）；REWIND_DECODER=ffmpeg 且
    ffmpeg、ffprobe 都在时才切 FfmpegDecoder；开关打开但缺任一工具 → 回退浏览器、不抛错
    （只有 ffmpeg 没有 ffprobe 的机器不许从「能跑」变 FFPROBE_MISSING）。
    两套的七个方法、字段名、错误码对齐，调用方无感知。 */
const decoder = pickDecoder({ env: process.env, ffmpeg, ffprobe }) === 'ffmpeg' ? new FfmpegDecoder() : new Decoder()
/** ffmpeg 当场坏了（解码失败／超时／没有 ffprobe）就记住，这一段会话里别再撞第二次 */
let ffBroken = ''
Store.ensureDirs()
try {
  Store.sweepCache()
} catch {}
/* 分镜图（rewind_watch）放在自己的目录里，和 handle 缓存互不相干；同样 7 天自动清 */
const WATCH_DIR = path.join(Store.HOME, 'watch')
try {
  fs.mkdirSync(WATCH_DIR, { recursive: true })
  SB.sweepDir(WATCH_DIR, Store.CACHE_KEEP_DAYS)
} catch {}

/** short → 运行时状态 */
const live = new Map()
let jobChain = Promise.resolve()
/** 耳朵（转写）也串行：whisper 加载 base 模型 + 转写都是重活，两条同时跑会抢 CPU/内存。 */
let listenChain = Promise.resolve()

const err = (code, text) => ({ ok: false, error: code, text })
const fmt = (n, d = 1) => (Number.isFinite(n) ? n.toFixed(d) : '?')
const mmss = (t) => {
  const s = Math.max(0, Number(t) || 0)
  const m = Math.floor(s / 60)
  const r = s - m * 60
  return `${m}:${r < 10 ? '0' : ''}${r.toFixed(1)}`
}

function entry(short) {
  return live.get(short) || null
}

/** 指纹 → 运行时条目；磁盘上有 meta 的直接认回来 */
function fromDisk(short, meta) {
  const e = {
    short,
    full: meta.full,
    source: meta.source,
    meta,
    status: 'ready',
    error: null,
    loaded: false,
  }
  live.set(short, e)
  return e
}

async function ensureLoaded(e) {
  if (e.loaded && e.epoch === decoder.epoch) return e
  if (!fs.existsSync(e.source)) {
    throw Object.assign(new Error('SOURCE_MOVED'), { code: BAD.MOVED })
  }
  /* open 的返回（时长/宽高）本来是随手丢掉的；留一份给索引任务在扫描前先做时长闸门 */
  e.openInfo = await decoder.open(e.short, e.source)
  e.loaded = true
  e.epoch = decoder.epoch
  return e
}

/** 浏览器空闲退出 / 页面崩了之后，视频元素会一起没掉：这里补一次重载再重试 */
async function withVideo(e, fn) {
  await ensureLoaded(e)
  try {
    return await fn()
  } catch (x) {
    const msg = String(x && x.message)
    if (msg.includes('HANDLE_NOT_LOADED') || msg.includes('Evaluation failed')) {
      e.loaded = false
      await ensureLoaded(e)
      return await fn()
    }
    throw x
  }
}

/* ------------------------------------------------------------------ */
/* 索引（粗扫 + 精扫），同一时刻只跑一条                                 */
/* ------------------------------------------------------------------ */

function enqueue(fn) {
  const run = jobChain.then(fn, fn)
  jobChain = run.catch(() => {})
  return run
}

async function indexJob(e) {
  const short = e.short
  const file = e.source
  const t0 = Date.now()

  try {
    if (!fs.existsSync(file)) throw Object.assign(new Error('SOURCE_MOVED'), { code: BAD.MOVED })
    await ensureLoaded(e)

    /* 时长闸门提前到扫描之前：超限的片子一帧都不该扫。
       以前要等整片粗扫完才在这里面被拒——3 小时片会先把整个扫描过程
       白白跑完（ffmpeg 路径还把整段原始帧流缓存在内存里，实测峰值 ~1.9GB，
       见交付\B1-内存优化\内存分析.md），才报 DURATION_TOO_LONG。 */
    const openDur = Number(e.openInfo && e.openInfo.duration) || 0
    if (openDur > S.DEFAULTS.maxDurationSec) {
      throw Object.assign(new Error('DURATION_TOO_LONG'), { code: BAD.TOO_LONG })
    }

    const coarse = await withVideo(e, () =>
      decoder.scan(short, {
        fps: S.DEFAULTS.scanFps,
        w: S.DEFAULTS.scanW,
        h: S.DEFAULTS.scanH,
        gw: S.DEFAULTS.gridW,
        gh: S.DEFAULTS.gridH,
        /* 0.3.0：把每一格的差也留下来——只存进内存，不落 meta，别让 meta.json 变胖 */
        cells: true,
      }),
    )

    const duration = coarse.duration
    if (duration > S.DEFAULTS.maxDurationSec) {
      throw Object.assign(new Error('DURATION_TOO_LONG'), { code: BAD.TOO_LONG })
    }
    if (coarse.frames > S.DEFAULTS.maxScanFrames) {
      throw Object.assign(new Error('DURATION_TOO_LONG'), { code: BAD.TOO_LONG })
    }

    /* 三路合一：整体变化（老一路）+ 某一格比自己平时（cell）+ 某一块比周围突出（lead）。
       后两路是 0.3.0 补的，专门救"整屏都在动"的片子——以前那种片子只能报 0 个候选。 */
    const grid = { gridW: S.DEFAULTS.gridW, gridH: S.DEFAULTS.gridH }
    const peaks = S.pickPeaks(coarse.series, grid)
    const cellPeaks = S.pickCellPeaks(coarse.series, grid)
    const allPeaks = S.dedupePeaks([...peaks, ...cellPeaks], grid)
    const quick = !!e.quick
    const windows = quick ? [] : S.planWindows(allPeaks, duration)
    const events = S.buildEvents(allPeaks, duration)

    /* 内容分型。先用 1fps 序列判"画面是不是一直在动"（免费）：
       实测 WRC p50=47.2 / 追车 47.8 / 火影 25.1 / 静态录屏 0.0。
       但 1fps 分不出"频繁换镜头"和"连续高速运动"——两者 p50 一样高（47.2 vs 47.8）。
       所以只有 median ≥ 5 才花约 12 秒做两段各 10 秒的 10fps 抽样，
       看有没有"比周围高 2.5 倍、且绝对值 ≥50"的孤立尖峰（切镜头）。
       quick 模式跳过这一整段（他 11-14：「先快看，别一上来烧 70 秒」）。 */
    let analysis = null
    try {
      const mean = coarse.series.map((s) => s.mean || 0)
      const med = S.median(mean)
      analysis = { median: +med.toFixed(1), sampled: false, cuts: null, type: med < 5 ? 'static' : 'unknown' }
      if (!quick && med >= 5) {
        const win = 10
        const starts = [
          Math.max(0, duration * 0.25),
          Math.max(0, Math.min(duration - win, duration * 0.6)),
        ]
        const countCuts = (series) => {
          const v = series.map((s) => s.mean)
          let n = 0
          for (let i = 0; i < v.length; i++) {
            const nb = []
            for (let j = Math.max(0, i - 50); j <= Math.min(v.length - 1, i + 50); j++) if (j !== i) nb.push(v[j])
            const m = S.median(nb)
            if (v[i] >= 50 && v[i] >= 2.5 * Math.max(1, m)) n++
          }
          return n
        }
        let cuts = 0
        let probed = 0
        for (const from of starts) {
          const fine = await withVideo(e, () =>
            decoder.scan(short, {
              fps: 10,
              w: S.DEFAULTS.scanW,
              h: S.DEFAULTS.scanH,
              gw: S.DEFAULTS.gridW,
              gh: S.DEFAULTS.gridH,
              from,
              to: from + win,
            }),
          )
          probed += fine.frames / 10
          cuts += countCuts(fine.series)
        }
        analysis = {
          median: analysis.median,
          sampled: true,
          probedSec: Math.round(probed),
          cuts,
          type: cuts >= 2 ? 'dense-cut' : 'motion',
        }
      }
    } catch {
      analysis = analysis || { median: null, sampled: false, cuts: null, type: 'unknown' }
    }

    /* 精扫：只在候选窗口 ±2s 内加密；总帧数有预算，超出的窗口留给 probe 再补。
       quick 模式不做精扫（候选仍然是粗的，但省好几秒）。 */
    const budget = Math.max(160, Math.min(480, Math.round(duration) * 2))
    let used = 0
    let refined = 0
    for (const w of quick ? [] : windows) {
      if (used + Math.round((w.to - w.from) * S.DEFAULTS.fineFps) > budget) break
      try {
        const fine = await withVideo(e, () =>
          decoder.scan(short, {
            fps: S.DEFAULTS.fineFps,
            w: S.DEFAULTS.scanW,
            h: S.DEFAULTS.scanH,
            gw: S.DEFAULTS.gridW,
            gh: S.DEFAULTS.gridH,
            from: w.from,
            to: w.to,
          }),
        )
        used += fine.frames
        const span = S.refineSpan(fine.series, { anchor: w.at })
        const ev = events.find((x) => Math.abs(x.t - w.at) < 0.6)
        if (ev && span) {
          ev.from = span.from
          ev.to = span.to
          ev.refined = true
          refined++
        }
      } catch {
        /* 精扫失败不影响粗扫结论 */
      }
    }

    /* 挨得近的两个跳变并成一段：弹窗的出现和消失是同一件事 */
    const merged = S.mergeClose(events)
    refined = merged.filter((x) => x.refined).length

    const meta = {
      version: VERSION,
      full: e.full,
      short,
      source: file,
      size: fs.statSync(file).size,
      mtimeMs: fs.statSync(file).mtimeMs,
      duration,
      width: coarse.width,
      height: coarse.height,
      fps: await Ff.probeFps(file),
      sampledFps: S.DEFAULTS.scanFps,
      frames: coarse.frames,
      scanMs: coarse.ms,
      events: merged,
      eventKinds: merged.reduce((acc, ev) => {
        acc[ev.kind] = (acc[ev.kind] || 0) + 1
        return acc
      }, {}),
      windows,
      refinedCount: refined,
      analysis,
      quick,
      /* 章节表和索引是同一个文件的两种产物：重扫索引不该把它弄丢 */
      chapters: e.meta?.chapters || null,
      rotation: e.meta?.rotation || { status: 'none', degrees: 0 },
      createdAt: e.meta?.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      indexMs: Date.now() - t0,
    }

    /* 摘要拼图：open 完先给一张能看的，省得他先猜 */
    try {
      const grid = S.planGrid(S.planTiles(duration))
      const times = S.uniformTimes(grid.tiles, duration)
      const img = await mosaicWithCap(e, `${short}_digest`, {
        cols: grid.cols,
        rows: grid.rows,
        items: times.map((t) => ({ t })),
      })
      meta.digest = { path: img.path, tiles: times.length, cols: grid.cols, rows: grid.rows, bytes: img.bytes }
    } catch {
      meta.digest = null
    }

    Store.writeMeta(short, meta)
    e.meta = meta
    e.status = 'ready'
    e.loaded = true
  } catch (x) {
    e.status = 'failed'
    e.error = { code: x.code || 'INDEX_FAILED', message: String(x.message || x) }
    // 失败也要留下一点点痕迹，下次不用从头再猜
    const meta = {
      ...(e.meta || {}),
      full: e.full,
      short,
      source: file,
      status: 'failed',
      error: e.error,
      updatedAt: new Date().toISOString(),
    }
    e.meta = meta
    try {
      Store.writeMeta(short, meta)
    } catch {}
  }
}

/* ------------------------------------------------------------------ */
/* 图片：生成 → 量体积 → 太大就降级 → 给路径                            */
/* ------------------------------------------------------------------ */

async function saveWithCap(short, baseName, render, { cap = S.DEFAULTS.imageMaxBytes, floor = 0.2 } = {}) {
  let scale = 1
  let last = null
  for (let i = 0; i < 4; i++) {
    const r = await render(scale)
    const b64 = String(r.dataUrl).split(',')[1] || ''
    const bytes = Math.floor((b64.length * 3) / 4)
    last = { ...r, bytes, scale }
    if (bytes <= cap) break
    scale = +(scale * 0.72).toFixed(3)
    if (scale < floor) break
  }
  const saved = Store.savePng(short, baseName + (last.scale !== 1 ? '@' + last.scale : ''), last.dataUrl)
  return { ...last, path: saved.path, bytes: saved.bytes, overCap: saved.bytes > cap }
}

/** 拼图的降级只能靠缩格子，scale 对它没意义 */
async function mosaicWithCap(e, stem, { cols, rows, items, labelH = 20 }) {
  const cap = S.DEFAULTS.imageMaxBytes
  let cellW = 384
  let cellH = 216
  let last = null
  for (let i = 0; i < 5; i++) {
    if (cols * cellW > 4096) {
      cellW = Math.floor(4096 / cols)
      cellH = Math.round((cellW * 9) / 16)
    }
    const r = await decoder.mosaic(e.short, { cols, rows, cellW, cellH, items, labelH })
    const bytes = Math.floor(((String(r.dataUrl).split(',')[1] || '').length * 3) / 4)
    last = { ...r, bytes, cellW }
    if (bytes <= cap || cellW <= 160) break
    cellW = Math.round(cellW * 0.75)
    cellH = Math.round((cellW * 9) / 16)
  }
  const saved = Store.savePng(e.short, stem, last.dataUrl)
  return { ...last, path: saved.path, bytes: saved.bytes, overCap: saved.bytes > cap }
}

/** 章节总览图：一格一个镜头，格子里取这个镜头中段的画面，左上角标 #镜头号。
 *  镜头比格子多时均匀抽（C.sampleShots），不是只画前半段。 */
async function chapterSheet(e, shots, { cols, rows } = {}) {
  const grid = cols && rows ? { cols, rows } : S.planGrid(Math.min(64, Math.max(1, shots.length)))
  const cap = Math.max(1, Math.min(64, grid.cols * grid.rows))
  const picked = C.sampleShots(shots, cap)
  const items = picked.map((s) => ({
    t: +(s.start + Math.min(s.dur * 0.5, 2)).toFixed(2),
    label: '#' + s.index,
  }))
  const img = await mosaicWithCap(e, `${e.short}_chapters_${grid.cols}x${grid.rows}`, {
    cols: grid.cols,
    rows: grid.rows,
    items,
    labelH: 20,
  })
  return { ...img, cols: grid.cols, rows: grid.rows, picked, total: shots.length }
}

function downNote(img) {
  const bits = []
  if (img.scale && img.scale < 0.99) bits.push(`已缩到 ${Math.round(img.scale * 100)}%`)
  if (img.overCap) bits.push(`已尽力缩小仍是 ${(img.bytes / 1048576).toFixed(2)} MB，超过 1.5MB 上限`)
  return bits.length ? `\n（${bits.join('；')}）` : ''
}

function footer(meta, extra = '') {
  return (
    `\n${S.coverageLine(meta.sampledFps, meta.duration, meta.frames)}` +
    (extra ? `\n${extra}` : '') +
    `\n盲区：${S.BLIND_SPOT}`
  )
}

/* ------------------------------------------------------------------ */
/* 章节表：全片 10fps 扫描（后台任务，不默认跑）                          */
/* ------------------------------------------------------------------ */

/** short → job。一个视频同时只允许一个章节表任务 */
const chapterJobs = new Map()

function liveChapterJob(short) {
  const j = chapterJobs.get(short)
  return j && j.state === 'scanning' ? j : null
}

function chaptersOf(meta) {
  const ch = meta && meta.chapters
  return ch && Array.isArray(ch.cuts) ? ch : null
}

function chapterJobsBusy(short) {
  return !!liveChapterJob(short)
}

function chapterProgressText(e, job) {
  const pct = job.dur > 0 ? Math.min(100, (job.doneT / job.dur) * 100) : 0
  const left = job.msPerFrame > 0 ? ((job.totalFrames - job.framesDone) * job.msPerFrame) / 1000 : 0
  return [
    `[回看 · 章节表] ${job.short} 正在扫：${C.fmtTime(job.doneT)} / ${C.fmtTime(job.dur)}（${pct.toFixed(0)}%）`,
    `已用 ${C.fmtDuration(job.elapsedMs / 1000)}` +
      (job.msPerFrame > 0 ? ` · 约 ${job.msPerFrame.toFixed(0)} ms/帧 · 预计还剩 ${C.fmtDuration(left)}` : ''),
    `再问一次还是 rewind_chapters({handle:'${job.short}'})；想停就 action:"cancel"（扫过的会留着，下次接着扫）。`,
    '扫的时候 probe 会排在这一小块后面（最多几秒），不会把画面弄乱。',
  ].join('\n')
}

function chapterStartText(e, job, { resumed } = {}) {
  const ms = job.msPerFrame || C.CHAPTER_DEFAULTS.msPerFrameGuess
  const left = Math.max(0, job.totalFrames - job.framesDone)
  const est = C.estimate({ frames: left, msPerFrame: ms })
  return [
    resumed
      ? `[回看 · 章节表] 接着扫 ${e.short}：从 ${C.fmtTime(resumed.from)} 继续（已扫 ${resumed.pct.toFixed(0)}%，上次的进度在盘上）`
      : `[回看 · 章节表] 开始扫 ${e.short}`,
    `整片 ${C.fmtTime(job.dur)} · ${job.fps}fps · 还剩 ${left} 帧；按 ${ms.toFixed(0)} ms/帧 估，要 ${est.text}。`,
    `后台在扫（每 ${C.CHAPTER_DEFAULTS.chunkSec} 秒视频一块），你先干别的：过一会儿 rewind_chapters({handle}) 问一次。`,
    '只认硬切；淡入淡出/溶解不认。',
  ].join('\n')
}

function chaptersDoneText(e, a = {}) {
  const m = e.meta
  const ch = chaptersOf(m)
  const shots = C.buildShots(
    ch.cuts.map((t) => ({ t })),
    m.duration,
  )
  const sum = C.summarize(shots)

  if (shots.length <= 1) {
    return [
      `[回看 · 章节表] ${e.short} · 0 个切点（整片就是一个镜头）`,
      `扫了 ${ch.fps}fps / ${ch.frames} 帧，用时 ${C.fmtDuration((ch.scanMs || 0) / 1000)}。`,
      '可能是真的没切（一镜到底、录屏、固定机位），也可能是渐变转场（淡入淡出/溶解）——那种认不出。',
      '要定位某一刻，还是用 probe 按时间点抽帧。',
    ].join('\n')
  }

  const table = C.formatTable(shots, a)
  return [
    `[回看 · 章节表] ${e.short} · ${shots.length} 个镜头 · ${ch.fps}fps 全片扫完（${ch.frames} 帧 / ${C.fmtDuration((ch.scanMs || 0) / 1000)}）`,
    `镜头长度：中位 ${sum.median.toFixed(1)} 秒 · 最短 ${sum.min.dur.toFixed(1)} 秒 · 最长 ${sum.max.dur.toFixed(1)} 秒（${C.fmtTime(sum.max.start)} 起）`,
    '',
    '  #   起始    镜头',
    ...table.lines,
    ...(table.truncated
      ? [`  ……还有 ${table.matched - table.shown} 个没列（这一段共 ${table.matched} 个 / 全片 ${table.total} 个）。给 from/to 收窄，limit 最大 ${C.CHAPTER_DEFAULTS.listMax}。`]
      : []),
    ...(ch.sheet?.path
      ? [
          '',
          `总览图（一格一个镜头，格子左上角是 #镜头号）：${ch.sheet.path}`,
          `  用 read_image 读它——先一眼看清"这片子都拍了啥"。${ch.sheet.cells < shots.length ? `全片 ${shots.length} 个镜头里均匀抽了 ${ch.sheet.cells} 个（不是只画前半段）。` : '每个镜头一格。'}`,
          `  想看某一截的细分：rewind_chapters({handle, action:"sheet", from:…, to:…, grid:"4x4"})`,
        ]
      : []),
    '',
    '这是镜头清单，不是剧情目录——每个镜头里是什么，还得 probe 看：',
    '· 一个镜头取一格 → rewind_probe({handle, mode:"mosaic", from:起始, to:起始+镜头长, grid:"2x2"})',
    '· 镜头里写了什么 → rewind_probe({handle, mode:"crop", at:…, region:{…}})',
    '',
    C.CHAPTER_LIMITS_NOTE,
  ].join('\n')
}

async function runChapterJob(e, job) {
  const short = e.short
  const dur = job.dur
  const seriesFile = Store.chaptersSeriesFile(short)
  const progFile = Store.chaptersProgressFile(short)

  try {
    await ensureLoaded(e)

    const step = 1 / job.fps
    while (job.state === 'scanning' && job.doneT < dur - step - 0.05) {
      const from = +Math.max(0, job.doneT - step).toFixed(3)
      const to = +Math.min(dur, from + C.CHAPTER_DEFAULTS.chunkSec).toFixed(3)
      const part = await withVideo(e, () =>
        decoder.scan(short, {
          fps: job.fps,
          w: S.DEFAULTS.scanW,
          h: S.DEFAULTS.scanH,
          gw: S.DEFAULTS.gridW,
          gh: S.DEFAULTS.gridH,
          from,
          to,
        }),
      )

      const lastT = job.series.length ? job.series[job.series.length - 1].t : -Infinity
      const before = job.series.length
      C.mergeSeries(job.series, part.series, { afterT: lastT })
      const added = job.series.slice(before)
      if (added.length) Store.appendJsonl(seriesFile, added)

      job.framesDone = job.series.length
      job.doneT = to
      job.elapsedMs = Date.now() - job.t0
      const perMs = part.ms && part.frames ? part.ms / Math.max(1, part.frames) : 0
      if (perMs > 0) job.msPerFrame = job.msPerFrame ? job.msPerFrame * 0.6 + perMs * 0.4 : perMs

      Store.writeJsonAtomic(progFile, {
        fps: job.fps,
        doneT: job.doneT,
        frames: job.framesDone,
        msPerFrame: +job.msPerFrame.toFixed(1),
        updatedAt: new Date().toISOString(),
      })

      /* 让出事件循环：别的工具、别的会话的活都能插进来 */
      await new Promise((r) => setTimeout(r, 0))
    }

    if (job.state !== 'scanning') return // cancelled

    const cuts = C.detectCuts(job.series, { fps: job.fps })
    const meta = { ...e.meta }
    meta.chapters = {
      fps: job.fps,
      frames: job.series.length,
      cuts: cuts.map((c) => +c.t.toFixed(2)),
      scanMs: job.elapsedMs,
      createdAt: new Date().toISOString(),
    }

    /* 扫完顺手给一张总览图：一格一个镜头。失败不算扫描失败（表是主产物）。 */
    try {
      const shots = C.buildShots(
        meta.chapters.cuts.map((t) => ({ t })),
        dur,
      )
      if (shots.length > 1) {
        const img = await chapterSheet(e, shots, {})
        meta.chapters.sheet = {
          path: img.path,
          cols: img.cols,
          rows: img.rows,
          cells: img.picked.length,
        }
        job.sheet = meta.chapters.sheet
      }
    } catch (x) {
      /* 总览图是附赠品：失败不能让表失败，但原因要留在 meta 里，别吞掉 */
      meta.chapters.sheet = null
      meta.chapters.sheetError = String((x && x.message) || x)
    }
    meta.updatedAt = new Date().toISOString()
    Store.writeMeta(short, meta)
    e.meta = meta
    job.cuts = meta.chapters.cuts
    job.scanMs = job.elapsedMs
    job.state = 'done'
    Store.removeFile(progFile)
    Store.removeFile(seriesFile)
  } catch (x) {
    if (job.state === 'scanning') {
      job.state = 'failed'
      job.error = { code: x.code || 'CHAPTERS_FAILED', message: String(x.message || x) }
    }
  }
}

function startChapterJob(e, fps) {
  const dur = e.meta.duration
  const step = 1 / fps
  const progFile = Store.chaptersProgressFile(e.short)
  const seriesFile = Store.chaptersSeriesFile(e.short)

  /* 断点续扫在**同步**阶段就装好：这样第一条返回里报的进度就是真的，
     不用等后台任务跑起来（0.1.4 初版这里写错了，会报"从 0:00 继续"） */
  let series = []
  let doneT = 0
  let msPerFrame = 0
  let resumed = false
  const prog = Store.readJson(progFile)
  if (prog && Number(prog.fps) === fps && Number(prog.doneT) > 0.5 && Number(prog.doneT) < dur - 0.2) {
    const saved = Store.readJsonl(seriesFile)
    if (saved.length > 4) {
      series = saved.filter((p) => p.t <= Number(prog.doneT) + 0.2)
      const lastT = series.length ? series[series.length - 1].t : 0
      doneT = Math.min(dur, lastT + step)
      msPerFrame = Number(prog.msPerFrame) || 0
      resumed = doneT > 0.5
    }
  }

  const job = {
    short: e.short,
    fps,
    dur,
    totalFrames: C.frameCount(dur, fps),
    framesDone: series.length,
    doneT,
    state: 'scanning',
    error: null,
    resumedFrom: resumed ? doneT : 0,
    t0: Date.now(),
    elapsedMs: 0,
    msPerFrame,
    series,
    cuts: null,
  }
  chapterJobs.set(e.short, job)
  job.run = runChapterJob(e, job)
  return { job, resumed: resumed ? { from: doneT, pct: (doneT / dur) * 100 } : null }
}

/* ------------------------------------------------------------------ */
/* 全片转写（耳朵 M2）：后台分段转写 + 断点续听 + 落盘 + 与章节表融合      */
/* ------------------------------------------------------------------ */

const transcriptJobs = new Map()

function liveTranscriptJob(short) {
  const j = transcriptJobs.get(short)
  return j && j.state === 'running' ? j : null
}

/** meta.transcript 是"已完成"的全片转写摘要；没做完（被取消/失败）不进 meta。
 *  注意：完成但 0 句（整片没人声/只有音乐）也算完成——否则每次调都会重转一遍。 */
function transcriptOf(meta) {
  const t = meta && meta.transcript
  return t && t.done ? t : null
}

function readTranscriptSegments(short) {
  return Store.readJsonl(Store.transcriptFile(short))
}

/** 抽一段音轨 + 转写，返回 { events:[{t,end,text}] }，t/end 已加 from 偏移对齐视频时间轴。 */
async function transcribeChunk(source, chunk, { lang, model }) {
  const wav = await Ff.extractAudio(source, chunk)
  const r = await Asr.transcribe(wav, { lang, model })
  const events = (r.events || []).map((s) => ({
    t: +(chunk.from + s.start).toFixed(2),
    end: +(chunk.from + s.end).toFixed(2),
    text: s.text,
  }))
  return { events, model: r.model, lang: r.lang }
}

async function runTranscriptJob(e, job) {
  const short = e.short
  const txFile = Store.transcriptFile(short)
  const progFile = Store.transcriptProgressFile(short)

  try {
    /* 先探一次音轨：全片转写最怕没音轨还傻乎乎一段段抽。 */
    const hasAudio = await Ff.probeAudio(e.source)
    if (hasAudio === false) throw Object.assign(new Error('NO_AUDIO'), { code: BAD.NO_AUDIO })

    const chunks = Tx.planChunks(job.dur, job.chunkSec)
    let idx = 0
    if (job.doneT > 0.05) {
      const k = chunks.findIndex((c) => c.to > job.doneT + 0.05)
      idx = k < 0 ? chunks.length : k
    }

    while (job.state === 'running' && idx < chunks.length) {
      const chunk = chunks[idx]
      const r = await enqueueListen(() => transcribeChunk(e.source, chunk, { lang: job.lang, model: job.model }))
      const before = job.segments.length
      for (const seg of r.events) {
        if (job.segments.length >= Tx.TRANSCRIBE_DEFAULTS.maxSegments) {
          job.truncated = true
          break
        }
        job.segments.push(seg)
      }
      const added = job.segments.slice(before)
      if (added.length) Store.appendJsonl(txFile, added)

      job.chunksDone = idx + 1
      job.doneT = chunk.to
      job.elapsedMs = Date.now() - job.t0

      Store.writeJsonAtomic(progFile, {
        chunkSec: job.chunkSec,
        doneT: job.doneT,
        chunksDone: job.chunksDone,
        lang: job.lang,
        model: job.model,
        updatedAt: new Date().toISOString(),
      })

      /* 让出事件循环 */
      await new Promise((r) => setTimeout(r, 0))
      idx++
    }

    if (job.state !== 'running') return // cancelled

    const meta = { ...e.meta }
    meta.transcript = {
      done: true,
      segments: job.segments.length,
      doneT: job.doneT,
      lang: job.lang,
      model: job.model,
      truncated: job.truncated,
      createdAt: new Date().toISOString(),
    }
    meta.updatedAt = new Date().toISOString()
    Store.writeMeta(short, meta)
    e.meta = meta
    job.state = 'done'
    Store.removeFile(progFile)
  } catch (x) {
    if (job.state === 'running') {
      job.state = 'failed'
      job.error = { code: x.code || 'TRANSCRIBE_FAILED', message: String(x.message || x) }
    }
  }
}

function startTranscriptJob(e, { lang, model, chunkSec }) {
  const dur = e.meta.duration
  const cs = chunkSec || Tx.TRANSCRIBE_DEFAULTS.chunkSec
  const txFile = Store.transcriptFile(e.short)
  const progFile = Store.transcriptProgressFile(e.short)

  /* 断点续听在同步阶段装好：第一条返回就报真实进度 */
  let segments = []
  let doneT = 0
  let chunksDone = 0
  let resumed = false
  const prog = Store.readJson(progFile)
  if (prog && Number(prog.doneT) > 0.5 && Number(prog.doneT) < dur - 0.2) {
    const saved = Store.readJsonl(txFile)
    if (saved.length) {
      segments = saved.filter((s) => s.t <= Number(prog.doneT) + 0.2)
      doneT = Number(prog.doneT)
      chunksDone = Number(prog.chunksDone) || Math.round(doneT / cs)
      resumed = true
      /* 沿用上次的 model/lang（换模型/语言得 force 重来） */
      if (!lang && prog.lang) lang = prog.lang
      if (!model && prog.model) model = prog.model
    }
  }

  const chunks = Tx.planChunks(dur, cs)
  const job = {
    short: e.short,
    dur,
    chunkSec: cs,
    lang: lang || 'zh',
    model: model || 'base',
    chunksTotal: chunks.length,
    chunksDone,
    doneT,
    segments,
    truncated: false,
    state: 'running',
    error: null,
    resumedFrom: resumed ? doneT : 0,
    t0: Date.now(),
    elapsedMs: 0,
  }
  transcriptJobs.set(e.short, job)
  job.run = runTranscriptJob(e, job)
  return { job, resumed: resumed ? { from: doneT, pct: (doneT / dur) * 100 } : null }
}

function transcriptProgressText(e, job) {
  const pct = job.dur > 0 ? Math.min(100, (job.doneT / job.dur) * 100) : 0
  const left = Math.max(0, job.chunksTotal - job.chunksDone)
  return [
    `[回看 · 全片转写] ${job.short} 正在听：${C.fmtTime(job.doneT)} / ${C.fmtTime(job.dur)}（${pct.toFixed(0)}%）`,
    `已听出 ${job.segments.length} 句 · 还剩 ${left} 段 · 已用 ${C.fmtDuration(job.elapsedMs / 1000)}`,
    `再问一次还是 rewind_listen({handle:'${job.short}'})；想停就 action:"cancel"（听过的会留着，下次接着听）。`,
    '转写不占浏览器，别的画面工具（probe）照常能用。',
  ].join('\n')
}

function transcriptStartText(e, job, { resumed } = {}) {
  const leftChunks = Math.max(0, job.chunksTotal - job.chunksDone)
  const est = Tx.estimate(leftChunks, job.model)
  return [
    resumed
      ? `[回看 · 全片转写] 接着听 ${e.short}：从 ${C.fmtTime(job.doneT)} 继续（已听 ${((job.doneT / job.dur) * 100).toFixed(0)}%，上次的进度在盘上）`
      : `[回看 · 全片转写] 开始听 ${e.short}`,
    `整片 ${C.fmtTime(job.dur)} · 分 ${job.chunksTotal} 段（每段 ${job.chunkSec}s）· 还剩 ${leftChunks} 段；按 ${job.model} 模型估，约 ${C.fmtDuration(est)}。`,
    `后台在听，你先干别的：过一会儿 rewind_listen({handle}) 问一次；扫完/打断都不丢，下次接着听。`,
    `要更准就重来一次 rewind_listen({handle, action:"start", force:true, model:"small"})（更慢）。`,
  ].join('\n')
}

function transcriptListText(e, a = {}) {
  const m = e.meta
  const t = transcriptOf(m)
  const segs = readTranscriptSegments(e.short)
  const ch = chaptersOf(m)
  const shots = ch ? C.buildShots(ch.cuts.map((x) => ({ t: x })), m.duration) : []
  const fused = shots.length ? Tx.fuseWithShots(segs, shots) : segs
  const withShot = shots.length > 0

  const lo = Number.isFinite(Number(a.from)) ? Number(a.from) : null
  const hi = Number.isFinite(Number(a.to)) ? Number(a.to) : null
  const pick = fused.filter((s) => (lo == null || s.t >= lo) && (hi == null || s.t < hi))
  const limit = C.clampInt(a.limit ?? Tx.TRANSCRIBE_DEFAULTS.listDefault, 1, Tx.TRANSCRIBE_DEFAULTS.listMax)
  const shown = pick.slice(0, limit)

  return [
    `[回看 · 全片转写] ${e.short} · ${fused.length} 句（模型 ${t.model} · 语言 ${t.lang}${t.truncated ? ' · 已截断' : ''}）`,
    withShot ? '已和章节表对上：每句标了 [镜头 #号]，正好对回章节表/总览图。' : '（还没有章节表，没标镜头；想标就先 rewind_chapters({handle}) 扫一次。）',
    '',
    ...(shown.length ? shown.map((s) => Tx.fmtLine(s, withShot)) : ['  （这一段没听出人声）']),
    ...(pick.length > shown.length ? [`  ……还有 ${pick.length - shown.length} 句没列（这一段共 ${pick.length} 句）。给 from/to 收窄，limit 最大 ${Tx.TRANSCRIBE_DEFAULTS.listMax}。`] : []),
    '',
    Tx.limitsNote(t.model),
  ].join('\n')
}

function transcriptFailedText(e, lastJob) {
  const code = lastJob?.error?.code || 'TRANSCRIBE_FAILED'
  if (code === BAD.NO_AUDIO) {
    return err(BAD.NO_AUDIO, `[回看] ${e.short} 这条视频没有音轨，听不了。画面照常能看（probe / crop 都不受影响）。`)
  }
  return err(code, `[回看 · 全片转写] 失败了：${lastJob?.error?.message || ''}\n听过的部分留在盘上，再 rewind_listen({handle, action:"start"}) 接着听。`)
}

/* ------------------------------------------------------------------ */
/* 工具一：rewind_open                                                 */
/* ------------------------------------------------------------------ */

const OPEN_DESC = [
  '回看：把一个视频「打开」，让它变得可以按秒查、按块看。不是播放器，是给模型的眼睛。',
  '',
  '什么时候用：用户给你一段录屏 / 操作视频 / 监控片段，问「这里为什么不行」「第 4 分钟那个弹窗写了什么」「哪一步出错了」。',
  '不要用它看正常视频：只在需要「定位某一刻 + 看清某个区域」时才用。',
  '',
  '怎么用：',
  '1. 第一次：rewind_open({ source }) → 立刻回一个 handle，状态是 indexing（后台在扫，不卡你）。',
  '   只想先扫一眼：rewind_open({ source, quick:true }) —— 跳过内容分型和精扫，快一半；要完整版再 open 一次（不带 quick）。',
  '2. 之后：rewind_open({ handle }) 轮询，state 变 ready 就能用。60 秒的视频约 9 秒，10 分钟约 35 秒。',
  '3. ready 之后带「变化候选」+ 内容分型 + 一张整片摘要拼图（不是代表帧）。候选是**像素变化，不是"发生了什么"**；分型告诉你这张片子该不该信候选表。',
  '   候选分三路：**整体变化**（整幅变）、**局部变化**（某一格比自己平时跳得多）、**一块突显**（某一块比同一时刻的其它块突出）。后两路就是给"整屏一直在动"的游戏/直播/赛车用的，以前那种片子只能报 0 个。',
  '   带 crop→ 的候选直接给了 region（0~1 的比例），下一步 crop 抄它就行，不用猜坐标。',
  '',
  '边界（诚实写在这）：',
  '· 只支持这台机器自带播放器能解的格式：mp4/h264、webm/vp8/vp9 有实测；mov 大概率行但没实测；mkv/avi 直接拒绝并告诉你换什么。',
  '· 时长上限 30 分钟，采样上限 1800 帧，同一时刻只跑一个索引。',
  '· 旋转过画面的视频首版直接拒绝（crop 坐标会和肉眼对不上，不敢赌）。',
  '· 索引结果按文件内容记着，路径变了、DSH 重启了都能认回来；但源文件内容一变就是新 handle。',
  '',
  '一句话：open 只负责「铺开」，看清内容永远靠 probe 的 crop。',
].join('\n')

const OPEN = {
  name: 'rewind_open',
  description: OPEN_DESC,
  parameters: {
    type: 'object',
    properties: {
      source: { type: 'string', description: '视频文件的绝对路径。第一次打开时必填。' },
      handle: { type: 'string', description: '已经打开过的 handle。填了它就不需要 source，用来轮询/续用。' },
      force: { type: 'boolean', description: '源文件改过、想强制重扫时给 true。默认 false。' },
      quick: { type: 'boolean', description: '快看模式：只做 1fps 粗扫 + 摘要图，跳过内容分型和精扫（省约 12 秒）。要完整版就不带它、再 open 一次。' },
    },
    required: [],
    additionalProperties: false,
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        error: { type: 'string' },
        text: { type: 'string' },
        handle: { type: 'string' },
        state: { type: 'string' },
      },
      required: ['ok', 'text'],
    },
    render: (_a, v) => [{ type: 'text', text: (v && v.text) || '' }],
  },
  async execute(args) {
    const a = args || {}

    /* ---- 轮询 / 续用 ---- */
    if (a.handle) {
      let item = entry(a.handle)
      if (!item) {
        const meta = Store.findByShort(a.handle)
        if (!meta) return err(BAD.BAD_HANDLE, `没有这个 handle：${a.handle}。先 rewind_open({source}) 打开一个视频。`)
        if (meta.status === 'failed') {
          return err(
            meta.error?.code || 'INDEX_FAILED',
            `这个 handle 上次索引失败了（${meta.error?.code || '未知'}）。源文件：${meta.source}\n可以 rewind_open({source, force:true}) 重来一次。`,
          )
        }
        item = fromDisk(meta.short, meta)
      }

      /* 旧版本算的索引别直出旧格式（评审 P2-1）：拿源文件按当前版本重扫一遍 */
      if (item.status === 'ready' && metaIsStale(item.meta)) {
        a.__upgradedFrom = item.meta?.version || '旧版'
        a.source = item.source
      } else {
        if (item.status === 'indexing') {
          return {
            ok: true,
            state: 'indexing',
            handle: item.short,
            text: `[回看] ${item.short} · 还在扫\n源：${item.source}\n扫完再问一次（还是 rewind_open({handle:'${item.short}'})）。别的活可以先干。`,
          }
        }
        if (item.status === 'failed') {
          return err(
            item.error?.code || 'INDEX_FAILED',
            `[回看] ${item.short} · 索引失败（${item.error?.code || '?'}）\n${item.error?.message || ''}\n源：${item.source}`,
          )
        }
        return { ok: true, state: 'ready', handle: item.short, text: readyText(item) }
      }
    }

    /* ---- 第一次打开 ---- */
    if (!a.source) return err(BAD.NO_SOURCE, '要给 source（视频的绝对路径）或者 handle（已经打开过的）。')

    const file = path.resolve(String(a.source).replace(/^"|"$/g, '').trim())
    if (!fs.existsSync(file)) return err(BAD.MOVED, `找不到这个文件：${file}`)

    const ext = file.toLowerCase().split('.').pop()
    if (REJECT_EXT.has(ext)) {
      return err(
        BAD.UNSUPPORTED,
        `这台机器自带的播放器解不开这个格式（.${ext}），换 mp4 或 webm 就行，不用装别的东西。`,
      )
    }
    if (!SUPPORTED_EXT.has(ext)) {
      return err(BAD.UNSUPPORTED, `没打算支持 .${ext}。目前只说得出 mp4/h264 和 webm/vp8+vp9 能跑。`)
    }

    const rot = detectRotation(file)
    if (rot.status === 'rotated') {
      return err(
        BAD.ROTATED,
        `这个视频带旋转（${rot.degrees}°），crop 出来的坐标会和你肉眼看到的位置差一截，首版不做。\n先用别的工具把它转正，再拿来。`,
      )
    }

    let fp
    try {
      fp = Store.fingerprint(file)
    } catch (x) {
      return err(BAD.NO_SOURCE, `读不了这个文件：${String(x.message || x)}`)
    }
    const short = Store.shortOf(fp.full)

    /* 同一个内容换了路径打开（把视频挪过目录）：把 meta / 内存条目里的 source 更新成新路径。
       否则 rewind_listen / probe 还会按老路径去找文件，报"源文件不在了"（2026-11-14 实机撞到）。 */
    const disk = Store.readMeta(short)
    if (disk && disk.full === fp.full && disk.source && path.resolve(String(disk.source)) !== file) {
      disk.source = file
      disk.updatedAt = new Date().toISOString()
      try {
        Store.writeMeta(short, disk)
      } catch {
        /* 写不进去也别拦着打开；下面 fromDisk 仍会用新路径 */
      }
      const liveEntry = entry(short)
      if (liveEntry) {
        liveEntry.source = file
        if (liveEntry.meta) liveEntry.meta.source = file
        // 浏览器页面和 Range 服务可能仍绑定旧路径；下次 probe 时按新 source 重新加载。
        liveEntry.loaded = false
        await decoder.drop(short)
      }
    }

    if (a.force && chapterJobsBusy(short)) {
      return err(
        BAD.BUSY,
        `[回看] ${short} 的章节表正在扫，这会儿重扫索引会和它抢同一个播放器（画面会读错）。\n` +
          `等扫完，或者先 rewind_chapters({handle:'${short}', action:"cancel"}) 停掉再 force。`,
      )
    }

    let upgradedFrom = a.__upgradedFrom || null
    const existing = entry(short)
    if (existing && existing.status === 'ready' && !a.force) {
      const stale = metaIsStale(existing.meta)
      if (!(existing.meta?.quick && !a.quick) && !stale) {
        return { ok: true, state: 'ready', handle: short, text: readyText(existing) }
      }
      if (stale) upgradedFrom = existing.meta?.version || '旧版'
      /* 旧版本算的（或之前是快看模式）→ 往下重扫 */
    }
    if (existing && existing.status === 'indexing') {
      return {
        ok: true,
        state: 'indexing',
        handle: short,
        text: `[回看] ${short} · 还在扫，稍等再问一次。`,
      }
    }

    if (disk && disk.full === fp.full && disk.status !== 'failed' && !a.force) {
      const stale = metaIsStale(disk)
      if (!(disk.quick && !a.quick) && !stale) {
        const e = fromDisk(short, disk)
        return { ok: true, state: 'ready', handle: short, text: readyText(e) }
      }
      if (stale) upgradedFrom = disk.version || '旧版'
      /* 旧版本算的（或之前是快看版）→ 往下重扫 */
    }

    const e = {
      short,
      full: fp.full,
      source: file,
      quick: !!a.quick,
      meta: disk && disk.full === fp.full ? disk : { rotation: rot },
      status: 'indexing',
      error: null,
      loaded: false,
      upgradedFrom,
    }
    live.set(short, e)
    enqueue(() => indexJob(e))

    return {
      ok: true,
      state: 'indexing',
      handle: short,
      text:
        `[回看] ${short} · 开始扫${a.quick ? '（快看模式：只粗扫 + 摘要图）' : ''}\n源：${file}（${(fp.size / 1048576).toFixed(1)} MB）\n` +
        (a.quick
          ? `只做 1fps 粗扫 + 摘要图，跳过内容分型和精扫（快）。要看完整版就等一下再 open 一次、不带 quick。\n`
          : `1fps 粗扫 + 候选窗口精扫，扫完用 rewind_open({handle:'${short}'}) 再问一次。\n`) +
        (upgradedFrom
          ? `这份索引是 ${upgradedFrom} 算的（那时候还没有区域/三路），按 ${VERSION} 重扫一遍。\n`
          : '') +
        `格式：${ext}${rot.status === 'unknown' ? '（没读到旋转信息，按不旋转处理）' : ''}`,
    }
  },
}

const KIND_TEXT = { scene: '疑似换镜头', change: '画面变化', cell: '局部变化', lead: '一块突显' }

/** 这份 meta 是当前版本算的吗？老版本没写 version 一律当旧——缓存命中就直出旧格式，
 *  用户会以为"这版没升级"（0.3.0 评审 P2-1）。 */
const metaIsStale = (m) => String((m && m.version) || '') !== VERSION

/** 把 0~1 的矩形说成人话：右下 / 上方 / 画面中央。 */
function whereText(r) {
  if (!r) return ''
  const cx = r.x + r.w / 2
  const cy = r.y + r.h / 2
  const row = cy < 0.34 ? '上' : cy < 0.67 ? '中' : '下'
  const col = cx < 0.34 ? '左' : cx < 0.67 ? '中' : '右'
  if (row === '中' && col === '中') return '画面中央'
  if (row === '中') return `${col}侧`
  if (col === '中') return `${row}方`
  return `${row}${col}`
}

function readyText(e) {
  const m = e.meta
  const evs = (m.events || []).slice(0, 12)
  const lines = evs.map((ev) => {
    const span = ev.from != null && ev.to != null ? `${fmt(ev.from)}–${fmt(ev.to)}s` : `约 ${fmt(ev.t)}s`
    const area = ev.region ? ev.region.w * ev.region.h : 0
    const full = area >= 0.9
    const where =
      ev.kind === 'scene'
        ? ' · 整片'
        : ev.region
          ? full
            ? ''
            : area >= 0.55
              ? ` · ${whereText(ev.region)}（占大半屏）`
              : ` · ${whereText(ev.region)}`
          : ''
    const label = full && (ev.kind === 'cell' || ev.kind === 'lead') ? '整片变化' : KIND_TEXT[ev.kind] || '变化'
    const reg = ev.region
      ? `  crop→{x:${ev.region.x},y:${ev.region.y},w:${ev.region.w},h:${ev.region.h}}`
      : ''
    return `  ${ev.id}  ${span}  ${label}${where}  z=${fmt(ev.z, 1)}${ev.refined ? '' : '（粗）'}${reg}`
  })
  const more = (m.events || []).length - evs.length
  const kinds = m.eventKinds || {}
  const kindBits = [
    ['change', '整体'],
    ['cell', '局部'],
    ['lead', '突显'],
    ['scene', '换镜头'],
  ]
    .filter(([k]) => kinds[k])
    .map(([k, label]) => `${label} ${kinds[k]}`)
  const a = m.analysis || {}
  const ch = chaptersOf(m)
  const chJob = liveChapterJob(m.short)
  const chapterLines = chJob
    ? [`章节表：正在扫（${chJob.dur > 0 ? ((chJob.doneT / chJob.dur) * 100).toFixed(0) : 0}%）—— rewind_chapters({handle}) 看进度 / 停`]
    : ch
      ? [
          `章节表：${ch.cuts.length} 个镜头边界（${ch.fps}fps 全片扫过，用时 ${fmt((ch.scanMs || 0) / 1000)} 秒）—— rewind_chapters({handle}) 看表`,
          ...(ch.sheet?.path ? [`总览图：${ch.sheet.path}（${ch.sheet.cols}×${ch.sheet.rows}，一格一个镜头）—— 先 read_image 它，一眼看清这片子都拍了啥`] : []),
        ]
      : a.type === 'dense-cut'
        ? [
            `想要全片镜头清单：rewind_chapters({handle}) 出一张章节表（10fps 全片扫，约 ${C.estimate({ frames: C.frameCount(m.duration, 10), msPerFrame: C.CHAPTER_DEFAULTS.msPerFrameGuess }).text}，后台跑）。**只在用户要通读整片时才扫，别自动扫。**`,
          ]
        : []
  const typeLine =
    m.quick
      ? `快看模式：跳过了内容分型和精扫（候选是粗的），所以更快。要完整版就再 open 一次、不带 quick。`
      : a.type === 'dense-cut'
      ? `⚠ 内容分型：**切镜头密**（${a.probedSec || 20} 秒抽样里 ${a.cuts} 个疑似换镜头）——"整体变化"这一路分不清"换镜头"和"出事"，候选里混着大量换镜头；**「局部变化 / 一块突显」两路不受换镜头影响**，优先看那两类，或者直接按时间点抽帧。`
      : a.type === 'motion'
        ? `⚠ 内容分型：**画面一直在动、没有明显换镜头**（1fps 差分中位数 ${a.median}）——"整体变化"这一路基本失效（以前这种片子报 0 个候选）；现在靠「局部变化 / 一块突显」挑"某一块单独动"的时刻，**能用但仍会漏**：整屏每一块都一起变、又都没超出自己平时（比如一贯的满屏闪光）可能漏；整片 1fps 也抓不到小面积文字变化（要盯一个字段就用 probe 的 scan 细扫那一小段）。`
        : a.type === 'static'
          ? (m.events || []).length
            ? `内容分型：大部分时间画面不动（1fps 差分中位数 ${a.median}），只有少数时刻有变化——看下面的候选；持续的小面积变化（比如一直改的字段）整片扫抓不到，要盯它就用 probe 的 scan 细扫那一小段。`
            : `内容分型：整片都差不多（1fps 差分中位数 ${a.median}），没有明显变化——整片扫也抓不到小面积文字变化；先 probe scan 细扫、再 crop，或直接抽帧。`
          : ''
  return [
    `[回看] ${m.short} · 就绪`,
    `源：${m.source}`,
    `${m.width}×${m.height} · ${fmt(m.duration)} 秒 · 采样 ${m.sampledFps}fps（${m.frames} 帧，粗扫 ${m.scanMs} ms）`,
    `变化候选 ${(m.events || []).length} 个（精扫过的 ${m.refinedCount || 0} 个${kindBits.length ? ` · ${kindBits.join(' / ')}` : ''}）——**是像素变化，不是"发生了什么"**：`,
    ...(lines.length
      ? lines
      : ['  （三路都没抓到。可能是整屏一起动、变化太小，也可能真的没变；**但不等于没出事**——按你要查的时间点直接抽帧）']),
    ...(more > 0 ? [`  ……另外 ${more} 个没列，probe 时按时间窗取。`] : []),
    `  （3 秒内的候选会并成一组「可能同段」：一个弹窗的出现和消失、一套连招的开头和结尾）`,
    `  （带 crop→ 的候选已经告诉你「变在哪一块」：crop 直接抄这组 x/y/w/h，不用自己猜 0~1 坐标。没有 crop→ 的是整幅变化，区域得自己框）`,
    ...(typeLine ? [typeLine] : []),
    ...chapterLines,
    ...(m.digest?.path
      ? [``, `摘要拼图（整片均匀抽样，不是"代表帧"）：${m.digest.path}（${m.digest.cols}×${m.digest.rows}，每格约 ${fmt(m.duration / Math.max(1, m.digest.tiles))} 秒）—— 先 read_image 它，但它只够找，不够读字。`]
      : []),
    ...(m.subtitles?.count
      ? [
          `字幕：${m.subtitles.count} 条（${m.subtitles.source === 'sidecar' ? '同名文件' : `内嵌轨${m.subtitles.trackCount > 1 ? ` #${Number(m.subtitles.track) + 1}/${m.subtitles.trackCount}` : ''}`}）—— rewind_probe({handle, mode:"subtitle", q:"…"}) 按台词找`,
        ]
      : []),
    '',
    '下一步：',
    '· 想看某一秒整帧 → rewind_probe({handle, mode:"frame", at:秒})',
    '· 想看清某块字 → rewind_probe({handle, mode:"crop", at:秒, region:{x,y,w,h}})，region 是 0~1 的比例，不是像素',
    '· 想看全片 → rewind_probe({handle, mode:"mosaic"})：**不给 from/to 就是整片**，最多 64 格',
    '· 想看某一段 → rewind_probe({handle, mode:"mosaic", from:起, to:止, grid:"4x4"})：格间隔 = 窗长 ÷ 格数，可能比源帧率还密',
    '· 想查某个小字段/小角标什么时候变 → rewind_probe({handle, mode:"scan", from:起, to:止})：细扫那一小段（3fps、16×12 格），只报"哪一块变了"，再 crop 读字',
    '· 想按台词/字幕找 → rewind_probe({handle, mode:"subtitle", q:"关键词"})：有内嵌字幕轨或同名 .srt/.vtt/.ass/.ssa 才有效；多轨加 track:序号；硬字幕不算（字压在画面上的走 scan + crop）',
    '· 想同时搜字幕和听到的话 → rewind_probe({handle, mode:"text", q:"关键词"})：先 rewind_listen 跑过全片转写，声音里的内容才搜得到',
    '· 想读硬字幕 / 录屏 UI → rewind_probe({handle, mode:"ocr", at:秒, region:{x,y,w,h}})：**可选**，本机装了 tesseract 才可用；没装会明说 OCR_MISSING',
    '· 想把索引交给别的工具 → rewind_probe({handle, mode:"index"})：导出 index.json（v1 快照，不替代 meta）',
    '· 想听某一段说了什么 → rewind_listen({handle, from:起, to:止})：转成带时间戳的文字（要本机有 ffmpeg + faster-whisper）',
    '· 想听整片说了什么 → rewind_listen({handle})：后台分段转全片（几分钟），转完能整片看、也能按段秒取',
    '',
    `提醒：拼图读不出字。要读字必须 crop。模糊的字放大也救不回来——那是帧本身糊，换相邻更清楚的帧。`,
    footer(m),
  ].join('\n')
}

/* ------------------------------------------------------------------ */
/* 工具二：rewind_probe                                                */
/* ------------------------------------------------------------------ */

const PROBE_DESC = [
  '回看：从已经 open 的视频里，取某一刻的一帧 / 裁一块 / 拼一张 / 按台词找秒 / 导出索引。返回的是 **PNG 文件路径** 或 **文本结果**。',
  '',
  '**拿到路径之后必须用宿主的 read_image 去读它。** 不读就等于没看，别凭变化候选猜画面内容。',
  '如果你的宿主没有 read_image、或者当前模型不支持图片输入，就直接说"看不了图（MODEL_NO_VISION）"，不要假装看过。',
  '',
  '九种 mode：',
  '· mosaic —— 一段时间内的离散抽帧拼成一张。**不传 from/to 就是整片**（最多 64 格）；',
  '   格间隔 = 窗长 ÷ 格数，可能比源帧率还密（相邻格是同一帧）——返回里会写实际间隔。',
  '   想看整套连招：窗只框 1~3 秒、grid 4x4 或更密；但格之间仍是跳着的，短于间隔的动作会漏。',
  '   它只用来「找哪一格有事」，**读不出字**。',
  '· frame  —— 某一秒的整帧（scale 1~2）。',
  '· crop   —— 某一秒按比例裁一块，可放大 1~4 倍。**读字只能用这个。**放大救不了运动模糊：糊是帧本身糊，换相邻更清楚的帧。',
  '· diff   —— 前后的对比（左右两格）。**怀疑某个东西"在动"时先用它**，别靠单张图脑补。',
  '· scan   —— **细扫：不给图，只报"这一窗里哪一块变了"**。默认 3fps、640×360、16×12 格，比整片扫描细得多；',
  '   适合抓"某个小字段/小角标变了"和"一直动但有局部突出"的片子。返回每个候选的秒 + region，**读字还要再 crop**。',
  '   窗口 ≤120 秒、最多 480 帧（120×4fps）；一格都没变就明说没抓到，不硬凑。',
  '· subtitle —— **按台词/字幕找秒**：有内嵌字幕轨、或视频旁边有同名 .srt/.vtt/.ass/.ssa 时，',
  '   q 直接返回命中的时间段和原文（空格＝同一句里都要有，| ＝任一说法）；不给 q 就先列字幕概况。',
  '   多轨文件用 `track` 选第 N 条（0 开始）；不选就是第一条文本轨。返回会写明只读了哪条、共几条。',
  '   **它只读字幕轨，不是画面上的字（硬字幕不算）**；没字幕轨就明说，不假装有。',
  '· text   —— **字幕 + 转写一起搜**：同一个 q 同时查字幕轨和 whisper 全片转写，命中的每条标 [字幕] 或 [转写]。',
  '   转写要先用 rewind_listen 跑过；没跑就只查字幕，并明确说"声音里的内容还搜不到"。',
  '· ocr    —— **可选 OCR**：装了 tesseract 才可用，读某一秒某个 region 里画面上的字（硬字幕、录屏 UI、错误码）。',
  '   没装就明确报 OCR_MISSING，不静默降级；读字前仍建议先 scan 找区域，再 crop / ocr。',
  '· index  —— **导出索引 JSON v1**：把源身份、时长/帧率、镜头、字幕、候选事件写成一份可交换的 index.json。',
  '   它是快照，不替代 meta；源文件变了要重新 open 再导出。',
  '',
  '约定：',
  '· 时间单位是秒，from/to 是闭区间，单次跨度 ≤120 秒。',
  '· crop 的 region 是**比例 0~1**（x/y 左上角，w/h 宽高），不是像素。想裁右半边就是 {x:0.5,y:0,w:0.5,h:1}。',
  '· 图超过 1.5MB 会自动降 scale，并在返回文字里告诉你降到多少。',
  '· 每次返回都带「这次采样多密、可能漏什么」。',
  '',
  '六条必须记住的：',
  '1. **拼图读不出字**。你看到某格像是弹窗，就去那一秒 crop，别在拼图上认字。',
  '2. **整片 1fps 扫描抓不到小面积文字变化（14px 那种）**。问的是"某个字段值变没变"，先用 `scan` 细扫那一小段（把 grid 调到 16x12、fps 3），再按它给的 region crop 首尾两帧对比。',
  '3. 时间只有一个钟：video.currentTime。别自己按录制时间换算。',
  '4. 候选表里带 `crop→{x,y,w,h}` 的，那是检测器算出来的"变化区域"，**crop 直接抄它**，比自己猜准。',
  '5. **字幕轨 ≠ 画面上的字**。`subtitle` 只查内嵌轨 / 同名字幕；字压进画面的（硬字幕）还是 scan → crop，或装 tesseract 后用 `ocr`。',
  '6. **多字幕轨不是"没有字幕"**。返回写"只读了第 N 条轨（共 M 条）"时，0 命中只代表这条轨；换 `track` 再查，或看返回里的轨列表。',
].join('\n')

const PROBE_PARAMS = {
  type: 'object',
  properties: {
    handle: { type: 'string', description: 'rewind_open 返回的 handle。' },
    mode: {
      type: 'string',
      enum: ['mosaic', 'frame', 'crop', 'diff', 'scan', 'subtitle', 'text', 'ocr', 'index'],
      description: '取什么。默认 mosaic。subtitle=字幕找秒，text=字幕+转写一起搜，ocr=可选 OCR，index=导出索引 JSON v1。',
    },
    from: { type: 'number', description: '开始秒（闭区间）。frame/crop/ocr 只取这一秒；subtitle/text 用作筛选窗口。' },
    to: { type: 'number', description: '结束秒（闭区间）。mosaic/diff 用；subtitle/text 可选用作筛选窗口。' },
    at: { type: 'number', description: '单帧时刻。不填就用 from。' },
    region: {
      type: 'object',
      description: 'crop / ocr 专用，比例 0~1：{x,y,w,h}。ocr 不填就是整幅。',
      properties: {
        x: { type: 'number' },
        y: { type: 'number' },
        w: { type: 'number' },
        h: { type: 'number' },
      },
      required: ['x', 'y', 'w', 'h'],
      additionalProperties: false,
    },
    scale: { type: 'number', description: '放大倍数：frame 1~2，crop 1~4，ocr 0.25~4。默认 1。' },
    grid: { type: 'string', description: 'mosaic 的行列，比如 "4x4"。不填就按视频长度算。' },
    strategy: {
      type: 'string',
      enum: ['adaptive', 'uniform'],
      description: 'mosaic 取点方式：adaptive 按事件挑（默认），uniform 均匀。',
    },
    refine: { type: 'boolean', description: 'diff 专用：先在这一带加密扫一遍再取前后两帧。' },
    fps: { type: 'number', description: 'scan 专用：采样帧率 0.5~6，默认 3。窗口越长越慢。' },
    width: { type: 'number', description: 'scan 专用：解码宽度 320~1280，默认 640；字越小越往大调。' },
    q: { type: 'string', description: 'subtitle / text 专用：要找的词。空格＝同一句里都要有；| ＝任一说法。subtitle 不填就列字幕概况。' },
    limit: { type: 'number', description: 'subtitle / text 专用：最多返回几条命中，默认 subtitle 12、text 20，最多 50。' },
    track: { type: 'number', description: '内嵌字幕轨序号（0 开始）。subtitle / text / index 用；不填就是第一条文本轨。同名字幕文件优先，此时 track 无效。' },
    lang: { type: 'string', description: 'ocr 专用：tesseract 语言，默认 chi_sim+eng，按已装语言包自动降级。显式填了缺包的语言会报 OCR_LANG_MISSING。' },
    psm: { type: 'number', description: 'ocr 专用：tesseract --psm 页面分割模式，默认 6（统一文本块）。一般不用改。' },
  },
  required: ['handle'],
  additionalProperties: false,
}

function parseGrid(g, maxSide = 8) {
  const m = /^(\d+)\s*[x×*]\s*(\d+)$/i.exec(String(g || ''))
  if (!m) return null
  const cols = Math.max(1, Math.min(maxSide, Number(m[1])))
  const rows = Math.max(1, Math.min(maxSide, Number(m[2])))
  return { cols, rows }
}

/* ------------------------------------------------------------------ */
/* 字幕索引（0.5.0）                                                     */
/* ------------------------------------------------------------------ */

function cutText(s, n = 90) {
  const t = String(s || '').replace(/\s+/g, ' ').trim()
  return t.length > n ? t.slice(0, n - 1) + '…' : t
}

/** 取字幕：sidecar 优先（srt/vtt 不用 ffmpeg），否则内嵌字幕轨。
 *  track 是内嵌字幕轨序号（0 开始）；不传就取第一条文本轨。
 *  结果按 handle 缓存；版本 / sidecar / 选中的轨变了就重取。没有 ffmpeg 属于“暂时取不了”，不写缓存。 */
async function loadSubtitleIndex(e, { track = null } = {}) {
  const sidecar = Sub.findSidecar(e.source)
  const wantTrack = Number.isFinite(Number(track)) ? Math.max(0, Math.round(Number(track))) : null
  let trackInfo = null
  let selected = null

  if (!sidecar) {
    try {
      trackInfo = await Ff.probeSubtitleTracks(e.source)
    } catch {
      trackInfo = null
    }
    if (trackInfo && trackInfo.count) {
      if (wantTrack != null) {
        if (wantTrack >= trackInfo.count) {
          throw Object.assign(
            new Error(`没有第 ${wantTrack + 1} 条字幕轨：这个文件只有 ${trackInfo.count} 条`),
            { code: 'BAD_TRACK', tracks: trackInfo, requested: wantTrack },
          )
        }
        selected = wantTrack
      } else {
        selected = trackInfo.firstText >= 0 ? trackInfo.firstText : 0
      }
    } else {
      selected = wantTrack != null ? wantTrack : 0
    }
  }

  const stamp = Sub.sidecarStamp(sidecar)
  const cached = Store.readJson(Store.subtitlesFile(e.short))
  if (
    cached &&
    cached.version === VERSION &&
    cached.stamp === stamp &&
    cached.track === (sidecar ? null : selected) &&
    Array.isArray(cached.cues) &&
    cached.tracks !== undefined
  ) {
    return cached
  }

  const t0 = Date.now()
  let cues = []
  let source = 'none'
  let reason = ''
  let transient = false
  let encoding = null

  /* 选了一条图形字幕轨：不用去抽，直接说清楚它不是文本，并列出可换的文本轨。 */
  if (!sidecar && trackInfo && selected != null && trackInfo.tracks[selected] && !trackInfo.tracks[selected].text) {
    const rec = {
      version: VERSION,
      stamp,
      source: 'embedded',
      sidecar: '',
      tracks: trackInfo,
      track: selected,
      encoding: null,
      count: 0,
      cues: [],
      ms: Date.now() - t0,
      at: new Date().toISOString(),
      reason: 'NOT_TEXT',
    }
    Store.writeJsonAtomic(Store.subtitlesFile(e.short), rec)
    return rec
  }

  if (sidecar) {
    if (sidecar.ext === '.srt' || sidecar.ext === '.vtt') {
      const info = Sub.readSubtitleFileInfo(sidecar.path)
      cues = sidecar.ext === '.vtt' ? Sub.parseVtt(info.text) : Sub.parseSrt(info.text)
      source = 'sidecar'
      encoding = info.encoding
      if (!cues.length) reason = 'EMPTY'
    } else if (!ffmpeg || ffBroken) {
      reason = 'NO_FFMPEG'
      transient = true
    } else {
      const text = await Ff.convertSubtitleFile(sidecar.path)
      cues = Sub.parseSrt(text)
      source = 'sidecar'
      encoding = 'utf-8'
      if (!cues.length) reason = 'EMPTY'
    }
  } else if (!ffmpeg || ffBroken) {
    reason = 'NO_FFMPEG'
    transient = true
  } else {
    try {
      const text = await Ff.extractSubtitleStream(e.source, { track: selected })
      cues = Sub.parseSrt(text)
      source = 'embedded'
      encoding = 'utf-8'
      if (!cues.length) reason = 'EMPTY'
    } catch (x) {
      if (x && x.code === 'NO_TEXT_SUBTITLE') {
        source = 'embedded'
        reason = 'NOT_TEXT'
      } else if (x && x.code === 'NO_SUBTITLE') {
        source = 'none'
        reason = 'NO_SUBTITLE'
      } else if (x && x.code === 'FFMPEG_MISSING') {
        source = 'none'
        reason = 'NO_FFMPEG'
        transient = true
      } else {
        throw x
      }
    }
  }

  const rec = {
    version: VERSION,
    stamp,
    source,
    sidecar: sidecar ? path.basename(sidecar.path) : '',
    tracks: trackInfo,
    track: sidecar ? null : selected,
    encoding,
    count: cues.length,
    cues,
    ms: Date.now() - t0,
    at: new Date().toISOString(),
    reason,
  }
  if (!transient) Store.writeJsonAtomic(Store.subtitlesFile(e.short), rec)
  if (cues.length) {
    const tag = {
      count: cues.length,
      source,
      track: sidecar ? null : selected,
      trackCount: trackInfo?.count || 0,
      textCount: trackInfo?.textCount || 0,
    }
    try {
      Store.writeMeta(e.short, { ...e.meta, subtitles: tag })
      e.meta.subtitles = tag
    } catch {
      /* 写不进 meta 不影响本次结果 */
    }
  }
  return rec
}

function subtitleSourceLabel(idx) {
  if (idx.source === 'sidecar') return `同名 ${idx.sidecar || '字幕文件'}`
  if (idx.source === 'embedded') {
    return idx.track != null ? `内嵌字幕轨 #${idx.track + 1}` : '内嵌字幕轨'
  }
  return '没有字幕'
}

function trackListText(tracks) {
  if (!tracks || !tracks.tracks || !tracks.tracks.length) return ''
  return tracks.tracks
    .map((t) => `  #${t.ord + 1} ${t.codec || '未知'}${t.lang ? ` [${t.lang}]` : ''}${t.title ? ` ${t.title}` : ''} · ${t.text ? '文本' : '图形'}`)
    .join('\n')
}

function trackHint(idx) {
  if (idx.source !== 'embedded' || !idx.tracks || idx.tracks.count <= 1) return ''
  return `　只读了第 ${Number(idx.track) + 1} 条轨（共 ${idx.tracks.count} 条，文本轨 ${idx.tracks.textCount} 条）`
}

async function subtitleProbe(e, a, m) {
  const wantTrack = Number.isFinite(Number(a.track)) ? Math.max(0, Math.round(Number(a.track))) : null
  let idx
  try {
    idx = await loadSubtitleIndex(e, { track: wantTrack })
  } catch (x) {
    if (x && x.code === 'SUBTITLE_TOO_BIG') {
      return err('SUBTITLE_TOO_BIG', `[回看 · 字幕] ${e.short} · 同名字幕文件超过 16MB，不往内存里读（多半是坏文件）。换一条轨或把字幕文件清一下。`)
    }
    if (x && x.code === 'BAD_TRACK') {
      return err(
        'BAD_TRACK',
        `[回看 · 字幕] ${e.short} · 没有第 ${Number(x.requested) + 1} 条字幕轨（这个文件共 ${x.tracks?.count || 0} 条）。\n` +
          (trackListText(x.tracks) ? `可选的字幕轨：\n${trackListText(x.tracks)}\n` : '') +
          `换一条：rewind_probe({handle, mode:"subtitle", q:"…", track:序号})。`,
      )
    }
    return err(
      'SUBTITLE_FAILED',
      `读字幕失败：${String((x && x.message) || x).slice(0, 160)}\n如果是内嵌字幕，确认本机 ffmpeg 能读这条视频；也可以把同名 .srt 放到视频旁边再试。`,
    )
  }

  const cues = idx.cues || []
  const total = cues.length
  const from = Number.isFinite(Number(a.from)) ? Number(a.from) : null
  const to = Number.isFinite(Number(a.to)) ? Number(a.to) : null
  if (from != null && to != null && from >= to) {
    return err(BAD.BAD_RANGE, `区间不对：from=${fmt(from)}, to=${fmt(to)}，要么 from < to，要么只给一个。`)
  }
  const windowNote = from != null || to != null ? ` · 只看 ${from != null ? fmt(from) : '0'}–${to != null ? fmt(to) : fmt(m.duration)}s` : ''
  const q = String(a.q || '').trim()
  /* 多轨才提，单轨不提：只在"只读了一条"这件事可能影响结论时才说。 */
  const trackInfo = idx.tracks && idx.tracks.count > 1 ? idx.tracks : null
  const trackNote = trackHint(idx)
  const sidecarTrackNote =
    idx.source === 'sidecar' && wantTrack != null
      ? `　同名文件优先，track 只对内嵌字幕轨有效`
      : ''
  const trackBlock = trackInfo ? `\n可选的字幕轨：\n${trackListText(trackInfo)}` : ''

  if (idx.reason === 'NOT_TEXT') {
    const t = idx.tracks?.tracks?.[idx.track]
    return {
      ok: true,
      count: 0,
      source: idx.source,
      text:
        `[回看 · 字幕] ${e.short} · 这条轨不是文本字幕\n` +
        `第 ${Number(idx.track) + 1} 条轨是 ${t?.codec || '图形字幕'}，ffmpeg 转不出文字（PGS/DVD 这类是图片，不是文本）。\n` +
        (trackInfo
          ? `换一条文本轨：rewind_probe({handle, mode:"subtitle", q:"…", track:序号})。可选：\n${trackListText(trackInfo)}\n`
          : '') +
        `硬字幕（字直接压在画面上）不在这里——先用 probe 的 scan 细扫那一小段，再 crop 读字。` +
        footer(m),
    }
  }

  if (!total) {
    const why =
      idx.reason === 'NO_FFMPEG'
        ? '本机没找到 ffmpeg，读不了内嵌字幕轨。把同名 .srt / .vtt 放到视频旁边就能用（这两种不需要 ffmpeg）。'
        : idx.reason === 'EMPTY'
          ? '这条字幕轨 / 文件是空的，解析出 0 条。'
          : idx.tracks && idx.tracks.count >= 1
            ? `这个文件有 ${idx.tracks.count} 条字幕轨，但第 ${Number(idx.track) + 1} 条读不出文本（可能是图形字幕 PGS，不是文本）。`
            : '这片没有内嵌字幕轨，旁边也没有同名 .srt / .vtt / .ass / .ssa。'
    return {
      ok: true,
      count: 0,
      source: idx.source,
      text:
        `[回看 · 字幕] ${e.short} · 没有可用的字幕\n` +
        `${why}\n` +
        trackBlock +
        (q
          ? idx.tracks && idx.tracks.count >= 1
            ? `\n你要找的「${q}」在第 ${Number(idx.track) + 1} 条轨里不会有——这条轨读不出字（可能是图形字幕）。\n`
            : `你要找的「${q}」在字幕里不会有——这条片子上没有字幕轨可查。\n`
          : '') +
        `想按台词找而没有字幕可查 → rewind_listen({handle:'${e.short}'}) 先把全片转写出来（可选后端：要本机 Python ＋ faster-whisper；没装会如实报 WHISPER_MISSING，不会静默装、也不联网拉东西——首次转写要下载模型，口径见 README）。` +
        `硬字幕（字直接压在画面上）不在这里——先用 probe 的 scan 细扫那一小段，再 crop 读字。` +
        footer(m),
    }
  }

  if (!q) {
    const head =
      `[回看 · 字幕] ${e.short} · ${total} 条 · ${subtitleSourceLabel(idx)}${trackNote}${sidecarTrackNote}` +
      `（解析 ${idx.ms || 0} ms${idx.encoding ? ` · ${idx.encoding}` : ''}）${windowNote}`
    const lines = cues
      .filter((c) => (from == null || c.end >= from) && (to == null || c.start <= to))
      .slice(0, 6)
      .map((c, i) => `  ${i + 1}. ${Sub.clock(c.start)}–${Sub.clock(c.end)}  ${cutText(c.text)}`)
    return {
      ok: true,
      count: total,
      source: idx.source,
      text:
        `${head}\n` +
        trackBlock +
        (trackBlock ? '\n' : '') +
        (lines.length ? `${lines.join('\n')}\n` : '（这个时间窗里没有字幕）\n') +
        `按词找 → rewind_probe({handle, mode:"subtitle", q:"关键词"})。空格＝同一句里都要有，| ＝任一说法。` +
        (trackInfo ? ` 想换轨就加 track:序号。` : '') +
        `\n字幕是独立轨：画面上不一定有这些字；要核对画面用 frame / crop 那一秒。` +
        footer(m),
    }
  }

  const limit = Math.max(1, Math.min(50, Math.round(Number(a.limit) || 12)))
  const { total: hitTotal, hits } = Sub.searchCues(cues, q, { limit, from, to })
  /* Z2：命中带上下文台词窗（前后各一句）——池子是 cues 引用过滤，按身份找回原数组下标 */
  const cueAt = new Map(cues.map((c, i) => [c, i]))
  const ctx = (c) => {
    const at = cueAt.get(c)
    if (at == null) return { prev: null, next: null }
    return {
      prev: at > 0 ? { start: cues[at - 1].start, end: cues[at - 1].end, text: cues[at - 1].text } : null,
      next: at < cues.length - 1 ? { start: cues[at + 1].start, end: cues[at + 1].end, text: cues[at + 1].text } : null,
    }
  }
  const hitsOut = hits.map((c) => ({ ...c, ...ctx(c) }))
  const head =
    `[回看 · 字幕找「${q}」] ${e.short} · ${hitTotal} 条命中` +
    `（全片 ${total} 条字幕 · ${subtitleSourceLabel(idx)}${trackNote}${sidecarTrackNote}）${windowNote}`
  if (!hitTotal) {
    return {
      ok: true,
      count: total,
      hits: [],
      source: idx.source,
      text:
        `${head}\n` +
        (trackInfo
          ? `第 ${Number(idx.track) + 1} 条轨里没有。换个说法，或用 | 并列（"导出失败|权限不足"）；空格表示同一句里都要有。`
          : `字幕里没找到。换个说法，或用 | 并列（"导出失败|权限不足"）；空格表示同一句里都要有。`) +
        (trackInfo ? `\n这个文件有 ${trackInfo.count} 条字幕轨，现在只读了第 ${Number(idx.track) + 1} 条——别的轨里可能有：\n${trackListText(trackInfo)}\n` : '') +
        `如果这是硬字幕（字压在画面上），字幕轨里没有——用 probe scan + crop 读。` +
        footer(m),
    }
  }
  const lines = hitsOut.map((c, i) => {
    let s = `  ${i + 1}. ${Sub.clock(c.start)}–${Sub.clock(c.end)}  ${cutText(c.text)}`
    if (c.prev) s += `\n       ↳ 上一句：${Sub.clock(c.prev.start)}  ${cutText(c.prev.text, 34)}`
    if (c.next) s += `\n       ↳ 下一句：${Sub.clock(c.next.start)}  ${cutText(c.next.text, 34)}`
    return s
  })
  const moreNote = hitTotal > hits.length ? `\n（共 ${hitTotal} 条，只列前 ${hits.length} 条；用 from / to 缩小范围，或把 limit 调大）` : ''
  return {
    ok: true,
    count: total,
    hits: hitsOut,
    source: idx.source,
    text:
      `${head}\n` +
      `${lines.join('\n')}${moreNote}\n` +
      `字幕是独立轨，画面上不一定有字；要核对那一刻的画面 → rewind_probe({handle:'${e.short}', mode:"frame", at:${fmt(hits[0].start)}})。` +
      footer(m),
  }
}

/* ------------------------------------------------------------------ */
/* 文字检索（字幕 + 转写）、OCR、索引导出（0.6.x）                      */
/* ------------------------------------------------------------------ */

/** 同一个 q 同时查字幕和 ASR 转写：不新增工具，走 probe 的 text 模式。 */
async function textProbe(e, a, m) {
  const q = String(a.q || '').trim()
  if (!q) {
    return err('BAD_QUERY', '要找什么？给 q:"关键词"。空格＝同一句里都要有；| ＝任一说法。')
  }
  const from = Number.isFinite(Number(a.from)) ? Number(a.from) : null
  const to = Number.isFinite(Number(a.to)) ? Number(a.to) : null
  if (from != null && to != null && from >= to) {
    return err(BAD.BAD_RANGE, `区间不对：from=${fmt(from)}, to=${fmt(to)}，要么 from < to，要么只给一个。`)
  }
  if ((from != null && from < 0) || (to != null && to > m.duration)) {
    return err(BAD.BAD_RANGE, `这段不在视频里：视频是 0 ~ ${fmt(m.duration)} 秒。`)
  }

  let subIdx = null
  let subErr = ''
  try {
    subIdx = await loadSubtitleIndex(e, { track: a.track })
  } catch (x) {
    if (x && x.code === 'SUBTITLE_TOO_BIG') {
      return err('SUBTITLE_TOO_BIG', `[回看 · 字幕] ${e.short} · 同名字幕文件超过 16MB，不往内存里读（多半是坏文件）。换一条轨或把字幕文件清一下。`)
    }
    if (x && x.code === 'BAD_TRACK') {
      return err(
        'BAD_TRACK',
        `[回看 · 文字找] 没有第 ${Number(x.requested) + 1} 条字幕轨（这个文件共 ${x.tracks?.count || 0} 条）。\n` +
          (trackListText(x.tracks) ? `可选的字幕轨：\n${trackListText(x.tracks)}\n` : '') +
          `换一条：rewind_probe({handle, mode:"text", q:"…", track:序号})。`,
      )
    }
    subErr = String((x && x.message) || x).slice(0, 120)
  }

  const subCues = subIdx?.cues || []
  let subTotal = 0
  let subHits = []
  if (subCues.length) {
    const r = Sub.searchCues(subCues, q, { limit: 50, from, to })
    subTotal = r.total
    subHits = r.hits.map((c) => ({
      source: 'subtitle',
      start: c.start,
      end: c.end,
      text: c.text,
      track: subIdx.track == null ? null : Number(subIdx.track),
    }))
  }

  const segs = readTranscriptSegments(e.short)
  const txDone = transcriptOf(m)
  const txRunning = liveTranscriptJob(e.short)
  const txPool = segs.filter((s) => (from == null || s.t >= from) && (to == null || s.t < to))
  const txHits = segs.length ? Tx.matchSegments(txPool, q).map((s) => ({
    source: 'asr',
    start: s.t,
    end: Number.isFinite(Number(s.end)) ? Number(s.end) : s.t,
    text: s.text,
    shot: s.shot,
  })) : []
  const txTotal = txHits.length

  const subLabel = subCues.length
    ? `字幕 ${subCues.length} 条（${subtitleSourceLabel(subIdx)}${trackHint(subIdx)}）`
    : subErr
      ? `字幕读不了（${subErr}）`
      : subIdx?.reason === 'NO_FFMPEG'
        ? '字幕：本机没 ffmpeg，读不了内嵌轨'
        : subIdx?.reason === 'NOT_TEXT'
          ? `字幕：第 ${Number(subIdx.track) + 1} 条轨是图形字幕，不是文本`
          : '字幕：没有可用的字幕'
  const txLabel = txDone
    ? `转写 ${segs.length} 句（${txDone.model}）`
    : txRunning
      ? `转写还在跑（${txRunning.dur > 0 ? ((txRunning.doneT / txRunning.dur) * 100).toFixed(0) : 0}%）`
      : segs.length
        ? `转写 ${segs.length} 句（未完成）`
        : '转写：还没听全片'

  const limit = Math.max(1, Math.min(50, Math.round(Number(a.limit) || 20)))
  const hits = [...subHits, ...txHits].sort((x, y) => x.start - y.start || x.end - y.end)
  const shown = hits.slice(0, limit)
  const total = subTotal + txTotal
  const head =
    `[回看 · 文字找「${q}」] ${e.short} · ${total} 条命中` +
    `（字幕 ${subTotal} / 转写 ${txTotal}）` +
    ((from != null || to != null) ? ` · 只看 ${from != null ? fmt(from) : '0'}–${to != null ? fmt(to) : fmt(m.duration)}s` : '')
  const body = shown.length
    ? [
        ...shown.map((h, i) => `  ${i + 1}. ${Sub.clock(h.start)}–${Sub.clock(h.end)} [${h.source === 'subtitle' ? '字幕' : '转写'}] ${cutText(h.text)}`),
        ...(hits.length > shown.length ? [`  ……共 ${hits.length} 条，只列前 ${shown.length} 条；收窄 from/to，或把 limit 调大。`] : []),
      ]
    : [
        '  （字幕和转写里都没有命中。）',
        '换词试试：空格＝同一句里都要有；| ＝任一说法。转写是 whisper 听出来的，谐音会偏。',
      ]
  return {
    ok: true,
    query: q,
    total,
    subtitleTotal: subTotal,
    asrTotal: txTotal,
    hits: shown,
    text:
      `${head}\n` +
      `${subLabel} · ${txLabel}\n` +
      `${body.join('\n')}\n` +
      `来源分开标：字幕是字幕轨原文；转写是本地 whisper 听出来的字，可能有谐音。` +
      footer(m),
  }
}

/** OCR：可选后端，装了 tesseract 才用。读硬字幕 / 录屏 UI / 弹窗文字。 */
async function ocrProbe(e, a, m) {
  const ocr = Ocr.findOcr()
  if (!ocr) {
    return err(
      'OCR_MISSING',
      '这台机器没装 OCR（tesseract），读不了画面上的字。\n' +
        '硬字幕 / 录屏 UI 先用 rewind_probe({mode:"crop"}) 截出来交给模型读；\n' +
        '想开 OCR 就装 tesseract（Windows 装包 / macOS brew install tesseract），或设 REWIND_TESSERACT 指向它。',
    )
  }

  const at = Number.isFinite(Number(a.at)) ? Number(a.at) : Number.isFinite(Number(a.from)) ? Number(a.from) : NaN
  if (!Number.isFinite(at)) return err(BAD.BAD_RANGE, 'OCR 要给 at 或 from（秒）。')
  if (at < 0 || at > m.duration) return err(BAD.BAD_RANGE, `这个时刻不在视频里（0 ~ ${fmt(m.duration)} 秒）。`)

  let region = { x: 0, y: 0, w: 1, h: 1 }
  if (a.region) {
    const r = a.region
    if (!r || [r.x, r.y, r.w, r.h].some((v) => !Number.isFinite(Number(v)))) {
      return err(BAD.BAD_RANGE, 'ocr 的 region 要给 {x,y,w,h}，全是 0~1 的比例。')
    }
    region = { x: Number(r.x), y: Number(r.y), w: Number(r.w), h: Number(r.h) }
    if (region.w <= 0 || region.h <= 0) return err(BAD.BAD_RANGE, 'region 的 w / h 必须大于 0。')
    if (region.x < 0 || region.y < 0 || region.x + region.w > 1.0001 || region.y + region.h > 1.0001) {
      return err(BAD.BAD_RANGE, 'region 超出画面了：x+w 和 y+h 都要 ≤ 1。')
    }
  }
  const scale = Math.max(0.25, Math.min(4, Number(a.scale) || 1))
  const lang = a.lang ? String(a.lang) : Ocr.OCR_DEFAULT_LANG
  const explicitLang = !!a.lang
  const psm = Math.max(0, Math.min(13, Math.round(Number(a.psm) || 6)))

  const ffUsable = !!(ffmpeg && !ffBroken && ((m.width && m.height) || ffprobe))
  let img
  try {
    if (ffUsable) {
      try {
        img = await Ff.crop(e.source, { at, region, scale, width: m.width, height: m.height })
      } catch (x) {
        ffBroken = String((x && x.message) || x)
      }
    }
    if (!img) {
      await ensureLoaded(e)
      img = await withVideo(e, () => decoder.crop(e.short, { at, region, scale }))
    }
  } catch (x) {
    return err(BAD.SEEK, `截不出这一块：${String(x.message || x)}`)
  }

  const b64 = String(img.dataUrl).split(',')[1] || ''
  if (!b64) return err('OCR_FAILED', '截出来的图是空的，没法 OCR。')
  const stem = `${e.short}_ocr_${fmt(at, 2)}_${Math.round(region.x * 100)}-${Math.round(region.y * 100)}`
  let saved
  try {
    saved = Store.savePng(e.short, stem, img.dataUrl)
  } catch {
    saved = { path: '' }
  }

  let r
  try {
    r = await Ocr.ocrPng(Buffer.from(b64, 'base64'), { lang, explicitLang, psm })
  } catch (x) {
    if (x && x.code === 'OCR_LANG_MISSING') {
      return err(
        'OCR_LANG_MISSING',
        `tesseract 没装这个语言包：${lang}。\n已装：${(x.available || []).join(', ') || '（读不到语言列表）'}\n` +
          `换成已装的：rewind_probe({handle, mode:"ocr", at:…, lang:"chi_sim"})。`,
      )
    }
    if (x && x.code === 'OCR_TIMEOUT') return err('OCR_TIMEOUT', 'OCR 超时了：把区域裁小一点，或降低 scale 再试。')
    return err('OCR_FAILED', `OCR 失败：${String((x && x.message) || x).slice(0, 200)}`)
  }

  const text = String(r.text || '').trim()
  return {
    ok: true,
    png: saved.path || '',
    lang: r.lang,
    text:
      `[回看 · OCR] ${fmt(at, 2)}s · 区域 x=${region.x} y=${region.y} w=${region.w} h=${region.h} · ${Math.round(region.w * (m.width || 0))}×${Math.round(region.h * (m.height || 0))} 源像素 · 放大 ${scale}×\n` +
      (text
        ? `识别结果：\n${text}\n`
        : '没识别出字。可能这块没字 / 字太小 / 对比度低；换 region、把 scale 调到 2~3，或换相邻一秒再试。\n') +
      (saved.path ? `截图：${saved.path}（识别不准时用 read_image 对照原图）\n` : '') +
      `tesseract ${r.version} · 语言 ${r.lang} · ${r.ms} ms` +
      footer(m),
  }
}

/** 导出索引 JSON v1：给别的工具 / CLI 读的快照，不替代 meta.json。 */
async function indexProbe(e, a, m) {
  let subIdx = null
  let subNote = ''
  try {
    subIdx = await loadSubtitleIndex(e, { track: a.track })
  } catch (x) {
    subNote = `（字幕没导出：${String((x && x.message) || x).slice(0, 100)}）`
  }
  let mtimeMs = m.mtimeMs
  if (!Number.isFinite(Number(mtimeMs))) {
    try {
      mtimeMs = fs.statSync(e.source).mtimeMs
    } catch {}
  }
  const metaForExport = { ...m, mtimeMs }
  const json = Idx.buildIndexJson(metaForExport, {
    subtitles: subIdx,
    chapters: chaptersOf(m),
    generatedAt: new Date().toISOString(),
    generator: `dsh-rewinded/${VERSION}`,
  })
  const file = Store.indexFile(e.short)
  try {
    Store.writeJsonAtomic(file, json)
  } catch (x) {
    return err('INDEX_EXPORT_FAILED', `写不了索引文件：${String((x && x.message) || x)}`)
  }
  const subCount = json.subtitles.cues.length
  const shotText = json.shots.status === 'ready' ? `${json.shots.cuts.length} 个切点` : '镜头未生成'
  return {
    ok: true,
    path: file,
    index: json,
    text:
      `[回看 · 索引] ${e.short} · 已导出 v${Idx.INDEX_VERSION}\n` +
      `文件：${file}\n` +
      `schema ${Idx.INDEX_SCHEMA} · ${fmt(m.duration)} 秒 · ${json.events.length} 个候选 · ${subCount} 条字幕 · ${shotText}${json.index.quick ? ' · quick 索引（候选是粗的）' : ''}\n` +
      `这是快照：源文件内容变了（指纹不一致）就作废，要重新 open 再导出。${subNote}` +
      footer(m),
  }
}

const PROBE = {
  name: 'rewind_probe',
  description: PROBE_DESC,
  parameters: PROBE_PARAMS,
  output: {
    schema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        error: { type: 'string' },
        text: { type: 'string' },
        png: { type: 'string' },
        path: { type: 'string' },
      },
      required: ['ok', 'text'],
    },
    render: (_a, v) => [{ type: 'text', text: (v && v.text) || '' }],
  },
  async execute(args) {
    const a = args || {}
    if (!a.handle) return err(BAD.BAD_HANDLE, '要给 handle。')

    let e = entry(a.handle)
    if (!e) {
      const meta = Store.findByShort(a.handle)
      if (!meta) return err(BAD.BAD_HANDLE, `没有这个 handle：${a.handle}`)
      e = fromDisk(meta.short, meta)
    }
    if (e.status === 'indexing') return err(BAD.INDEXING, `[回看] ${e.short} 还在扫，等它就绪再来。`)
    if (e.status === 'failed') return err(e.error?.code || 'INDEX_FAILED', `索引失败了：${e.error?.message || ''}`)

    const m = e.meta
    const dur = m.duration
    const mode = a.mode || 'mosaic'

    /* frame/crop/ocr 走 ffmpeg 时不需要浏览器（也不用 open <video>）；
       subtitle/text/index 是读缓存/文本，也不需要浏览器；其余模式仍需浏览器解码。
       没 ffprobe 又没宽高时 ffmpeg 也读不出分辨率，这种机器直接走浏览器。 */
    const ffUsable = !!(ffmpeg && !ffBroken && ((m.width && m.height) || ffprobe))
    const textOnly = mode === 'subtitle' || mode === 'text' || mode === 'index'
    const needsBrowser =
      !textOnly && !(ffUsable && (mode === 'frame' || mode === 'crop' || mode === 'ocr'))
    try {
      if (!fs.existsSync(e.source)) {
        return err(BAD.MOVED, `源文件不在了：${e.source}`)
      }
      if (needsBrowser) await ensureLoaded(e)
    } catch (x) {
      return err(x.code || BAD.SEEK, `打不开源文件：${e.source}\n${String(x.message || x)}`)
    }

    /* ---- 文本类：subtitle / text / index（零模型，不依赖浏览器）---- */
    if (mode === 'subtitle') {
      return await subtitleProbe(e, a, m)
    }
    if (mode === 'text') {
      return await textProbe(e, a, m)
    }
    if (mode === 'index') {
      return await indexProbe(e, a, m)
    }

    /* ---- 时间窗 ---- */
    const hasFrom = Number.isFinite(Number(a.from))
    const hasTo = Number.isFinite(Number(a.to))
    const hasAt = Number.isFinite(Number(a.at))
    /* mosaic 不传区间 = 整片（0.1.2 之前这里会直接报错，和文案打架） */
    const wholeFilm = mode === 'mosaic' && !hasFrom && !hasTo && !hasAt
    const at = hasAt ? Number(a.at) : hasFrom ? Number(a.from) : NaN
    let from = hasFrom ? Number(a.from) : wholeFilm ? 0 : hasTo ? Math.max(0, Number(a.to) - 10) : NaN
    let to = hasTo ? Number(a.to) : wholeFilm ? dur : Number.isFinite(from) ? from + (mode === 'mosaic' || mode === 'diff' || mode === 'scan' ? 10 : 0) : NaN

    if (mode === 'frame' || mode === 'crop' || mode === 'ocr') {
      const t = Number.isFinite(at) ? at : from
      if (!Number.isFinite(t)) return err(BAD.BAD_RANGE, '要给 at 或 from（秒）。')
      if (t < 0 || t > dur) return err(BAD.BAD_RANGE, `这个时刻不在视频里（0 ~ ${fmt(dur)} 秒）。`)
      from = t
      to = t
    } else {
      if (!Number.isFinite(from) || !Number.isFinite(to)) {
        return err(
          BAD.BAD_RANGE,
          mode === 'mosaic' ? '要给 from / to（秒）；只看整片就只传 handle。' : `${mode} 要给 from / to（秒）。`,
        )
      }
      to = Math.min(to, dur)
      if (from < 0 || from >= to) {
        return err(BAD.BAD_RANGE, `区间不对：from=${fmt(from)}, to=${fmt(to)}，视频是 0 ~ ${fmt(dur)} 秒。`)
      }
      if (to - from > S.DEFAULTS.windowMaxSec && !wholeFilm) {
        return err(
          BAD.RANGE_TOO_LARGE,
          `一次最多 ${S.DEFAULTS.windowMaxSec} 秒（你要的是 ${fmt(to - from)} 秒）。把区间切小一点再来；只看全片就只传 handle。`,
        )
      }
    }

    const stem =
      mode === 'mosaic' || mode === 'diff'
        ? `${e.short}_${mode}_${fmt(from, 2)}-${fmt(to, 2)}`
        : `${e.short}_${mode}_${fmt(from, 2)}`

    /* ---- mosaic ---- */
    if (mode === 'mosaic') {
      const span = to - from
      const hint = parseGrid(a.grid)
      const tilesWanted = hint ? hint.cols * hint.rows : Math.min(64, Math.max(4, S.planTiles(span)))
      const grid = hint ? { ...hint, tiles: hint.cols * hint.rows } : S.planGrid(tilesWanted)

      /* 先铺满整段：恰好 N 个均匀点。
         0.1.2 这里是"生成 2N 个再取前 N 个"，结果只盖窗口前半段（GPT 与小问都抓到，我实测复现过）。 */
      let times = S.uniformTimes(grid.tiles, span).map((t) => +(from + t).toFixed(2))
      if ((a.strategy || 'adaptive') === 'adaptive') {
        const inside = (m.events || [])
          .filter((ev) => ev.t >= from - 0.5 && ev.t <= to + 0.5)
          .slice()
          .sort((x, y) => y.z - x.z)
        const maxSwap = Math.max(1, Math.floor(grid.tiles / 3))
        for (const ev of inside.slice(0, maxSwap)) {
          const t = Math.min(dur - 0.05, Math.max(0, ev.from != null ? ev.from : ev.t))
          let best = -1
          let bestD = Infinity
          for (let i = 0; i < times.length; i++) {
            const d = Math.abs(times[i] - t)
            if (d < bestD) {
              bestD = d
              best = i
            }
          }
          if (best >= 0 && bestD > 0.2) times[best] = +t.toFixed(2)
        }
        times.sort((x, y) => x - y)
      }

      const items = times.map((t) => ({ t }))

      const img = await mosaicWithCap(e, stem, { cols: grid.cols, rows: grid.rows, items, labelH: 20 })
      const cellList = times
        .map((t, i) => `${i + 1}:${fmt(t, 1)}s`)
        .join('  ')
      const step = span / Math.max(1, times.length)
      const dense = step < 0.034
      return {
        ok: true,
        png: img.path,
        text:
          `[回看 · 拼图] ${grid.cols}×${grid.rows} 格，${fmt(from)}–${fmt(to)}s${wholeFilm ? '（整片）' : ''}\n` +
          `实际取点 ${fmt(times[0])}–${fmt(times[times.length - 1])}s，共 ${times.length} 个，间隔约 ${fmt(step, 2)} 秒\n` +
          (dense ? `⚠ 间隔比源帧率还密，相邻格可能是同一帧——把窗口改短或格数改少。\n` : '') +
          (img.overCap ? `⚠ 图已尽力缩小仍是 ${(img.bytes / 1048576).toFixed(2)} MB，超过 1.5MB 上限。\n` : '') +
          `图：${img.path}\n` +
          `用 read_image 读它——但只能看「哪一格有事」，图里的字是读不出来的。\n` +
          `格子顺序（从左到右、从上到下）：${cellList}\n` +
          (times.length < grid.tiles ? `（只有 ${times.length} 个时刻，后面几格空着）\n` : '') +
          footer(m),
      }
    }

    /* ---- scan（0.4：细扫 / video grep 的地基） ---- */
    if (mode === 'scan') {
      const fps = Math.max(0.5, Math.min(6, Number(a.fps) || S.FINE_DEFAULTS.fineFps))
      const width = Math.max(320, Math.min(1280, Math.round(Number(a.width) || S.FINE_DEFAULTS.fineW)))
      const grid = parseGrid(a.grid, 24) || {
        cols: S.FINE_DEFAULTS.fineGridW,
        rows: S.FINE_DEFAULTS.fineGridH,
      }
      const budget = S.fineFrameBudget(from, to, fps)
      if (budget.over) {
        return err(
          BAD.RANGE_TOO_LARGE,
          `这一窗按 ${fps}fps 要抽 ${budget.frames} 帧，超过上限 ${budget.cap}。把窗口缩短，或把 fps 降到 ${budget.maxFps} 以下。`,
        )
      }
      const vw = m.width || 0
      const vh = m.height || 0
      const height = Math.max(18, Math.round((width * (vh && vw ? vh / vw : 9 / 16)) / 2) * 2)
      const part = await withVideo(e, () =>
        decoder.scan(e.short, {
          fps,
          w: width,
          h: height,
          gw: grid.cols,
          gh: grid.rows,
          cells: true,
          from,
          to,
        }),
      )
      const peaks = S.pickFinePeaks(part.series, { gridW: grid.cols, gridH: grid.rows })
      const events = S.buildEvents(peaks, dur)
      const lines = events.map((ev) => {
        const where =
          ev.kind === 'scene' ? ' · 整片' : ev.region ? ` · ${whereText(ev.region)}` : ''
        const reg = ev.region
          ? `  crop→{x:${ev.region.x},y:${ev.region.y},w:${ev.region.w},h:${ev.region.h}}`
          : ''
        return `  ${ev.id}  ${fmt(ev.t, 1)}s  ${KIND_TEXT[ev.kind] || '变化'}${where}  z=${fmt(ev.z, 1)}${reg}`
      })
      const label = events.length ? '候选' : '没抓到'
      return {
        ok: true,
        events,
        text:
          `[回看 · 细扫] ${fmt(from)}–${fmt(to)}s · ${fps}fps · ${width}×${height} · ${grid.cols}×${grid.rows} 格（${part.frames} 帧，${part.ms} ms）\n` +
          (lines.length
            ? `${label} ${events.length} 个：\n${lines.join('\n')}\n`
            : `这一窗没抓到明显变化：每格都比自己平时安静。可能真没变，也可能变化小于一格、或短于 ${fmt(1 / fps, 2)} 秒。\n`) +
          `细扫报的是「哪一块变了」，不是「变成了什么」——读字要拿这个 region 去 crop 那一秒。\n` +
          `窗口越细越慢：帧数 = 窗口×fps，上限 ${S.FINE_DEFAULTS.maxFineFrames} 帧。没变化就不硬凑。` +
          footer(m),
      }
    }

    /* ffmpeg 抽帧：一旦失败（没有 ffprobe / 解码失败 / 超时）就当场退回浏览器，
       不让一次抽帧把整个工具调用打死（评审 2026-11-14 的 P2）。 */
    const ffFallbackNote = () => (ffBroken ? `\n（ffmpeg 这次没用上：${ffBroken.slice(0, 80)}——已退回浏览器解码）` : '')

    /* ---- frame ---- */
    /* ---- ocr（可选后端；没装 tesseract 就明确报 OCR_MISSING）---- */
    if (mode === 'ocr') {
      return await ocrProbe(e, a, m)
    }

    if (mode === 'frame') {
      const scale = Math.max(0.1, Math.min(2, Number(a.scale) || 1))
      const shot = async (s) => {
        if (ffUsable) {
          try {
            return await Ff.frame(e.source, { at: from, scale: scale * s, width: m.width, height: m.height })
          } catch (x) {
            ffBroken = String((x && x.message) || x)
          }
        }
        await ensureLoaded(e)
        return withVideo(e, () => decoder.frame(e.short, { at: from, scale: +(scale * s).toFixed(3) }))
      }
      const img = await saveWithCap(e.short, stem, shot)
      return {
        ok: true,
        png: img.path,
        text:
          `[回看 · 整帧] ${fmt(from, 2)}s · ${img.width}×${img.height}\n` +
          `图：${img.path}\n` +
          `用 read_image 读这张。` +
          downNote(img) +
          ffFallbackNote() +
          footer(m),
      }
    }

    /* ---- crop ---- */
    if (mode === 'crop') {
      const r = a.region
      if (!r || [r.x, r.y, r.w, r.h].some((v) => !Number.isFinite(Number(v)))) {
        return err(BAD.BAD_RANGE, 'crop 要给 region：{x,y,w,h}，全是 0~1 的比例。')
      }
      const region = { x: Number(r.x), y: Number(r.y), w: Number(r.w), h: Number(r.h) }
      if (region.w <= 0 || region.h <= 0) return err(BAD.BAD_RANGE, 'region 的 w / h 必须大于 0。')
      if (region.x < 0 || region.y < 0 || region.x + region.w > 1.0001 || region.y + region.h > 1.0001) {
        return err(BAD.BAD_RANGE, 'region 超出画面了：x+w 和 y+h 都要 ≤ 1。')
      }
      const scale = Math.max(0.25, Math.min(4, Number(a.scale) || 1))
      let img
      try {
        const shot = async (s) => {
          if (ffUsable) {
            try {
              return await Ff.crop(e.source, { at: from, region, scale: scale * s, width: m.width, height: m.height })
            } catch (x) {
              ffBroken = String((x && x.message) || x)
            }
          }
          await ensureLoaded(e)
          return withVideo(e, () => decoder.crop(e.short, { at: from, region, scale: +(scale * s).toFixed(3) }))
        }
        img = await saveWithCap(e.short, `${stem}_${Math.round(region.x * 100)}-${Math.round(region.y * 100)}`, shot)
      } catch (x) {
        return err(BAD.SEEK, `裁不出来：${String(x.message || x)}`)
      }
      const px = img.source
      return {
        ok: true,
        png: img.path,
        text:
          `[回看 · 裁剪] ${fmt(from, 2)}s · 原分辨率 ${px.w}×${px.h} → 输出 ${img.width}×${img.height}\n` +
          `源区域（像素）：x=${px.x} y=${px.y} w=${px.w} h=${px.h}（占画面 ${(region.w * 100).toFixed(1)}%×${(region.h * 100).toFixed(1)}%）\n` +
          `图：${img.path}\n` +
          `用 read_image 读这张——这才是能看清字的那一步。` +
          downNote(img) +
          ffFallbackNote() +
          footer(m),
      }
    }

    /* ---- diff ---- */
    if (mode === 'diff') {
      const mid = (from + to) / 2
      let start = from
      let end = to
      if (a.refine) {
        try {
          const fine = await withVideo(e, () =>
            decoder.scan(e.short, {
              fps: S.DEFAULTS.fineFps,
              w: S.DEFAULTS.scanW,
              h: S.DEFAULTS.scanH,
              gw: S.DEFAULTS.gridW,
              gh: S.DEFAULTS.gridH,
              from,
              to,
            }),
          )
          const span = S.refineSpan(fine.series)
          if (span) {
            start = Math.max(0, span.from - 0.2)
            end = Math.min(dur - 0.02, span.to + 0.2)
          }
        } catch {}
      } else {
        start = Math.max(0, mid - 1)
        end = Math.min(dur - 0.02, mid + 1)
      }
      const items = [
        { t: +start.toFixed(2) },
        { t: +end.toFixed(2) },
      ]
      const img = await mosaicWithCap(e, stem, { cols: 1, rows: 2, items, labelH: 24 })
      return {
        ok: true,
        png: img.path,
        text:
          `[回看 · 对比] 上：${fmt(start, 2)}s　下：${fmt(end, 2)}s\n` +
          `图：${img.path}\n` +
          `用 read_image 读它。两格差在哪，就是你该解释的地方；认不出就分别 crop 同一块区域再比。` +
          footer(m),
      }
    }

    return err('UNKNOWN_MODE', `不认识的 mode：${mode}`)
  },
}

/* ------------------------------------------------------------------ */
/* 工具三：rewind_note                                                 */
/* ------------------------------------------------------------------ */

const NOTE_DESC = [
  '回看：把「这一刻你看到了什么」记下来。不是自由文本日记，是带时间点的观察记录。',
  '',
  '为什么记：视频是一次性的，看到的东西不记就没了；下次同一个视频再打开，你还能接上上次的判断。',
  '',
  '每条写清楚：',
  '· at     —— 哪一秒（用 probe 报给你的那个秒数，别自己换算）',
  '· span   —— 这个现象持续多久（可选）',
  '· obs    —— 你到底在图上看到了什么。「红色提示条，写着权限不足 E-4031」，不是「有个问题」',
  '· conf   —— 你有多确定（0~1）。可以低，低比假装高好',
  '· question —— 你要回答的那个问题（可选）',
  '· verdict —— 你的结论（可选，允许空）',
  '',
  'action:"list" 可以看这个视频记过什么。',
  '日志会长期保留（不像截图 7 天就清）。不想留了用 rewind_forget 一起删。',
].join('\n')

const NOTE = {
  name: 'rewind_note',
  description: NOTE_DESC,
  parameters: {
    type: 'object',
    properties: {
      handle: { type: 'string', description: '视频的 handle。' },
      action: { type: 'string', enum: ['add', 'list'], description: '默认 add。' },
      at: { type: 'number', description: '哪一秒。' },
      span: {
        type: 'array',
        description: '持续区间 [起, 止]（秒），可选。',
        items: { type: 'number' },
      },
      obs: { type: 'string', description: '看到了什么，具体到能复述。' },
      conf: { type: 'number', description: '置信度 0~1，可选。' },
      question: { type: 'string', description: '要回答的问题，可选。' },
      verdict: { type: 'string', description: '结论，可选，允许空。' },
      limit: { type: 'number', description: 'list 时最多几条，默认 20。' },
    },
    required: ['handle'],
    additionalProperties: false,
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        error: { type: 'string' },
        text: { type: 'string' },
      },
      required: ['ok', 'text'],
    },
    render: (_a, v) => [{ type: 'text', text: (v && v.text) || '' }],
  },
  async execute(args) {
    const a = args || {}
    if (!a.handle) return err(BAD.BAD_HANDLE, '要给 handle。')
    const meta = entry(a.handle)?.meta || Store.findByShort(a.handle)
    if (!meta) return err(BAD.BAD_HANDLE, `没有这个 handle：${a.handle}`)

    if ((a.action || 'add') === 'list') {
      const notes = Store.readNotes(meta.short)
      if (!notes.length) return { ok: true, text: `[回看] ${meta.short} 还没有观察记录。` }
      const limit = Math.max(1, Math.min(50, Number(a.limit) || 20))
      const body = notes
        .slice(-limit)
        .map((n) => {
          const span = n.span ? `（${fmt(n.span[0])}–${fmt(n.span[1])}s）` : ''
          return `· ${fmt(n.at)}s${span} ${n.obs}${n.conf != null ? ` [确定 ${fmt(n.conf, 2)}${n.conf < 0.5 ? ' 待验证' : ''}]` : ''}${n.verdict ? ` → ${n.verdict}` : ''}`
        })
        .join('\n')
      return { ok: true, text: `[回看 · 观察记录] ${meta.short} 共 ${notes.length} 条（最近 ${Math.min(limit, notes.length)} 条）\n${body}` }
    }

    if (!Number.isFinite(Number(a.at))) return err(BAD.BAD_RANGE, '要给 at（哪一秒）。')
    if (!a.obs || !String(a.obs).trim()) return err('EMPTY_OBS', 'obs 不能空：你到底在图上看到了什么？')

    const rec = {
      at: Number(a.at),
      span: Array.isArray(a.span) && a.span.length === 2 ? a.span.map(Number) : null,
      obs: String(a.obs).slice(0, 2000),
      conf: Number.isFinite(Number(a.conf)) ? Math.max(0, Math.min(1, Number(a.conf))) : null,
      question: a.question ? String(a.question).slice(0, 500) : null,
      verdict: a.verdict ? String(a.verdict).slice(0, 500) : null,
      atText: new Date().toISOString().replace('T', ' ').slice(0, 19),
    }
    Store.appendNote(meta.short, rec)
    const low = rec.conf != null && rec.conf < 0.5
    return {
      ok: true,
      text:
        `[回看 · 记下] ${meta.short} @ ${fmt(rec.at)}s\n${rec.obs}\n` +
        (low ? `（置信度 ${fmt(rec.conf, 2)} —— 已标成**待验证**：这种低置信结论别当下游事实引用。）\n` : '') +
        `（日志长期保留。不想留就说清楚，用 rewind_forget 连截图一起删。）`,
    }
  },
}

/* ------------------------------------------------------------------ */
/* D2（Z1 安全批）：watch 目录里这个视频的产物（放大图 / 分镜表 / 索引缓存）。
 * 旧版 rewind_forget 清不掉它们，「不留痕迹」落空——验收裁决表 D2 钉死改代码。
 * watch 侧命名约定：文件名一律 `${short}_` 开头（zoom/sheet/cells 三族），下划线
 * 收尾把不同视频隔开，不会误伤 short 前缀相同的另一个 handle。 */
function watchArtefacts(short) {
  try {
    return fs
      .readdirSync(WATCH_DIR)
      .filter((f) => f.startsWith(short + '_'))
      .map((f) => {
        let size = 0
        try {
          size = fs.statSync(path.join(WATCH_DIR, f)).size
        } catch {}
        return { name: f, path: path.join(WATCH_DIR, f), size }
      })
  } catch {
    return []
  }
}

function watchForget(short) {
  let n = 0
  let bytes = 0
  for (const it of watchArtefacts(short)) {
    try {
      fs.rmSync(it.path, { recursive: true, force: true })
      n++
      bytes += it.size
    } catch {}
  }
  return { n, bytes }
}

/* 工具四：rewind_forget                                               */
/* ------------------------------------------------------------------ */

const FORGET_DESC = [
  '回看：把这个视频的中间产物（拼图 / 裁剪图 / 缩略图）和**观察日志**一起删掉。',
  '',
  '两样东西的分工：截图 7 天自己会清；观察日志不清，一直留着。',
  '所以「不想留下我看过它的痕迹」时用这个 —— 它会连日志一起删。',
  '',
  '**这是唯一会删东西的动作**，所以要 confirm:true 才真删；不给 confirm 只告诉你将删什么。',
  '只动 ~/.dsh/dsh-rewind/<handle>/ 这一个目录，外加 watch 目录里这个视频的产物',
  '（放大图 / 分镜表 / 索引缓存，`${short}_` 开头的那几族）——不碰源视频。',
].join('\n')

const FORGET = {
  name: 'rewind_forget',
  description: FORGET_DESC,
  parameters: {
    type: 'object',
    properties: {
      handle: { type: 'string', description: '视频的 handle。' },
      confirm: { type: 'boolean', description: '第一次别给，看完清单再给 true。' },
    },
    required: ['handle'],
    additionalProperties: false,
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        error: { type: 'string' },
        text: { type: 'string' },
      },
      required: ['ok', 'text'],
    },
    render: (_a, v) => [{ type: 'text', text: (v && v.text) || '' }],
  },
  async execute(args) {
    const a = args || {}
    const handle = String(a.handle || '')
    if (!/^[0-9a-f]{6,64}$/i.test(handle)) {
      return err(BAD.BAD_HANDLE, 'handle 格式不对：应是 6~64 位十六进制指纹前缀。')
    }
    const meta = entry(handle)?.meta || Store.findByShort(handle)
    const short = meta?.short || (typeof meta?.full === 'string' && /^[0-9a-f]{64}$/i.test(meta.full) ? meta.full.slice(0, 8) : null)
    if (!short || !/^[0-9a-f]{8}$/i.test(short)) return err(BAD.BAD_HANDLE, `没有这个 handle：${handle}`)

    const notes = Store.readNotes(short)
    const bytes = Store.cacheBytes(short)
    const watchFiles = watchArtefacts(short)

    if (!a.confirm) {
      return {
        ok: true,
        text:
          `[回看 · 将要删除] ${short}\n` +
          `· 截图缓存 ${(bytes / 1048576).toFixed(2)} MB\n` +
          `· 观察记录 ${notes.length} 条\n` +
          `· 观察窗产物 ${watchFiles.length} 个（放大图 / 分镜表 / 索引缓存，D2 起一并清）\n` +
          `· 目录：${Store.handleDir(short)}\n` +
          `源视频不动。真要删就再来一次，带 confirm:true。`,
      }
    }

    try {
      const j = chapterJobs.get(short)
      if (j && j.state === 'scanning') j.state = 'cancelled'
      chapterJobs.delete(short)
      const tj = transcriptJobs.get(short)
      if (tj && tj.state === 'running') tj.state = 'cancelled'
      transcriptJobs.delete(short)
      await decoder.drop(short)
    } catch {}
    live.delete(short)
    const w = watchForget(short)
    const r = Store.forget(short)
    return {
      ok: true,
      text: r.removed
        ? `[回看] ${short} 已删除：截图 ${(bytes / 1048576).toFixed(2)} MB ＋ 观察记录 ${notes.length} 条 ＋ 观察窗产物 ${w.n} 个。源视频没动。`
        : `[回看] ${short} 本来就不存在（顺带清了观察窗产物 ${w.n} 个）。`,
    }
  },
}

/* ------------------------------------------------------------------ */
/* 工具五：rewind_chapters                                             */
/* ------------------------------------------------------------------ */

const CHAPTERS_DESC = [
  '回看：给一个**长视频**做「章节表」——全片 10fps 扫一遍，列出所有镜头边界（硬切）。**不默认跑**，因为要花几分钟。',
  '',
  '什么时候用：用户说「这条视频从头到尾发生了什么」「都有哪些画面」；或者你要在 5 分钟以上的视频里建立全局印象，而 1fps 的变化候选不可信（切镜头密、整屏在动）。',
  '什么时候别用：只看某一刻 / 某一段 → 直接 rewind_probe；1 分钟以内的短片 → 抽几张图就够。',
  '',
  '怎么用：',
  '1. rewind_chapters({handle}) → 立刻回一行，后台开始扫（整片 10fps，本机约 63 ms/帧）。',
  '2. 过几分钟再 rewind_chapters({handle}) → 报进度；扫完自动出表。',
  '3. 出表之后同一条命令看表；给 from / to 只看一段，limit 调条数（默认 40，最大 200）；force:true 重扫。',
  '   扫完会顺手给一张**总览图**（一格一个镜头，最多 64 格）：先 read_image 它，比看表快。',
  '4. 想只看某一截的总览：rewind_chapters({handle, action:"sheet", from:…, to:…, grid:"4x4"})。',
  '',
  '成本（写死，不是猜的）：8.5 分钟的片子约 5 分钟；上限 9000 帧（10fps 下 15 分钟），超过直接拒绝并建议 fps:5。',
  '扫的时候 probe 会排队（每块 6 秒视频，最多等几秒），不会把画面读错。中途取消/DSH 重启都不丢：下次从断的地方接着扫。',
  '',
  '它给的是**镜头边界**，不是"剧情章节"：',
  '· 只认硬切；淡入淡出 / 溶解认不出；闪一帧的闪光会特意挡掉；',
  '· 每个镜头里是什么，还得 probe 看（章节表只回答"哪里切了"）；',
  '· 多机位/切镜头密的片子（比赛回放、剪辑视频）会有很多镜头——这是片子的形状，不是出错。',
].join('\n')

const CHAPTERS = {
  name: 'rewind_chapters',
  description: CHAPTERS_DESC,
  parameters: {
    type: 'object',
    properties: {
      handle: { type: 'string', description: '视频的 handle（先用 rewind_open 打开）。' },
      action: {
        type: 'string',
        enum: ['start', 'status', 'cancel', 'list', 'sheet'],
        description: '默认：没扫过就 start，在扫就 status，扫完就 list。sheet = 生成/重生成镜头总览图。',
      },
      from: { type: 'number', description: 'list / sheet 时只看这个时刻之后（秒）。' },
      to: { type: 'number', description: 'list / sheet 时只看这个时刻之前（秒）。' },
      limit: { type: 'number', description: 'list 最多几行，默认 40，最大 200。' },
      grid: { type: 'string', description: 'sheet 的行列，比如 "8x8"、"4x4"；不填按镜头数自动。' },
      fps: { type: 'number', description: '扫描帧率，默认 10；片子太长时给 5。' },
      force: { type: 'boolean', description: '已经有章节表了还要重扫时给 true。' },
    },
    required: ['handle'],
    additionalProperties: false,
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        error: { type: 'string' },
        text: { type: 'string' },
        png: { type: 'string' },
      },
      required: ['ok', 'text'],
    },
    render: (_a, v) => [{ type: 'text', text: (v && v.text) || '' }],
  },
  async execute(args) {
    const a = args || {}
    if (!a.handle) return err(BAD.BAD_HANDLE, '要给 handle（先用 rewind_open 打开视频）。')

    let e = entry(a.handle)
    if (!e) {
      const meta = Store.findByShort(a.handle)
      if (!meta) return err(BAD.BAD_HANDLE, `没有这个 handle：${a.handle}`)
      if (meta.status === 'failed') {
        return err(meta.error?.code || 'INDEX_FAILED', `这个 handle 上次索引失败了。先 rewind_open({source, force:true})）。`)
      }
      e = fromDisk(meta.short, meta)
    }
    if (e.status === 'indexing') return err(BAD.INDEXING, `[回看] ${e.short} 还在索引，等它就绪再扫章节表。`)
    if (e.status === 'failed') return err(e.error?.code || 'INDEX_FAILED', `索引失败了：${e.error?.message || ''}`)

    const running = liveChapterJob(e.short)
    const ch = chaptersOf(e.meta)
    /* 只给 handle 的默认动作：在扫 → 看进度；有表 → 看表；没表 → 开扫。
       给了 force 的人明显是想重扫，别再把他送回旧表。 */
    const action = a.action || (running ? 'status' : a.force && ch ? 'start' : ch ? 'list' : 'start')

    if (action === 'cancel') {
      if (!running) return { ok: true, text: `[回看 · 章节表] ${e.short} 现在没在扫，不用取消。` }
      running.state = 'cancelled'
      running.elapsedMs = Date.now() - running.t0
      const pct = running.dur > 0 ? (running.doneT / running.dur) * 100 : 0
      return {
        ok: true,
        text:
          `[回看 · 章节表] 已停：扫到 ${C.fmtTime(running.doneT)} / ${C.fmtTime(running.dur)}（${pct.toFixed(0)}%）。\n` +
          '扫过的那一段留在盘上，下次 rewind_chapters({handle}) 会接着扫，不用从 0 重来。',
      }
    }

    if (action === 'status') {
      if (running) return { ok: true, text: chapterProgressText(e, running) }
      const last = chapterJobs.get(e.short)
      if (last && last.state === 'failed') {
        return err(
          last.error?.code || 'CHAPTERS_FAILED',
          `[回看 · 章节表] 扫失败了：${last.error?.message || ''}\n扫到的部分留在盘上，再 start 一次会接着扫。`,
        )
      }
      if (ch) return { ok: true, text: chaptersDoneText(e, a) }
      const est = C.estimate({ frames: C.frameCount(e.meta.duration, 10), msPerFrame: C.CHAPTER_DEFAULTS.msPerFrameGuess })
      return {
        ok: true,
        text:
          `[回看 · 章节表] ${e.short} 没在扫，也还没有章节表。\n` +
          `要扫就直接 rewind_chapters({handle:'${e.short}'})：整片 ${C.fmtTime(e.meta.duration)}，10fps 约 ${est.text}，后台跑。`,
      }
    }

    if (action === 'list') {
      if (!ch) {
        return err(
          BAD.CH_MISSING,
          `[回看 · 章节表] ${e.short} 还没有章节表。先 rewind_chapters({handle:'${e.short}'}) 扫一次（不默认跑，因为要几分钟）。`,
        )
      }
      return { ok: true, text: chaptersDoneText(e, a) }
    }

    if (action === 'sheet') {
      if (!ch) {
        return err(
          BAD.CH_MISSING,
          `[回看 · 章节表] ${e.short} 还没有章节表，做不了总览图。先 rewind_chapters({handle:'${e.short}'}) 扫一次。`,
        )
      }
      const shots = C.buildShots(
        ch.cuts.map((t) => ({ t })),
        e.meta.duration,
      )
      if (!shots.length) {
        return err('CHAPTERS_EMPTY', '这条视频没有镜头边界，做不了总览图；直接 rewind_probe({handle, mode:"mosaic"}) 看整片。')
      }
      const lo = Number.isFinite(Number(a.from)) ? Number(a.from) : null
      const hi = Number.isFinite(Number(a.to)) ? Number(a.to) : null
      const seg = shots.filter((s) => (lo == null || s.end > lo) && (hi == null || s.start < hi))
      if (!seg.length) return err(BAD.BAD_RANGE, '这个区间里没有镜头。')
      try {
        await ensureLoaded(e)
      } catch (x) {
        return err(x.code || BAD.SEEK, `打不开源文件：${e.source}\n${String(x.message || x)}`)
      }
      const hint = parseGrid(a.grid)
      const img = await chapterSheet(e, seg, hint || {})
      return {
        ok: true,
        png: img.path,
        text:
          `[回看 · 章节总览] ${img.cols}×${img.rows} 格 · ${seg.length} 个镜头里抽了 ${img.picked.length} 个\n` +
          `图：${img.path}\n` +
          '用 read_image 读它。格子从左到右、从上到下；每格左上角是 #镜头号，对回章节表的时刻。\n' +
          `镜头号：${img.picked.map((s) => '#' + s.index + '@' + C.fmtTime(s.start)).join('  ')}\n` +
          C.CHAPTER_LIMITS_NOTE,
      }
    }

    if (action !== 'start') return err('UNKNOWN_ACTION', `不认识的 action：${action}（start / status / cancel / list）`)

    /* ---- start ---- */
    if (running) return { ok: true, text: chapterProgressText(e, running) }

    if (ch && !a.force) {
      return {
        ok: true,
        text:
          `[回看 · 章节表] ${e.short} 已经有章节表了（${ch.cuts.length} 个切点 / ${ch.fps}fps）。\n` +
          '要看就直接 rewind_chapters({handle}) 或 {action:"list"}；要重扫带 force:true。\n\n' +
          chaptersDoneText(e, a),
      }
    }

    const fps = Math.max(5, Math.min(10, Math.round(Number(a.fps) || C.CHAPTER_DEFAULTS.fps)))
    const frames = C.frameCount(e.meta.duration, fps)
    if (frames > C.CHAPTER_DEFAULTS.maxFrames) {
      const fitFps = Math.max(2, Math.min(5, Math.floor(C.CHAPTER_DEFAULTS.maxFrames / Math.max(1, e.meta.duration))))
      const estAll = C.estimate({ frames: C.CHAPTER_DEFAULTS.maxFrames, msPerFrame: C.CHAPTER_DEFAULTS.msPerFrameGuess })
      return err(
        BAD.CH_TOO_LONG,
        `[回看 · 章节表] 这条 ${C.fmtDuration(e.meta.duration)} 太长了：${fps}fps 要扫 ${frames} 帧，超过上限 ${C.CHAPTER_DEFAULTS.maxFrames} 帧（约 ${estAll.text}）。\n` +
          `要么给 fps:${fitFps}（帧数减一半），要么先把片子切短，或者只用 probe 看你关心的那一段。`,
      )
    }
    const est = C.estimate({ frames, msPerFrame: C.CHAPTER_DEFAULTS.msPerFrameGuess })
    if (est.seconds > C.CHAPTER_DEFAULTS.maxScanMinutes * 60) {
      return err(
        BAD.CH_TOO_LONG,
        `[回看 · 章节表] 按 ${fps}fps 估要 ${est.text}，超过 ${C.CHAPTER_DEFAULTS.maxScanMinutes} 分钟上限。给 fps:5 试试，或者只用 probe。`,
      )
    }

    const { job, resumed } = startChapterJob(e, fps)
    return { ok: true, text: chapterStartText(e, job, { resumed }) }
  },
}

/* ------------------------------------------------------------------ */
/* 工具六：rewind_listen（给模型耳朵）                                  */
/* ------------------------------------------------------------------ */

function enqueueListen(fn) {
  const run = listenChain.then(fn, fn)
  listenChain = run.catch(() => {})
  return run
}

/** 听一段的结果文案（窗口路径用） */
function windowText(from, to, events, model, costMs, cached) {
  const lines = []
  if (!events.length) {
    lines.push(`[回看 · 听] ${fmt(from)}–${fmt(to)}s · 没听出人声`)
    lines.push('可能这一段真没人说话，也可能是纯引擎声 / 音乐 / 噪音（whisper 听不出这些，会被过滤掉）。')
  } else {
    lines.push(`[回看 · 听] ${fmt(from)}–${fmt(to)}s · ${events.length} 句`)
    for (const ev of events) lines.push(`  ${mmss(ev.t)}  ${ev.text}`)
  }
  lines.push(cached ? `（命中全片转写缓存，秒回；模型 ${model}）` : `模型 ${model} · 用时 ${(costMs / 1000).toFixed(1)} 秒`)
  return lines.join('\n')
}

/** 听一段（给 from/to）：先命中缓存，没有就现转。 */
async function listenWindow(e, a) {
  const m = e.meta
  const dur = m.duration
  const hasFrom = Number.isFinite(Number(a.from))
  const hasTo = Number.isFinite(Number(a.to))
  let from = hasFrom ? Number(a.from) : 0
  let to = hasTo ? Number(a.to) : Math.min(dur, from + 30)
  if (hasFrom && !hasTo) to = Math.min(dur, from + 30)
  else if (!hasFrom && hasTo) from = Math.max(0, to - 30)
  if (!Number.isFinite(from) || !Number.isFinite(to)) return err(BAD.BAD_RANGE, 'from / to 得是秒数。')
  if (from < 0 || from >= to) return err(BAD.BAD_RANGE, `区间不对：from=${fmt(from)}, to=${fmt(to)}，视频是 0 ~ ${fmt(dur)} 秒。`)
  if (from >= dur) return err(BAD.BAD_RANGE, `from=${fmt(from)} 已经超出视频（0 ~ ${fmt(dur)} 秒）。`)
  to = Math.min(to, dur)
  if (to - from > S.DEFAULTS.windowMaxSec) {
    return err(BAD.RANGE_TOO_LARGE, `一次最多听 ${S.DEFAULTS.windowMaxSec} 秒（你要的是 ${fmt(to - from)} 秒）。把区间切小一点。`)
  }

  /* 命中缓存：全片转写已经盖住这一段 → 直接从盘上读，秒回，不再转 */
  const tx = transcriptOf(m)
  if (tx && from >= 0 && to <= tx.doneT + 0.5) {
    const segs = readTranscriptSegments(e.short).filter((s) => s.t >= from && s.t < to)
    const events = segs.map((s) => ({ t: s.t, text: s.text }))
    return { ok: true, events, model: tx.model, lang: tx.lang, costMs: 0, cached: true, text: windowText(from, to, events, tx.model, 0, true) }
  }

  if (!ffmpeg) return err('FFMPEG_MISSING', '这台机器没找到 ffmpeg，抽不了音轨。装一个 ffmpeg 再试。')

  const lang = a.lang || 'zh'
  const model = a.model || 'base'
  const t0 = Date.now()

  try {
    const r = await enqueueListen(async () => {
      const hasAudio = await Ff.probeAudio(e.source)
      if (hasAudio === false) throw Object.assign(new Error('NO_AUDIO'), { code: BAD.NO_AUDIO })
      return transcribeChunk(e.source, { from, to }, { lang, model })
    })

    const events = r.events.map((s) => ({ t: s.t, text: s.text }))
    const costMs = Date.now() - t0
    return { ok: true, events, model: r.model, lang: r.lang, costMs, text: windowText(from, to, events, r.model, costMs, false) }
  } catch (x) {
    const code = x.code || 'LISTEN_FAILED'
    if (code === BAD.NO_AUDIO) return err(BAD.NO_AUDIO, `[回看] ${e.short} 这条视频没有音轨，听不了。画面照常能看（probe / crop 都不受影响）。`)
    if (code === BAD.AUDIO_UNSUPPORTED) return err(BAD.AUDIO_UNSUPPORTED, `[回看] ${e.short} 有音轨但格式解不了（不是常见的 AAC）。这一版只吃 AAC，别的先转成 mp4 再拿来。`)
    if (code === BAD.WHISPER_MISSING) {
      return err(
        BAD.WHISPER_MISSING,
        '这台机器没找到能跑转写的 Python（faster-whisper 没装）。\n' +
          '装法：装一个 Python，跑 `pip install faster-whisper`；或者设环境变量 REWIND_PYTHON 指向那个 Python。\n' +
          '画面功能（open / probe / crop / chapters）不受影响，照常用。',
      )
    }
    if (code === 'FFMPEG_MISSING') return err('FFMPEG_MISSING', '没找到 ffmpeg，抽不了音轨。')
    return err(code, `听不了：${String(x.message || x)}`)
  }
}

function listenFind(e, a) {
  const m = e.meta
  const tx = transcriptOf(m)
  const segs = readTranscriptSegments(e.short)
  const q = String(a.q || '').trim()
  if (!q) return err('BAD_QUERY', '要找什么？给 q:"关键词"。空格 = 同一句里都要有；| = 任一说法都算（例："开始|启动|开局"）。')
  if (!segs.length) {
    return err(
      'TRANSCRIPT_MISSING',
      `[回看 · 找] ${e.short} 还没有转写结果。\n先 rewind_listen({handle:'${e.short}'}) 把全片听一遍（后台跑几分钟），转完再按词找。`,
    )
  }

  const ch = chaptersOf(m)
  const shots = ch ? C.buildShots(ch.cuts.map((x) => ({ t: x })), m.duration) : []
  const fused = shots.length ? Tx.fuseWithShots(segs, shots) : segs
  const withShot = shots.length > 0
  const lo = Number.isFinite(Number(a.from)) ? Number(a.from) : null
  const hi = Number.isFinite(Number(a.to)) ? Number(a.to) : null
  const pool = fused.filter((s) => (lo == null || s.t >= lo) && (hi == null || s.t < hi))
  const hits = Tx.matchSegments(pool, q)
  const limit = C.clampInt(a.limit ?? 20, 1, Tx.TRANSCRIBE_DEFAULTS.listMax)
  const shown = hits.slice(0, limit)
  const model = tx?.model || 'base'

  const head = `[回看 · 找「${q}」] ${e.short} · ${hits.length} 句命中（${lo != null || hi != null ? `这一段 ${pool.length} 句 / ` : ''}全片 ${fused.length} 句 · 模型 ${model}）`
  const body = shown.length
    ? [
        ...shown.map((s) => Tx.fmtLine(s, withShot)),
        ...(hits.length > shown.length
          ? [`  ……还有 ${hits.length - shown.length} 句没列。收窄 from/to，或 limit 调大（最大 ${Tx.TRANSCRIBE_DEFAULTS.listMax}）。`]
          : []),
        '',
        `要看清命中那一刻的画面 → rewind_probe({handle:'${e.short}', mode:"frame", at:${shown[0].t}})；要读字就用 crop。`,
      ]
    : [
        '  （没有一句命中。）',
        '',
        '换词试试：',
        '· 空格 = 同一句里都要有（"开始 战斗"）；| = 任一说法（"开始|启动|开局"）。',
        '· 这是 whisper 听出来的字，谐音会偏——按"听起来像"的词找，比按字幕原文更容易命中。',
      ]

  return {
    ok: true,
    query: q,
    hits: shown,
    total: hits.length,
    text: [head, ...body, '', Tx.limitsNote(model)].join('\n'),
  }
}

const LISTEN_DESC = [
  '回看：给模型"耳朵"——听视频里的声音，转成带时间戳的文字。',
  '',
  '两种用法：',
  '1. 听一段：rewind_listen({handle, from:38, to:52}) → 转 38~52 秒，立刻回 [{t,text}]（≤120 秒）。',
  '2. 听全片：rewind_listen({handle}) → 后台分段把全片转完（像章节表那样跑几分钟），完了能整片看。',
  '',
  '全片转写的控制（都不给 from/to 时）：',
  '· 开转：rewind_listen({handle}) 或 {action:"start"}。',
  '· 看进度：再调一次 rewind_listen({handle}) 或 {action:"status"}。',
  '· 停：{action:"cancel"}（听过的会留着，下次接着听，不从头来）。',
  '· 看全文：{action:"list"}（可带 from/to 收窄、limit 调条数；有章节表会自动标"这句落在第几个镜头"）。',
  '· 按词找：{action:"find", q:"开始"} → 直接回命中句 + 秒数（+镜头号）。不用翻几百行；空格=同一句都要有，| = 任一说法。',
  '· 重转：{action:"start", force:true}；换更准模型 {action:"start", force:true, model:"small"}。',
  '',
  '全片转写结果会落盘：转完/打断都留着；之后 rewind_listen({handle, from, to}) 听某一段会先命中缓存、秒回。',
  '',
  '边界（诚实写在这）：',
  '· 要本机装了 ffmpeg ＋ 一个能跑 faster-whisper 的 Python（没装报 WHISPER_MISSING 并告诉你去哪装）。',
  '· 视频没音轨报 NO_AUDIO；音轨解不了报 AUDIO_UNSUPPORTED。',
  '· 本地 whisper base 模型，中文够用但不完美（谐音会误听）；引擎声、音乐、多人同时说话会变差或漏；分块边界处一句话可能被截成两截。',
  '· 按词找是字面匹配"听出来的字"：谐音、错字都会影响命中——按"听起来像"的词找更容易中。',
  '',
  '返回 events 可能是空的——那是"这段没人说话/只有噪音"，不是坏了。',
].join('\n')

const LISTEN = {
  name: 'rewind_listen',
  description: LISTEN_DESC,
  parameters: {
    type: 'object',
    properties: {
      handle: { type: 'string', description: 'rewind_open 返回的 handle。' },
      from: { type: 'number', description: '听这一段：开始秒（闭区间）。' },
      to: { type: 'number', description: '听这一段：结束秒（闭区间，默认 from+30）。' },
      action: {
        type: 'string',
        enum: ['start', 'status', 'cancel', 'list', 'find'],
        description: '全片转写控制。默认：在转=status，转完=list，没转=start。find 要配 q。',
      },
      q: { type: 'string', description: 'find 时找什么：空格=同一句里都要有；| = 任一说法（"开始|启动|开局"）。' },
      force: { type: 'boolean', description: '重转（start 时给，清掉旧结果从头听）。' },
      limit: { type: 'number', description: 'list/find 时最多几行：list 默认 80，find 默认 20；最大 500。' },
      lang: { type: 'string', description: '语言，默认 zh；英文给 en。' },
      model: { type: 'string', description: 'whisper 模型：base（默认）/ tiny（更快更差）/ small（更准更慢）。' },
    },
    required: ['handle'],
    additionalProperties: false,
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        error: { type: 'string' },
        text: { type: 'string' },
        state: { type: 'string' },
        events: {
          type: 'array',
          items: {
            type: 'object',
            properties: { t: { type: 'number' }, end: { type: 'number' }, text: { type: 'string' } },
          },
        },
        segments: { type: 'number' },
        model: { type: 'string' },
        lang: { type: 'string' },
        costMs: { type: 'number' },
        cached: { type: 'boolean' },
        query: { type: 'string' },
        total: { type: 'number' },
        hits: {
          type: 'array',
          items: {
            type: 'object',
            properties: { t: { type: 'number' }, text: { type: 'string' }, shot: { type: 'number' } },
          },
        },
      },
      required: ['ok', 'text'],
    },
    render: (_a, v) => [{ type: 'text', text: (v && v.text) || '' }],
  },
  async execute(args) {
    const a = args || {}
    if (!a.handle) return err(BAD.BAD_HANDLE, '要给 handle。')

    let e = entry(a.handle)
    if (!e) {
      const meta = Store.findByShort(a.handle)
      if (!meta) return err(BAD.BAD_HANDLE, `没有这个 handle：${a.handle}`)
      e = fromDisk(meta.short, meta)
    }
    if (e.status === 'indexing') return err(BAD.INDEXING, `[回看] ${e.short} 还在扫，等它就绪再来。`)
    if (e.status === 'failed') return err(e.error?.code || 'INDEX_FAILED', `索引失败了：${e.error?.message || ''}`)

    const m = e.meta
    const dur = m.duration
    if (!fs.existsSync(e.source)) return err(BAD.MOVED, `源文件不在了：${e.source}`)

    const running = liveTranscriptJob(e.short)
    const txDone = transcriptOf(m)
    const wantsWindow = Number.isFinite(Number(a.from)) || Number.isFinite(Number(a.to))

    /* ---- 全片控制：cancel 优先（跟 from/to 无关） ---- */
    if (a.action === 'cancel') {
      if (!running) return { ok: true, text: `[回看 · 全片转写] ${e.short} 现在没在转，不用取消。` }
      running.state = 'cancelled'
      running.elapsedMs = Date.now() - running.t0
      const pct = running.dur > 0 ? (running.doneT / running.dur) * 100 : 0
      return {
        ok: true,
        text:
          `[回看 · 全片转写] 已停：听到 ${C.fmtTime(running.doneT)} / ${C.fmtTime(running.dur)}（${pct.toFixed(0)}%），已出 ${running.segments.length} 句。\n` +
          '听过的留在盘上，下次 rewind_listen({handle}) 会接着听，不从头来。',
      }
    }

    /* ---- 按词找（0.3.0）：给 q 或 action:"find" ---- */
    if (a.action === 'find' || (a.q && a.action == null)) return listenFind(e, a)

    /* ---- 听一段（给 from/to） ---- */
    if (wantsWindow) return listenWindow(e, a)

    /* ---- 全片转写（不给 from/to） ---- */
    if (a.action === 'status') {
      if (running) return { ok: true, text: transcriptProgressText(e, running) }
      const last = transcriptJobs.get(e.short)
      if (last && last.state === 'failed') return transcriptFailedText(e, last)
      if (txDone) return { ok: true, text: transcriptListText(e, a) }
      const est = Tx.estimate(Tx.planChunks(dur).length, 'base')
      return {
        ok: true,
        text:
          `[回看 · 全片转写] ${e.short} 没在转，也还没有全文。\n` +
          `要转就直接 rewind_listen({handle:'${e.short}'})：整片 ${C.fmtTime(dur)}，约 ${C.fmtDuration(est)}，后台跑。`,
      }
    }

    if (a.action === 'list') {
      if (!txDone) return err('TRANSCRIPT_MISSING', `[回看 · 全片转写] ${e.short} 还没有全文。先 rewind_listen({handle:'${e.short}'}) 转一次（后台，要几分钟）。`)
      return { ok: true, text: transcriptListText(e, a) }
    }

    const lastJob = transcriptJobs.get(e.short)
    const action = a.action || (running ? 'status' : lastJob && lastJob.state === 'failed' ? 'failed' : txDone ? 'list' : 'start')
    if (action === 'list') return { ok: true, text: transcriptListText(e, a) }
    if (action === 'status') return { ok: true, text: running ? transcriptProgressText(e, running) : `[回看 · 全片转写] ${e.short} 现在没在转。` }
    if (action === 'failed') return transcriptFailedText(e, lastJob)

    if (action !== 'start') return err('UNKNOWN_ACTION', `不认识的 action：${action}（start / status / cancel / list / find）`)

    /* ---- start ---- */
    if (running) return { ok: true, text: transcriptProgressText(e, running) }
    if (txDone && !a.force) {
      return {
        ok: true,
        text:
          `[回看 · 全片转写] ${e.short} 已经有全文了（${txDone.segments} 句 · 模型 ${txDone.model}）。\n` +
          '要看就 rewind_listen({handle}) 或 {action:"list"}；要重转带 force:true。\n\n' +
          transcriptListText(e, a),
      }
    }
    if (a.force) {
      Store.removeFile(Store.transcriptFile(e.short))
      Store.removeFile(Store.transcriptProgressFile(e.short))
      const nm = { ...e.meta }
      delete nm.transcript
      Store.writeMeta(e.short, nm)
      e.meta = nm
    }

    if (!ffmpeg) return err('FFMPEG_MISSING', '这台机器没找到 ffmpeg，抽不了音轨。装一个 ffmpeg 再试。')
    if (!(await Asr.findPython())) {
      return err(
        BAD.WHISPER_MISSING,
        '这台机器没找到能跑转写的 Python（faster-whisper 没装）。\n' +
          '装法：装一个 Python，跑 `pip install faster-whisper`；或者设环境变量 REWIND_PYTHON 指向那个 Python。\n' +
          '画面功能（open / probe / crop / chapters）不受影响，照常用。',
      )
    }

    const { job, resumed } = startTranscriptJob(e, { lang: a.lang || 'zh', model: a.model || 'base' })
    return { ok: true, state: 'running', text: transcriptStartText(e, job, { resumed }) }
  },
}

/* ------------------------------------------------------------------ */


/* ===================================================================== *
 * rewind_watch —— 分镜：先看一眼整体，再一层层往细里看（实验功能）
 *
 * 和 rewind_open 的区别：open 先算"哪里的像素变了"，适合找一件已知的事；
 * watch 先给"这条视频整体讲了什么"，适合第一次看。只靠 ffmpeg，不开浏览器、
 * 不需要先 open，所以 mkv/avi 也能看。三层：
 *   ① 整体   rewind_watch({source})                   一张分镜图 + 对照表
 *   ② 一段   rewind_watch({source, from, to})         只对这一段重新细扫
 *   ③ 一块   rewind_watch({source, at, region, ocr})  放大一块；可选读字
 * ===================================================================== */

const WATCH_DESC = [
  '**第一次看一条视频，先用它。** 给一个视频路径，回一张分镜图：按"镜头 + 哪里在动"挑出 12 格上下（不是每隔几秒抽一张——静止的片头片尾只抽一张，一闪而过的弹窗会单独抽到），每格左上角写着 #序号 和秒数，另附一张"第几格 = 第几秒 = 为什么抽它"的对照表。',
  '',
  '三层，由粗到细：',
  '  ① 整体：`{source}` —— 一张分镜图，先 read_image 它，知道这条视频大概讲了什么、哪里值得细看。',
  '  ② 一段：`{source, from, to, budget}` —— 只对这一段（≥1 秒）重新扫、重新挑，窗口越短抽得越细。',
  '  ③ 一块：`{source, at, region:{x,y,w,h}, ocr:true}` —— 放大某一秒的某一块（0~1 的比例）；ocr 可选，要本机装了 tesseract。不给 region 就是整帧。',
  '',
  '**拿到图片路径之后必须用宿主的 read_image 去读它。** 不读就等于没看。看不了图就直说（MODEL_NO_VISION），别凭对照表猜画面。',
  '诚实：这是离散抽样，不是连续观看；没抽到的时刻看不到。分镜图里的小字不可靠，要读字走 ③。占画面不到 1%、不到 0.2 秒、或者和底色对比很弱（白框叠在浅色底上）的变化扫不出来。',
  '只需要 ffmpeg（REWIND_FFMPEG 或 PATH 或 ~/ffmpeg/bin），不需要先 rewind_open，也不受 mp4/webm 限制。',
].join('\n')

const WHY_TEXT = {
  shot: '镜头开头',
  end: '镜头结尾（变完之后的样子）',
  event: '突发变化（弹窗/提示条/小块闪动），取变完之后',
  fill: '补充：这个镜头一直在变，中间再抽一张',
  uniform: '均匀抽样（没扫成变化，只能平均抽）',
}

const WATCH = {
  name: 'rewind_watch',
  description: WATCH_DESC,
  parameters: {
    type: 'object',
    properties: {
      source: { type: 'string', description: '视频文件的绝对路径。' },
      budget: { type: 'number', description: '最多抽几格，4~24，默认 12。' },
      from: { type: 'number', description: '只看这一段的起点（秒）。和 to 一起给；窗口至少 1 秒。' },
      to: { type: 'number', description: '只看这一段的终点（秒）。' },
      at: { type: 'number', description: '放大模式：看哪一秒。给了它就不出分镜图，改出这一秒的原图/裁块。' },
      region: {
        type: 'object',
        description: '放大模式：要看的一块，0~1 的比例（x/y 是左上角，w/h 是宽高）。不给就是整帧。',
        properties: { x: { type: 'number' }, y: { type: 'number' }, w: { type: 'number' }, h: { type: 'number' } },
      },
      scale: { type: 'number', description: '放大模式：缩放倍数，0.25~4。给了 region 默认 2，否则默认 1。' },
      ocr: { type: 'boolean', description: '放大模式：顺手读这块里的字（需要 tesseract；读出来是"猜字"，关键内容要对照原图）。' },
      lang: { type: 'string', description: 'ocr 的语言，默认 chi_sim+eng；缺语言包会降级并明说。' },
    },
    required: ['source'],
    additionalProperties: false,
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        error: { type: 'string' },
        text: { type: 'string' },
        path: { type: 'string' },
      },
      required: ['ok', 'text'],
    },
    render: (_a, v) => [{ type: 'text', text: (v && v.text) || '' }],
  },
  async execute(args) {
    const a = args || {}
    if (!a.source) return err(BAD.NO_SOURCE, '要给 source（视频的绝对路径）。')
    const file = path.resolve(String(a.source).replace(/^"|"$/g, '').trim())
    let st
    try {
      st = fs.statSync(file)
    } catch {
      return err(BAD.MOVED, `找不到这个文件：${file}`)
    }
    if (!st.isFile()) return err(BAD.NO_SOURCE, `这不是一个文件：${file}`)
    if (!Ff.findFfmpeg()) {
      return err(
        'FFMPEG_MISSING',
        '分镜要 ffmpeg，这台机器上没找到。装好放进 PATH，或者用环境变量 REWIND_FFMPEG 指到 ffmpeg 可执行文件；Windows 也可以放在 ~/ffmpeg/bin。',
      )
    }
    if (!Ff.findFfprobe()) {
      return err('FFPROBE_MISSING', '找到了 ffmpeg 但没找到 ffprobe（读时长和分辨率要用）。把它放在 ffmpeg 同一个目录就行。')
    }

    const rot = (() => {
      try {
        return detectRotation(file)
      } catch {
        return { status: 'unknown', degrees: 0 }
      }
    })()

    let short = ''
    let fullFp = ''
    try {
      const fp = Store.fingerprint(file)
      short = Store.shortOf(fp.full)
      fullFp = fp.full
    } catch (x) {
      return err(BAD.NO_SOURCE, `读不了这个文件：${String(x.message || x)}`)
    }

    /* ---------- ③ 放大一块 ---------- */
    if (a.at !== undefined && a.at !== null && a.at !== '') {
      const at = Number(a.at)
      if (!Number.isFinite(at) || at < 0) return err(BAD.BAD_RANGE, 'at 要是 ≥ 0 的秒数。')
      if (rot.status === 'rotated') {
        return err(BAD.ROTATED, `这个视频带旋转（${rot.degrees}°），放大的坐标会和你肉眼看到的位置差一截，先转正再来。分镜图（不给 at）不受影响。`)
      }
      const dur = await SB.probeDuration(file)
      if (dur > 0 && at > dur) return err(BAD.BAD_RANGE, `这个时刻不在视频里（0 ~ ${fmt(dur)} 秒）。`)
      let region = null
      if (a.region && typeof a.region === 'object') {
        const r = { x: Number(a.region.x), y: Number(a.region.y), w: Number(a.region.w), h: Number(a.region.h) }
        if (![r.x, r.y, r.w, r.h].every(Number.isFinite) || r.x < 0 || r.y < 0 || r.w <= 0 || r.h <= 0 || r.x + r.w > 1.001 || r.y + r.h > 1.001) {
          return err(BAD.BAD_RANGE, 'region 是 0~1 的比例：x、y ≥ 0，w、h > 0，且 x+w、y+h 不超过 1。')
        }
        region = r
      }
      const scale = Math.min(4, Math.max(0.25, Number(a.scale) || (region ? 2 : 1)))
      let img
      try {
        img = region ? await Ff.crop(file, { at, region, scale }) : await Ff.frame(file, { at, scale })
      } catch (x) {
        return err(x.code || 'WATCH_FAILED', `抽不出这一帧：${String(x.message || x).slice(0, 200)}`)
      }
      const buf = Buffer.from(String(img.dataUrl).split(',')[1] || '', 'base64')
      const out = path.join(WATCH_DIR, `${short}_zoom_${fmt(at, 2)}${region ? `_${region.x}-${region.y}-${region.w}-${region.h}` : ''}_${scale}.png`)
      try {
        fs.writeFileSync(out, buf)
      } catch (x) {
        return err('WATCH_FAILED', `图写不进去：${String(x.message || x)}`)
      }
      let ocrText = ''
      if (a.ocr === true) {
        try {
          const r = await Ocr.ocrPng(buf, { lang: a.lang || Ocr.OCR_DEFAULT_LANG, explicitLang: !!a.lang })
          ocrText = r.text
            ? `\nOCR（${r.lang}，${r.ms}ms；是猜字，关键内容请对照原图）：\n${r.text}`
            : `\nOCR（${r.lang}）：这一块里没读到字。不等于没有字——字太小、太糊、语言包不对都会这样，用 read_image 看原图。`
        } catch (x) {
          ocrText = `\nOCR 没跑成（${x.code || 'ERROR'}）：${x.code === 'OCR_MISSING' ? '本机没装 tesseract；装上，或设 REWIND_TESSERACT 指过去。' : String(x.message || x).slice(0, 160)}`
        }
      }
      return {
        ok: true,
        path: out,
        text:
          `[回看·放大] ${path.basename(file)} · ${fmt(at, 2)}s${region ? ` · 区域 x=${region.x} y=${region.y} w=${region.w} h=${region.h}` : ' · 整帧'} · ×${scale}\n` +
          `图：${out}（${img.width}×${img.height}）—— 用 read_image 读它。` +
          ocrText,
      }
    }

    /* ---------- ①② 分镜图 ---------- */
    const hasFrom = a.from !== undefined && a.from !== null && a.from !== ''
    const hasTo = a.to !== undefined && a.to !== null && a.to !== ''
    if ((hasFrom || hasTo) && !(Number.isFinite(Number(a.from)) || Number.isFinite(Number(a.to)))) {
      return err(BAD.BAD_RANGE, 'from / to 要是秒数。')
    }
    const budget = Math.min(SB.STORYBOARD_DEFAULTS.maxBudget, Math.max(4, Math.round(Number(a.budget) || SB.STORYBOARD_DEFAULTS.budget)))
    const win = hasFrom || hasTo

    /* 整片的变化序列按 内容指纹 + 采样率 缓存：之后换 budget、问别的，不用把整片再解一遍。
       v2（3A 遗留接线）：fill 重复格闸门靠逐帧 8×8 灰度指纹（fp），缓存里不带它的话，
       同一条视频第二遍 watch 走缓存、闸门就失效。v 升 2，旧 v1 缓存作废、重扫一次就回来了。 */
    const total = await SB.probeDuration(file)
    const cacheFile = !win && total > 0 ? path.join(WATCH_DIR, `${short}_cells_${SB.scanFpsFor(total)}fps.json`) : ''
    let cached = null
    if (cacheFile) {
      try {
        const j = JSON.parse(fs.readFileSync(cacheFile, 'utf8'))
        if (j && j.v === 2 && j.full === fullFp && Array.isArray(j.series)) cached = j.series
      } catch {}
    }

    let r
    try {
      r = await SB.storyboard(file, {
        budget,
        from: hasFrom ? Number(a.from) : undefined,
        to: hasTo ? Number(a.to) : undefined,
        rotation: rot.status === 'rotated' ? rot.degrees : 0,
        series: cached || undefined,
      })
    } catch (x) {
      const code = x.code || 'WATCH_FAILED'
      if (code === 'BAD_RANGE') return err(BAD.BAD_RANGE, `窗口不对：from/to 之间至少要 1 秒，且在视频里（0 ~ ${fmt(total)} 秒）。`)
      if (code === 'DURATION_TOO_LONG') return err(BAD.TOO_LONG, '这条视频超过 3 小时，分镜不收。先用 from/to 给一段。')
      if (code === 'NO_DURATION') return err('WATCH_FAILED', '读不出这个视频的时长，可能不是视频，或者文件没写完。')
      if (code === 'NO_VIDEO') return err('NO_VIDEO', '这个文件里没有视频画面（可能是纯音频）。要听里面说了什么，用 rewind_listen。')
      return err(code, `分镜没做成：${String(x.message || x).slice(0, 240)}`)
    }

    if (cacheFile && !cached && r.series && r.series.length) {
      try {
        fs.writeFileSync(cacheFile, JSON.stringify({ v: 2, full: fullFp, fps: r.scanFps, series: r.series.map((x) => ({ t: x.t, mean: +x.mean.toFixed(3), maxCell: +x.maxCell.toFixed(3), ...(x.fp ? { fp: x.fp } : {}) })) }))
      } catch {}
    }

    const tag = win ? `${fmt(r.window.from, 1)}-${fmt(r.window.to, 1)}` : 'all'
    const out = path.join(WATCH_DIR, `${short}_sheet_${tag}_${r.frames.length}.jpg`)
    try {
      fs.writeFileSync(out, r.jpg)
    } catch (x) {
      return err('WATCH_FAILED', `图写不进去：${String(x.message || x)}`)
    }

    const lines = r.frames.map((f, i) => `  #${i + 1}  ${fmt(f.t, 1)}s  ${WHY_TEXT[f.why] || f.why}`)
    const sd = r.duration < 30 ? 1 : 0
    const shotLine = r.shots.map((q) => `${fmt(q.a, sd)}–${fmt(q.b, sd)}s`).join('、')
    const span = win ? `${fmt(r.window.from, 1)}–${fmt(r.window.to, 1)}s（整片 ${fmt(r.duration, 1)}s）` : `${fmt(r.duration, 1)}s`
    return {
      ok: true,
      path: out,
      text:
        `[回看·分镜] ${path.basename(file)} · ${span} · ${r.width}×${r.height}\n` +
        `分镜图：${out}（${r.cols}×${r.rows}，共 ${r.frames.length} 格，按时间从左到右、从上到下${r.labeled ? '；每格左上角有 #序号 和秒数' : '；这台机器没找到字体，格子上没贴标签，按下面的对照表数格子'}）—— 用 read_image 读它。\n` +
        `镜头：${r.shots.length} 个${r.shots.length <= 12 ? `（${shotLine}）` : '（太多，只列个数）'}\n` +
        `格子对照：\n${lines.join('\n')}\n` +
        (r.mode === 'uniform' ? `⚠ 这次没扫出变化（${r.scanError || '原因不明'}），退化成均匀抽样；上面的"为什么抽它"不可信。\n` : '') +
        `\n怎么往下看：\n` +
        `  · 想细看某一段：rewind_watch({source, from, to})（对这一段重新扫、重新挑，越短越细）\n` +
        `  · 想读清某一格里的字：rewind_watch({source, at:<秒>, region:{x,y,w,h}, ocr:true})\n` +
        `诚实：离散抽样，没抽到的时刻看不到；变化按 ${r.scanFps}fps 扫，占画面不到 1%、不到 ${fmt(1 / r.scanFps, 1)} 秒、或和底色对比很弱的变化可能漏；分镜图里的小字不可靠，别当画面真值。` +
        (win ? '' : '\n缓存：整片的变化序列已落盘，再问同一条视频不用重新解码。'),
    }
  },
}

export function apply(ctx) {
  ctx.tools.register(OPEN)
  ctx.tools.register(PROBE)
  ctx.tools.register(NOTE)
  ctx.tools.register(FORGET)
  ctx.tools.register(CHAPTERS)
  ctx.tools.register(LISTEN)
  ctx.tools.register(WATCH)
}

/** 收摊：关掉那个看不见的浏览器。平时靠 5 分钟空闲自己关。 */
export async function dispose() {
  /* 章节表在扫就停掉：进度已经落盘，下次接着扫 */
  for (const job of chapterJobs.values()) {
    if (job.state === 'scanning') job.state = 'cancelled'
  }
  /* 全片转写同理：听过的留在盘上，下次接着听 */
  for (const job of transcriptJobs.values()) {
    if (job.state === 'running') job.state = 'cancelled'
  }
  await decoder.close()
}

export { OPEN, PROBE, NOTE, FORGET, CHAPTERS, LISTEN, WATCH, VERSION }
