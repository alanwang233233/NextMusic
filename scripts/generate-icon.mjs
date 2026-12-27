/**
 * 应用图标生成入口（委托 scripts/generate-icons.py）。
 *
 * 正式品牌图标已由用户源图 assets/icon-source.png 生成并提交全部产物；
 * 本脚本仅用于修改源图后重生成 Web/PWA、Electron(assets/icon.png 1024)、
 * Android(mipmap + splash) 全平台资源（依赖 Python 3 + Pillow + numpy）。
 */
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const pyScript = fileURLToPath(new URL('./generate-icons.py', import.meta.url))
const result = spawnSync('python3', [pyScript, ...process.argv.slice(2)], { stdio: 'inherit' })
if (result.error) {
  console.error(
    '[nextmusic] 无法执行 scripts/generate-icons.py：需要 Python 3 与 Pillow、numpy（pip install pillow numpy）',
  )
  console.error(result.error.message)
  process.exit(1)
}
process.exit(result.status ?? 1)
