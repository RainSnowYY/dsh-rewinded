/**
 * 回看 · 检测的纯数学部分
 *
 * 这里一行 I/O 都没有，就是为了能离线反复算：
 * 同一段 `series` 喂进来，必须每次都给同一张事件表。
 * 页面里只负责"把每一帧压成 24 个格子均值"，判断全在这里做。
 */

export const DEFAULTS = {
  /* 粗扫 */
  scanFps: 1,
  scanW: 320,
  scanH: 180,
  gridW: 6,
  gridH: 4,
  dropHeadSec: 2, // 开头 2 秒画面还没稳，丢掉
  /* 判定 */
  peakZ: 6, // 分格最大差的 z 分数门槛
  peakFloor: 0.3, // 绝对差下限（RGB 平均差，0~255）—— 加载圈那种只有 0.8
  sceneZ: 10, // 场景切的 z 门槛（整帧均值）
  minGapSec: 1.5, // 两个峰之间至少隔这么久
  maxPeaks: 40,
  /* 精扫 */
  windowPadSec: 2, // 候选窗口 ±2 秒
  maxWindows: 20,
  fineFps: 10,
  fineZ: 4,
  /* 硬上限（v0.3 第 4 条） */
  maxDurationSec: 30 * 60,
  maxScanFrames: 1800,
  imageMaxBytes: 1.5 * 1024 * 1024,
  windowMaxSec: 120,
}

/* ---------------- 基础统计 ---------------- */

export function median(values) {
  const a = values.filter((x) => Number.isFinite(x)).slice().sort((x, y) => x - y)
  if (!a.length) return 0
  const m = a.length >> 1
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2
}

/** 中位数/MAD 的鲁棒标准差。
 *  整片静止时 MAD 会接近 0，不设下限 z 就成了天文数字（实测见过 1776）。
 *  下限取"最大值的 0.4%"和 0.02 里的大的那个 —— 比分本身小两个量级，
 *  既不会把噪声吹成事件，也还能留住 0.8 这种"很小但一直在变"的东西（加载圈）。
 */
export function robustSigma(values, { floor = 0.02, rel = 0.004 } = {}) {
  const med = median(values)
  const mad = median(values.map((x) => Math.abs(x - med)))
  const max = values.reduce((m, x) => (Number.isFinite(x) ? Math.max(m, Math.abs(x)) : m), 0)
  return { med, sigma: Math.max(mad * 1.4826, rel * max, floor) }
}

export function zScores(values, opts) {
  const { med, sigma } = robustSigma(values, opts)
  return { med, sigma, z: values.map((x) => (x - med) / sigma) }
}

/* ---------------- 找峰 ---------------- */

/**
 * series: [{ t, maxCell, mean }]（maxCell / mean 都是 0..255 的差）
 * 返回按时间排序的峰，每个带 z 分数和用的是哪一路。
 */
