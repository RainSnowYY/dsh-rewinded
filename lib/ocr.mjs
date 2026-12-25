/**
 * 回看 · OCR 可选后端
 *
 * 目标：把「画面上的字」也变成可搜索文本——硬字幕、录屏 UI、弹窗错误码。
 * 但 OCR 不默认依赖：本机装了 tesseract 才用，没装就明确说清楚并回退到 crop。
 *
 * 为什么用外部 tesseract：
 *   - 不往插件里塞模型 / 二进制，开源用户不用为不用 OCR 的功能付安装成本；
 *   - tesseract 在 Windows / macOS / Linux 都有现成包，语言包也能自己加；
 *   - 这里只做「PNG 进、文本出」，不落临时文件（本机 ffmpeg 写 Temp 有老坑）。
 *
 * 环境变量：
 *   REWIND_TESSERACT  指定 tesseract 可执行文件（不设就走 PATH）
 *   REWIND_OCR_LANG   默认语言（默认 chi_sim+eng，按已安装语言包自动降级）
 */

import { spawn, spawnSync } from 'node:child_process'

export const OCR_DEFAULT_LANG = process.env.REWIND_OCR_LANG || 'chi_sim+eng'

let ocrCache

/** 找 tesseract：REWIND_TESSERACT → PATH。返回 {path, version} 或 null。 */
export function findOcr() {
  if (ocrCache !== undefined) return ocrCache
  const candidates = []
  if (process.env.REWIND_TESSERACT) candidates.push(process.env.REWIND_TESSERACT)
  candidates.push('tesseract')
  for (const c of candidates) {
    try {
      const r = spawnSync(c, ['--version'], { encoding: 'utf8', timeout: 5000, windowsHide: true })
      if (r.status === 0) {
        const line = String(r.stdout || r.stderr || '').split('\n').find((x) => x.trim()) || ''
        ocrCache = { path: c, version: line.trim() }
        return ocrCache
      }
    } catch {
      /* 试下一个 */
    }
  }
  ocrCache = null
  return ocrCache
}

/** 本机 tesseract 装了哪些语言包；读不到返回 []（不据此拒绝，只用来选默认语言）。 */
export function listOcrLangs(path = findOcr()?.path) {
  if (!path) return []
  try {
    const r = spawnSync(path, ['--list-langs'], { encoding: 'utf8', timeout: 5000, windowsHide: true })
    if (r.status !== 0) return []
    return String(r.stdout || '')
      .split(/\r?\n/)
      .map((x) => x.trim())
      .filter((x) => /^[a-z0-9_]+$/i.test(x))
  } catch {
    return []
  }
}

/** 选语言：用户显式给了缺的语言就报错；默认语言缺包时自动降级到已装的。 */
export function chooseOcrLang(available, requested = OCR_DEFAULT_LANG, { explicit = false } = {}) {
  const req = String(requested || '').trim() || OCR_DEFAULT_LANG
  const parts = req.split('+').map((x) => x.trim()).filter(Boolean)
  const avail = Array.isArray(available) ? available : []
  if (!avail.length) return req
  if (parts.every((p) => avail.includes(p))) return req
  if (explicit) {
    throw Object.assign(
      new Error(`tesseract 没装这些语言包：${parts.filter((p) => !avail.includes(p)).join(', ')}`),
      { code: 'OCR_LANG_MISSING', available: avail, requested: req },
    )
  }
  for (const p of ['chi_sim', 'eng']) {
    if (avail.includes(p)) return p
  }
  return avail[0]
}

/** tesseract 的输出清洗：去换页符、空行、行首尾空白。 */
export function parseOcrText(stdout) {
  return String(stdout || '')
    .replace(/\f/g, '')
    .split(/\r?\n/)
    .map((x) => x.trim())
    .filter(Boolean)
    .join('\n')
}

/** PNG Buffer → 文本。不落临时文件，走 stdin/stdout。 */
export async function ocrPng(buffer, { lang = OCR_DEFAULT_LANG, explicitLang = false, timeout = 30000, psm = 6 } = {}) {
  const ocr = findOcr()
  if (!ocr) throw Object.assign(new Error('OCR_MISSING'), { code: 'OCR_MISSING' })
  if (!Buffer.isBuffer(buffer) || !buffer.length) {
    throw Object.assign(new Error('OCR_EMPTY_IMAGE'), { code: 'OCR_EMPTY_IMAGE' })
  }
  const available = listOcrLangs(ocr.path)
  const chosen = chooseOcrLang(available, lang, { explicit: explicitLang })
  const t0 = Date.now()
  try {
    const text = await new Promise((resolve, reject) => {
      const child = spawn(ocr.path, ['stdin', 'stdout', '-l', chosen, '--psm', String(psm)], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
      let out = ''
      let err = ''
      let done = false
      /* B2：stdout 无上限累加——超大/病态图会喂爆内存。16MB 文本上限（与字幕 E1 同档），超了杀进程报错。 */
      const outMax = 16 * 1024 * 1024
      const finish = (fn, v) => {
        if (done) return
        done = true
        clearTimeout(timer)
        fn(v)
      }
      const timer = setTimeout(() => {
        try {
          child.kill()
        } catch {}
        finish(reject, Object.assign(new Error('OCR_TIMEOUT'), { code: 'OCR_TIMEOUT' }))
      }, Math.max(1000, Math.min(120000, timeout)))
      child.stdout.on('data', (d) => {
        out += String(d)
        if (out.length > outMax) {
          try {
            child.kill()
          } catch {}
          return finish(reject, Object.assign(new Error('OCR_OUTPUT_TOO_LARGE: stdout > 16MB'), { code: 'OCR_OUTPUT_TOO_LARGE' }))
        }
      })
      child.stderr.on('data', (d) => (err += String(d)))
      child.on('error', (x) => finish(reject, Object.assign(new Error('OCR_FAILED: ' + String(x.message || x)), { code: 'OCR_FAILED' })))
      child.on('close', (code) => {
        if (code === 0) finish(resolve, out)
        else {
          const tail = String(err || out).split('\n').find((x) => x.trim()) || `exit ${code}`
          finish(reject, Object.assign(new Error('OCR_FAILED: ' + tail), { code: 'OCR_FAILED' }))
        }
      })
      child.stdin.on('error', () => {})
      child.stdin.end(buffer)
    })
    return {
      text: parseOcrText(text),
      lang: chosen,
      version: ocr.version,
      available,
      ms: Date.now() - t0,
    }
  } catch (x) {
    if (x.code) throw x
    throw Object.assign(new Error('OCR_FAILED: ' + String(x.message || x)), { code: 'OCR_FAILED' })
  }
}
