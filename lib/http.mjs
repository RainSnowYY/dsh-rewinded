/**
 * 回看 · 本地 Range 服务
 *
 * 为什么一定要它：浏览器不允许 file:// 页面加载本地视频（坑 4）。
 * 所以起一个只监听 127.0.0.1 的小服务，把**一个文件**喂给播放器。
 * 只读、只认这一个路径、不列目录、不写盘。
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'

const MIME = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.ogv': 'video/ogg',
  '.mov': 'video/quicktime',
}

export function serveVideo(file) {
  const st = fs.statSync(file)
  const type = MIME[path.extname(file).toLowerCase()] || 'video/mp4'
  /* 页面在 about:blank 里，视频是跨源的；不带这个头，canvas 就画不了（会变脏） */
  const base = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-expose-headers': 'content-range, content-length, accept-ranges' }
  /* C1（Z1 安全批）：一次性 token 闸门。
   * 旧版数据直接挂根路径，服务活着期间本机任意网页都能跨源把整条视频读走。
   * 现在数据只挂在 /<token> 上：token 是 crypto 随机 24 字节，open 时生成、
   * close（服务关掉）即失效；跨源请求没有 token 一律 403。CORS 头仍放开（canvas
   * 需要），闸门在 token 上不在 Origin 上——token 不可猜，Origin 可伪造。 */
  const token = crypto.randomBytes(24).toString('base64url')

  const srv = http.createServer((req, res) => {
    // 只认 /<token>，别的路径（含无凭据的根）一律 403 —— 不做静态服务器
    if (req.url.split('?')[0] !== '/' + token) {
      res.writeHead(403, { ...base, 'content-length': 0 }).end()
      return
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204, base).end()
      return
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, base).end()
      return
    }

    const range = req.headers.range
    if (range) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(String(range))
      if (!m) {
        res.writeHead(416, { ...base, 'content-range': `bytes */${st.size}` }).end()
        return
      }
      let start = m[1] === '' ? null : Number(m[1])
      let end = m[2] === '' ? null : Number(m[2])
      if (start === null && end === null) {
        res.writeHead(416, base).end()
        return
      }
      if (start === null) {
        // bytes=-N：最后 N 字节
        start = Math.max(0, st.size - end)
        end = st.size - 1
      } else if (end === null || end >= st.size) {
        end = st.size - 1
      }
      if (start > end || start >= st.size) {
        res.writeHead(416, { ...base, 'content-range': `bytes */${st.size}` }).end()
        return
      }
      const headers = {
        ...base,
        'content-type': type,
        'accept-ranges': 'bytes',
        'content-range': `bytes ${start}-${end}/${st.size}`,
        'content-length': end - start + 1,
        'cache-control': 'no-store',
      }
      if (req.method === 'HEAD') return res.writeHead(206, headers).end()
      const stream = fs.createReadStream(file, { start, end })
      // 等流成功打开再发 206；文件已移动时可以干净地返回 404。
      stream.once('open', () => {
        if (!res.destroyed) {
          res.writeHead(206, headers)
          stream.pipe(res)
        }
      })
      stream.once('error', () => {
        // 文件在服务期间被移动/删除时，不让 ReadStream 的未处理 error 杀掉 DSH。
        if (!res.headersSent) res.writeHead(404, base).end('video source unavailable')
        else res.destroy()
      })
      return
    }

    const headers = {
      ...base,
      'content-type': type,
      'accept-ranges': 'bytes',
      'content-length': st.size,
      'cache-control': 'no-store',
    }
    if (req.method === 'HEAD') return res.writeHead(200, headers).end()
    const stream = fs.createReadStream(file)
    stream.once('open', () => {
      if (!res.destroyed) {
        res.writeHead(200, headers)
        stream.pipe(res)
      }
    })
    stream.once('error', () => {
      if (!res.headersSent) res.writeHead(404, base).end('video source unavailable')
      else res.destroy()
    })
  })

  return new Promise((resolve, reject) => {
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      resolve({
        url: `http://127.0.0.1:${port}/${token}`,
        port,
        file: path.resolve(file),
        close: () =>
          new Promise((ok) => {
            srv.close(() => ok())
            // 有 keep-alive 连接时 close 会等，给个兜底
            setTimeout(() => ok(), 500).unref?.()
          }),
      })
    })
  })
}
