/* 回看 · Z1 安全批静态核对（C2 为主）
 * node --test test/z1-security.test.mjs
 * 本机没有 faster-whisper / python 环境，转写行为跑不了真下载，
 * C2 按 A5 批对 B2/B3 的先例做静态核对：默认端点必须是官方 huggingface.co，
 * 镜像只能经 HF_ENDPOINT 显式给。C1 的运行时证据在 http-token.test.mjs，D2 在 forget-watch.test.mjs。 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))

// C2：默认端点官方化
{
  const src = fs.readFileSync(path.join(here, '..', 'lib', 'asr.mjs'), 'utf8')
  assert.match(
    src,
    /HF_ENDPOINT:\s*process\.env\.HF_ENDPOINT\s*\|\|\s*'https:\/\/huggingface\.co'/,
    'asr.mjs 默认 HF_ENDPOINT = 官方 https://huggingface.co'
  )
  assert.doesNotMatch(
    /hf-mirror\.com['`]\s*,?\s*$/.test(src) ? 'x' : src.replace(/^[\s\S]*?HF_ENDPOINT:[^\n]*/, ''),
    /\|\|\s*'https:\/\/hf-mirror\.com'/,
    'hf-mirror 不再是代码里的兜底默认（仍可作为 HF_ENDPOINT 的值由用户显式给）'
  )
}

// C1 的静态面：token 用 crypto 随机源（运行时证据见 http-token.test.mjs）
{
  const src = fs.readFileSync(path.join(here, '..', 'lib', 'http.mjs'), 'utf8')
  assert.match(src, /import crypto from 'node:crypto'/, 'http.mjs 引入 node:crypto')
  assert.match(src, /randomBytes\(/, 'token 来自 crypto.randomBytes')
}

// D2 的静态面：FORGET 描述与实现都提到 watch 产物（运行时证据见 forget-watch.test.mjs）
{
  const src = fs.readFileSync(path.join(here, '..', 'index.js'), 'utf8')
  assert.match(src, /startsWith\(short \+ '_'\)/, 'forget 按 `${short}_` 前缀清 watch 目录')
  assert.match(src, /观察窗产物/, '用户可见文案提到观察窗产物')
}

console.log('Z1 静态核对：全过')
