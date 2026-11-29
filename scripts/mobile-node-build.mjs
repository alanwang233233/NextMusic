/**
 * 安卓 Node 产物打包编排：esbuild 入口 → staging 安装生产依赖树 → 拷贝进 dist/nodejs。
 *
 * api-enhanced 运行时靠 fs.readdirSync(module/) 动态 require 全部模块，且读取
 * util/config.json、public/、data/——不能单文件打包，必须以真实文件树进 assets
 * （设计文档决策 5）。nodeDir 即 dist/nodejs（capacitor.config.ts plugins.CapacitorNodeJS）。
 */
import { spawn } from 'node:child_process'
import process from 'node:process'
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'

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

// 1) 入口打包：bridge 是 nodejs-mobile 运行时虚拟模块；api-enhanced 保持外部 require
//    （运行时从 dist/nodejs/node_modules 解析真实文件树）
await run(npxCmd, [
  'esbuild',
  'mobile-node/src/index.ts',
  '--bundle',
  '--platform=node',
  '--format=cjs',
  '--target=node18',
  '--outfile=dist/nodejs/index.js',
  '--external:bridge',
  '--external:@neteasecloudmusicapienhanced/api',
])

// 2) staging 安装生产依赖树（版本单一来源 = 根 package.json 的 dependencies）
rmSync('mobile-node/staging', { recursive: true, force: true })
mkdirSync('mobile-node/staging', { recursive: true })
const root = JSON.parse(readFileSync('package.json', 'utf-8'))
const apiVersion = root.dependencies['@neteasecloudmusicapienhanced/api']
if (!apiVersion) throw new Error('根 package.json 缺少 @neteasecloudmusicapienhanced/api 依赖')
writeFileSync(
  'mobile-node/staging/package.json',
  `${JSON.stringify(
    {
      name: 'nextmusic-node-staging',
      private: true,
      dependencies: { '@neteasecloudmusicapienhanced/api': apiVersion },
      // nodejs-mobile 的 Node 18 构建无 ICU：express 5 依赖的 path-to-regexp v8 使用
      // \p{ID_Start} Unicode 属性转义，无 ICU 的 V8 编译即抛 SyntaxError。压回 express 4
      // （path-to-regexp 0.x 无此类正则；上游 NeteaseCloudMusicApi 多年跑 express 4）
      overrides: { express: '^4.21.2' },
    },
    null,
    2,
  )}\n`,
)
await run(npmCmd, ['install', '--omit=dev', '--no-audit', '--no-fund'], { cwd: 'mobile-node/staging' })

// 3) 依赖树拷贝进 dist/nodejs（node_modules 与 index.js 同级，require 向上解析命中）
if (!existsSync('mobile-node/staging/node_modules/@neteasecloudmusicapienhanced/api')) {
  throw new Error('staging 依赖安装结果异常：未找到 @neteasecloudmusicapienhanced/api')
}
rmSync('dist/nodejs/node_modules', { recursive: true, force: true })
cpSync('mobile-node/staging/node_modules', 'dist/nodejs/node_modules', { recursive: true })

// 4) 钉死 CJS 语义 + 插件兼容：入口是 --format=cjs 的 .js 文件，若无显式 package.json，
//    Node 会沿祖先目录找 type 字段（仓库根是 "module"，宿主冒烟必炸；设备上
//    nodeDir 提取到无祖先 package.json 的数据目录虽默认 CJS，仍显式钉死防歧义）。
//    另：插件 startEngine 对存在的 package.json 无条件 getString("main")（缺字段即
//    JSONException reject），因此必须显式带 "main": "index.js"
writeFileSync(
  'dist/nodejs/package.json',
  `${JSON.stringify({ name: 'nextmusic-nodejs', private: true, type: 'commonjs', main: 'index.js' }, null, 2)}\n`,
)
console.log('[nextmusic] dist/nodejs 就绪（index.js + package.json + node_modules）')
