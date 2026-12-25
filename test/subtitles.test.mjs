/* 回看 · 字幕解析 / 查找 · 纯函数单测（0.5.0）
 *
 * 跑法：node test/subtitles.test.mjs
 *
 * 不碰 ffmpeg、不碰浏览器：只验 SRT/VTT 解析、按词匹配、时间窗、时钟格式、同名文件探测。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  parseTimestamp,
  parseSrt,
  parseVtt,
  searchCues,
  findSidecar,
  sidecarStamp,
  clock,
  decodeSubtitleBuffer,
} from '../lib/subtitles.mjs'

let pass = 0
let fail = 0
function t(name, fn) {
  try {
    fn()
    pass++
    console.log('  ✔ ' + name)
  } catch (e) {
    fail++
    console.log('  ✘ ' + name + '\n      ' + String(e.message || e).split('\n')[0])
  }
}

console.log('字幕索引 · 纯函数')

t('时间戳：SRT / VTT / 无毫秒 都能读', () => {
  assert.equal(parseTimestamp('00:00:05,000'), 5)
  assert.equal(parseTimestamp('01:02:03.500'), 3723.5)
  assert.equal(parseTimestamp('00:05.250'), 5.25)
  assert.equal(parseTimestamp('00:00:07'), 7)
  assert.ok(Number.isNaN(parseTimestamp('乱码')))
})

t('SRT：BOM / CRLF / 标签 / 多行 / 实体', () => {
  const srt = '\uFEFF1\r\n00:00:05,000 --> 00:00:07,000\r\n<i>导出失败</i> 权限不足\r\nE-4031\r\n\r\n2\r\n00:00:20,000 --> 00:00:22,000\r\n待付款 &amp; 李娜\r\n\r\n3\r\n坏块没有时间\r\n'
  const cues = parseSrt(srt)
  assert.equal(cues.length, 2)
  assert.equal(cues[0].start, 5)
  assert.equal(cues[0].text, '导出失败 权限不足 E-4031')
  assert.equal(cues[1].text, '待付款 & 李娜')
})

t('VTT：跳过 WEBVTT / NOTE / cue id，读带设置的时间行', () => {
  const vtt = 'WEBVTT\n\nNOTE 这是注释\n不是字幕\n\ncue-1\n00:00:05.000 --> 00:00:07.000 align:start position:10%\n导出失败 E-4031\n\n00:00:56.000 --> 00:00:58.000\n结算完成\n'
  const cues = parseVtt(vtt)
  assert.equal(cues.length, 2)
  assert.equal(cues[0].text, '导出失败 E-4031')
  assert.equal(cues[1].start, 56)
})

t('按词找：空格 = 都要有；| = 任一；大小写不敏感', () => {
  const cues = parseSrt(
    '1\n00:00:05,000 --> 00:00:07,000\n导出失败 权限不足 E-4031\n\n' +
      '2\n00:00:20,000 --> 00:00:22,000\n待付款 李娜\n\n' +
      '3\n00:00:56,000 --> 00:00:58,000\n结算完成\n',
  )
  assert.equal(searchCues(cues, 'E-4031').total, 1)
  assert.equal(searchCues(cues, 'e-4031').total, 1)
  assert.equal(searchCues(cues, '导出 失败').total, 1)
  assert.equal(searchCues(cues, '导出 不存在').total, 0)
  assert.equal(searchCues(cues, '导出|结算').total, 2)
})

t('时间窗：只看与窗口有重叠的字幕', () => {
  const cues = parseSrt('1\n00:00:05,000 --> 00:00:07,000\nA\n\n2\n00:00:20,000 --> 00:00:22,000\nB\n')
  assert.equal(searchCues(cues, 'B', { from: 30, to: 40 }).total, 0)
  assert.equal(searchCues(cues, 'B', { from: 21, to: 40 }).total, 1)
  assert.equal(searchCues(cues, 'A', { to: 6 }).total, 1)
})

t('limit 只截返回条数，total 仍是全量', () => {
  const cues = parseSrt(
    '1\n00:00:01,000 --> 00:00:02,000\n关键词\n\n' +
      '2\n00:00:03,000 --> 00:00:04,000\n关键词\n\n' +
      '3\n00:00:05,000 --> 00:00:06,000\n关键词\n',
  )
  const r = searchCues(cues, '关键词', { limit: 1 })
  assert.equal(r.total, 3)
  assert.equal(r.hits.length, 1)
})

t('时钟：mm:ss.s，超过一小时带小时', () => {
  assert.equal(clock(5), '0:05.0')
  assert.equal(clock(65.24), '1:05.2')
  assert.equal(clock(3723), '1:02:03.0')
})

t('编码：GBK / UTF-16LE / UTF-8 BOM 都能读', () => {
  assert.equal(decodeSubtitleBuffer(Buffer.from([0xb5, 0xbc, 0xb3, 0xf6, 0xca, 0xa7, 0xb0, 0xdc])), '导出失败')
  const utf16 = Buffer.from([0xff, 0xfe, 0xfc, 0x5b, 0xfa, 0x51, 0x31, 0x59, 0x25, 0x8d])
  assert.equal(decodeSubtitleBuffer(utf16), '导出失败')
  const utf8bom = Buffer.from([0xef, 0xbb, 0xbf, 0xe5, 0xaf, 0xbc, 0xe5, 0x87, 0xba])
  assert.equal(decodeSubtitleBuffer(utf8bom), '导出')
})

t('同名文件：srt 优先于 vtt；没有就返回 null', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rewind-subs-'))
  const video = path.join(dir, 'movie.mp4')
  fs.writeFileSync(video, 'x')
  assert.equal(findSidecar(video), null)
  fs.writeFileSync(path.join(dir, 'Movie.VTT'), 'WEBVTT\n')
  assert.equal(findSidecar(video).ext, '.vtt')
  fs.writeFileSync(path.join(dir, 'movie.srt'), '1\n')
  assert.equal(findSidecar(video).ext, '.srt')
  assert.match(sidecarStamp(findSidecar(video)), /movie\.srt/)
  fs.rmSync(dir, { recursive: true, force: true })
})

console.log(`\n字幕纯函数：${pass} 通过 / ${fail} 失败`)
process.exit(fail ? 1 : 0)
