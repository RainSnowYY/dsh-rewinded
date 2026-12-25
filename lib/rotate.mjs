/**
 * 回看 · 旋转检测
 *
 * 为什么要单独查：手机上拍的视频常常"画面是竖的、数据是横的"，
 * 靠一层旋转矩阵在播放时才转过来。浏览器会自动帮你转，
 * 于是 crop 的坐标就和"你在图里看到的位置"对不上了（评审 R7）。
 * 首版的做法是**直接拒绝**，不赌。
 *
 * 只读 mp4 的 tkhd 矩阵，不依赖 ffmpeg。读不出来就当没旋转（并如实说"未检测"）。
 */

import fs from 'node:fs'

const R = 65536 // 16.16 定点

function readAt(fd, offset, length) {
  const buf = Buffer.allocUnsafe(length)
  const n = fs.readSync(fd, buf, 0, length, offset)
  return buf.subarray(0, n)
}

function boxHeader(buf, at) {
  if (at + 8 > buf.length) return null
  const size = buf.readUInt32BE(at)
  const type = buf.toString('latin1', at + 4, at + 8)
  if (size === 1) {
    if (at + 16 > buf.length) return null
    return { size: Number(buf.readBigUInt64BE(at + 8)), type, header: 16 }
  }
  if (size === 0) return { size: buf.length - at, type, header: 8 }
  return { size, type, header: 8 }
}

function* children(buf, start, end) {
  let at = start
  while (at + 8 <= end) {
    const h = boxHeader(buf, at)
    if (!h || h.size < h.header) return
    const boxEnd = Math.min(end, at + h.size)
    yield { type: h.type, start: at, body: at + h.header, end: boxEnd }
    at = boxEnd
  }
}

function rotationFromMatrix(buf, at) {
  if (at + 36 > buf.length) return null
  const a = buf.readInt32BE(at) / R
  const b = buf.readInt32BE(at + 4) / R
  const c = buf.readInt32BE(at + 12) / R
  const d = buf.readInt32BE(at + 16) / R
  const near = (x, y) => Math.abs(x - y) < 0.01

  if (near(a, 1) && near(b, 0) && near(c, 0) && near(d, 1)) return 0
  if (near(a, -1) && near(b, 0) && near(c, 0) && near(d, -1)) return 180
  if (near(a, 0) && near(b, 1) && near(c, -1) && near(d, 0)) return 90
  if (near(a, 0) && near(b, -1) && near(c, 1) && near(d, 0)) return 270
  return null
}

function parseTkhd(buf, box) {
  let p = box.body
  const version = buf.readUInt8(p)
  p += 4 // version + flags
  p += version === 1 ? 32 : 20 // creation/modification/track_id/reserved/duration
  p += 8 // reserved[2]
  p += 2 + 2 + 2 + 2 // layer, alternate_group, volume, reserved
  return rotationFromMatrix(buf, p)
}

/**
 * @returns {{status:'none'|'rotated'|'unknown', degrees:number}}
 */
export function detectRotation(file) {
  const ext = String(file).toLowerCase().split('.').pop()
  if (ext !== 'mp4' && ext !== 'm4v' && ext !== 'mov') return { status: 'unknown', degrees: 0 }

  const st = fs.statSync(file)
  const fd = fs.openSync(file, 'r')
  try {
    // 顶层只扫到第一个 moov；扫 64MB 还没找到就不查了
    let at = 0
    const limit = Math.min(st.size, 64 * 1024 * 1024)
    while (at + 8 <= limit) {
      const head = readAt(fd, at, 16)
      const h = boxHeader(head, 0)
      if (!h) break
      if (h.type === 'moov') {
        const moov = readAt(fd, at, Math.min(h.size, 32 * 1024 * 1024))
        for (const trak of children(moov, h.header, moov.length)) {
          if (trak.type !== 'trak') continue
          for (const tk of children(moov, trak.body, trak.end)) {
            if (tk.type !== 'tkhd') continue
            const deg = parseTkhd(moov, tk)
            if (deg === null) continue
            return deg === 0 ? { status: 'none', degrees: 0 } : { status: 'rotated', degrees: deg }
          }
        }
        return { status: 'none', degrees: 0 }
      }
      at += h.size
    }
    return { status: 'unknown', degrees: 0 }
  } catch {
    return { status: 'unknown', degrees: 0 }
  } finally {
    fs.closeSync(fd)
  }
}

export const SUPPORTED_EXT = new Set(['mp4', 'm4v', 'webm', 'mov', 'ogv'])
export const REJECT_EXT = new Map([
  ['mkv', '这台机器自带的播放器解不开 .mkv'],
  ['avi', '这台机器自带的播放器解不开 .avi'],
  ['wmv', '这台机器自带的播放器解不开 .wmv'],
  ['flv', '这台机器自带的播放器解不开 .flv'],
  ['ts', '这台机器自带的播放器解不开 .ts'],
])
