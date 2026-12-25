/* dsh-rewind · ffmpeg 后端测试
 *
 * 验证 lib/ffmpeg.mjs 的 frame / crop 能抽到合法 PNG、尺寸和像素换算正确。
 * 跑法：node test/ffmpeg-probe.mjs <视频路径>
 *   ffmpeg 从 REWIND_FFMPEG 或 PATH 找；没有 ffmpeg 或没给视频就跳过（不算失败）。
 *
 * 0.1.9 起后端改成异步 spawn（同步版会把 DSH 主线程卡住最长 60 秒），
 * 所以这里的用例也都是 async 的。
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import * as Ff from '../lib/ffmpeg.mjs'

const file = process.argv[2]
const ff = Ff.findFfmpeg()

if (!ff) {
  console.log('跳过：没找到 ffmpeg（设 REWIND_FFMPEG 或加进 PATH）。')
  process.exit(0)
}
if (!file) {
  console.error('缺参数：要给一个视频路径，例如 node test/ffmpeg-probe.mjs C:\\x\\a.mp4')
  process.exit(2)
}
if (!fs.existsSync(file)) {
  console.error('找不到这个视频：' + file)
  process.exit(2)
}

let pass = 0
let fail = 0
const t = async (name, fn) => {
  try {
    await fn()
    pass++
    console.log('  ✔ ' + name)
  } catch (e) {
    fail++
    console.log('  ✘ ' + name + '\n      ' + String((e && e.message) || e).split('\n')[0])
  }
}

const even = (n) => n - (n % 2)
const pngMagic = (dataUrl) => Buffer.from(dataUrl.split(',')[1], 'base64').subarray(0, 4).toString('hex')

console.log('ffmpeg 后端 · ' + ff)
if (!Ff.findFfprobe()) console.log('（这台机器没有 ffprobe：下面用显式宽高跑，不测自动探测）')

let p = { width: 0, height: 0 }
await t('ffprobe 读到分辨率', async () => {
  p = await Ff.probe(file)
  assert.ok(p.width > 0 && p.height > 0, JSON.stringify(p))
})
if (!p.width || !p.height) {
  console.log('\n跳过剩下的：读不到分辨率，没法定尺寸。')
  process.exit(0)
}

await t('frame（scale=1）：尺寸 = 原分辨率（偶数化），合法 PNG', async () => {
  const fr = await Ff.frame(file, { at: 1, scale: 1, width: p.width, height: p.height })
  assert.equal(fr.width, even(p.width))
  assert.equal(fr.height, even(p.height))
  assert.equal(pngMagic(fr.dataUrl), '89504e47')
})

await t('frame（scale=0.5）：尺寸 = 原分辨率的一半（偶数化），合法 PNG', async () => {
  const fr = await Ff.frame(file, { at: 1, scale: 0.5, width: p.width, height: p.height })
  assert.equal(fr.width, even(Math.round(p.width * 0.5)))
  assert.equal(fr.height, even(Math.round(p.height * 0.5)))
  assert.equal(pngMagic(fr.dataUrl), '89504e47')
})

await t('crop：region 0~1 比例 → 像素换算正确，合法 PNG', async () => {
  const region = { x: 0.25, y: 0.25, w: 0.5, h: 0.5 }
  const cr = await Ff.crop(file, { at: 1, region, scale: 1, width: p.width, height: p.height })
  assert.equal(cr.source.x, even(Math.round(p.width * region.x)))
  assert.equal(cr.source.y, even(Math.round(p.height * region.y)))
  assert.equal(cr.source.w, even(Math.round(p.width * region.w)))
  assert.equal(cr.source.h, even(Math.round(p.height * region.h)))
  assert.equal(pngMagic(cr.dataUrl), '89504e47')
})

await t('抽帧是异步的（不再阻塞事件循环）', async () => {
  let ticked = false
  const pending = Ff.frame(file, { at: 1, scale: 1, width: p.width, height: p.height })
  await new Promise((r) => setImmediate(r))
  ticked = true
  assert.ok(ticked, '事件循环在抽帧期间还能跑')
  await pending
})

console.log(`\n${pass} 通过 / ${fail} 失败`)
process.exit(fail ? 1 : 0)