export function pickPeaks(series, opts = {}) {
  const o = { ...DEFAULTS, ...opts }
  if (series.length < 3) return []

  const maxCell = series.map((s) => s.maxCell || 0)
  const mean = series.map((s) => s.mean || 0)
  const zc = zScores(maxCell)
  const zm = zScores(mean)

  const cands = []
  for (let i = 0; i < series.length; i++) {
    const s = series[i]
    if (s.t < o.dropHeadSec) continue

    const isChange = zc.z[i] >= o.peakZ && maxCell[i] >= o.peakFloor
    const isScene = zm.z[i] >= o.sceneZ && mean[i] >= o.peakFloor

    // 只留局部最大，避免一个变化在相邻两帧各报一次。
    // 注意：两条路必须各用各的序列——以前 scene 也拿 maxCell 的局部最大，
    // 结果"整帧换了但单格没有峰"的切镜头会被误杀（小问评审 T3）。
    const prevC = i > 0 ? maxCell[i - 1] : -1
    const nextC = i < series.length - 1 ? maxCell[i + 1] : -1
    const localMaxCell = maxCell[i] >= prevC && maxCell[i] >= nextC
    const prevM = i > 0 ? mean[i - 1] : -1
    const nextM = i < series.length - 1 ? mean[i + 1] : -1
    const localMaxMean = mean[i] >= prevM && mean[i] >= nextM

    // scene 先判：整帧分布的跳变比"某一格变了"更像换镜头。
    // 以前先判 change，切镜头会被贴上 change 的标签（小问评审 T8）。
    // 0.3.0：有分格数据就顺手记下"变在哪一块"，给 crop 直接用。
    const extra = Array.isArray(s.cells)
      ? (() => {
          const k = hottestCell(s.cells)
          return { cell: k, region: regionOf(s.cells, o.gridW, o.gridH, s.cells[k]) }
        })()
      : {}
    if (isScene && localMaxMean) {
      /* 换镜头是整幅在变，别附 region（"画面中央"的框会误导 crop）。 */
      cands.push({ t: s.t, score: +mean[i].toFixed(3), z: +zm.z[i].toFixed(2), kind: 'scene' })
    } else if (isChange && localMaxCell) {
      cands.push({ t: s.t, score: +maxCell[i].toFixed(3), z: +zc.z[i].toFixed(2), kind: 'change', ...extra })
    }
  }

  // 按 z 从高到低吃掉，间隔内的低分丢掉
  cands.sort((a, b) => b.z - a.z)
  const kept = []
  for (const c of cands) {
    if (kept.length >= o.maxPeaks) break
    if (kept.some((k) => Math.abs(k.t - c.t) < o.minGapSec)) continue
    kept.push(c)
  }
  kept.sort((a, b) => a.t - b.t)
  return kept
}

/* ---------------- 窗口 ---------------- */

export function planWindows(peaks, duration, opts = {}) {
  const o = { ...DEFAULTS, ...opts }
  return peaks
    .slice()
    .sort((a, b) => b.z - a.z)
    .slice(0, o.maxWindows)
    .map((p) => ({
      at: p.t,
      from: +Math.max(0, p.t - o.windowPadSec).toFixed(2),
      to: +Math.min(duration, p.t + o.windowPadSec).toFixed(2),
    }))
    .sort((a, b) => a.from - b.from)
}

/**
 * 精扫回来的一串采样点里，找"这一带有事"的那一段。
 *
 * 注意：弹窗这类事件在差分上只会在**出现**和**消失**两帧各冒一次尖，
 * 中间是平的。所以不能只留最长的连续热点（那样只剩一帧），
 * 要把间隔不超过 1 秒的热点聚成一簇，取"第一次冒尖 → 最后一次冒尖"。
 * 那一整段就是它存在的区间。
 */
export function refineSpan(samples, opts = {}) {
  const o = { ...DEFAULTS, ...opts }
  if (!samples.length) return null
  const { med, sigma } = robustSigma(samples.map((s) => s.maxCell))
  const hot = (x) => (x - med) / sigma >= o.fineZ && x >= o.peakFloor / 2

  const hits = samples.filter((s) => hot(s.maxCell))
  if (!hits.length) return null

  /* 按间隔聚簇 */
  const clusters = []
  for (const s of hits) {
    const last = clusters[clusters.length - 1]
    if (last && s.t - last[last.length - 1].t <= 1.0) last.push(s)
    else clusters.push([s])
  }

  /* 有 anchor（这个窗口是为了哪个峰开的）就取离它最近的一簇，否则取最强的一簇 */
  let best = clusters[0]
  let bestPeak = Math.max(...best.map((x) => x.maxCell))
  if (Number.isFinite(o.anchor)) {
    let bestDist = best.reduce((m, x) => Math.min(m, Math.abs(x.t - o.anchor)), Infinity)
    for (const c of clusters) {
      const dist = c.reduce((m, x) => Math.min(m, Math.abs(x.t - o.anchor)), Infinity)
      if (dist < bestDist) {
        best = c
        bestDist = dist
        bestPeak = Math.max(...c.map((x) => x.maxCell))
      }
    }
  } else {
    for (const c of clusters) {
      const p = Math.max(...c.map((x) => x.maxCell))
      if (p > bestPeak) {
        best = c
        bestPeak = p
      }
    }
  }

  const from = best[0].t
  const to = best[best.length - 1].t
  return {
    from: +from.toFixed(2),
    to: +to.toFixed(2),
    span: Math.max(+(to - from).toFixed(2), +(1 / (o.fineFps || 10)).toFixed(3)),
    peak: +bestPeak.toFixed(2),
    samples: best.length,
  }
}

