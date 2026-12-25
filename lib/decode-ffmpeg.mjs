/**
 * 回看 · ffmpeg 解码后端（R2：显式开关，默认仍走浏览器）
 *
 * 和 lib/browser.mjs 的 Decoder 同一套七个方法、同一批字段名、同一批错误码——
 * 接口以 browser.mjs 实现为准：open/scan/frame/crop/mosaic/drop/close，外加 epoch / touch。
 *
 * 默认怎么选（R2，2026-11-18）：本文件尾部的 pickDecoder() 是唯一的选择入口（可单测）——
 *   · 默认（不设 REWIND_DECODER）→ 'browser'，走 lib/browser.mjs 的 Decoder，行为 = 0.7.0；
 *   · 仅当 REWIND_DECODER=ffmpeg 且 ffmpeg、ffprobe 都在 → 'ffmpeg'，走下面的 FfmpegDecoder；
 *   · 开关打开但缺任一工具 → 回退 'browser'，不抛错（只有 ffmpeg 没有 ffprobe 的机器从
 *     「能跑」变报错，是上一版 03B 的回归，R2 治它）。
 * 为什么默认不切：两套解码的 mean/maxCell 有系统偏差（平缓段 maxCell 差中位 3.12/255，
 * 是 scan.mjs peakFloor 0.3 的 10 倍，见 03B-说明.md），真实素材并排校准之前，浏览器是基准。
 *
 * 与浏览器版的差异（诚实清单）：
 *   1. 没有共享页面，方法之间不需要 _serial 串行链：每次调用是独立 ffmpeg 进程，天然可并发；
 *   2. epoch 不因「页面崩了」自增（没有页面），只在 close() 时 +1，语义是「句柄全没了，外面要重载」；
 *   3. scale 的插值与 canvas 不同，scan 的 mean/maxCell 会有小幅系统偏差——所以默认不切这里，
 *      REWIND_DECODER=ffmpeg 是评测开关；
 *   4. mosaic 的标签框 / 格子描边是 drawtext+drawbox 的近似（浏览器版是 canvas 精确绘制）；
 *      浏览器版单格 seek 失败会填灰格继续，这里整张报 FFMPEG_FAILED。
 *   5. touch 是空操作（没有页面要关；index.js 不直接调它，留着只为接口对齐）。
 *
 * 只依赖 Node 内置 + lib/ffmpeg.mjs。ffmpeg / ffprobe 的探测都走 Ff.findFfmpeg / Ff.findFfprobe
 * （REWIND_FFMPEG → PATH → ~/ffmpeg/bin），所以没有 ffmpeg 时第一个方法就会抛 FFMPEG_MISSING。
 */

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

import * as Ff from './ffmpeg.mjs'

/** 拿一个会抛 FFMPEG_MISSING 的 ffmpeg 路径。测试可以从构造器注入假 finder。 */
function requireFfmpeg(finder) {
  const ff = finder()
  if (!ff) throw Object.assign(new Error('FFMPEG_MISSING: 本机没找到 ffmpeg'), { code: 'FFMPEG_MISSING' })
  return ff
}

/** 时长（秒）。读不到返回 0——和 storyboard.probeDuration 同一条 ffprobe 命令，但不能 import 它
 *  （本文件只许依赖 Node 内置 + ffmpeg.mjs），所以照抄一份。 */
