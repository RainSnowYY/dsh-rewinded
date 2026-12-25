/**
 * 回看 · 耳朵（ASR）
 *
 * 让模型能"听"视频里的声音。链路：
 *   ffmpeg 抽音轨（16k 单声道 WAV，走 stdout，见 lib/ffmpeg.mjs 的 extractAudio）
 *     → 一个 Python 小脚本用 faster-whisper 转成带时间戳的文字
 *
 * 为什么是 Python 子进程而不是内置：faster-whisper 是 Python 生态里最顺手的本地
 * whisper 实现（M0 已实测跑通）；Node 侧只负责抽音轨、喂进去、收 JSON。换 whisper.cpp
 * 那套（纯进程、不用 Python）是后话，接法是一样的。
 *
 * 探测 Python 的顺序：REWIND_PYTHON 环境变量 → PATH 里的 python/python3 →
 * WorkBuddy 自带的 Python（~/.workbuddy/binaries/python/versions/<版本号>/，本机装
 * faster-whisper 的那一个）。每一个都要 `import faster_whisper` 成功才算数，找不到
 * 就返回 null，调用方报 WHISPER_MISSING。
 *
 * 转写脚本不打包成独立文件（怕被包管理器改了路径找不到），而是内嵌在下面这段字符串里、
 * 第一次用到时写进数据目录（~/.dsh/dsh-rewind/，一定可写）。
 */

import { spawn } from 'node:child_process'
import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'
import { HOME } from './store.mjs'

const SCRIPT_NAME = 'asr_transcribe.py'
const SCRIPT_VERSION = '2'

/* 内嵌的 Python 转写脚本。注意：这段里不能出现反引号 / ${，也不能出现会被 JS
   模板字符串吃掉的 `\`（比如 \n）。要改 Python 时用 Write 工具单独维护一份在
   test/asr_transcribe.py 里测，测过再同步回来。 */
const PY = `# 回看 · 音频转写（供 rewind_listen 调用）
# 从 stdin 读 16k 单声道 WAV，转成带时间戳的文字，stdout 输出 JSON。
# 用法：python asr_transcribe.py [--lang zh] [--model base]
# 依赖：pip install faster-whisper
# 模型：走 HF_ENDPOINT（国内可设 https://hf-mirror.com），首次下载后缓存。
# 坑：faster-whisper 1.2.1 与 av 19 不兼容，这里用标准库 wave 读 PCM，绕过 decode_audio。

import sys
import json
import time
import io
import wave

import numpy as np
from faster_whisper import WhisperModel

# Windows 中文系统的 Python 默认按 GBK 写 stdout，Node 侧按 UTF-8 读会整段变乱码。
# 这里强制 UTF-8；spawn 时也设了 PYTHONIOENCODING/PYTHONUTF8，两层保险。
try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass


def main():
    lang = "zh"
    model_name = "base"
    argv = sys.argv[1:]
    for i, a in enumerate(argv):
        if a == "--lang" and i + 1 < len(argv):
            lang = argv[i + 1]
        elif a == "--model" and i + 1 < len(argv):
            model_name = argv[i + 1]

    data = sys.stdin.buffer.read()
    if not data:
        print(json.dumps({"error": "EMPTY_INPUT"}), flush=True)
        return 1

    try:
        with wave.open(io.BytesIO(data), "rb") as w:
            rate = w.getframerate()
            ch = w.getnchannels()
            pcm = np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16)
    except Exception as e:
        print(json.dumps({"error": "BAD_FORMAT", "detail": str(e)[:200]}), flush=True)
        return 1

    if ch != 1 or rate != 16000:
        print(json.dumps({"error": "BAD_FORMAT", "detail": {"rate": rate, "channels": ch}}), flush=True)
        return 1

    audio = pcm.astype(np.float32) / 32768.0

    t0 = time.time()
    model = WhisperModel(model_name, device="cpu", compute_type="int8")
    load_ms = (time.time() - t0) * 1000

    t0 = time.time()
    segments, info = model.transcribe(audio, language=lang, vad_filter=True)
    events = []
    for s in segments:
        text = s.text.strip()
        if text:
            events.append({"start": round(s.start, 2), "end": round(s.end, 2), "text": text})
    transcribe_ms = (time.time() - t0) * 1000

    out = {
        "events": events,
        "model": model_name,
        "lang": info.language,
        "lang_prob": round(info.language_probability, 2),
        "load_ms": round(load_ms),
        "transcribe_ms": round(transcribe_ms),
        "dur": round(len(audio) / 16000.0, 2),
    }
    print(json.dumps(out, ensure_ascii=False), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
`

let pythonPath

export function scriptFile() {
  return path.join(HOME, SCRIPT_NAME)
}

/** 把内嵌脚本写进数据目录。版本号变了就重写。 */
export function ensureScript() {
  const f = scriptFile()
  try {
    fs.mkdirSync(HOME, { recursive: true })
  } catch {}
  const marker = f + '.ver'
  try {
    if (fs.existsSync(f) && fs.existsSync(marker) && fs.readFileSync(marker, 'utf8') === SCRIPT_VERSION) return f
  } catch {}
  fs.writeFileSync(f, PY, 'utf8')
  fs.writeFileSync(marker, SCRIPT_VERSION, 'utf8')
  return f
}

/** 试一个 python 命令能不能 import faster_whisper。能就返回命令本身，不能返回 null。 */
function tryPython(cmd) {
  return new Promise((resolve) => {
    let p
    try {
      p = spawn(cmd, ['-c', 'import faster_whisper'], { windowsHide: true })
    } catch {
      return resolve(null)
    }
    let done = false
    const finish = (v) => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve(v)
    }
    const timer = setTimeout(() => {
      try {
        p.kill('SIGKILL')
      } catch {}
      finish(null)
    }, 10000)
    p.on('error', () => finish(null))
    p.on('close', (code) => finish(code === 0 ? cmd : null))
  })
}

