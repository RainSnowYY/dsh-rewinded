/* 回看 · OCR 可选后端纯函数测试
 * 跑法：node test/ocr.test.mjs
 *
 * 本机没装 tesseract 也能跑：只验文本清洗、语言降级、后端探测结构。
 */
import assert from 'node:assert/strict'
import { parseOcrText, chooseOcrLang, findOcr, listOcrLangs } from '../lib/ocr.mjs'

assert.equal(parseOcrText('\n 第一行\r\n\r\n第二行\f\n'), '第一行\n第二行')
assert.equal(parseOcrText(''), '')

assert.equal(chooseOcrLang(['chi_sim', 'eng'], 'chi_sim+eng'), 'chi_sim+eng')
assert.equal(chooseOcrLang(['eng'], 'chi_sim+eng'), 'eng')
assert.equal(chooseOcrLang(['chi_sim'], 'chi_sim+eng'), 'chi_sim')
assert.equal(chooseOcrLang([], 'chi_sim+eng'), 'chi_sim+eng')
assert.throws(
  () => chooseOcrLang(['eng'], 'chi_sim', { explicit: true }),
  (e) => e.code === 'OCR_LANG_MISSING' && /chi_sim/.test(String(e.message)),
)

const found = findOcr()
if (found) {
  assert.ok(found.path)
  assert.ok(Array.isArray(listOcrLangs(found.path)))
  console.log('OCR 后端：' + found.version)
} else {
  console.log('OCR 后端：本机未安装（按设计降级，不算失败）')
}

console.log('OCR 纯函数：全部通过')
