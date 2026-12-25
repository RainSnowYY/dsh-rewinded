/* 回看 · 转写（耳朵 M2）纯数学测试：分块 / 与镜头融合 / 预估
 * 不碰 ffmpeg、不碰 whisper、不碰浏览器，秒回。
 * 跑法：node test/transcript.test.mjs
 */
import assert from 'node:assert/strict'
import * as Tx from '../lib/transcript.mjs'

let pass = 0
let fail = 0
const t = (name, fn) => {
  try {
    fn()
    pass++
    console.log('  ✔ ' + name)
  } catch (e) {
    fail++
    console.log('  ✘ ' + name + '\n      ' + String((e && e.message) || e).split('\n')[0])
  }
}

/* ---- planChunks ---- */
t('planChunks(0) → 空', () => {
  assert.deepEqual(Tx.planChunks(0), [])
})
t('planChunks(120) → 1 块 [0,120]', () => {
  const c = Tx.planChunks(120)
  assert.equal(c.length, 1)
  assert.deepEqual(c[0], { from: 0, to: 120 })
})
t('planChunks(250) → [0,120],[120,240],[240,250]', () => {
  const c = Tx.planChunks(250)
  assert.equal(c.length, 3)
  assert.deepEqual(c[0], { from: 0, to: 120 })
  assert.deepEqual(c[1], { from: 120, to: 240 })
  assert.deepEqual(c[2], { from: 240, to: 250 })
})
t('planChunks 尊重自定义 chunkSec', () => {
  const c = Tx.planChunks(25, 10)
  assert.equal(c.length, 3)
  assert.deepEqual(c[2], { from: 20, to: 25 })
})

/* ---- fuseWithShots ---- */
t('fuseWithShots 把句对到镜头', () => {
  const segs = [
    { t: 5, text: 'a' },
    { t: 30.5, text: 'b' },
    { t: 70, text: 'c' },
  ]
  const shots = [
    { index: 1, start: 0, end: 30 },
    { index: 2, start: 30, end: 60 },
    { index: 3, start: 60, end: 90 },
  ]
  const f = Tx.fuseWithShots(segs, shots)
  assert.equal(f[0].shot, 1)
  assert.equal(f[1].shot, 2)
  assert.equal(f[2].shot, 3)
})
t('fuseWithShots 对不上 → shot=null', () => {
  const f = Tx.fuseWithShots([{ t: 999, text: 'x' }], [{ index: 1, start: 0, end: 30 }])
  assert.equal(f[0].shot, null)
})
t('fuseWithShots 空镜头表 → 全 null', () => {
  const f = Tx.fuseWithShots([{ t: 5, text: 'a' }], [])
  assert.equal(f[0].shot, null)
})

/* ---- estimate ---- */
t('estimate 按模型给预估（数量或数组都行）', () => {
  assert.equal(Tx.estimate(5, 'base'), 5 * 14)
  assert.equal(Tx.estimate([1, 2, 3], 'tiny'), 3 * 8)
  assert.equal(Tx.estimate(0), 0)
})

/* ---- fmtLine ---- */
t('fmtLine 带镜头标签', () => {
  const s = Tx.fmtLine({ t: 40.2, text: 'hello', shot: 3 }, true)
  assert.ok(s.includes('[镜头 #3]'))
  assert.ok(s.includes('hello'))
})
t('fmtLine 不带镜头标签', () => {
  const s = Tx.fmtLine({ t: 40.2, text: 'hello' }, false)
  assert.ok(!s.includes('镜头'))
})

/* ---- limitsNote ---- */
t('limitsNote 跟着模型名走（不再写死 base）', () => {
  assert.ok(Tx.limitsNote('small').includes('whisper small'))
  assert.ok(Tx.limitsNote('base').includes('whisper base'))
  assert.ok(!Tx.limitsNote('small').includes('whisper base'))
})

/* ---- matchSegments（0.3.0 按词找） ---- */
const SEGS = [
  { t: 10.2, text: '第1回戦!戦闘を開始!' },
  { t: 38.5, text: '战斗开始了' },
  { t: 60.1, text: 'Ready GO' },
  { t: 90.4, text: '' },
]

t('按词找：中文按字面包含', () => {
  const hits = Tx.matchSegments(SEGS, '开始')
  assert.equal(hits.length, 1)
  assert.equal(hits[0].t, 38.5)
})

t('按词找：英文不分大小写', () => {
  const hits = Tx.matchSegments(SEGS, 'ready go')
  assert.equal(hits.length, 1)
  assert.equal(hits[0].t, 60.1)
})

t('按词找：空格 = 同一句里都要有；换了句就不算', () => {
  assert.equal(Tx.matchSegments(SEGS, '战斗 开始').length, 1)
  assert.equal(Tx.matchSegments(SEGS, '战斗 结束').length, 0)
})

t('按词找：| = 任一说法都算', () => {
  const hits = Tx.matchSegments(SEGS, '开始|ready')
  assert.equal(hits.length, 2)
})

t('按词找：空词 / 空白句 → 不算命中', () => {
  assert.equal(Tx.matchSegments(SEGS, '').length, 0)
  assert.equal(Tx.matchSegments(SEGS, '   ').length, 0)
  assert.equal(Tx.matchSegments(SEGS, 'x').length, 0)
})

t('按词找：没有正文的句子不参与匹配（不会因为空串全命中）', () => {
  assert.equal(Tx.matchSegments([{ t: 1, text: '' }], ' ').length, 0)
})

console.log(`\n${pass} 通过 / ${fail} 失败`)
process.exit(fail ? 1 : 0)
