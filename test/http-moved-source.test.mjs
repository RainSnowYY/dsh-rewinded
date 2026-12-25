/* 回看 · 本地视频 Range 服务在文件移动/删除后应平稳报错，而不是崩溃
 * node test/http-moved-source.test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { serveVideo } from '../lib/http.mjs'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rewind-http-move-'))
const source = path.join(root, 'source.mp4')
const moved = path.join(root, 'moved.mp4')
fs.writeFileSync(source, Buffer.alloc(1024 * 1024, 7))
let server
try {
  server = await serveVideo(source)
  const first = await fetch(server.url, { headers: { Range: 'bytes=0-31' } })
  assert.equal(first.status, 206)
  assert.equal((await first.arrayBuffer()).byteLength, 32)

  fs.renameSync(source, moved)
  const second = await fetch(server.url, { headers: { Range: 'bytes=900000-900031' } })
  assert.equal(second.status, 404)
  assert.equal(await second.text(), 'video source unavailable')
  console.log('✔ valid Range request works')
  console.log('✔ moved source returns 404 without an unhandled stream error')
  console.log('2 passed / 0 failed')
} finally {
  if (server) await server.close()
  fs.rmSync(root, { recursive: true, force: true })
}
