/* 回看 · C1 token 闸门测试（Z1 安全批）
 * node --test test/http-token.test.mjs
 * 修前红：无 token 的根路径返回 200 且能读全片（本机任意网页可跨源读视频）；
 * 修后绿：不带 token 一律 403，带 token 的正常播放路径（全量 / Range / HEAD）不回归。 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { serveVideo } from '../lib/http.mjs'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rewind-http-token-'))
const vid = path.join(root, 'clip.mp4')
fs.writeFileSync(vid, Buffer.alloc(1024 * 1024, 7))

const srv = await serveVideo(vid)
try {
  const u = new URL(srv.url)
  const base = 'http://127.0.0.1:' + srv.port

  // token 在路径里、不在查询串里（查询串形态会被日志/Referer 捎出去）
  assert.ok(u.pathname.length > 20, 'URL 路径里带 token（24 字节随机）')
  assert.equal(u.search, '', 'token 不放查询串')

  // 无 token 根路径 → 403（修前这里 200：任意网页可跨源读整条视频）
  {
    const r = await fetch(base + '/')
    assert.equal(r.status, 403, '无 token 根路径 403')
    assert.equal((await r.arrayBuffer()).byteLength, 0, '403 不带数据')
  }
  // 错 token → 403
  {
    const r = await fetch(base + '/' + 'x'.repeat(32))
    assert.equal(r.status, 403, '错 token 403')
  }
  // 带 token：全量 200，字节数与内容对
  {
    const r = await fetch(srv.url)
    assert.equal(r.status, 200)
    assert.equal(r.headers.get('content-type'), 'video/mp4')
    const buf = Buffer.from(await r.arrayBuffer())
    assert.equal(buf.length, 1024 * 1024, '全量字节数对')
    assert.equal(buf[0], 7)
  }
  // 带 token Range：206 + content-range 对
  {
    const r = await fetch(srv.url, { headers: { range: 'bytes=100-199' } })
    assert.equal(r.status, 206)
    assert.equal(r.headers.get('content-range'), 'bytes 100-199/1048576')
    assert.equal(Buffer.from(await r.arrayBuffer()).length, 100)
  }
  // HEAD：带 token 200，无 token 403
  {
    const r = await fetch(srv.url, { method: 'HEAD' })
    assert.equal(r.status, 200, 'HEAD 带 token 200')
    const r2 = await fetch(base + '/', { method: 'HEAD' })
    assert.equal(r2.status, 403, 'HEAD 无 token 403')
  }
  // 带 token 的 POST 仍是 405；不带 token 的 POST 是 403（先撞闸门）
  {
    const r = await fetch(srv.url, { method: 'POST' })
    assert.equal(r.status, 405, 'POST 带 token 405')
    const r2 = await fetch(base + '/', { method: 'POST' })
    assert.equal(r2.status, 403, 'POST 无 token 403')
  }
  // token 不可猜：两次 serveVideo 的 token 不同
  {
    const srv2 = await serveVideo(vid)
    try {
      assert.notEqual(new URL(srv.url).pathname, new URL(srv2.url).pathname, '两次服务的 token 不同')
    } finally {
      await srv2.close()
    }
  }

  console.log('C1 token 闸门：全过')
} finally {
  await srv.close()
}
