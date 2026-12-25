/* 回看 · 索引 JSON v1 纯函数测试
 * 跑法：node test/index-json.test.mjs
 */
import assert from 'node:assert/strict'
import { buildIndexJson, INDEX_SCHEMA, INDEX_VERSION } from '../lib/indexJson.mjs'

const meta = {
  short: 'f5237f13',
  full: 'f5237f1351fc23bb8524a155a9681a8ffeb594254c8b4981409b24ac6c953ad2',
  source: 'C:\\sample\\验收样片.mp4',
  size: 1818477,
  mtimeMs: 1794566335544,
  duration: 60.02,
  width: 1920,
  height: 1080,
  fps: 30,
  sampledFps: 1,
  frames: 61,
  quick: true,
  analysis: { type: 'static', median: 0.8, probedSec: 20, sampled: true, cuts: 2 },
  events: [
    { id: 'E1', t: 8.0, from: 7.8, to: 8.3, kind: 'cell', z: 178.3, refined: false, region: { x: 0.583, y: 0.125, w: 0.333, h: 0.5 } },
    { id: 'E2', t: 35.6, from: 35.0, to: 36.2, kind: 'scene', z: 124.7, refined: true, region: null },
  ],
}

const subs = {
  source: 'sidecar',
  sidecar: '验收样片.srt',
  track: null,
  encoding: 'utf-8',
  tracks: null,
  cues: [
    { start: 5, end: 7, text: '导出失败 权限不足 E-4031' },
    { start: 20, end: 22, text: '待付款 李娜' },
    { start: 56, end: 58, text: '结算完成' },
  ],
}

const j = buildIndexJson(meta, { subtitles: subs, generatedAt: '2026-11-15T12:00:00.000Z', generator: 'dsh-rewinded/0.6.0' })
assert.equal(j.schema, INDEX_SCHEMA)
assert.equal(j.version, INDEX_VERSION)
assert.equal(j.source.handle, 'f5237f13')
assert.equal(j.source.fingerprintScope, 'size+head1MB+tail1MB')
assert.equal(j.video.fps, 30)
assert.equal(j.index.quick, true)
assert.equal(j.events[0].start, 7.8)
assert.equal(j.events[0].end, 8.3)
assert.deepEqual(j.events[0].region, { x: 0.583, y: 0.125, w: 0.333, h: 0.5 })
assert.equal(j.events[1].region, null)
assert.equal(j.shots.status, 'not_generated')
assert.equal(j.subtitles.status, 'ready')
assert.equal(j.subtitles.file, '验收样片.srt')
assert.equal(j.subtitles.cues.length, 3)
for (const k of ['eventKinds', 'count', 'scanMs', 'refinedCount', 'notes', 'digest', 'cache', 'score', 'where']) {
  assert.equal(Object.prototype.hasOwnProperty.call(j, k), false, 'v1 不应有 ' + k)
}

const withShots = buildIndexJson(meta, { subtitles: null, chapters: { fps: 10, cuts: [0, 3.2, 12.5] } })
assert.equal(withShots.shots.status, 'ready')
assert.deepEqual(withShots.shots.cuts, [0, 3.2, 12.5])
assert.equal(withShots.subtitles.status, 'not_checked')

const noSub = buildIndexJson(meta, { subtitles: { source: 'none', cues: [], reason: 'NO_SUBTITLE' } })
assert.equal(noSub.subtitles.status, 'none')
assert.equal(noSub.subtitles.cues.length, 0)
assert.equal(noSub.analysis.type, 'static')

console.log('索引 JSON v1：全部通过')
