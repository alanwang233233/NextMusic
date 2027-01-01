/**
 * 安卓内嵌 API 服务入口（由 nodejs-mobile 运行时执行；esbuild 打成 CJS 单文件）。
 *
 * 启动配方复刻 electron/src/apiServer.ts（设计文档决策 4）：
 * - ENABLE_GENERAL_UNBLOCK 在 require api-enhanced 之前置 true（server.js 每请求读取该 env）
 * - 先 require 包主入口（模块加载期预建空 anonymous_token），再 generateConfig（失败不阻塞启动）
 * - 端口必须探测具体值，绝不可传 0（serveNcmApi 内部 falsy 回退 3000）
 * - checkVersion: false（设备上没有 npm，会 shell out 到 npm info 直接失败）
 * - TMPDIR 由原生侧按 context.getCacheDir() 注入，本入口以 process.env.TMPDIR →
 *   bridge.getDataPath()/tmp 解析，在建目录并覆写 os.tmpdir() 之后才 require api-enhanced
 *   （bootstrap 期 os.tmpdir() 已缓存，进程内改 env 无效）：generateConfig 的三个状态文件
 *   都写 os.tmpdir()
 *
 * channel 事件（与 src/utils/mobile.ts 的约定）：
 * - 发送 nextmusic:api-ready（payload { port }）/ nextmusic:api-failed（payload { message }）
 * - 监听 nextmusic:set-general-unblock（payload boolean）热切解灰 env
 */
import { createRequire } from 'node:module'
import { mkdirSync } from 'node:fs'
import type { Server } from 'node:http'
import { probeFreePort, waitForListening } from './probe'
import { resolveTmpDir } from './tmpdir'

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

/** 经 bridge 取数据目录（失败返回 undefined，由 resolveTmpDir 决定是否回退或抛错） */
function safeDataPath(mod: { getDataPath?: () => string }): string | undefined {
  try {
    return mod.getDataPath?.()
  } catch {
    return undefined
  }
}

/** nodejs-mobile 运行时注入的内建模块；宿主冒烟（无运行时）退化为 stdout 垫片 */
function resolveBridge(): { channel: BridgeChannel; getDataPath?: () => string } {
  try {
    // bridge 是运行时虚拟模块（esbuild --external:bridge 保留 require 形态），无类型声明
    const mod = require('bridge') as { channel: BridgeChannel; getDataPath?: () => string }
    return { channel: mod.channel, getDataPath: mod.getDataPath }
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
  const bridgeModule = resolveBridge()
  const channel = bridgeModule.channel
  try {
    // 安卓 nodejs-mobile 运行时：/tmp 不存在，且 os.tmpdir() 不受进程内 env 影响
    // （bootstrap 期硬缓存）。api-enhanced 的 anonymous_token / xeapi_public_key /
    // neapi_key 全部写 os.tmpdir()，必须在 require 之前建目录并覆写 tmpdir
    // （require('os') 与 require('node:os') 是同一内建模块单例，覆写对其生效）。
    const tmpDir = resolveTmpDir(process.env.TMPDIR, safeDataPath(bridgeModule))
    mkdirSync(tmpDir, { recursive: true })
    // 经 createRequire 取 CJS 模块单例再赋值（ESM 命名空间不可变，esbuild 拒绝赋值）；
    // 与 api-enhanced 的 require('os') 同一内建实例，覆写对其生效
    const osModule = createRequire(__filename)('node:os') as { tmpdir: () => string }
    osModule.tmpdir = () => tmpDir
    console.log('[nextmusic] os.tmpdir →', tmpDir)
    // 必须 require api-enhanced 之前：crypto.js 模块加载期即构造 fatal TextDecoder
    shimTextDecoderForNoIcu()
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
    // 不 process.exit：nodejs-mobile 运行时里 exit 触发 SIGSEGV 连带杀死宿主
    // 应用进程（设备实测）。保持存活空闲，渲染层已按桌面兜底语义挂载。
  }
}

/**
 * nodejs-mobile 的 Node 18 构建不带 ICU：`new TextDecoder(…, { fatal: true })`
 * 直接抛 ERR_NO_ICU（api-enhanced crypto.js 的 isUtf8 助手在模块加载期就构造）。
 * 剥掉 fatal 选项透传真实实现；fatal 语义用内建 buffer.isUtf8（Node ≥18.14）
 * 等价还原——无效序列抛 TypeError，有效序列正常解码。
 */
function shimTextDecoderForNoIcu(): void {
  const requireCjs = createRequire(__filename)
  const bufferModule = requireCjs('node:buffer') as { isUtf8?: (input: unknown) => boolean }
  const isUtf8 = bufferModule.isUtf8
  const RealTextDecoder = globalThis.TextDecoder
  if (!RealTextDecoder || !isUtf8) return

  class TextDecoderShim {
    private decoder: InstanceType<typeof RealTextDecoder>
    private fatal: boolean
    constructor(label?: string, options?: { fatal?: boolean; ignoreBOM?: boolean }) {
      this.fatal = options?.fatal === true
      // 无 ICU 构建下 fatal 选项本身会抛错，必须剥掉再透传
      this.decoder = new RealTextDecoder(label, { ...(options || {}), fatal: false })
    }
    get encoding(): string {
      return this.decoder.encoding
    }
    decode(input?: ArrayBufferView | ArrayBuffer, options?: { stream?: boolean }): string {
      if (this.fatal && input !== undefined && !isUtf8(input)) {
        throw new TypeError('decoded text contained invalid code points')
      }
      return this.decoder.decode(input, options)
    }
  }
  globalThis.TextDecoder = TextDecoderShim as unknown as typeof TextDecoder
}

void main()
