/**
 * 回看 · 解码后端
 *
 * 这台机器上没有 ffmpeg（坑 2），Node 里也没有 <video>。
 * 所以解码放在一个**看不见的 Edge 页面**里做：Playwright 开 msedge，
 * 页面里只干四件事 —— 加载、seek、把帧压成 24 个格子均值、把要给人看的画面画成 PNG。
 *
 * 两条纪律：
 *   1. 时间只有一个时钟：`video.currentTime`。不用第二套（坑 6）。
 *   2. 帧不搬家。几千帧只在页面里算成数字，Node 只收每帧那几十个数（长片按批分批收，
 *      见 Decoder.scan 的 SCAN_CHUNK）和最终那几张 PNG——原始像素永不过界。
 */

import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { serveVideo } from './http.mjs'

let chromium = null
let loadError = null

async function loadPlaywright() {
  if (chromium || loadError) return { chromium, error: loadError }
  const candidates = []
  if (process.env.REWIND_PLAYWRIGHT) candidates.push(process.env.REWIND_PLAYWRIGHT)
  candidates.push('playwright')
  candidates.push(
    pathToFileURL(
      path.join(os.homedir(), '.dsh', 'profiles', 'desktop', 'node_modules', 'playwright', 'index.mjs'),
    ).href,
  )
  for (const c of candidates) {
    try {
      const mod = await import(c)
      if (mod && mod.chromium) {
        chromium = mod.chromium
        return { chromium, error: null }
      }
    } catch {
      /* 试下一个 */
    }
  }
  loadError = new Error('找不到 playwright（插件跑在 profile 里时它会自己找到）')
  return { chromium: null, error: loadError }
}

/* ------------------------------------------------------------------ */
/* 页面里那段代码：必须完全自包含，不能引用模块里的任何变量              */
/* ------------------------------------------------------------------ */

