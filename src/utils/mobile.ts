/**
 * 安卓移动桥初始化（Capacitor 原生环境专用，纯 Web / Electron 桌面零动作）。
 *
 * 构造与 Electron preload 注入的 `window.nextmusicDesktop` 同形状的桥，
 * 使 getDesktopBridge() 的全部现有消费者（主 API 基址、设置覆盖、设置页条件渲染）
 * 零改动生效；platform: 'android' 供 UI 文案区分（见设计文档决策 2）。
 *
 * 时序：内嵌 Node 服务启动（含首启解包）最长等待 30s；超时后按桌面失败态语义
 * 挂载（基址空串），但保留 api-ready 监听——迟到就绪时经 applyMainApiBase 热更新
 * 基址并提示（设计文档决策 3）。任何异常均以内嵌服务未就绪状态挂载，绝不阻塞启动。
 */
import { applyMainApiBase } from '@/api/http'

/** 插件 API 形状（@choreruiz/capacitor-node-js；Task 7 核对 README 后如有出入在此收敛） */
interface NodeJsPlugin {
  start(options?: { env?: Record<string, string> }): Promise<void>
  getDataPath(): Promise<string>
  send(payload: { eventName: string; payload?: unknown }): Promise<void>
  addListener(eventName: string, callback: (payload: unknown) => void): Promise<unknown>
}

/** 内嵌服务就绪门限：首启解包（数十 MB 依赖树）在低端机可能耗时较长（设计文档决策 3） */
const READY_TIMEOUT_MS = 30_000

let nodePlugin: NodeJsPlugin | null = null
let installedBridge: DesktopBridge | undefined = undefined
let readyResolve: (() => void) | null = null
let readyTimer: ReturnType<typeof setTimeout> | undefined

/** 构造（首次）或更新（重复调用）伪装桥并挂到 window.nextmusicDesktop */
export function installMobileBridge(mainApiBase: string): void {
  if (installedBridge) {
    installedBridge.mainApiBase = mainApiBase
    return
  }
  installedBridge = {
    mainApiBase,
    platform: 'android',
    // 不注入 persistedAuth / setPersistedAuth：Android WebView localStorage 是
    // 应用沙盒内持久存储，无桌面版 Windows 杀软清空问题（设计文档非目标）
    setGeneralUnblock: (enabled: boolean) =>
      nodePlugin!.send({ eventName: 'nextmusic:set-general-unblock', payload: enabled }).then(
        () => true,
        () => false,
      ),
  }
  ;(globalThis as { nextmusicDesktop?: DesktopBridge }).nextmusicDesktop = installedBridge
}

export function isCapacitorNative(): boolean {
  const capacitor = (globalThis as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor
  return capacitor?.isNativePlatform?.() === true
}

/** 启动期调用一次：就绪（或超时降级）后 resolve，永不 reject（main.ts 据此动态挂载应用） */
export async function initMobileBridge(): Promise<void> {
  try {
    if (!isCapacitorNative()) return

    nodePlugin = (await import('@choreruiz/capacitor-node-js') as unknown as { NodeJS: NodeJsPlugin }).NodeJS
    const dataPath = await nodePlugin.getDataPath()
    // 先注册监听再启动：防 node 先于 WebView 监听发出 api-ready 而丢失消息
    void nodePlugin.addListener('nextmusic:api-ready', (payload) => void onApiReady(payload))
    void nodePlugin.addListener('nextmusic:api-failed', (payload) => {
      console.error('[nextmusic] 内嵌 API 启动失败', payload)
    })
    await nodePlugin.start({ env: { TMPDIR: `${dataPath}/tmp`, NEXTMUSIC_DATA_DIR: dataPath } })
    await waitForReadyOrTimeout()
  } catch (err) {
    console.error('[nextmusic] 移动桥初始化失败（以内嵌服务未就绪状态挂载）', err)
    if (isCapacitorNative()) installMobileBridge('')
  }
}

function waitForReadyOrTimeout(): Promise<void> {
  const readyPromise = new Promise<void>((resolve) => {
    readyResolve = resolve
  })
  const timeoutPromise = new Promise<void>((resolve) => {
    readyTimer = setTimeout(() => {
      // 超时：按桌面失败态语义挂载（空基址），ready 监听保留以便迟到恢复
      installMobileBridge('')
      resolve()
    }, READY_TIMEOUT_MS)
  })
  // 超时后监听器保留（迟到恢复）；仅清理计时器本身
  return Promise.race([readyPromise, timeoutPromise]).finally(() => clearTimeout(readyTimer))
}

async function onApiReady(payload: unknown): Promise<void> {
  const port = (payload as { port?: unknown } | undefined)?.port
  if (typeof port !== 'number') return
  const mainApiBase = `http://127.0.0.1:${port}`
  const late = installedBridge !== null
  installMobileBridge(mainApiBase)
  if (late) {
    applyMainApiBase(mainApiBase)
    try {
      const { useToastStore } = await import('@/stores/toast')
      useToastStore().info('内嵌 API 服务已就绪')
    } catch {
      /* toast 不可用时忽略 */
    }
  }
  readyResolve?.()
  readyResolve = null
}
