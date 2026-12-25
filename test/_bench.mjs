/* 找那条 60 秒靶子（bench-1080p.mp4）：不写死目录。
 *
 * 记录中心的文件夹被整理/改过一次名（痕迹与回看 → REW，核验挪到 TRP-REW），
 * 所以测试不能假设视频就在插件旁边。顺序：
 *   1. 环境变量 REWIND_BENCH（想用自己的片子跑就设它）
 *   2. 从插件目录往上逐层找 `核验\数据\bench-1080p.mp4`，也看同一层的兄弟目录
 * 找不到就报清楚，别让测试跑到一半才说文件不存在。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN = path.resolve(HERE, '..')

export function findBench() {
  const env = process.env.REWIND_BENCH
  if (env && fs.existsSync(env)) return env

  let dir = PLUGIN
  for (let i = 0; i < 6; i++) {
    const direct = path.join(dir, '核验', '数据', 'bench-1080p.mp4')
    if (fs.existsSync(direct)) return direct
    let sibs = []
    try {
      sibs = fs
        .readdirSync(dir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
    } catch {
      /* 读不了就只看本层 */
    }
    for (const s of sibs) {
      const p = path.join(dir, s, '核验', '数据', 'bench-1080p.mp4')
      if (fs.existsSync(p)) return p
    }
    const up = path.dirname(dir)
    if (up === dir) break
    dir = up
  }
  throw new Error(
    '找不到 bench-1080p.mp4：设 REWIND_BENCH=<视频绝对路径>，或把它放进某个 核验\\数据\\ 目录'
  )
}