/** 找本机装了 faster-whisper 的 Python。结果缓存；没有就 null。 */
export async function findPython() {
  if (pythonPath !== undefined) return pythonPath
  const cands = []
  if (process.env.REWIND_PYTHON) cands.push(process.env.REWIND_PYTHON)
  cands.push('python', 'python3')
  /* WorkBuddy 自带的 Python：本机没有系统 Python，faster-whisper 就装在这里。
     用 glob 扫版本目录，避免写死小版本号。 */
  try {
    const base = path.join(os.homedir(), '.workbuddy', 'binaries', 'python', 'versions')
    const exe = process.platform === 'win32' ? 'python.exe' : 'python'
    for (const name of fs.readdirSync(base).sort().reverse()) {
      const p = path.join(base, name, exe)
      if (fs.existsSync(p)) cands.push(p)
    }
  } catch {}
  for (const c of cands) {
    const ok = await tryPython(c)
    if (ok) {
      pythonPath = ok
      return ok
    }
  }
  pythonPath = null
  return null
}

export function resetPython() {
  pythonPath = undefined
}

/**
 * 转写一段 16k 单声道 WAV（Buffer）。
 * 返回 { events:[{start,end,text}], model, lang, load_ms, transcribe_ms, dur }。
 * 失败抛带 code 的 Error：WHISPER_MISSING / WHISPER_SPAWN_FAILED / WHISPER_TIMEOUT /
 * WHISPER_FAILED / NO_AUDIO / AUDIO_UNSUPPORTED / WHISPER_BAD_OUTPUT。
 */
export async function transcribe(wavBuf, { lang = 'zh', model = 'base', timeout = 600000 } = {}) {
  const py = await findPython()
  if (!py) throw Object.assign(new Error('WHISPER_MISSING'), { code: 'WHISPER_MISSING' })
  const script = ensureScript()

  return new Promise((resolve, reject) => {
    let p
    try {
      p = spawn(py, [script, '--lang', String(lang || 'zh'), '--model', String(model || 'base')], {
        windowsHide: true,
        env: {
          ...process.env,
          HF_ENDPOINT: process.env.HF_ENDPOINT || 'https://huggingface.co',
          /* C2（Z1 安全批）：默认官方 https://huggingface.co，不再默认第三方镜像——
           * 镜像站无完整性校验，模型文件被换掉无从察觉。
           * 首次转写会下载模型（base ≈ 74MB）到本地缓存；网络受限的用户自己设
           * HF_ENDPOINT 指到镜像（如 https://hf-mirror.com），风险自担。 */
          /* 中文 Windows 上 Python 默认用 GBK 写管道，Node 按 UTF-8 读会整段乱码。 */
          PYTHONIOENCODING: 'utf-8',
          PYTHONUTF8: '1',
        },
      })
    } catch (e) {
      return reject(new Error('WHISPER_SPAWN_FAILED: ' + String((e && e.message) || e)))
    }

    const out = []
    const errBuf = []
    let settled = false
    function finish(fn, v) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      fn(v)
    }
    const timer = setTimeout(() => {
      try {
        p.kill('SIGKILL')
      } catch {}
      finish(reject, Object.assign(new Error('WHISPER_TIMEOUT'), { code: 'WHISPER_TIMEOUT' }))
    }, timeout)

    /* B2：stdout 无上限累积——转录 JSON 正常几十 KB～几 MB，64MB 上限只兜失控场景（与 lib 里 run() 同档）。 */
    const outMax = 64 * 1024 * 1024
    let outBytes = 0
    p.stdout.on('data', (d) => {
      outBytes += d.length
      if (outBytes > outMax) {
        try {
          p.kill('SIGKILL')
        } catch {}
        return finish(reject, Object.assign(new Error('WHISPER_OUTPUT_TOO_LARGE: stdout > 64MB'), { code: 'WHISPER_OUTPUT_TOO_LARGE' }))
      }
      out.push(d)
    })
    p.stderr.on('data', (d) => {
      if (errBuf.length < 64 * 1024) errBuf.push(d)
    })
    p.on('error', (e) => finish(reject, new Error('WHISPER_FAILED: ' + String((e && e.message) || e))))
    p.on('close', (code) => {
      const text = Buffer.concat(out).toString('utf8').trim()
      const errText = Buffer.concat(errBuf).toString('utf8')
      if (code !== 0) {
        const tail = (errText.split('\n').filter(Boolean).slice(-1)[0] || 'exit ' + code).slice(0, 300)
        return finish(reject, new Error('WHISPER_FAILED: ' + tail))
      }
      let r
      try {
        r = JSON.parse(text)
      } catch {
        return finish(reject, Object.assign(new Error('WHISPER_BAD_OUTPUT: ' + text.slice(0, 200)), { code: 'WHISPER_BAD_OUTPUT' }))
      }
      if (r.error) {
        const map = { EMPTY_INPUT: 'NO_AUDIO', BAD_FORMAT: 'AUDIO_UNSUPPORTED' }
        const code = map[r.error] || 'ASR_FAILED'
        return finish(reject, Object.assign(new Error(code), { code }))
      }
      finish(resolve, r)
    })

    p.stdin.on('error', () => {})
    p.stdin.end(wavBuf)
  })
}

export const __internal = { findPython, resetPython, scriptFile, ensureScript }
