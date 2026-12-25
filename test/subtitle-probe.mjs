/* 回看 · 字幕索引真链路（0.5.0）
 *
 * 跑法：node test/subtitle-probe.mjs
 *
 * 验四件事：
 *   1. 同名 .srt：open 后按词找，能报出秒和原文
 *   2. 内嵌 mov_text 轨：ffmpeg 取出来，同样能找
 *   3. 没有字幕：明说没有，不硬凑
 *   4. 找到一次后，open 的就绪文本会带字幕条数
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { pathToFileURL, fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN = path.resolve(HERE, '..')
const INDEX = path.join(PLUGIN, 'index.js')

const sandbox = path.join(os.tmpdir(), 'rewind-subs-' + Date.now())
fs.mkdirSync(sandbox, { recursive: true })
process.env.REWIND_HOME = path.join(sandbox, '.dsh', 'dsh-rewind')

const { findBench } = await import('./_bench.mjs')
const BENCH = findBench()
const { findFfmpeg } = await import('../lib/ffmpeg.mjs')
const { findOcr } = await import('../lib/ocr.mjs')
const FF = process.env.REWIND_FFMPEG || findFfmpeg()
if (!FF) throw new Error('这条测试要 ffmpeg：设 REWIND_FFMPEG 或把 ffmpeg 放进 PATH')

/* 内嵌字幕样片：现场用 bench + srt 封一条 mov_text 轨，不依赖仓库里的文件。
   注意：本机 ffmpeg 写 Temp 会 Permission denied（老坑），所以落在 bench 同目录，
   文件名带 pid，退出时删掉。 */
const EMBEDDED = path.join(path.dirname(BENCH), `.rewind-embed-test-${process.pid}.mp4`)
process.on('exit', () => {
  try {
    fs.rmSync(EMBEDDED, { force: true })
  } catch {}
})
const EMBED_SRT = path.join(sandbox, 'embed-src.srt')
fs.writeFileSync(
  EMBED_SRT,
  '1\n00:00:05,000 --> 00:00:07,000\n导出失败 权限不足 E-4031\n\n' +
    '2\n00:00:20,000 --> 00:00:22,000\n待付款 李娜\n\n' +
    '3\n00:00:56,000 --> 00:00:58,000\n结算完成\n',
  'utf8',
)
const mux = spawnSync(
  FF,
  ['-y', '-v', 'error', '-i', BENCH, '-i', EMBED_SRT, '-map', '0:v:0', '-map', '1:s:0', '-c:v', 'copy', '-c:s', 'mov_text', '-movflags', '+faststart', EMBEDDED],
  { encoding: 'utf8', windowsHide: true },
)
if (mux.status !== 0) throw new Error('生成内嵌字幕样片失败：' + String(mux.stderr || mux.status))

/* 带同名字幕的副本（不动原片） */
const VIDEO = path.join(sandbox, 'with-sidecar.mp4')
fs.copyFileSync(BENCH, VIDEO)
fs.writeFileSync(
  path.join(sandbox, 'with-sidecar.srt'),
  '1\n00:00:05,000 --> 00:00:07,000\n导出失败 权限不足 E-4031\n\n' +
    '2\n00:00:20,000 --> 00:00:22,000\n待付款 李娜\n\n' +
    '3\n00:00:56,000 --> 00:00:58,000\n结算完成\n',
  'utf8',
)

let pass = 0
let fail = 0
const ok = (cond, msg) => {
  console.log((cond ? '  [通过] ' : '  [失败] ') + msg)
  cond ? pass++ : fail++
}

const mod = await import(pathToFileURL(INDEX).href + '?i=' + Date.now())
const tools = []
mod.apply({ tools: { register: (t) => tools.push(t) } })
const open = tools.find((t) => t.name === 'rewind_open')
const probe = tools.find((t) => t.name === 'rewind_probe')

