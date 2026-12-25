import os from 'node:os'
/* 快速探针：headless / CORS / 编解码 三者到底哪个让 Edge 打不开 mp4 */
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const { chromium } = await import(
  pathToFileURL(path.join(os.homedir(), '.dsh/profiles/desktop/node_modules/playwright/index.mjs')).href
)

import { findBench } from './_bench.mjs'

const MP4 = findBench()

function serve(cors) {
  const st = fs.statSync(MP4)
  const srv = http.createServer((req, res) => {
    const h = { 'content-type': 'video/mp4', 'accept-ranges': 'bytes' }
    if (cors) h['access-control-allow-origin'] = '*'
    const range = req.headers.range
    if (range) {
      const [a, b] = range.replace('bytes=', '').split('-')
      const start = +a
      const end = b ? Math.min(+b, st.size - 1) : st.size - 1
      res.writeHead(206, { ...h, 'content-range': `bytes ${start}-${end}/${st.size}`, 'content-length': end - start + 1 })
      fs.createReadStream(MP4, { start, end }).pipe(res)
    } else {
      res.writeHead(200, { ...h, 'content-length': st.size })
      fs.createReadStream(MP4).pipe(res)
    }
  })
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, url: `http://127.0.0.1:${srv.address().port}/` })))
}

async function attempt({ headless, cors, crossOrigin }) {
  const { srv, url } = await serve(cors)
  let b
  try {
    b = await chromium.launch({ channel: 'msedge', headless })
  } catch (e) {
    srv.close()
    return 'LAUNCH_FAIL ' + e.message.split('\n')[0]
  }
  const p = await b.newPage()
  await p.setContent('<!doctype html><body></body>')
  const r = await p.evaluate(
    async ([u, co]) => {
      const v = document.createElement('video')
      if (co) v.crossOrigin = 'anonymous'
      v.muted = true
      v.src = u
      const ok = await new Promise((res) => {
        const t = setTimeout(() => res('TIMEOUT'), 12000)
        v.onloadedmetadata = () => {
          clearTimeout(t)
          res('OK ' + v.videoWidth + 'x' + v.videoHeight + ' ' + v.duration.toFixed(2))
        }
        v.onerror = () => {
          clearTimeout(t)
          res('ERR code=' + (v.error && v.error.code) + ' ' + (v.error && v.error.message))
        }
      })
      return ok
    },
    [url, crossOrigin],
  )
  await b.close()
  srv.close()
  return r
}

for (const headless of [true, false]) {
  for (const cors of [false, true]) {
    for (const crossOrigin of [false, true]) {
      const r = await attempt({ headless, cors, crossOrigin })
      console.log(`headless=${headless} cors=${cors} crossOrigin=${crossOrigin} → ${r}`)
    }
  }
}
