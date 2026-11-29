/**
 * 安卓内嵌 API 服务入口（由 nodejs-mobile 运行时执行；esbuild 打成 CJS 单文件）。
 *
 * 启动配方复刻 electron/src/apiServer.ts（设计文档决策 4）：
 * - ENABLE_GENERAL_UNBLOCK 在 require api-enhanced 之前置 true（server.js 每请求读取该 env）
 * - 先 require 包主入口（模块加载期预建空 anonymous_token），再 generateConfig（失败不阻塞启动）
 * - 端口必须探测具体值，绝不可传 0（serveNcmApi 内部 falsy 回退 3000）
 * - checkVersion: false（设备上没有 npm，会 shell out 到 npm info 直接失败）
 * - TMPDIR 由渲染层 start options env 注入：generateConfig 的三个状态文件
 *   （anonymous_token / xeapi_public_key / neapi_key）都写 os.tmpdir()
 *
 * channel 事件（与 src/utils/mobile.ts 的约定）：
 * - 发送 nextmusic:api-ready（payload { port }）/ nextmusic:api-failed（payload { message }）
 * - 监听 nextmusic:set-general-unblock（payload boolean）热切解灰 env
 */
import { createRequire } from 'node:module'
import { mkdirSync } from 'node:fs'
import * as os from 'node:os'
import type { Server } from 'node:http'
import { probeFreePort, waitForListening } from './probe'

interface NcmApiModule {
  serveNcmApi(options: {
    port: number
    host?: string
    checkVersion?: boolean
  }): Promise<{ server: Server }>
}

interface BridgeChannel {
  send(eventName: string, payload?: unknown): void
  addListener(eventName: string, callback: (payload: unknown) => void): unknown
}

/** node 侧 bridge（nodejs-mobile 运行时注入）：channel 收发消息，getDataPath 返回应用可写目录 */
interface BridgeModule {
  channel: BridgeChannel
  getDataPath?: () => string
}

/** nodejs-mobile 运行时注入的内建模块；宿主冒烟（无运行时）退化为 stdout 垫片 */
function resolveBridge(): BridgeModule {
  try {
    // bridge 是运行时虚拟模块（esbuild --external:bridge 保留 require 形态），无类型声明
    return require('bridge') as BridgeModule
  } catch {
    return {
      channel: {
        send: (eventName, payload) => console.log('[nextmusic]', eventName, JSON.stringify(payload)),
        addListener: () => undefined,
      },
    }
  }
}

async function startOnce(port: number): Promise<number> {
  // 解灰开关：server.js 每请求读取该 env，且必须在 require 主入口之前设置
  process.env.ENABLE_GENERAL_UNBLOCK = 'true'

  // createRequire 走 CJS 加载：包是 CJS 且 module.exports 含 getter（ESM 具名导出探测不可靠）
  const requireCjs = createRequire(__filename)
  const ncmApi = requireCjs('@neteasecloudmusicapienhanced/api') as unknown as NcmApiModule
  const generateConfig = requireCjs(
    '@neteasecloudmusicapienhanced/api/generateConfig',
  ) as () => Promise<void>
  // 引导失败（如离线）不阻塞启动：三步各自内部 try/catch，此处兜底
  await generateConfig().catch((err) => console.warn('[nextmusic] API 引导失败（将继续启动）', err))

  const appExt = await ncmApi.serveNcmApi({ port, host: '127.0.0.1', checkVersion: false })
  await waitForListening(appExt.server)
  const address = appExt.server.address()
  if (!address || typeof address === 'string') throw new Error('本地 API 服务地址异常')
  return address.port
}

async function main(): Promise<void> {
  const bridge = resolveBridge()
  const channel = bridge.channel
  try {
    // TMPDIR 指向应用可写目录：generateConfig 的三个状态文件写 os.tmpdir()（WebView 侧
    // 无法调 getDataPath，由本入口自设）；宿主冒烟时该 env 已由外部提供，垫片无 getDataPath 则不覆盖
    const dataPath = bridge.getDataPath?.()
    if (dataPath) process.env.TMPDIR = `${dataPath}/tmp`
    mkdirSync(process.env.TMPDIR || os.tmpdir(), { recursive: true })
    const port = await probeFreePort()
    let realPort: number
    try {
      realPort = await startOnce(port)
    } catch (err) {
      console.warn('[nextmusic] 本地 API 服务启动失败，重试一次', err)
      realPort = await startOnce(port)
    }
    channel.send('nextmusic:api-ready', { port: realPort })
    channel.addListener('nextmusic:set-general-unblock', (payload) => {
      process.env.ENABLE_GENERAL_UNBLOCK = payload === true ? 'true' : 'false'
    })
  } catch (err) {
    console.error('[nextmusic] 内嵌 API 服务启动失败', err)
    channel.send('nextmusic:api-failed', {
      message: err instanceof Error ? err.message : String(err),
    })
    process.exit(1)
  }
}

void main()
