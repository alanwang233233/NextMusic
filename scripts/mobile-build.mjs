/**
 * 安卓一键构建编排：强制置空 VITE_MAIN_API（防维护者私有 API 地址进入分发产物）
 * → Web 构建 → Node 产物（dist/nodejs）→ cap sync android → gradle assembleDebug。
 *
 * 注意：跑过本脚本后 dist 为"桌面模式"（回退地址为空），Web E2E 前必须重新
 * npm run build——与 desktop:build 同款坑（见 AGENTS.md）。
 */
import { spawn, execSync } from 'node:child_process'
import process from 'node:process'

// 进程 env 优先于 .env.local：置空后 dist 中的回退地址为空（内嵌本地服务为主源，
// 设置页"主 API 覆盖"为逃生舱）
process.env.VITE_MAIN_API = ''

// Windows 上 npm/npx 是 .cmd shim：Node ≥20.12（CVE-2024-27980 缓解）对 .cmd
// 无 shell spawn 直接抛 EINVAL，必须 shell:true 由 shell 走 PATHEXT 解析裸名。
// 全参数均为本脚本内固定字面量，无 shell 注入面。
const shell = true
const npmCmd = 'npm'
const npxCmd = 'npx'

function run(command, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'inherit', env: process.env, shell, ...opts })
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`${command} ${args.join(' ')} 退出码 ${code}`))))
    child.on('error', reject)
  })
}

// Gradle 工具链兜底：JAVA_HOME / ANDROID_HOME 未在环境导出时取本机默认（可被环境覆盖）
if (!process.env.JAVA_HOME) {
  try {
    process.env.JAVA_HOME = execSync('/usr/libexec/java_home -v 21', { encoding: 'utf-8' }).trim()
  } catch {
    /* 保持现状，交给用户环境 */
  }
}
if (!process.env.ANDROID_HOME) {
  process.env.ANDROID_HOME = '/usr/local/share/android-commandlinetools'
}

await run(npmCmd, ['run', 'build'])
await run(npmCmd, ['run', 'mobile:build:node'])
await run(npxCmd, ['cap', 'sync', 'android'])
await run('./gradlew', ['assembleDebug'], { cwd: 'android' })
console.log('[nextmusic] APK 就绪：android/app/build/outputs/apk/debug/app-debug.apk')