function installWorker() {
  const W = (window.__rw = window.__rw || {})
  if (W.ready) return true
  W.ready = true
  W.videos = new Map()
  /* 分批扫描的状态表：sid → scanStart 建的状态，scanEnd 清（见下面 scanStart） */
  W.scans = new Map()
  W.scanSeq = 0

  const mk = (w, h) => {
    const c = document.createElement('canvas')
    c.width = Math.max(1, w)
    c.height = Math.max(1, h)
    return { c, g: c.getContext('2d', { willReadFrequently: true }) }
  }

  W.seek = (key, t) =>
    new Promise((resolve, reject) => {
      const rec = W.videos.get(key)
      if (!rec) return reject(new Error('HANDLE_NOT_LOADED'))
      const v = rec.v
      const target = Math.max(0, Math.min(rec.dur - 0.001, Number(t) || 0))
      if (Math.abs(v.currentTime - target) < 0.004 && v.readyState >= 2) return resolve(target)
      let done = false
      const finish = (ok, err) => {
        if (done) return
        done = true
        clearTimeout(timer)
        v.removeEventListener('seeked', onSeek)
        v.removeEventListener('error', onErr)
        if (ok) resolve(target)
        else reject(err)
      }
      const onSeek = () => finish(true)
      const onErr = () => finish(false, new Error('SEEK_FAILED'))
      const timer = setTimeout(() => finish(false, new Error('SEEK_TIMEOUT')), 20000)
      v.addEventListener('seeked', onSeek)
      v.addEventListener('error', onErr)
      v.currentTime = target
    })

  W.open = async (key, url) => {
    const old = W.videos.get(key)
    if (old) {
      old.v.remove()
      W.videos.delete(key)
    }
    const v = document.createElement('video')
    v.muted = true
    v.playsInline = true
    v.preload = 'auto'
    v.crossOrigin = 'anonymous'
    v.style.cssText = 'position:fixed;left:-8px;top:-8px;width:2px;height:2px;opacity:0;pointer-events:none'
    v.src = url
    document.body.appendChild(v)

    await new Promise((ok, no) => {
      const t = setTimeout(() => no(new Error('LOAD_TIMEOUT')), 25000)
      v.onloadedmetadata = () => {
        clearTimeout(t)
        ok()
      }
      v.onerror = () => {
        clearTimeout(t)
        no(new Error('DECODE_FAILED'))
      }
    })

    const rec = { v, dur: v.duration, vw: v.videoWidth, vh: v.videoHeight, url }
    W.videos.set(key, rec)
    // 0 秒可能还没解出帧，先 seek 一次把它逼出来
    try {
      await W.seek(key, 0.001)
    } catch {}
    return { duration: v.duration, width: v.videoWidth, height: v.videoHeight }
  }

  W.info = (key) => {
    const rec = W.videos.get(key)
    if (!rec) return null
    return { duration: rec.dur, width: rec.vw, height: rec.vh }
  }

  /* 粗扫/细扫 · 分批状态机：scanStart 建状态 → scanStep 每批算 N 帧 → scanEnd 清状态。
     —— 检测算法和旧 W.scan 一字不差（分格取最大差，RGB 三通道，不是亮度）。
     为什么拆三步（内存）：
     · 旧版整片是**一个** evaluate 跑完的循环。每帧 getImageData 返回 320×180×4≈230KB 的新缓冲，
       循环不结束这些垃圾就一直没机会被 GC，渲染进程 RSS 随片长线性涨（10min≈260MB / 31min≈677MB，
       小D屋 DeepSeek 记录中心\GLM夜间验收-2026-11-18\B-工具脚本\验收.md:27,70 实测）。
     · 拆批之后每批结束 JS 栈退回 Node，批间浏览器能 GC；prev 也从「每帧 from() 拷一份」
       改成「一块预分配缓冲 set() 覆写」，每帧垃圾从 ~460KB 降到 ~230KB。
     · Node 侧的 Decoder.scan 负责按批驱动、把各批 series 拼起来（见 Decoder.scan）。 */
  W.scanStart = (key, o) => {
    const rec = W.videos.get(key)
    if (!rec) throw new Error('HANDLE_NOT_LOADED')
    const fps = Math.max(0.1, Number(o.fps) || 1)
    const w = Math.max(32, Math.round(o.w || 320))
    const h = Math.max(18, Math.round(o.h || 180))
    const gw = Math.max(1, Math.round(o.gw || 6))
    const gh = Math.max(1, Math.round(o.gh || 4))
    const from = Math.max(0, Number(o.from) || 0)
    const to = Math.min(rec.dur, Number.isFinite(Number(o.to)) ? Number(o.to) : rec.dur)
    const span = Math.max(1 / fps, to - from)
    const n = Math.max(2, Math.floor(span * fps))
    const { c, g } = mk(w, h)

    const cw = w / gw
    const ch = h / gh
    // 预先把每个像素归到哪个格子，省掉内层除法
    const cellOf = new Int32Array(w * h)
    for (let y = 0; y < h; y++) {
      const cy = Math.min(gh - 1, Math.floor(y / ch))
      for (let x = 0; x < w; x++) {
        const cx = Math.min(gw - 1, Math.floor(x / cw))
        cellOf[y * w + x] = cy * gw + cx
      }
    }
    const cellCount = new Float64Array(gw * gh)
    for (let i = 0; i < cellOf.length; i++) cellCount[cellOf[i]]++

    const sid = ++W.scanSeq
    W.scans.set(sid, {
      key,
      fps,
      w,
      h,
      gw,
      gh,
      from,
      n,
      wantCells: !!o.cells,
      g,
      cellOf,
      cellCount,
      /* 上一帧的像素放一块稳定缓冲里，逐帧 set() 覆写（不再每帧 from() 新拷一份） */
      prev: null,
      prevBuf: new Uint8ClampedArray(w * h * 4),
      i: 0,
    })
    return { sid, n, width: rec.vw, height: rec.vh, duration: rec.dur }
  }

  /* 算一批（最多 maxFrames 帧），只把这一批的 series 带回去；prev/进度都在状态里 */
  W.scanStep = async (sid, maxFrames) => {
    const st = W.scans.get(sid)
    if (!st) throw new Error('SCAN_STATE_NOT_FOUND')
    const rec = W.videos.get(st.key)
    if (!rec) {
      W.scans.delete(sid)
      throw new Error('HANDLE_NOT_LOADED')
    }
    const series = []
    const limit = Math.min(st.n, st.i + Math.max(1, Math.round(Number(maxFrames) || 240)))
    for (; st.i < limit; st.i++) {
      const t = st.from + st.i / st.fps
      await W.seek(st.key, t)
      st.g.drawImage(rec.v, 0, 0, st.w, st.h)
      const d = st.g.getImageData(0, 0, st.w, st.h).data

      if (st.prev) {
        const prev = st.prev
        const acc = new Float64Array(st.gw * st.gh)
        for (let p = 0, idx = 0; p < st.cellOf.length; p++, idx += 4) {
          const k = st.cellOf[p]
          acc[k] +=
            Math.abs(d[idx] - prev[idx]) +
            Math.abs(d[idx + 1] - prev[idx + 1]) +
            Math.abs(d[idx + 2] - prev[idx + 2])
        }
        let maxCell = 0
        let sumCell = 0
        const cellVals = st.wantCells ? [] : null
        for (let k = 0; k < acc.length; k++) {
          const v = acc[k] / (st.cellCount[k] * 3)
          if (v > maxCell) maxCell = v
          sumCell += v
          if (st.wantCells) cellVals.push(+v.toFixed(3))
        }
        series.push({
          t: +t.toFixed(3),
          maxCell: +maxCell.toFixed(3),
          mean: +(sumCell / acc.length).toFixed(3),
          ...(st.wantCells ? { cells: cellVals } : {}),
        })
      }

      // 保存这一帧的原始像素（下一帧要逐像素比）：覆写进稳定缓冲，不新分配
      st.prev = st.prevBuf
      st.prev.set(d)

      // 让出主线程，别把页面卡死（也让 CDP 有机会回话）
      await new Promise((r) => setTimeout(r, 0))
    }
    return { series, done: st.i >= st.n, frames: st.i }
  }

  W.scanEnd = (sid) => {
    const st = W.scans.get(sid)
    if (st) {
      st.prev = null
      st.prevBuf = null
      st.g = null
      st.cellOf = null
      st.cellCount = null
      W.scans.delete(sid)
    }
    return true
  }

  /* 整帧 */
  W.frame = async (key, o) => {
    const rec = W.videos.get(key)
    if (!rec) throw new Error('HANDLE_NOT_LOADED')
    const scale = Math.max(0.05, Math.min(4, Number(o.scale) || 1))
    const w = Math.max(1, Math.round(rec.vw * scale))
    const h = Math.max(1, Math.round(rec.vh * scale))
    await W.seek(key, o.at)
    const { c, g } = mk(w, h)
    g.imageSmoothingQuality = 'high'
    g.drawImage(rec.v, 0, 0, w, h)
    return { dataUrl: c.toDataURL('image/png'), width: w, height: h }
  }

  /* 归一化区域裁一块（x/y/w/h 都是 0~1） */
  W.crop = async (key, o) => {
    const rec = W.videos.get(key)
    if (!rec) throw new Error('HANDLE_NOT_LOADED')
    const scale = Math.max(0.1, Math.min(4, Number(o.scale) || 1))
    const r = o.region || { x: 0, y: 0, w: 1, h: 1 }
    const sx = Math.max(0, Math.min(rec.vw - 1, Math.round(r.x * rec.vw)))
    const sy = Math.max(0, Math.min(rec.vh - 1, Math.round(r.y * rec.vh)))
    const sw = Math.max(1, Math.min(rec.vw - sx, Math.round(r.w * rec.vw)))
    const sh = Math.max(1, Math.min(rec.vh - sy, Math.round(r.h * rec.vh)))
    const dw = Math.max(1, Math.round(sw * scale))
    const dh = Math.max(1, Math.round(sh * scale))
    await W.seek(key, o.at)
    const { c, g } = mk(dw, dh)
    g.imageSmoothingQuality = 'high'
    g.drawImage(rec.v, sx, sy, sw, sh, 0, 0, dw, dh)
    return {
      dataUrl: c.toDataURL('image/png'),
      width: dw,
      height: dh,
      source: { x: sx, y: sy, w: sw, h: sh },
      normalized: { x: +(sx / rec.vw).toFixed(4), y: +(sy / rec.vh).toFixed(4), w: +(sw / rec.vw).toFixed(4), h: +(sh / rec.vh).toFixed(4) },
    }
  }

  /* 拼图：一格一个时刻，格子里等比塞满，角上标时间 */
  W.mosaic = async (key, o) => {
    const rec = W.videos.get(key)
    if (!rec) throw new Error('HANDLE_NOT_LOADED')
    const cols = Math.max(1, Math.round(o.cols))
    const rows = Math.max(1, Math.round(o.rows))
    const cellW = Math.max(80, Math.round(o.cellW || 384))
    const cellH = Math.max(45, Math.round(o.cellH || 216))
    const labelH = Math.max(0, Math.round(o.labelH ?? 20))
    const items = Array.isArray(o.items) ? o.items : []

    const W2 = cols * cellW
    const H2 = rows * cellH
    const { c, g } = mk(W2, H2)
    g.fillStyle = '#0b0e12'
    g.fillRect(0, 0, W2, H2)
    g.imageSmoothingQuality = 'high'

    const fit = Math.min(cellW / rec.vw, cellH / rec.vh)
    const dw = Math.max(1, Math.round(rec.vw * fit))
    const dh = Math.max(1, Math.round(rec.vh * fit))

    const cells = []
    for (let i = 0; i < items.length && i < cols * rows; i++) {
      const it = items[i]
      const cx = i % cols
      const cy = Math.floor(i / cols)
      const ox = cx * cellW
      const oy = cy * cellH
      try {
        await W.seek(key, it.t)
        g.drawImage(rec.v, ox + (cellW - dw) / 2, oy + (cellH - dh) / 2, dw, dh)
      } catch {
        g.fillStyle = '#20262e'
        g.fillRect(ox, oy, cellW, cellH)
      }
      if (labelH) {
        g.fillStyle = 'rgba(0,0,0,0.62)'
        g.fillRect(ox, oy, 74, labelH)
        g.fillStyle = '#e8edf3'
        g.font = '600 13px Consolas, monospace'
        g.textBaseline = 'middle'
        /* 默认标时间；章节总览图会传 label（#镜头号） */
        const label = it.label != null ? String(it.label) : (it.t < 10 ? '0' : '') + it.t.toFixed(1) + 's'
        g.fillText(label, ox + 6, oy + labelH / 2 + 1)
      }
      g.strokeStyle = 'rgba(120,140,160,0.25)'
      g.lineWidth = 1
      g.strokeRect(ox + 0.5, oy + 0.5, cellW - 1, cellH - 1)
      cells.push({ i, t: it.t, x: ox, y: oy, w: cellW, h: cellH })
    }

    return { dataUrl: c.toDataURL('image/png'), width: W2, height: H2, cells }
  }

  W.drop = (key) => {
    const rec = W.videos.get(key)
    if (rec) rec.v.remove()
    W.videos.delete(key)
    return true
  }

  W.count = () => W.videos.size
  return true
}

