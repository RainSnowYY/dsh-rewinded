/* 回看 · D2 forget 清观察窗产物测试（Z1 安全批）
 * node --test test/forget-watch.test.mjs
 * 修前红：forget 只删 handle 目录，watch 目录里 `${short}_` 产物（放大图/分镜表/索引缓存）留下；
 * 修后绿：连同清掉，别的视频的产物与无关文件不动。 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rewind-forget-watch-'))
const home = path.join(root, '.dsh', 'dsh-rewind')
process.env.REWIND_HOME = home

const short = 'abcd1234'
const handleDir = path.join(home, short)
fs.mkdirSync(handleDir, { recursive: true })
fs.writeFileSync(path.join(handleDir, 'meta.json'), JSON.stringify({ full: short + '0'.repeat(56) }))
fs.writeFileSync(path.join(handleDir, 'sheet_open_16.jpg'), 'sheet in handle dir')

const watchDir = path.join(home, 'watch')
fs.mkdirSync(watchDir, { recursive: true })
fs.writeFileSync(path.join(watchDir, `${short}_zoom_10.00_0-0-32-32_2.png`), 'zoom')
fs.writeFileSync(path.join(watchDir, `${short}_cells_5fps.json`), 'cells')
fs.writeFileSync(path.join(watchDir, `${short}_sheet_open_12.jpg`), 'sheet in watch')
fs.writeFileSync(path.join(watchDir, 'feedface_sheet_open_9.jpg'), 'another video')
fs.writeFileSync(path.join(watchDir, 'unrelated.txt'), 'unrelated')

const mod = await import(pathToFileURL(path.resolve('index.js')).href + '?forget-watch-test=' + Date.now())
const tools = []
mod.apply({ tools: { register: (tool) => tools.push(tool) } })
const forget = tools.find((tool) => tool.name === 'rewind_forget')
assert.ok(forget, 'rewind_forget registered')

// 预览（不给 confirm）：要点名观察窗产物有几个
const preview = await forget.execute({ handle: short })
assert.equal(preview.ok, true, '预览成功')
assert.match(preview.text, /观察窗产物 3 个/, '预览列出 watch 产物数（D2 修复点）')

// 真删
const done = await forget.execute({ handle: short, confirm: true })
assert.equal(done.ok, true)
assert.match(done.text, /观察窗产物 3 个/, '删除回执带 watch 产物数')

// handle 目录没了
assert.equal(fs.existsSync(handleDir), false, 'handle 目录已删')
// watch 产物没了（修前这三条都还在 → 红）
assert.equal(fs.existsSync(path.join(watchDir, `${short}_zoom_10.00_0-0-32-32_2.png`)), false, 'zoom 图清掉')
assert.equal(fs.existsSync(path.join(watchDir, `${short}_cells_5fps.json`)), false, 'cells 缓存清掉')
assert.equal(fs.existsSync(path.join(watchDir, `${short}_sheet_open_12.jpg`)), false, 'watch 里的分镜表清掉')
// 别的视频的产物与无关文件原样（前缀 `feedface_` 不匹配 `abcd1234_`）
assert.equal(fs.readFileSync(path.join(watchDir, 'feedface_sheet_open_9.jpg'), 'utf8'), 'another video', '别的视频产物不动')
assert.equal(fs.readFileSync(path.join(watchDir, 'unrelated.txt'), 'utf8'), 'unrelated', '无关文件不动')

console.log('D2 forget 清观察窗产物：全过')
