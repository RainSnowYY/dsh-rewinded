/**
 * lib/decode-ffmpeg.mjs 的测试（R2）。
 *
 * 跑法：node --test test/decode-ffmpeg.test.mjs
 *
 * 前 9 项是上一轮 03B-测试草案.mjs 原样保留（只换了 import 路径——本文件就住在 test\ 里）；
 * 后 6 项是 R2 新增：pickDecoder 的选择矩阵 + index.js 接线钉住。
 *   默认（不设 REWIND_DECODER）→ browser（= 0.7.0 行为）；
 *   REWIND_DECODER=ffmpeg 且 ffmpeg、ffprobe 都在 → ffmpeg；
 *   开关打开但缺任一工具 → 回退 browser，不抛错。
 *
 * 真跑 ffmpeg：用 lavfi 合成一条「静止 → 运动红块 → 静止」的三镜头片（和 storyboard 测试同款）。
 * 造视频走 stdout 管道、Node 落盘——本机 ffmpeg 直写文件会被拦（lib/ffmpeg.mjs 头注释那条）。
 * 没有 ffmpeg 时真片子的项全部 skip，不算失败。
 *
 * WATCH 全链路的双模式验证不在这里：node --test 的每个测试文件是独立进程，
 * 跑两遍 test/storyboard.test.mjs（一遍默认、一遍 REWIND_DECODER=ffmpeg），
 * 那三个「工具 rewind_watch」测试就会分别走两个后端，见 03B-R2-测试输出.txt。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'rewind-decode-ff-'))
process.env.REWIND_HOME = path.join(TMP, 'home') // 必须在 import 之前

const Df = await import(new URL('../lib/decode-ffmpeg.mjs', import.meta.url).href)
const Ff = await import(new URL('../lib/ffmpeg.mjs', import.meta.url).href)

test.after(() => {
  try {
    fs.rmSync(TMP, { recursive: true, force: true })
  } catch {}
})

const hasFf = !!(Ff.findFfmpeg() && Ff.findFfprobe())
const maybe = hasFf ? test : test.skip

/* 合成三镜头片：0–4s 静止深色 / 4–10s 浅底红块横移＋7~8s 黑框闪现 / 10–12s 静止绿 */
function makeVideo() {
  const fc = [
    'color=c=0x203040:size=640x360:rate=10:duration=4[a]',
    'color=c=0xcfe8f5:size=640x360:rate=10:duration=6[bg]',
    'color=c=red:size=60x60:rate=10:duration=6[blk]',
    "[bg][blk]overlay=x='t*80':y=150,drawbox=x=480:y=20:w=130:h=40:color=black:t=fill:enable='between(t,3,4)'[b]",
    'color=c=0x206040:size=640x360:rate=10:duration=2[c]',
    '[a][b][c]concat=n=3:v=1[v]',
  ].join(';')
  const r = spawnSync(
    Ff.findFfmpeg(),
    ['-y', '-loglevel', 'error', '-filter_complex', fc, '-map', '[v]', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4', '-'],
    { encoding: 'buffer', maxBuffer: 256 * 1024 * 1024 },
  )
  assert.equal(r.status, 0, r.stderr.toString())
  const file = path.join(TMP, 'story.mp4')
  fs.writeFileSync(file, r.stdout)
  return file
}

function makeAudioOnly() {
  const r = spawnSync(Ff.findFfmpeg(), ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-f', 'mp3', '-'], { encoding: 'buffer', maxBuffer: 16 * 1024 * 1024 })
  if (r.status !== 0) return null
  const file = path.join(TMP, 'a.mp3')
  fs.writeFileSync(file, r.stdout)
  return file
}

const VIDEO = hasFf ? makeVideo() : ''
const AUDIO = hasFf ? makeAudioOnly() : ''

/* ---------- FfmpegDecoder（上一轮 9 项，原样保留） ---------- */

test('缺 ffmpeg：五个解码方法都报 FFMPEG_MISSING，不会假装能解', async () => {
  const d = new Df.FfmpegDecoder({ ffmpegFinder: () => null })
  await assert.rejects(() => d.open('x', VIDEO), (e) => e.code === 'FFMPEG_MISSING')
  await assert.rejects(() => d.scan('x', {}), (e) => e.code === 'FFMPEG_MISSING')
  await assert.rejects(() => d.frame('x', { at: 1 }), (e) => e.code === 'FFMPEG_MISSING')
  await assert.rejects(() => d.crop('x', { at: 1, region: { x: 0, y: 0, w: 0.5, h: 0.5 } }), (e) => e.code === 'FFMPEG_MISSING')
  await assert.rejects(() => d.mosaic('x', { cols: 2, rows: 2, items: [{ t: 1 }] }), (e) => e.code === 'FFMPEG_MISSING')
})

maybe('open：返回 {duration,width,height} 与真实文件一致；句柄进了 map；纯音频报 NO_VIDEO', async () => {
  const d = new Df.FfmpegDecoder()
  const meta = await d.open('k', VIDEO)
  assert.equal(meta.duration, 12)
  assert.equal(meta.width, 640)
  assert.equal(meta.height, 360)
  assert.ok(d.handles.get('k'))

  await assert.rejects(() => d.open('k2', path.join(TMP, 'nope.mp4')), (e) => e.code === 'SOURCE_MOVED')

  if (AUDIO) {
    await assert.rejects(() => d.open('a', AUDIO), (e) => e.code === 'NO_VIDEO')
  }
  await d.close()
})

maybe('scan：frames = series+1，t 按 from+i/fps 走，mean/maxCell 是 0..255，cells 可选', async () => {
  const d = new Df.FfmpegDecoder()
  await d.open('k', VIDEO)
  const r = await d.scan('k', { fps: 5, w: 320, h: 180, gw: 6, gh: 4 })
  assert.equal(r.frames, r.series.length + 1)
  assert.equal(r.duration, 12)
  assert.equal(r.width, 640)
  assert.equal(r.height, 360)
  assert.ok(r.ms >= 0 && r.series.length >= 55, `采样太少：${r.series.length}`)
  assert.ok(!('cells' in r.series[0]))
  for (const x of r.series) {
    assert.ok(Number.isFinite(x.t) && x.t >= 0 && x.t <= 12.3, `t 越界：${x.t}`)
    assert.ok(x.mean >= 0 && x.mean <= 255 && x.maxCell >= 0 && x.maxCell <= 255)
    assert.ok(!('fp' in x), 'scan 不带 storyboard 的指纹字段——那是 detectCells 的事')
  }
  assert.ok(Math.abs(r.series[0].t - 0.2) < 1e-6, `首条 t 应为 from+1/fps：${r.series[0].t}`)

  const w = await d.scan('k', { fps: 5, w: 320, h: 180, gw: 6, gh: 4, from: 5, to: 7, cells: true })
  assert.equal(w.frames, 10)
  assert.equal(w.series.length, 9)
  assert.equal(w.series[0].t, 5.2)
  assert.equal(w.series[0].cells.length, 24, 'cells 是 6×4 格')
  await d.close()
})

maybe('scan：三镜头片的切点在 4s / 10s 前后一拍之内（分格差与浏览器同一套算法）', async () => {
  const d = new Df.FfmpegDecoder()
  await d.open('k', VIDEO)
  const r = await d.scan('k', { fps: 5, w: 320, h: 180, gw: 6, gh: 4 })
  const cuts = r.series.filter((x) => x.mean > 30).map((x) => x.t)
  assert.equal(cuts.length, 2, `切点该只有两个：${JSON.stringify(r.series.filter((x) => x.mean > 30))}`)
  assert.ok(Math.abs(cuts[0] - 4) <= 0.3, `第一个切点：${cuts[0]}`)
  assert.ok(Math.abs(cuts[1] - 10) <= 0.3, `第二个切点：${cuts[1]}`)
  await d.close()
})

maybe('scan / frame / crop / mosaic：没 open 过的 key 一律 HANDLE_NOT_LOADED（withVideo 靠它重试）', async () => {
  const d = new Df.FfmpegDecoder()
  await assert.rejects(() => d.scan('ghost', {}), (e) => e.code === 'HANDLE_NOT_LOADED' && e.message === 'HANDLE_NOT_LOADED')
  await assert.rejects(() => d.frame('ghost', { at: 1 }), (e) => e.code === 'HANDLE_NOT_LOADED')
  await assert.rejects(() => d.crop('ghost', { at: 1, region: { x: 0, y: 0, w: 1, h: 1 } }), (e) => e.code === 'HANDLE_NOT_LOADED')
  await assert.rejects(() => d.mosaic('ghost', { cols: 1, rows: 1, items: [{ t: 1 }] }), (e) => e.code === 'HANDLE_NOT_LOADED')
  await d.close()
})

maybe('frame：dataUrl 是 PNG，scale 尺寸对；at 越界 clamp 到片内不抛', async () => {
  const d = new Df.FfmpegDecoder()
  await d.open('k', VIDEO)
  const r = await d.frame('k', { at: 7.5, scale: 1 })
  assert.equal(r.width, 640)
  assert.equal(r.height, 360)
  const buf = Buffer.from(r.dataUrl.split(',')[1], 'base64')
  assert.equal(buf.subarray(1, 4).toString(), 'PNG')
  const r2 = await d.frame('k', { at: 2, scale: 2 })
  assert.equal(r2.width, 1280)
  assert.equal(r2.height, 720)
  const r3 = await d.frame('k', { at: 999 }) // 越界：clamp 到 12-0.001
  assert.ok(r3.width === 640 && r3.height === 360)
  await d.close()
})

maybe('crop：source 是像素矩形，normalized 是 0~1 比例，两者自洽（R2 起不再多跑一次 Ff.probe）', async () => {
  const d = new Df.FfmpegDecoder()
  await d.open('k', VIDEO)
  const r = await d.crop('k', { at: 7.5, region: { x: 0.7, y: 0.04, w: 0.28, h: 0.14 }, scale: 2 })
  assert.ok(r.source.x >= 0 && r.source.x + r.source.w <= 640)
  assert.ok(r.source.y >= 0 && r.source.y + r.source.h <= 360)
  for (const v of ['x', 'y', 'w', 'h']) assert.ok(r.normalized[v] >= 0 && r.normalized[v] <= 1.0001)
  assert.ok(Math.abs(r.normalized.x * 640 - r.source.x) <= 1, 'normalized × 原宽 要能对回 source')
  assert.ok(Math.abs(r.normalized.w * 640 - r.source.w) <= 1)
  await d.close()
})

maybe('mosaic：整图尺寸 = cols×cellW / rows×cellH，cells 记下每格位置；空 items 给底色图', async () => {
  const d = new Df.FfmpegDecoder()
  await d.open('k', VIDEO)
  const r = await d.mosaic('k', { cols: 2, rows: 2, cellW: 160, cellH: 90, labelH: 20, items: [{ t: 2 }, { t: 6 }, { t: 8, label: '#C' }, { t: 11 }, { t: 99 }] })
  assert.equal(r.width, 320)
  assert.equal(r.height, 180)
  assert.equal(r.cells.length, 4, 'items 超出格子数要截掉')
  assert.deepEqual(r.cells[2], { i: 2, t: 8, x: 0, y: 90, w: 160, h: 90 })
  const buf = Buffer.from(r.dataUrl.split(',')[1], 'base64')
  assert.equal(buf.subarray(1, 4).toString(), 'PNG')
  const e = await d.mosaic('k', { cols: 2, rows: 2, cellW: 160, cellH: 90, items: [] })
  assert.equal(e.width, 320)
  assert.equal(e.height, 180)
  assert.equal(e.cells.length, 0)
  await d.close()
})

maybe('drop / close：句柄没了、epoch 按浏览器语义在 close 时 +1', async () => {
  const d = new Df.FfmpegDecoder()
  const e0 = d.epoch
  await d.open('k', VIDEO)
  assert.equal(d.epoch, e0)
  assert.equal(await d.drop('k'), true)
  await assert.rejects(() => d.frame('k', { at: 1 }), (e) => e.code === 'HANDLE_NOT_LOADED')
  await d.open('k', VIDEO)
  await d.close()
  assert.equal(d.epoch, e0 + 1, 'close 要 +1，外面靠它重载')
  await d.close()
  assert.equal(d.epoch, e0 + 2)
})

/* ---------- pickDecoder（R2 新增：选择矩阵 + 接线钉住） ---------- */

test('pickDecoder：默认（不设 REWIND_DECODER）→ browser，行为 = 0.7.0；browser 值和未知值也一样', () => {
  assert.equal(Df.pickDecoder({ env: {} }), 'browser')
  assert.equal(Df.pickDecoder({ env: { REWIND_DECODER: '' } }), 'browser')
  assert.equal(Df.pickDecoder({ env: { REWIND_DECODER: 'browser' } }), 'browser')
  assert.equal(Df.pickDecoder({ env: { REWIND_DECODER: 'nope' } }), 'browser', '不认识的值一律当默认，不许猜')
  assert.equal(Df.pickDecoder({ env: {}, ffmpeg: '有', ffprobe: '也有' }), 'browser', '没开开关时，工具在不在都不切')
})

test('pickDecoder：开关打开 + ffmpeg、ffprobe 都在 → ffmpeg（大小写、首尾空白都认）', () => {
  const both = { ffmpeg: 'C:/x/ffmpeg.exe', ffprobe: 'C:/x/ffprobe.exe' }
  assert.equal(Df.pickDecoder({ env: { REWIND_DECODER: 'ffmpeg' }, ...both }), 'ffmpeg')
  assert.equal(Df.pickDecoder({ env: { REWIND_DECODER: 'FFMPEG' }, ...both }), 'ffmpeg')
  assert.equal(Df.pickDecoder({ env: { REWIND_DECODER: ' ffmpeg ' }, ...both }), 'ffmpeg')
})

test('pickDecoder：开关打开但缺 ffprobe 或缺 ffmpeg → 回退 browser，不抛错', () => {
  const env = { REWIND_DECODER: 'ffmpeg' }
  assert.equal(Df.pickDecoder({ env, ffmpeg: 'C:/x/ffmpeg.exe', ffprobe: null }), 'browser', '只有 ffmpeg 没有 ffprobe 的机器不许从能跑变报错')
  assert.equal(Df.pickDecoder({ env, ffmpeg: null, ffprobe: 'C:/x/ffprobe.exe' }), 'browser')
  assert.equal(Df.pickDecoder({ env, ffmpeg: null, ffprobe: null }), 'browser')
  assert.equal(Df.pickDecoder({ env, ffmpeg: '', ffprobe: 'C:/x/ffprobe.exe' }), 'browser', '空串按缺工具处理')
})

maybe('pickDecoder：注入真实探测结果 + 开关 → ffmpeg（本机 ffmpeg、ffprobe 都在）', () => {
  assert.equal(Df.pickDecoder({ env: { REWIND_DECODER: 'ffmpeg' } }), 'ffmpeg')
})

test('pickDecoder：不传参数 = 用真实 env / 真实工具；结果必须和本进程环境自洽', () => {
  const want = String(process.env.REWIND_DECODER || '').trim().toLowerCase() === 'ffmpeg' && Ff.findFfmpeg() && Ff.findFfprobe() ? 'ffmpeg' : 'browser'
  assert.equal(Df.pickDecoder(), want, '双模式跑测试时这条两边都得对上')
})

test('index.js 接线（R2）：decoder 构造走 pickDecoder；上一版「一有 ffmpeg 就切」不许回来', async () => {
  const src = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  assert.match(src, /import \{ FfmpegDecoder, pickDecoder \} from '\.\/lib\/decode-ffmpeg\.mjs'/)
  assert.match(src, /pickDecoder\(\{ env: process\.env, ffmpeg, ffprobe \}\) === 'ffmpeg' \? new FfmpegDecoder\(\) : new Decoder\(\)/)
  assert.doesNotMatch(src, /const decoder = ffmpeg \? new FfmpegDecoder\(\)/, '上一版 03B 的默认切换不许回来')
})

maybe('rewind_open 全链路（本进程模式）：索引实际踩的后端 = pickDecoder 给本进程选的那个', async () => {
  /* 先把 FfmpegDecoder.prototype.scan 包一层再 import index.js：
     REWIND_DECODER=ffmpeg 时索引管线（indexJob → decoder.scan）会踩到它，默认（浏览器）时不会——
     「开关真的切了」由此拿到运行时证据，不是只看源码正则。zoom/watch 的抽帧走 Ff 直连，不经解码器，测不到这个。 */
  let ffmpegUsed = false
  const origScan = Df.FfmpegDecoder.prototype.scan
  Df.FfmpegDecoder.prototype.scan = async function (...a) {
    ffmpegUsed = true
    return origScan.apply(this, a)
  }
  const { OPEN, dispose } = await import(new URL('../index.js', import.meta.url).href)
  try {
    const first = await OPEN.execute({ source: VIDEO, quick: true })
    assert.equal(first.ok, true, first.text)
    let state = first.state
    for (let i = 0; i < 120 && state !== 'ready'; i++) {
      await new Promise((r) => setTimeout(r, 500))
      const poll = await OPEN.execute({ handle: first.handle })
      assert.equal(poll.ok, true, poll.text)
      state = poll.state
    }
    assert.equal(state, 'ready', `索引没在超时内 ready：${first.text}`)
    const expectFf = String(process.env.REWIND_DECODER || '').trim().toLowerCase() === 'ffmpeg' && Ff.findFfmpeg() && Ff.findFfprobe()
    assert.equal(ffmpegUsed, !!expectFf, `索引应该${expectFf ? '踩 FfmpegDecoder.scan' : '走浏览器 Decoder.scan'}，实际${ffmpegUsed ? '踩到了 ffmpeg' : '没踩 ffmpeg'}`)
  } finally {
    /* 浏览器模式下 decoder 开了看不见的 Edge 和 Range 服务：不收摊，node --test 的子进程退不出去 */
    await dispose()
  }
})
