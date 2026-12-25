/**
 * A5 安全低危批（六条里的五条改码＋E2 只记录）的回归测试。
 *
 * 跑法：node --test test/security-batch.test.mjs
 *
 * 覆盖（2026-11-19 安全批新增；不含 R1/R2 的测试——那两件有自己的测试文件）：
 *   B1  escapeFontPath 转义单引号（ffmpeg filtergraph 的结束引号+转义写法），冒号/反斜杠行为不变；
 *   A1  句柄目录被换成符号链接（Windows 用 junction 验证，等价于 lstat 视角）→ 一律 INVALID_HANDLE，不写穿；
 *   E1  超大 sidecar 字幕（>16MB）→ 抛 SUBTITLE_TOO_BIG，不整份读进内存；小字幕照常解析。
 *
 * 不在本文件的：B2（OCR/ASR stdout 上限——本机无 tesseract / faster-whisper，造不出大 stdout 进程，
 * 静态核对与 storyboard.mjs run() 同款模式，见 A5-说明）；B3（探测超时降 3000→1500，快机器无红绿差）。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'rewind-security-'))
process.env.REWIND_HOME = path.join(TMP, 'home') // 必须在 import 之前

const SB = await import(new URL('../lib/storyboard.mjs', import.meta.url).href)
const Store = await import(new URL('../lib/store.mjs', import.meta.url).href)
const Sub = await import(new URL('../lib/subtitles.mjs', import.meta.url).href)

test.after(() => {
  try {
    fs.rmSync(TMP, { recursive: true, force: true })
  } catch {}
})

/* ---------- B1 escapeFontPath ---------- */

test('B1：escapeFontPath 转义单引号（filtergraph 结束引号写法），冒号与反斜杠行为不变', () => {
  // 修前红：旧实现只转 \ 和 :，含引号路径会从 fontfile='...' 里破出去
  const out = SB.escapeFontPath("C:\\it's my\\fonts\\f.ttf")
  assert.equal(out, "C\\:/it'\\''s my/fonts/f.ttf", `转义结果不对：${out}`)
  // 冒号与反斜杠的老行为不变（已有调用方依赖）
  assert.equal(SB.escapeFontPath('C:\\Windows\\Fonts\\arial.ttf'), 'C\\:/Windows/Fonts/arial.ttf')
  // 合成 drawtext 参数后逐字断言（结束引号+转义引号是 ffmpeg filtergraph 的标准写法）
  const wrapped = `fontfile='${SB.escapeFontPath("C:\\it's my\\fonts\\f.ttf")}'`
  assert.equal(wrapped, "fontfile='C\\:/it'\\''s my/fonts/f.ttf'", `drawtext 参数串不对：${wrapped}`)
})

/* ---------- A1 symlink / junction ---------- */

test('A1：句柄目录若被换成符号链接（junction），写入一律 INVALID_HANDLE，不写穿到链接目标', () => {
  // Store.HOME 在 import 时定死（REWIND_HOME）。攻击前提：HOME 可写的人先把 <short> 换成指向外部的链接；
  // Windows 建 junction 不需要特权，且 Node 的 lstat 把 junction 报成 symlink——与攻击形态一致。
  const home = Store.HOME
  fs.mkdirSync(home, { recursive: true })
  const victim = path.join(TMP, 'victim-dir')
  fs.mkdirSync(victim, { recursive: true })
  const link = path.join(home, 'abcd1234')
  try {
    fs.unlinkSync(link)
  } catch {}
  fs.symlinkSync(victim, link, 'junction')
  assert.ok(fs.lstatSync(link).isSymbolicLink(), '测试前置：junction 应被 lstat 视为符号链接')
  assert.throws(() => Store.writeMeta('abcd1234', { full: 'x' }), (e) => e.code === 'INVALID_HANDLE' || /INVALID_HANDLE/.test(e.message))
  assert.throws(() => Store.cacheDir('abcd1234'), (e) => /INVALID_HANDLE/.test(e.message))
  // 链接目标没被写穿
  assert.equal(fs.readdirSync(victim).length, 0, '链接目标目录不该多出 meta.json')
  // 正常目录不受影响
  Store.writeMeta('ffffffff', { full: 'abc', version: 1 })
  assert.ok(fs.existsSync(path.join(home, 'ffffffff', 'meta.json')), '正常句柄目录要能照常写')
})

/* ---------- E1 超大 sidecar 字幕 ---------- */

test('E1：>16MB 的 sidecar 字幕抛 SUBTITLE_TOO_BIG，不整份读进内存；小字幕照常解析', () => {
  const big = path.join(TMP, 'big.srt')
  const fd = fs.openSync(big, 'w')
  const chunk = '1\n00:00:00,000 --> 00:00:00,500\nA\n\n'.repeat(4600) // ~110KB/块
  for (let i = 0; i < 160; i++) fs.writeSync(fd, chunk) // ~17.6MB
  fs.closeSync(fd)
  assert.ok(fs.statSync(big).size > 16 * 1024 * 1024, '测试前置：字幕要真的大于 16MB')
  assert.throws(() => Sub.readSubtitleFileInfo(big), (e) => e.code === 'SUBTITLE_TOO_BIG' || /SUBTITLE_TOO_BIG/.test(e.message))
  // 小字幕照常（修后不许把正常路径弄坏）
  const small = path.join(TMP, 'small.srt')
  fs.writeFileSync(small, '1\n00:00:01,000 --> 00:00:02,000\n你好 世界\n\n')
  const info = Sub.readSubtitleFileInfo(small)
  assert.ok(/你好/.test(info.text), '小字幕解析不该受影响')
})