/* ------------------------------------------------------------------ */

/** 每批扫多少帧：1fps 粗扫下 ≈4 分钟片长。一批内的 getImageData 垃圾
 *  （240×230KB≈55MB）批间就能被 GC 掉；再小会多出无谓的 CDP 往返。 */
const SCAN_CHUNK = 240

export class Decoder {
  constructor({ idleMs = 5 * 60 * 1000 } = {}) {
    this.browser = null
    this.page = null
    this.servers = new Map()
    this.idleMs = idleMs
    this.idleTimer = null
    /** 每次关掉浏览器就 +1：外面靠它判断"页面还在不在" */
    this.epoch = 0
    /** 读帧的串行链：章节表后台扫的时候，probe 不许插进去抢同一个 <video>。
        一块 6 秒视频 ≈ 4 秒墙钟，probe 最多等这一块。 */
    this.chain = Promise.resolve()
  }

  _serial(fn) {
    const run = this.chain.then(fn, fn)
    this.chain = run.catch(() => {})
    return run
  }

  async page_() {
    if (this.page && !this.page.isClosed()) return this.page

    /* 浏览器还在（只是页面没了/崩了）就别再开一个，白占内存 */
    const alive = this.browser && (typeof this.browser.isConnected !== 'function' || this.browser.isConnected())
    if (!alive) {
      const { chromium: ch, error } = await loadPlaywright()
      if (!ch) {
        throw Object.assign(new Error('BROWSER_MISSING: ' + (error?.message || '找不到 playwright')), {
          code: 'BROWSER_MISSING',
          detail: error?.message,
        })
      }

      const tryLaunch = async (opts) => ch.launch({ headless: true, ...opts })
      try {
        this.browser = await tryLaunch({ channel: 'msedge' })
      } catch {
        try {
          this.browser = await tryLaunch({})
        } catch {
          throw Object.assign(new Error('BROWSER_MISSING: 本机找不到能启动的 Edge/Chromium'), {
            code: 'BROWSER_MISSING',
            detail: '本机找不到能启动的 Edge/Chromium',
          })
        }
      }
    }

    const ctx = await this.browser.newContext({ viewport: { width: 800, height: 450 } })
    this.page = await ctx.newPage()
    this.page.on('crash', () => {
      this.page = null
    })
    await this.page.setContent('<!doctype html><meta charset="utf-8"><body></body>')
    await this.page.evaluate(installWorker)
    return this.page
  }