/* ---------------- 拼图布局 ---------------- */

/** v0.3 第 10 条：≤2 分钟 16 格，之后每 2 分钟 +16 格，上限 64。 */
export function planTiles(durationSec) {
  const blocks = Math.max(1, Math.ceil((durationSec || 0) / 120))
  return Math.min(64, blocks * 16)
}

/** 格数 → 行列。尽量方，列不超过 8。 */
export function planGrid(tiles, hintCols = 0) {
  const n = Math.max(1, Math.min(64, Math.floor(tiles)))
  const cols = hintCols > 0 ? Math.min(8, hintCols) : Math.min(8, Math.ceil(Math.sqrt(n)))
  const rows = Math.ceil(n / cols)
  return { cols, rows, tiles: cols * rows }
}

/** 均匀取样点：把 [0, dur] 切成 n 份，取每份结尾（避开 0 秒的黑场）。 */
export function uniformTimes(n, duration) {
  const out = []
  for (let i = 0; i < n; i++) out.push(+(((i + 1) * duration) / (n + 1)).toFixed(2))
  return out
}

/* ---------------- 事件表 ---------------- */

export function buildEvents(peaks, duration, opts = {}) {
  const o = { ...DEFAULTS, ...opts }
  const events = peaks.map((p, i) => ({
    id: 'E' + (i + 1),
    t: p.t,
    kind: p.kind,
    score: p.score,
    z: p.z,
    ...(p.cell != null ? { cell: p.cell } : {}),
    ...(p.region ? { region: p.region } : {}),
  }))
  return events
}

/** 给人看的一段话：这次扫得多密、可能漏什么。 */
export function coverageLine(sampledFps, duration, frames) {
  const gap = sampledFps > 0 ? 1 / sampledFps : 1
  return `采样 ${sampledFps}fps（每 ${gap.toFixed(1)} 秒取一帧，共 ${frames} 帧 / ${duration.toFixed(1)} 秒）`
}

/**
 * 把挨得很近的两个跳变并成一段。
 *
 * 一个弹窗在差分上只冒两次尖：出现一次、消失一次。分开报的话，
 * 模型会以为"35 秒有个事、37 秒又有个事"，其实那是同一件事的开头和结尾。
 * 所以 3 秒内的连续跳变合并成 [第一次, 最后一次]，并标上 merges。
 * 代价写在明处：两个真的相隔 2 秒的不同事件，也会被并成一段。
 */
export function mergeClose(events, gapSec = 3.0) {
  const sorted = events.slice().sort((a, b) => a.t - b.t)
  const out = []
  for (const ev of sorted) {
    const prev = out[out.length - 1]
    if (prev && ev.t - prev._last <= gapSec) {
      // 合并时 to 只许往后扩，不许收缩：精扫过的 prev.to 可能比下一个未精扫事件的 t 更大
      prev.to = Math.max(prev.to ?? ev.t, ev.to ?? ev.t)
      prev.z = Math.max(prev.z, ev.z)
      prev.refined = prev.refined || ev.refined
      // 0.3.0：前一个没带区域、后一个带了，就把它接过来（别把"在哪一块"弄丢）
      if (!prev.region && ev.region) {
        prev.region = ev.region
        prev.cell = ev.cell
      }
      prev.merges = (prev.merges || 1) + 1
      prev._last = ev.t
      continue
    }
    out.push({ ...ev, _last: ev.t, from: ev.from ?? ev.t, to: ev.to ?? ev.t, merges: 1 })
  }
  return out.map((e, i) => {
    const { _last, ...rest } = e
    return { ...rest, id: 'E' + (i + 1) }
  })
}

export const BLIND_SPOT =
  '能发现面积型变化（弹窗、加载层、大面积布局切换）和场景切换；' +
  '也能在"整屏都在动"的片子里挑出"某一块比周围突出"的时刻（游戏、直播、录屏）。' +
  '整片 1fps 抓不到小面积文字变化（比如某个字段从「待付款」变「已完成」）——' +
  '要查某个字段，先用 probe 的 scan 模式细扫那一小段（3fps、16×12 格），再按它给的 region crop 读字。'