async function openReady(source) {
  const r0 = await open.execute({ source, quick: true })
  if (!r0.handle) throw new Error('没拿到 handle: ' + r0.text)
  for (let i = 0; i < 160; i++) {
    await new Promise((r) => setTimeout(r, 400))
    const r = await open.execute({ handle: r0.handle, quick: true })
    if (r.state === 'ready') return r.handle
    if (r.ok === false) throw new Error(r.text)
  }
  throw new Error('等待 ready 超时')
}

/* ---- 1. 同名 .srt ---- */
const h1 = await openReady(VIDEO)
const sum = await probe.execute({ handle: h1, mode: 'subtitle' })
ok(sum.ok === true, '字幕概况能跑（' + (sum.error || 'ok') + '）')
ok(sum.count === 3, '同名 srt 解析出 3 条（实际 ' + sum.count + '）')
ok(/同名 with-sidecar\.srt/.test(String(sum.text)), '概况写明来源是同名文件')
ok(!/没有可用的字幕/.test(String(sum.text)), '有字幕时不说“没有”')

const s1 = await probe.execute({ handle: h1, mode: 'subtitle', q: 'E-4031' })
ok(s1.ok === true, '按词找能跑')
ok((s1.hits || []).length === 1 && s1.hits[0].start === 5, 'E-4031 命中 5 秒（' + JSON.stringify((s1.hits || [])[0] || null) + '）')
ok(/E-4031/.test(String(s1.text)), '返回带原文')

const s2 = await probe.execute({ handle: h1, mode: 'subtitle', q: '待付款 李娜' })
ok((s2.hits || []).length === 1 && s2.hits[0].start === 20, '空格＝同一句里都要有 → 20 秒李娜命中')

const s3 = await probe.execute({ handle: h1, mode: 'subtitle', q: '导出|结算' })
ok(s3.hits && s3.hits.length === 2, '| ＝任一说法 → 2 条命中')

const s4 = await probe.execute({ handle: h1, mode: 'subtitle', q: '不存在的词' })
ok(s4.ok === true && (s4.hits || []).length === 0, '找不到时返回 0 条而不是报错')
ok(/没找到/.test(String(s4.text)), '找不到时明说没找到')

const s5 = await probe.execute({ handle: h1, mode: 'subtitle', q: '待付款', from: 30, to: 55 })
ok((s5.hits || []).length === 0, '时间窗 30–55 秒里筛掉了 20 秒的那条')

const bad = await probe.execute({ handle: h1, mode: 'subtitle', q: 'E-4031', from: 55, to: 30 })
ok(bad.ok === false && bad.error === 'BAD_RANGE', 'from ≥ to 直接报区间错误（' + bad.error + '）')

const rt = await open.execute({ handle: h1, quick: true })
ok(/字幕：3 条/.test(String(rt.text)), '再 open 时就绪文本带字幕条数')

/* ---- 1b. 换成同名 .ass：要自动重取，不能吃 srt 的旧缓存 ---- */
fs.renameSync(path.join(sandbox, 'with-sidecar.srt'), path.join(sandbox, 'with-sidecar.srt.bak'))
fs.writeFileSync(
  path.join(sandbox, 'with-sidecar.ass'),
  '[Script Info]\nScriptType: v4.00+\n\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\nStyle: Default,Arial,20,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,2,10,10,10,1\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n' +
    'Dialogue: 0,0:00:05.00,0:00:07.00,Default,,0,0,0,,导出失败 权限不足 E-4031\n' +
    'Dialogue: 0,0:00:20.00,0:00:22.00,Default,,0,0,0,,待付款 李娜\n' +
    'Dialogue: 0,0:00:56.00,0:00:58.00,Default,,0,0,0,,结算完成\n',
  'utf8',
)
const a1 = await probe.execute({ handle: h1, mode: 'subtitle', q: 'E-4031' })
ok(a1.ok === true && a1.count === 3, '换 .ass 后自动重取到 3 条（实际 ' + a1.count + '）')
ok((a1.hits || []).length === 1 && a1.hits[0].start === 5, '.ass 转换后仍能按词找到 5 秒')
ok(/同名 with-sidecar\.ass/.test(String(a1.text)), '来源变成同名 .ass（旧 srt 缓存已失效）')

