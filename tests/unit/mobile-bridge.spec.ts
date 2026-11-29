import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// vi.mock 工厂提升：共享状态经 vi.hoisted 共享，禁止引用工厂下方常量
const h = vi.hoisted(() => ({
  handlers: {} as Record<string, (payload: unknown) => void>,
  toastInfo: vi.fn(),
}))

vi.mock('@choreruiz/capacitor-node-js', () => ({
  NodeJS: {
    start: vi.fn().mockResolvedValue(undefined),
    getDataPath: vi.fn().mockResolvedValue('/data/io.nextmusic.app/files'),
    send: vi.fn().mockResolvedValue(undefined),
    addListener: vi.fn((event: string, cb: (payload: unknown) => void) => {
      h.handlers[event] = cb
      return Promise.resolve({ remove: () => undefined })
    }),
  },
}))

vi.mock('@/stores/toast', () => ({
  useToastStore: () => ({ info: h.toastInfo, error: vi.fn(), success: vi.fn() }),
}))

const PORT = 34901
const BASE = `http://127.0.0.1:${PORT}`

function stubCapacitorNative(): void {
  ;(globalThis as Record<string, unknown>).Capacitor = { isNativePlatform: () => true }
}

function bridgeValue(): Record<string, unknown> | undefined {
  return (globalThis as { nextmusicDesktop?: Record<string, unknown> }).nextmusicDesktop
}

/** 有界微任务轮询：等待 cond 成立（fake timers 下不依赖真实/vi.waitFor 的计时器） */
async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !cond(); i++) await Promise.resolve()
  expect(cond()).toBe(true)
}

beforeEach(() => {
  delete h.handlers['nextmusic:api-ready']
  h.toastInfo.mockClear()
})

afterEach(() => {
  delete (globalThis as Record<string, unknown>).nextmusicDesktop
  delete (globalThis as Record<string, unknown>).Capacitor
  vi.useRealTimers()
  vi.unstubAllEnvs()
  // 只清调用记录、不抹实现：vi.mock 工厂是文件级单例，restoreAllMocks 会把
  // mockResolvedValue 实现一并抹掉，导致后续用例拿到 undefined
  vi.clearAllMocks()
})

describe('initMobileBridge 移动桥初始化', () => {
  it('纯 Web（无 Capacitor）立即 resolve 且不安装桥', async () => {
    vi.resetModules()
    const { initMobileBridge } = await import('@/utils/mobile')
    const { NodeJS } = await import('@choreruiz/capacitor-node-js')
    await initMobileBridge()
    expect(bridgeValue()).toBeUndefined()
    expect(NodeJS.start).not.toHaveBeenCalled()
  })

  it('就绪事件安装安卓桥（platform=android，基址指向探测端口）', async () => {
    vi.stubEnv('VITE_MAIN_API', '')
    vi.resetModules()
    stubCapacitorNative()
    const { initMobileBridge } = await import('@/utils/mobile')
    const { NodeJS } = await import('@choreruiz/capacitor-node-js')
    const init = initMobileBridge()
    const dispatchSpy = vi.spyOn(window, 'dispatchEvent')
    // 门禁挂载（main.ts 等 init resolve 再挂载，等待期由 index.html 启动屏覆盖）：
    // 就绪前不装桥、不挂载，应用首见即为数据就绪态
    await until(() => Boolean(h.handlers['nextmusic:api-ready']))
    expect(bridgeValue()).toBeUndefined()
    h.handlers['nextmusic:api-ready']!({ args: [{ port: PORT }] })
    await init
    const bridge = bridgeValue()
    expect(bridge?.mainApiBase).toBe(BASE)
    expect(bridge?.platform).toBe('android')
    expect(typeof bridge?.setGeneralUnblock).toBe('function')
    expect(bridge?.setPersistedAuth).toBeUndefined()
    expect(bridge?.persistedAuth).toBeUndefined()
    // TMPDIR 必须经 start options env 在 spawn 前注入：os.tmpdir() 于运行时
    // bootstrap 期缓存，之后改 process.env 无效（设备实测 /tmp ENOENT）
    expect(NodeJS.start).toHaveBeenCalledWith({ env: { TMPDIR: '/data/data/cn.nextmusic.app/files/nodejs/tmp' } })
    // 快路径：http.ts 模块级基址先于桥安装求值（mobile.ts 静态 import 链），
    // onApiReady 必须无条件 applyMainApiBase，否则挂载后请求全部"服务未就绪"
    const http = await import('@/api/http')
    expect(http.requireMainApiBase()).toBe(BASE)
    // 派发就绪事件：超时降级挂载后迟到的就绪（或未来即时挂载场景）据此重试错误态视图
    expect(dispatchSpy.mock.calls.some(([event]) => (event as Event).type === 'nextmusic:api-ready')).toBe(true)
  })

  it('超时安装空基址桥，迟到就绪热更新基址并 toast', async () => {
    vi.resetModules()
    stubCapacitorNative()
    vi.useFakeTimers()
    const { initMobileBridge } = await import('@/utils/mobile')
    const { NodeJS } = await import('@choreruiz/capacitor-node-js')
    // start 永不 resolve（设备实测：引擎拷贝依赖树期间 start 的 Promise 可超 30s）
    // ——门禁不得被它扣死：超时计时器必须照常仲裁
    vi.mocked(NodeJS.start).mockImplementationOnce(() => new Promise(() => undefined))
    const init = initMobileBridge()
    await until(() => Boolean(h.handlers['nextmusic:api-ready']))
    vi.advanceTimersByTime(30_000)
    await init
    expect(bridgeValue()?.mainApiBase).toBe('')
    h.handlers['nextmusic:api-ready']!({ args: [{ port: PORT }] })
    await until(() => h.toastInfo.mock.calls.length > 0)
    expect(bridgeValue()?.mainApiBase).toBe(BASE)
    const http = await import('@/api/http')
    expect(http.requireMainApiBase()).toBe(BASE)
    expect(h.toastInfo).toHaveBeenCalledWith('内嵌 API 服务已就绪')
  })

  it('setGeneralUnblock 发送 channel 消息', async () => {
    vi.resetModules()
    stubCapacitorNative()
    const { initMobileBridge } = await import('@/utils/mobile')
    const { NodeJS } = await import('@choreruiz/capacitor-node-js')
    const init = initMobileBridge()
    await until(() => Boolean(h.handlers['nextmusic:api-ready']))
    h.handlers['nextmusic:api-ready']!({ args: [{ port: PORT }] })
    await init
    const bridge = bridgeValue() as unknown as { setGeneralUnblock: (enabled: boolean) => Promise<boolean> }
    await expect(bridge.setGeneralUnblock(false)).resolves.toBe(true)
    expect(NodeJS.send).toHaveBeenCalledWith({ eventName: 'nextmusic:set-general-unblock', args: [false] })
  })
})