/* ---------------- 三路判定（0.3.0） ----------------
 *
 * 老一路（pickPeaks）只看"整幅画面里变化最大的那一格"，再把这个标量按全片归一化。
 * 整屏一直在动的时候（游戏、直播、赛车），每一格都在动 → 标量一直很高 → 反而没有一帧"突出"。
 * 实测：火影 69 秒（每格中位差 10~32）报 0 个候选；WRC 8 分半也报 0。
 *
 * 这里补两路，都是"在哪里变"而不是"整体变化多少"：
 *   路一 cell：每一格拿自己的历史做基线，某一格突然比自己平时跳得多 → 记下是哪一格。
 *   路二 lead：同一时刻，最大的一格比第二大的格高出一截（全屏一起动时接近 1）→ 说明变化集中在某一块。
 * 两路都给出 region，模型可以直接拿它去 crop，不用再猜 0~1 的坐标。
 */

export const CELL_DEFAULTS = {
  cellZ: 6, // 某格比自己平时，z 到多少算"这一格出事了"
  cellFloor: 0.3, // 绝对差下限（和粗扫同一个量纲，0~255）
  leadMin: 1.8, // 最大格 ÷ 第二大格
  leadZ: 3, // 领先度相对自己平时的 z
  leadFloorAbs: 1.0, // 领先度路径的绝对下限
  leadFloorRel: 0.25, // 且至少要到"这片子常态最大格"的 1/4
  maxEvents: 40,
  dedupeSec: 1.2,
}

/** 哪一格最大（返回下标）。 */
export function hottestCell(cells) {
  if (!Array.isArray(cells) || !cells.length) return 0
  let k = 0
  for (let i = 1; i < cells.length; i++) if ((cells[i] || 0) > (cells[k] || 0)) k = i
  return k
}

/** 把"热格"合成一个 0~1 的矩形（四周各留半格，给 crop 留点上下文）。
 *  只框"锚点那一格往外连成的一片"，不框所有热格的总包围盒——
 *  否则画面两头各动一下，框会长成整幅，等于没告诉模型看哪儿。
 *  anchorK：从哪一格开始连（cell 路传"z 最大的那格"，lead 路传"值最大的那格"）。
 *  不传就退回"值最大的那格"——旧调用方行为不变。 */
export function regionOf(cells, gw = DEFAULTS.gridW, gh = DEFAULTS.gridH, bestV = null, anchorK = null) {
  const list = cells || []
  const v = bestV == null ? Math.max(0, ...list, 0) : bestV
  const hotMin = Math.max(v * 0.5, 0.3)
  const k0 =
    Number.isInteger(anchorK) && anchorK >= 0 && anchorK < gw * gh ? anchorK : hottestCell(list)
  const seen = new Set([k0])
  const queue = [k0]
  let minC = gw
  let maxC = -1
  let minR = gh
  let maxR = -1
  while (queue.length) {
    const k = queue.pop()
    const r = Math.floor(k / gw)
    const c = k % gw
    if (c < minC) minC = c
    if (c > maxC) maxC = c
    if (r < minR) minR = r
    if (r > maxR) maxR = r
    const nb = [k - gw, k + gw, c > 0 ? k - 1 : -1, c < gw - 1 ? k + 1 : -1]
    for (const n of nb) {
      if (n < 0 || n >= gw * gh || seen.has(n)) continue
      if ((list[n] || 0) < hotMin) continue
      seen.add(n)
      queue.push(n)
    }
  }
  const x = Math.max(0, (minC - 0.5) / gw)
  const y = Math.max(0, (minR - 0.5) / gh)
  const x2 = Math.min(1, (maxC + 1.5) / gw)
  const y2 = Math.min(1, (maxR + 1.5) / gh)
  return {
    x: +x.toFixed(3),
    y: +y.toFixed(3),
    w: +(x2 - x).toFixed(3),
    h: +(y2 - y).toFixed(3),
  }
}