/* ---- 1c. GBK 编码的同名 srt：中文不能乱码 ---- */
fs.rmSync(path.join(sandbox, 'with-sidecar.ass'), { force: true })
const gbkText = Buffer.from([0xb5, 0xbc, 0xb3, 0xf6, 0xca, 0xa7, 0xb0, 0xdc]) // "导出失败" GBK
fs.writeFileSync(
  path.join(sandbox, 'with-sidecar.srt'),
  Buffer.concat([
    Buffer.from('1\n00:00:05,000 --> 00:00:07,000\n', 'utf8'),
    gbkText,
    Buffer.from(' E-4031\n', 'utf8'),
  ]),
)
const g1 = await probe.execute({ handle: h1, mode: 'subtitle', q: '导出失败' })
ok(g1.ok === true && g1.count === 1 && (g1.hits || []).length === 1, 'GBK 同名字幕能按中文找到（count=' + g1.count + '）')
ok(/导出失败/.test(String(g1.text)) && !/�/.test(String(g1.text)), 'GBK 解码没乱码')

/* ---- 2. 内嵌字幕轨 ---- */
const h2 = await openReady(EMBEDDED)
const e1 = await probe.execute({ handle: h2, mode: 'subtitle', q: 'E-4031' })
ok(e1.ok === true && e1.source === 'embedded', '内嵌字幕轨被识别（source=' + e1.source + '）')
ok(e1.count === 3 && (e1.hits || []).length === 1 && e1.hits[0].start === 5, '内嵌轨同样能按词找到 5 秒')
ok(/内嵌字幕轨/.test(String(e1.text)), '返回写明来源是内嵌轨')

/* ---- 2a. 统一检索 text + 索引导出 index（0.6.x）---- */
const t1 = await probe.execute({ handle: h2, mode: 'text', q: 'E-4031' })
ok(t1.ok === true && t1.total === 1 && t1.subtitleTotal === 1, 'text 模式把字幕命中算进总数（' + t1.total + '）')
ok((t1.hits || [])[0]?.source === 'subtitle' && /\[字幕\]/.test(String(t1.text)), 'text 命中标注 [字幕]')
ok(/转写：还没听全片/.test(String(t1.text)), '没跑转写时明说声音内容还搜不到')

const ix = await probe.execute({ handle: h2, mode: 'index' })
ok(ix.ok === true && !!ix.path && fs.existsSync(ix.path), 'index 模式导出文件（' + (ix.path || '无路径') + '）')
let ixJson = null
try {
  ixJson = JSON.parse(fs.readFileSync(ix.path, 'utf8'))
} catch {}
ok(ixJson?.schema === 'dsh-rewind.index' && ixJson?.version === 1, '导出的 JSON 是 dsh-rewind.index v1')
ok(ixJson?.source?.handle === h2 && /^[0-9a-f]{64}$/.test(String(ixJson?.source?.fingerprint || '')), 'source 带 handle 和完整指纹')
ok(ixJson?.subtitles?.cues?.length === 3 && ixJson?.events?.length === 3, '导出带 3 条字幕 / 3 个候选事件')
ok(ixJson?.shots?.status === 'not_generated', '没扫章节表时 shots 明确写 not_generated')

const oc = await probe.execute({ handle: h2, mode: 'ocr', at: 5, region: { x: 0.5, y: 0, w: 0.5, h: 0.5 } })
if (findOcr()) {
  ok(oc.ok === true, '本机有 tesseract：ocr 能跑（' + (oc.error || 'ok') + '）')
} else {
  ok(oc.ok === false && oc.error === 'OCR_MISSING', '本机没 tesseract：ocr 明确报 OCR_MISSING（' + oc.error + '）')
  ok(/tesseract/.test(String(oc.text)), 'OCR_MISSING 的说明里告诉用户装什么')
}