async function probeDuration(file) {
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

/** 跑一个子进程，收 stdout（二进制）。与 lib/ffmpeg.mjs 的 run 同形：超时 / 太大 / 非零退出都拒绝。 */
function run(bin, args, { timeout = 120000, maxBytes = 64 * 1024 * 1024, text = false } = {}) {
  return new Promise((resolve, reject) => {
    let p
    try {
      p = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    } catch (e) {
      return finish(reject, Object.assign(new Error('FFMPEG_FAILED: ' + String((e && e.message) || e)), { code: 'FFMPEG_FAILED' }))
    }
    const chunks = []
    let size = 0
    let err = ''
    let done = false
    const timer = setTimeout(() => {
      try {
        p.kill()
      } catch {}
      finish(reject, Object.assign(new Error('FFMPEG_TIMEOUT'), { code: 'FFMPEG_TIMEOUT' }))
    }, timeout)
    function finish(fn, v) {
      if (done) return
      done = true
      clearTimeout(timer)
      fn(v)
    }
    p.stdout.on('data', (d) => {
      size += d.length
      if (size > maxBytes) {
        try {
          p.kill()
        } catch {}
        return finish(reject, Object.assign(new Error('FFMPEG_FAILED: FFMPEG_OUTPUT_TOO_LARGE'), { code: 'FFMPEG_FAILED' }))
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

/* ------------------------------------------------------------------ */
/* scan 的分格统计：与 browser.mjs 的 W.scan 同一套算法、同一批字段        */
/* ------------------------------------------------------------------ */

/**
 * 把一帧 w×h RGB 原始数据与上一帧比：{ mean, maxCell, cells? }。
 *   cell 值 = 格内 |Δr|+|Δg|+|Δb| 的和 ÷ (格内像素数 × 3)，0..255，三位小数——
 *   分母带 ×3 和除法顺序都与 browser.mjs:173-187 一字不差，只换数据来源（stdout 流 vs getImageData）。
 */
function cellStats(prev, cur, { w, h, gw, gh, cellOf, cellCount, wantCells }) {
  const acc = new Float64Array(gw * gh)
  for (let p = 0, idx = 0; p < cellOf.length; p++, idx += 3) {
    const k = cellOf[p]
    acc[k] += Math.abs(cur[idx] - prev[idx]) + Math.abs(cur[idx + 1] - prev[idx + 1]) + Math.abs(cur[idx + 2] - prev[idx + 2])
  }
  let maxCell = 0
  let sumCell = 0
  const cellVals = wantCells ? [] : null
  for (let k = 0; k < acc.length; k++) {
    const v = acc[k] / (cellCount[k] * 3)
    if (v > maxCell) maxCell = v
    sumCell += v
    if (wantCells) cellVals.push(+v.toFixed(3))
  }
  return { mean: +(sumCell / acc.length).toFixed(3), maxCell: +maxCell.toFixed(3), cells: cellVals }
}

export class FfmpegDecoder {
  /**
   * idleMs 收下不用（没有页面可空闲退出，见文件头差异 5）。
   * ffmpegFinder 只给测试用：注入 () => null 就能测「没有 ffmpeg」的分支，默认走 Ff.findFfmpeg。
   */
  constructor({ idleMs = 5 * 60 * 1000, ffmpegFinder = () => Ff.findFfmpeg() } = {}) {
    void idleMs
    this.ffmpegFinder = ffmpegFinder
    /** key → { file, duration, width, height }；对应浏览器版的一个 <video> 句柄 */
    this.handles = new Map()
    /** 与 browser.Decoder 同名同语义：close() 后 +1，外面靠它判断「句柄要重载」。 */
    this.epoch = 0
  }

  /* 没有页面，不需要串行链；保留空实现以防调用方按浏览器版习惯调 touch() */
  touch() {}

  _rec(key) {
    const rec = this.handles.get(key)
    if (!rec) throw Object.assign(new Error('HANDLE_NOT_LOADED'), { code: 'HANDLE_NOT_LOADED' })
    return rec
  }

  _clampAt(rec, at) {
    return Math.max(0, Math.min(rec.duration - 0.001, Number(at) || 0))
  }

  /** 加载一个视频：ffprobe 读时长/宽高。没有浏览器，没有 Range 服务，返回值与 browser.open 一致。 */
  async open(key, file) {
    requireFfmpeg(this.ffmpegFinder)
    const resolved = path.resolve(String(file))
    if (!fs.existsSync(resolved)) {
      throw Object.assign(new Error('SOURCE_MOVED: ' + resolved), { code: 'SOURCE_MOVED' })
    }
    /* 旧的句柄直接顶掉：同一 key 换了文件，以最后一次 open 为准（浏览器版同理重绑） */
    const [info, duration] = await Promise.all([Ff.probe(resolved), probeDuration(resolved)])
    if (!(info.width > 0 && info.height > 0)) {
      throw Object.assign(new Error('NO_VIDEO: 读不出分辨率（可能是纯音频）'), { code: 'NO_VIDEO' })
    }
    const rec = { file: resolved, duration, width: info.width, height: info.height }
    this.handles.set(key, rec)
    return { duration: rec.duration, width: rec.width, height: rec.height }
  }

  /**
   * 粗扫/细扫。ffmpeg 把窗口内的帧缩成 w×h RGB 从 stdout 流出来，Node 边收边算分格差，
   * 帧不搬家、不整段缓存——时间轴只有一个钟：帧序号 ÷ fps + from（不用 -ss 的浮点）。
   * VFR：fps 滤镜先归一化采样率，时间按输出帧序号算，和浏览器「seek 到 from+i/fps」同一口径。
   */
  async scan(key, opts) {
    const ff = requireFfmpeg(this.ffmpegFinder)
    const rec = this._rec(key)
    const o = opts || {}
    const fps = Math.max(0.1, Number(o.fps) || 1)
    const w = Math.max(32, Math.round(o.w || 320))
    const h = Math.max(18, Math.round(o.h || 180))
    const gw = Math.max(1, Math.round(o.gw || 6))
    const gh = Math.max(1, Math.round(o.gh || 4))
    const from = Math.max(0, Number(o.from) || 0)
    const to = Math.min(rec.duration, Number.isFinite(Number(o.to)) ? Number(o.to) : rec.duration)
    const span = Math.max(1 / fps, to - from)
    const wantCells = !!o.cells

    /* 预先把每个像素归到哪个格子，省掉内层除法（与 browser.mjs:147-158 同形） */
    const cw = w / gw
    const ch = h / gh
    const cellOf = new Int32Array(w * h)
    for (let y = 0; y < h; y++) {
      const cy = Math.min(gh - 1, Math.floor(y / ch))
      for (let x = 0; x < w; x++) {
        cellOf[y * w + x] = cy * gw + Math.min(gw - 1, Math.floor(x / cw))
      }
    }
    const cellCount = new Float64Array(gw * gh)
    for (let i = 0; i < cellOf.length; i++) cellCount[cellOf[i]]++

    const n = Math.max(2, Math.floor(span * fps))
    const frameBytes = w * h * 3
    const args = [
      '-hide_banner', '-nostats', '-v', 'error',
      ...(from > 0 ? ['-ss', String(from)] : []),
      '-i', rec.file,
      ...(to > from && to < rec.duration ? ['-t', String(span)] : []),
      '-an', '-sn',
      '-vf', `fps=${fps},scale=${w}:${h}:flags=area,format=rgb24`,
      '-fps_mode', 'passthrough',
      '-f', 'rawvideo', '-',
    ]
    const t0 = Date.now()
    const series = await new Promise((resolve, reject) => {
      let p
      try {
        p = spawn(ff, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
      } catch (e) {
        return reject(Object.assign(new Error('FFMPEG_FAILED: ' + String((e && e.message) || e)), { code: 'FFMPEG_FAILED' }))
      }
      /* 逐帧流式处理：stdout 一到就切帧算分格差，**不整段缓存、逐事件零分配**。
         以前是 out.push(d) 把整段原始 RGB 流攒起来、close 后 Buffer.concat 再拷一遍——
         内存随片长线性涨：3h(1fps) 的原始流 11100帧×320×180×3 ≈ 1.92GB，实测 open 峰值 3761MB
         （缓存 + concat 副本）；30min 673MB；31min 679MB 才报 DURATION_TOO_LONG
         （小D屋 B-工具脚本\验收.md:27,70-71 与本次 bench 修前输出一致）。
         现在常驻的只有 ring（2 帧的环形缓冲）+ prev（1 帧）+ rows（每帧几十个数）。
         ring 取 2×frameBytes：进入 handler 时最多剩半帧（<frameBytes），Node 管道一次
         data ≤64KB，两帧空间必然够放下，下面的搬移循环不会卡死。 */
      const prev = Buffer.alloc(frameBytes)
      const ring = Buffer.alloc(frameBytes * 2)
      const rows = []
      let have = 0
      let first = true
      let size = 0
      let err = ''
      let done = false
      let timer = null
      function finish(fn, v) {
        if (done) return
        done = true
        if (timer) clearTimeout(timer)
        fn(v)
      }
      timer = setTimeout(() => {
        try {
          p.kill()
        } catch {}
        finish(reject, Object.assign(new Error('FFMPEG_TIMEOUT'), { code: 'FFMPEG_TIMEOUT' }))
      }, Number(o.timeout) > 0 ? Number(o.timeout) : 240000)
      p.stdout.on('data', (d) => {
        size += d.length
        if (size > frameBytes * (n + 64) + 64 * 1024 * 1024) {
          try {
            p.kill()
          } catch {}
          return finish(reject, Object.assign(new Error('FFMPEG_FAILED: FFMPEG_OUTPUT_TOO_LARGE'), { code: 'FFMPEG_FAILED' }))
        }
        let doff = 0
        for (;;) {
          /* 尽量把 d 塞进 ring；塞满就把 ring 里的完整帧全算掉，残帧搬回队首再来 */
          const take = Math.min(ring.length - have, d.length - doff)
          d.copy(ring, have, doff, doff + take)
          doff += take
          have += take
          let off = 0
          while (off + frameBytes <= have) {
            const frameBuf = ring.subarray(off, off + frameBytes)
            if (first) {
              prev.set(frameBuf)
              first = false
            } else {
              const st = cellStats(prev, frameBuf, { w, h, gw, gh, cellOf, cellCount, wantCells })
              rows.push({
                t: +(from + (rows.length + 1) / fps).toFixed(3),
                maxCell: st.maxCell,
                mean: st.mean,
                ...(wantCells ? { cells: st.cells } : {}),
              })
              prev.set(frameBuf)
            }
            off += frameBytes
          }
          if (off > 0) {
            ring.copy(ring, 0, off, have) // 残帧搬到队首（重叠区 copy，Buffer 自带处理）
            have -= off
          }
          if (doff >= d.length) break
        }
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
        /* 正常收尾：流在帧边界上结束，leftover 应为空；半帧尾巴与旧实现同样丢弃 */
        finish(resolve, rows)
      })
    })

    /* frames 与浏览器同义：采到的帧数（第一条差分之前那一帧也算）。 */
    const frames = series.length + 1
    return {
      series,
      frames,
      ms: Date.now() - t0,
      width: rec.width,
      height: rec.height,
      duration: rec.duration,
    }
  }

  /**
   * 片尾取帧的兜底：浏览器 seek 到 dur-0.001 会停在最后一帧；ffmpeg 的 -ss 精确寻址
   * 找的是「PTS ≥ 时刻」的帧，时刻落在最后帧的展示区间里（如 11.999 / 帧在 11.9–12.0）会空手而归。
   * 撞到这个情况就往回半秒重取一次，取到的还是同一帧（最后帧），行为对齐浏览器。
   */
  async _frameNear(rec, at, doFf) {
    try {
      return await doFf(at)
    } catch (e) {
      if (at > rec.duration - 0.25 && /empty/i.test(String((e && e.message) || e))) {
        return await doFf(Math.max(0, rec.duration - 0.5))
      }
      throw e
    }
  }

  /** 整帧。scale 0.05~4，与浏览器同 clamp；尺寸由 lib/ffmpeg.mjs 按「偶数像素」取——见说明的差异表。 */
  async frame(key, opts) {
    requireFfmpeg(this.ffmpegFinder)
    const rec = this._rec(key)
    const o = opts || {}
    const scale = Math.max(0.05, Math.min(4, Number(o.scale) || 1))
    const at = this._clampAt(rec, o.at)
    const r = await this._frameNear(rec, at, (t) => Ff.frame(rec.file, { at: t, scale }))
    return { dataUrl: r.dataUrl, width: r.width, height: r.height }
  }

  /** 归一化区域裁一块。多补一个 browser.crop 才有的 normalized 字段（source ÷ 原分辨率，四位小数）。 */
  async crop(key, opts) {
    requireFfmpeg(this.ffmpegFinder)
    const rec = this._rec(key)
    const o = opts || {}
    const scale = Math.max(0.1, Math.min(4, Number(o.scale) || 1))
    const at = this._clampAt(rec, o.at)
    const region = o.region || { x: 0, y: 0, w: 1, h: 1 }
    const r = await this._frameNear(rec, at, (t) => Ff.crop(rec.file, { at: t, region, scale }))
    /* 归一化用 open 时就探好的宽高（rec 里现成），不再每次多跑一遍 Ff.probe（验收 nit，高频放大时省一次进程） */
    return {
      dataUrl: r.dataUrl,
      width: r.width,
      height: r.height,
      source: r.source,
      normalized: {
        x: +(r.source.x / rec.width).toFixed(4),
        y: +(r.source.y / rec.height).toFixed(4),
        w: +(r.source.w / rec.width).toFixed(4),
        h: +(r.source.h / rec.height).toFixed(4),
      },
    }
  }

  /**
   * 拼图：一格一个时刻，格子里等比塞满（#0b0e12 补底），角上标时间——xstack 一次拼完，
   * 做法（tile + drawtext）照搬 storyboard.renderSheet 已在 Windows 上验过的那套。
   * 返回 { dataUrl, width, height, cells }，cells 与 browser.mosaic 同义（每格的位置）。
   */
  async mosaic(key, opts) {
    const ff = requireFfmpeg(this.ffmpegFinder)
    const rec = this._rec(key)
    const o = opts || {}
    const cols = Math.max(1, Math.round(o.cols))
    const rows = Math.max(1, Math.round(o.rows))
    const cellW = Math.max(80, Math.round(o.cellW || 384))
    const cellH = Math.max(45, Math.round(o.cellH || 216))
    const labelH = Math.max(0, Math.round(o.labelH ?? 20))
    const items = Array.isArray(o.items) ? o.items : []
    const W2 = cols * cellW
    const H2 = rows * cellH

    const font = findFont()
    const parts = []
    const args = ['-hide_banner', '-nostats', '-v', 'error']
    const count = Math.min(items.length, cols * rows)
    const esc = (s) => String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/:/g, '\\:').replace(/%/g, '\\%')

    if (!count) {
      /* 浏览器版对空 items 也回一张底色图，这里用 color 源照办 */
      args.push('-f', 'lavfi', '-i', `color=c=0x0b0e12:size=${W2}x${H2}`, '-frames:v', '1', '-f', 'image2pipe', '-c:v', 'png', '-')
      const buf = await run(ff, args)
      return { dataUrl: `data:image/png;base64,${buf.toString('base64')}`, width: W2, height: H2, cells: [] }
    }

    for (let i = 0; i < count; i++) {
      const it = items[i]
      const t = Math.max(0, Math.min(rec.duration - 0.001, Number(it.t) || 0))
      args.push('-ss', String(t), '-i', rec.file)
      let chain = `[${i}:v]scale=${cellW}:${cellH}:force_original_aspect_ratio=decrease,pad=${cellW}:${cellH}:(ow-iw)/2:(oh-ih)/2:color=0x0b0e12`
      /* 格子描边：浏览器是 rgba(120,140,160,0.25) 的 1px strokeRect，这里 drawbox 近似 */
      chain += `,drawbox=x=0:y=0:w=iw:h=ih:color=0x788CA0@0.25:t=1`
      if (labelH && font) {
        const label = it.label != null ? String(it.label) : (t < 10 ? '0' : '') + t.toFixed(1) + 's'
        const fsz = 13
        chain += `,drawtext=fontfile='${escapeFontPath(font)}':text='${esc(label)}':x=6:y=${Math.max(0, Math.round((labelH - fsz) / 2))}:fontsize=${fsz}:fontcolor=0xE8EDF3:box=1:boxcolor=0x000000@0.62:boxborderw=4`
      }
      parts.push(`${chain}[v${i}]`)
    }
    let last = 'v0'
    if (count > 1) {
      const layout = Array.from({ length: count }, (_, i) => `${(i % cols) * cellW}_${Math.floor(i / cols) * cellH}`).join('|')
      parts.push(`${Array.from({ length: count }, (_, i) => `[v${i}]`).join('')}xstack=inputs=${count}:layout=${layout}:fill=0x0b0e12[out]`)
      last = 'out'
    }
    args.push('-filter_complex', parts.join(';'), '-map', `[${last}]`, '-frames:v', '1', '-f', 'image2pipe', '-c:v', 'png', '-')

    const buf = await run(ff, args, { timeout: 120000, maxBytes: 64 * 1024 * 1024 })
    if (!buf || !buf.length) throw Object.assign(new Error('FFMPEG_FAILED: empty mosaic'), { code: 'FFMPEG_FAILED' })
    const cells = Array.from({ length: count }, (_, i) => ({
      i,
      t: items[i].t,
      x: (i % cols) * cellW,
      y: Math.floor(i / cols) * cellH,
      w: cellW,
      h: cellH,
    }))
    return { dataUrl: `data:image/png;base64,${buf.toString('base64')}`, width: W2, height: H2, cells }
  }

  async drop(key) {
    this.handles.delete(key)
    return true
  }

  async close() {
    this.handles.clear()
    this.epoch++
  }
}

/* ------------------------------------------------------------------ */
/* drawtext 的字体与转义：照搬 storyboard.mjs（Windows 上验过的那套），      */
/* 因为这里不许 import storyboard.mjs（只许 Node 内置 + ffmpeg.mjs）。       */
/* ------------------------------------------------------------------ */

function findFont() {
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

function escapeFontPath(p) {
  return String(p).replace(/\\/g, '/').replace(/:/g, '\\:')
}

/* ------------------------------------------------------------------ */
/* 解码后端选择：唯一入口（R2），index.js 只按返回值 new 对应的类          */
/* ------------------------------------------------------------------ */

/**
 * 选解码后端，返回 'browser' | 'ffmpeg'。
 *   · 默认（不设 REWIND_DECODER，或设了但不是 'ffmpeg'）→ 'browser'：走 lib/browser.mjs 的
 *     Decoder，行为与 0.7.0 一致——评测集并排校准之前，默认解码路径不许切（本文件头注释自己
 *     写了这条，上一版 03B 却一有 ffmpeg 就切，R2 治的就是这个矛盾）；
 *   · REWIND_DECODER=ffmpeg 且 ffmpeg、ffprobe 都在 → 'ffmpeg'；
 *   · 开关打开但缺任一工具 → 回退 'browser'，不抛错（只有 ffmpeg 没有 ffprobe 的机器
 *     原本能跑，不许把它变成 FFPROBE_MISSING）。
 * ffmpeg / ffprobe 可以注入（测试用），不传就用 Ff.findFfmpeg / Ff.findFfprobe 现探。
 */
export function pickDecoder({ env = process.env, ffmpeg = Ff.findFfmpeg(), ffprobe = Ff.findFfprobe() } = {}) {
  const want = String((env && env.REWIND_DECODER) || '').trim().toLowerCase()
  if (want !== 'ffmpeg') return 'browser'
  return ffmpeg && ffprobe ? 'ffmpeg' : 'browser'
}