  touch() {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = setTimeout(() => {
      this.close().catch(() => {})
    }, this.idleMs)
    this.idleTimer.unref?.()
  }

  /** 加载一个视频（每个 handle 独立一个 <video>，互不打断） */
  async open(key, file) {
    let srv = this.servers.get(key)
    const resolved = path.resolve(file)
    if (srv && srv.file && path.resolve(srv.file) !== resolved) {
      // 同一视频挪了目录：旧 Range 服务仍指向旧路径，必须重绑到新路径。
      await this.drop(key)
      srv = null
    }
    const page = await this.page_()
    if (!srv) {
      srv = await serveVideo(file)
      this.servers.set(key, srv)
    }
    try {
      const meta = await page.evaluate(([k, u]) => window.__rw.open(k, u), [key, srv.url])
      this.touch()
      return meta
    } catch (e) {
      // 页面被换了或者崩了：重来一次
      this.page = null
      const p2 = await this.page_()
      const meta = await p2.evaluate(([k, u]) => window.__rw.open(k, u), [key, srv.url])
      this.touch()
      return meta
    }
  }

  /** 粗扫/细扫。页面里拆成 scanStart/scanStep/scanEnd 三步（见 installWorker 的内存注释），
   *  这里按批驱动：每批 SCAN_CHUNK 帧就把 series 带回 Node，批间浏览器可以 GC，
   *  渲染进程 RSS 不再随片长线性涨。series 的拼接顺序＝时间顺序，与整片一次扫完全一致。 */
  async scan(key, opts) {
    return this._serial(async () => {
      const page = await this.page_()
      const t0 = Date.now()
      try {
        const st = await page.evaluate(([k, o]) => window.__rw.scanStart(k, o), [key, opts || {}])
        const series = []
        try {
          for (;;) {
            const r = await page.evaluate(([sid, max]) => window.__rw.scanStep(sid, max), [
              st.sid,
              SCAN_CHUNK,
            ])
            for (const row of r.series) series.push(row)
            if (r.done) break
          }
        } finally {
          /* 中途出错也把页面里的状态清掉，别让 canvas/像素缓冲挂着 */
          try {
            await page.evaluate((sid) => window.__rw.scanEnd(sid), st.sid)
          } catch {}
        }
        return {
          series,
          frames: st.n,
          ms: Date.now() - t0,
          width: st.width,
          height: st.height,
          duration: st.duration,
        }
      } finally {
        this.touch()
      }
    })
  }

