/* 回看 · 删除工具路径边界回归测试
 * node test/forget-path.test.mjs
 * 验证非十六进制 handle 不能逃出插件数据目录，也不能借 meta.json 作为删除凭据。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rewind-forget-path-'))
const home = path.join(root, '.dsh', 'dsh-rewind')
const victim = path.join(root, 'victim')
fs.mkdirSync(victim, { recursive: true })
fs.writeFileSync(path.join(victim, 'meta.json'), JSON.stringify({ full: 'a'.repeat(64) }))
fs.writeFileSync(path.join(victim, 'keep.txt'), 'must survive')
process.env.REWIND_HOME = home

try {
  const mod = await import(pathToFileURL(path.resolve('index.js')).href + '?forget-path-test=' + Date.now())
  const tools = []
  mod.apply({ tools: { register: (tool) => tools.push(tool) } })
  const forget = tools.find((tool) => tool.name === 'rewind_forget')
  assert.ok(forget, 'rewind_forget registered')

  const result = await forget.execute({ handle: '../../victim', confirm: true })
  assert.equal(result.ok, false, 'path traversal handle rejected')
  assert.equal(result.error, 'HANDLE_NOT_FOUND')
  assert.equal(fs.readFileSync(path.join(victim, 'keep.txt'), 'utf8'), 'must survive')

  const Store = await import('./../lib/store.mjs')
  assert.deepEqual(Store.forget('../../victim'), { removed: false })
  assert.equal(fs.readFileSync(path.join(victim, 'keep.txt'), 'utf8'), 'must survive')

  const validDir = Store.handleDir('deadbeef')
  fs.mkdirSync(validDir, { recursive: true })
  fs.writeFileSync(Store.metaFile('deadbeef'), JSON.stringify({ short: 'deadbeef', full: 'd'.repeat(64) }))
  const valid = await forget.execute({ handle: 'deadbeef', confirm: true })
  assert.equal(valid.ok, true)
  assert.equal(fs.existsSync(validDir), false)

  console.log('✔ traversal handle rejected')
  console.log('✔ external directory remains untouched')
  console.log('✔ valid handle still deletes its own data directory')
  console.log('3 passed / 0 failed')
} finally {
  fs.rmSync(root, { recursive: true, force: true })
}