/* ---- 2b. 双字幕轨（0.5.1）：要说清"只读了第 1 条"，不能把"这条轨没有"说成"全片没有" ---- */
const TWO = path.join(path.dirname(BENCH), `.rewind-2tracks-${process.pid}.mp4`)
process.on('exit', () => {
  try {
    fs.rmSync(TWO, { force: true })
  } catch {}
})
const ENG_SRT = path.join(sandbox, 'eng.srt')
const CHI_SRT = path.join(sandbox, 'chi.srt')
fs.writeFileSync(ENG_SRT, '1\n00:00:05,000 --> 00:00:07,000\nExport failed. Permission denied.\n\n', 'utf8')
fs.writeFileSync(CHI_SRT, '1\n00:00:05,000 --> 00:00:07,000\n导出失败 权限不足 E-4031\n\n', 'utf8')
const mux2 = spawnSync(
  FF,
  ['-y', '-v', 'error', '-i', BENCH, '-i', ENG_SRT, '-i', CHI_SRT, '-map', '0:v:0', '-map', '1:s:0', '-map', '2:s:0', '-c:v', 'copy', '-c:s', 'mov_text', '-movflags', '+faststart', TWO],
  { encoding: 'utf8', windowsHide: true },
)
ok(mux2.status === 0, '造出双字幕轨样片（英文第 1 条、中文第 2 条）')
if (mux2.status === 0) {
  const h4 = await openReady(TWO)
  const miss = await probe.execute({ handle: h4, mode: 'subtitle', q: '导出失败' })
  ok(miss.ok === true && miss.count === 1, '只读到第 1 条轨的 1 条字幕（实际 ' + miss.count + '）')
  ok(/共 2 条/.test(String(miss.text)), '0 命中时写明"共 2 条"轨')
  ok(/只读了第 1 条轨/.test(String(miss.text)), '0 命中时写明"只读了第 1 条轨"')
  ok(/第 1 条轨里没有/.test(String(miss.text)), '0 命中时说"第 1 条轨里没有"')
  ok(!/全片没有/.test(String(miss.text)), '没说成"全片没有"')
  const sum2 = await probe.execute({ handle: h4, mode: 'subtitle' })
  ok(/共 2 条/.test(String(sum2.text)), '概况里也标明了"共 2 条"')

  /* 选第 2 条轨：中文轨里应该命中；再切回第 1 条，不能吃错缓存 */
  const second = await probe.execute({ handle: h4, mode: 'subtitle', q: '导出失败', track: 1 })
  ok(second.ok === true && second.count === 1, '选第 2 条轨读到中文 1 条（实际 ' + second.count + '）')
  ok((second.hits || []).length === 1 && second.hits[0].start === 5, '选第 2 条轨命中的是 5 秒')
  ok(/第 2 条轨/.test(String(second.text)), '返回写明读的是第 2 条轨')
  const backFirst = await probe.execute({ handle: h4, mode: 'subtitle', q: '导出失败', track: 0 })
  ok((backFirst.hits || []).length === 0, '切回第 1 条轨仍是 0 命中（缓存没串轨）')
  const badTrack = await probe.execute({ handle: h4, mode: 'subtitle', q: '导出失败', track: 3 })
  ok(badTrack.ok === false && badTrack.error === 'BAD_TRACK' && /共 2 条/.test(String(badTrack.text)), '越界轨报 BAD_TRACK 并列出共几条（' + badTrack.error + '）')
}

/* ---- 3. 没有字幕 ---- */
const h3 = await openReady(BENCH)
const n1 = await probe.execute({ handle: h3, mode: 'subtitle', q: 'E-4031' })
ok(n1.ok === true && n1.count === 0, '没字幕的片子返回 0 条而不是报错')
ok(/没有内嵌字幕轨/.test(String(n1.text)), '明说没有字幕轨 / 同名字幕')

console.log(`\n字幕索引：${pass} 通过 / ${fail} 失败`)
fs.rmSync(sandbox, { recursive: true, force: true })
process.exit(fail ? 1 : 0)
