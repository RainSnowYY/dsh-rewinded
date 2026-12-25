/* 回看 · Z2 字幕搜索增强测试（上下文台词窗 / 无字幕可转写提示 / 多轨 / sidecar）
 * node --test test/subtitle-search-z2.test.mjs
 * 夹具：test/z2-subbed1.webm（内嵌 1 条 webvtt 轨）、test/z2-subbed2.webm（内嵌 2 条轨），
 *       台词见 v3test/clips/subs1.srt（部署失败/权限不足导出失败/重试成功/部署结束/优化流程）。
 *       sidecar 案用 test/noaudio.mp4 ＋现场写同名 .srt。 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rewind-z2-sub-'))
process.env.REWIND_HOME = path.join(root, '.dsh', 'dsh-rewind')

const mod = await import(pathToFileURL(path.resolve('index.js')).href + '?z2-sub=' + Date.now())
const tools = []
mod.apply({ tools: { register: (tool) => tools.push(tool) } })
const OPEN = tools.find((tool) => tool.name === 'rewind_open')
const PROBE = tools.find((tool) => tool.name === 'rewind_probe')
assert.ok(OPEN && PROBE, 'open/probe 已注册')

const pollReady = async (handle, ms = 120000) => {
  const t0 = Date.now()
  for (;;) {
    await new Promise((res) => setTimeout(res, 400))
    const s = await OPEN.execute({ handle })
    if (s.state === 'ready') return
    if (s.state === 'failed' || s.ok === false) throw new Error('open failed: ' + (s.text || ''))
    if (Date.now() - t0 > ms) throw new Error('索引超时没 ready')
  }
}

async function openHandle(file, { quick = true } = {}) {
  const first = await OPEN.execute({ source: path.resolve(file), quick })
  assert.equal(first.ok, true, `open ${path.basename(file)} 成功`)
  await pollReady(first.handle)
  return first.handle
}

/* ① 命中带上下文台词窗 */
{
  const h = await openHandle('test/z2-subbed1.webm')
  const r = await PROBE.execute({ handle: h, mode: 'subtitle', q: '导出失败' })
  assert.equal(r.ok, true, 'probe 成功')
  assert.ok(r.hits && r.hits.length >= 1, '命中 ≥1')
  const hit = r.hits.find((x) => String(x.text).includes('权限不足导致导出失败'))
  assert.ok(hit, '命中台词在列表里')
  assert.ok(hit.prev && String(hit.prev.text).includes('部署失败了'), '上一句台词窗有内容')
  assert.ok(hit.next && String(hit.next.text).includes('重试一次就成功了'), '下一句台词窗有内容')
  assert.match(r.text, /↳ 上一句/, '人话输出带上一句')
  assert.match(r.text, /↳ 下一句/, '人话输出带下一句')
}
/* ② 0 命中：如实说没找到（这条片有字幕，不触发转写提示） */
{
  const h = await openHandle('test/z2-subbed1.webm')
  const r = await PROBE.execute({ handle: h, mode: 'subtitle', q: '不存在的词组' })
  assert.equal(r.ok, true)
  assert.equal(r.hits.length, 0, '0 命中')
  assert.match(r.text, /换个说法/, '0 命中给换法建议')
  assert.doesNotMatch(r.text, /rewind_listen/, '有字幕的片不提转写')
}
/* ③ 无字幕 → 可转写提示（接现有 ASR 管线，如实报不静默） */
{
  const h = await openHandle('test/noaudio.mp4')
  const r = await PROBE.execute({ handle: h, mode: 'subtitle', q: '随便什么词' })
  assert.equal(r.ok, true)
  assert.ok(!r.hits || r.hits.length === 0, '无字幕分支没有命中列表')
  assert.match(r.text, /rewind_listen/, '无字幕 → 提可转写（rewind_listen）')
  assert.match(r.text, /WHISPER_MISSING/, '写明没装会报什么，不静默')
}
/* ④ 多轨：列轨可选、track 换轨命中、越界报 BAD_TRACK */
{
  const h = await openHandle('test/z2-subbed2.webm')
  const list = await PROBE.execute({ handle: h, mode: 'subtitle' })
  assert.equal(list.ok, true)
  assert.match(list.text, /可选的字幕轨/, '多轨列出可选轨')
  const t1 = await PROBE.execute({ handle: h, mode: 'subtitle', q: 'Second line', track: 1 })
  assert.equal(t1.ok, true, 'track:1 读取成功')
  assert.ok(t1.hits && t1.hits.length >= 1, '第二条轨里命中')
  const bad = await PROBE.execute({ handle: h, mode: 'subtitle', track: 9 })
  assert.equal(bad.ok, false, '轨越界报错')
  assert.equal(bad.error, 'BAD_TRACK', '错误码 BAD_TRACK')
}
/* ⑤ sidecar：视频旁同名 .srt 直接可查（含台词窗） */
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rewind-z2-sidecar-'))
  fs.copyFileSync(path.resolve('test/noaudio.mp4'), path.join(dir, 'sidecar-demo.mp4'))
  fs.writeFileSync(
    path.join(dir, 'sidecar-demo.srt'),
    '1\n00:00:00,500 --> 00:00:01,500\n这句在讲备份策略\n\n2\n00:00:02,000 --> 00:00:03,000\n这句在讲发布窗口\n',
    'utf8',
  )
  const h = await openHandle(path.join(dir, 'sidecar-demo.mp4'))
  const r = await PROBE.execute({ handle: h, mode: 'subtitle', q: '发布窗口' })
  assert.equal(r.ok, true)
  assert.ok(r.hits.length === 1, 'sidecar 命中')
  assert.ok(r.hits[0].prev && String(r.hits[0].prev.text).includes('备份策略'), 'sidecar 上一句台词窗')
}

console.log('Z2 字幕搜索增强：全过')
await mod.dispose()