/** 同一时刻两路会打架、相邻帧也会重复 → 按"来源优先级 + z"去重。 */
export function dedupePeaks(peaks, opts = {}) {
  const o = { ...CELL_DEFAULTS, ...opts }
  const rank = { scene: 3, change: 2, cell: 1, lead: 0 }
  const sorted = peaks
    .slice()
    .sort((a, b) => (rank[b.kind] ?? 0) - (rank[a.kind] ?? 0) || (b.z || 0) - (a.z || 0))
  const kept = []
  for (const p of sorted) {
    if (kept.some((k) => Math.abs(k.t - p.t) < o.dedupeSec)) continue
    kept.push(p)
  }
  if (kept.length > o.maxEvents) kept.length = o.maxEvents
  return kept.sort((a, b) => a.t - b.t)
}

/**
 * 两路"局部"判定。series 必须带 cells（每格的平均差）。
 * 返回的每个候选都带 cell（格下标）和 region（0~1 矩形）。
 */export function pickCellPeaks(series, opts = {}) {
  const o = { ...DEFAULTS, ...CELL_DEFAULTS, ...opts }
  const gw = Math.max(1, Math.round(opts.gridW || DEFAULTS.gridW))
  const gh = Math.max(1, Math.round(opts.gridH || DEFAULTS.gridH))
  if (!Array.isArray(series) || series.length < 3) return []
  if (!Array.isArray(series[0] && series[0].cells)) return []
  const nCells = gw * gh

  /* 每格自己的基线：中位 + 鲁棒 sigma */
  const cellStats = []
  for (let k = 0; k < nCells; k++) {
    const v = series.map((s) => (Array.isArray(s.cells) ? Number(s.cells[k]) || 0 : 0))
    const { med, sigma } = robustSigma(v)
    cellStats.push({ k, med, sigma })
  }

  const maxVals = series.map((s) => Number(s.maxCell) || 0)
  const medMax = median(maxVals)
  const leadFloor = Math.max(o.leadFloorAbs, medMax * o.leadFloorRel)
  const leadVals = series.map((s) => {
    if (!Array.isArray(s.cells)) return 1
    const top = s.cells.slice().sort((a, b) => b - a)
    return (top[0] || 0) / Math.max(0.05, top[1] || 0.05)
  })
  const leadStats = robustSigma(leadVals)

  const out = []
  for (let i = 0; i < series.length; i++) {
    const s = series[i]
    if (!s || s.t < o.dropHeadSec) continue
    if (!Array.isArray(s.cells)) continue

    /* 路一：某一格比自己平时跳得多（静态片、HUD/字幕区都靠它） */
    let bestK = -1
    let bestZ = -Infinity
    let bestV = 0
    for (const cs of cellStats) {
      const v = Number(s.cells[cs.k]) || 0
      const z = (v - cs.med) / cs.sigma
      if (z > bestZ + 1e-9 || (Math.abs(z - bestZ) < 1e-9 && v > bestV)) {
        bestK = cs.k
        bestZ = z
        bestV = v
      }
    }
    if (bestZ >= o.cellZ && bestV >= o.cellFloor) {
      const prev = i > 0 && Array.isArray(series[i - 1].cells) ? Number(series[i - 1].cells[bestK]) || 0 : -1
      const next = i < series.length - 1 && Array.isArray(series[i + 1].cells) ? Number(series[i + 1].cells[bestK]) || 0 : -1
      if (bestV >= prev && bestV >= next) {
        out.push({
          t: s.t,
          kind: 'cell',
          score: +bestV.toFixed(2),
          z: +bestZ.toFixed(1),
          cell: bestK,
          region: regionOf(s.cells, gw, gh, bestV, bestK),
        })
      }
    }

    /* 路二：某一块比同一时刻的其它块突出（整屏都在动时才用得上） */
    const lead = leadVals[i]
    const lz = (lead - leadStats.med) / leadStats.sigma
    if (lead >= o.leadMin && lz >= o.leadZ && (Number(s.maxCell) || 0) >= leadFloor) {
      const prevL = i > 0 ? leadVals[i - 1] : -1
      const nextL = i < series.length - 1 ? leadVals[i + 1] : -1
      if (lead >= prevL && lead >= nextL) {
        const hot = hottestCell(s.cells)
        out.push({
          t: s.t,
          kind: 'lead',
          score: +(Number(s.maxCell) || 0).toFixed(2),
          z: +lz.toFixed(1),
          cell: hot,
          region: regionOf(s.cells, gw, gh, s.cells[hot], hot),
        })
      }
    }
  }

  return dedupePeaks(out, o)
}