  async frame(key, opts) {
    return this._serial(async () => {
      const page = await this.page_()
      try {
        return await page.evaluate(([k, o]) => window.__rw.frame(k, o), [key, opts])
      } finally {
        this.touch()
      }
    })
  }

  async crop(key, opts) {
    return this._serial(async () => {
      const page = await this.page_()
      try {
        return await page.evaluate(([k, o]) => window.__rw.crop(k, o), [key, opts])
      } finally {
        this.touch()
      }
    })
  }

  async mosaic(key, opts) {
    return this._serial(async () => {
      const page = await this.page_()
      try {
        return await page.evaluate(([k, o]) => window.__rw.mosaic(k, o), [key, opts])
      } finally {
        this.touch()
      }
    })
  }

  async drop(key) {
    try {
      const page = this.page
      if (page && !page.isClosed()) await page.evaluate((k) => window.__rw.drop(k), key)
    } catch {}
    const srv = this.servers.get(key)
    this.servers.delete(key)
    if (srv) await srv.close().catch(() => {})
  }

  async close() {
    await Promise.all([...this.servers.values()].map((s) => s.close().catch(() => {})))
    this.servers.clear()
    try {
      if (this.browser) await this.browser.close()
    } catch {}
    this.browser = null
    this.page = null
    this.epoch++
  }
}

export const __internal = { installWorker, loadPlaywright }