/* ---------------- 细扫（0.4 第一条：video grep 的地基） ----------------
 *
 * 整片扫描是 1fps / 320×180 / 6×4 格。一个字段从「待付款」变「已完成」，
 * 在 320p 里只剩几个像素，被格子平均掉；1fps 也可能整段跨过去。
 *
 * 细扫不扫全片，只扫「指定的一段」：提高分辨率（默认 640×360）、提高帧率（默认 3fps）、
 * 切细格（默认 16×12），只回答"这一窗里哪一块变了"。读字仍然交给 crop。
 * 换镜头另算：整帧均值跳变 → kind=scene、不附区域（框一块会误导）。
 */

export const FINE_DEFAULTS = {
  fineFps: 3,
  fineW: 640,
  fineGridW: 16,
  fineGridH: 12,
  fineCellZ: 8, // 比整片扫描严一点：细格多、帧多，宁少报
  fineCellFloor: 0.35,
  fineMaxEvents: 24,
  fineSceneZ: 10,
  maxFineFrames: 480, // 120 秒 × 3fps 再留点余量
}

export function pickFinePeaks(series, opts = {}) {
  const o = { ...DEFAULTS, ...CELL_DEFAULTS, ...FINE_DEFAULTS, ...opts }
  const gw = Math.max(1, Math.round(opts.gridW || FINE_DEFAULTS.fineGridW))
  const gh = Math.max(1, Math.round(opts.gridH || FINE_DEFAULTS.fineGridH))
  if (!Array.isArray(series) || series.length < 3) return []

  const cellZ = opts.cellZ != null ? Number(opts.cellZ) : FINE_DEFAULTS.fineCellZ
  const cellFloor = opts.cellFloor != null ? Number(opts.cellFloor) : FINE_DEFAULTS.fineCellFloor
  const maxEvents = opts.maxEvents != null ? Number(opts.maxEvents) : FINE_DEFAULTS.fineMaxEvents
  const dedupeSec = opts.dedupeSec != null ? Number(opts.dedupeSec) : 1.0

  const cells = pickCellPeaks(series, {
    ...o,
    gridW: gw,
    gridH: gh,
    cellZ,
    cellFloor,
    maxEvents,
    dedupeSec,
  })

  /* 换镜头：整帧均值跳变，而且"均值要接近最大格"——真正的切镜头是大部分格一起变；
     一个 toast 只占几格，maxCell 很大、mean 很小，不能算 scene（会把区域弄丢）。 */
  const mean = series.map((s) => Number(s.mean) || 0)
  const maxc = series.map((s) => Number(s.maxCell) || 0)
  const zm = zScores(mean)
  const sceneZ = opts.sceneZ != null ? Number(opts.sceneZ) : FINE_DEFAULTS.fineSceneZ
  const scenes = []
  for (let i = 0; i < series.length; i++) {
    const s = series[i]
    if (!s || s.t < o.dropHeadSec) continue
    if (zm.z[i] < sceneZ || mean[i] < o.peakFloor) continue
    if (mean[i] < Math.max(o.peakFloor, maxc[i] * 0.45)) continue
    const prev = i > 0 ? mean[i - 1] : -1
    const next = i < series.length - 1 ? mean[i + 1] : -1
    if (mean[i] >= prev && mean[i] >= next) {
      scenes.push({ t: s.t, kind: 'scene', score: +mean[i].toFixed(2), z: +zm.z[i].toFixed(1) })
    }
  }

  return dedupePeaks([...cells, ...scenes], { ...o, maxEvents })
}

/** 细扫的帧数预算：窗口×fps 超了就别抽，明说该降到多少。 */
export function fineFrameBudget(from, to, fps, cap = FINE_DEFAULTS.maxFineFrames) {
  const span = Math.max(0, Number(to) - Number(from))
  const frames = Math.max(2, Math.floor(span * fps))
  const maxFps = span > 0 ? Math.max(0.5, Math.floor(((cap - 1) / span) * 10) / 10) : 0.5
  return { span, frames, over: frames > cap, cap, maxFps }
}
