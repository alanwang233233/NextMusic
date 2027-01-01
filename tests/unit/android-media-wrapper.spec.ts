import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// vi.mock 工厂提升：共享状态经 vi.hoisted 共享，禁止引用工厂下方常量
const h = vi.hoisted(() => {
  const listeners: Record<string, (data: unknown) => void> = {}
  const plugin = {
    updateState: vi.fn(),
    stopSession: vi.fn(),
    requestNotificationPermission: vi.fn(),
    openBatteryOptimizationSettings: vi.fn(),
    addListener: vi.fn(),
  }
  return { listeners, plugin }
})

vi.mock('@capacitor/core', () => ({
  registerPlugin: vi.fn(() => h.plugin),
}))

import {
  onAndroidMediaEvent,
  openAndroidBatteryOptimizationSettings,
  requestAndroidNotificationPermission,
  stopAndroidSession,
  updateAndroidMediaState,
  type AndroidMediaStatePayload,
} from '@/utils/androidMedia'

const payload: AndroidMediaStatePayload = {
  songId: 101,
  title: '晴天',
  artist: '周杰伦',
  album: '叶惠美',
  artworkUrl: 'https://p1.music.126.net/x.jpg?param=300y300',
  durationMs: 269_000,
  positionMs: 1_000,
  playing: true,
  loading: false,
  canPrev: true,
  canNext: true,
}

function setCapacitor(value: unknown): void {
  ;(globalThis as Record<string, unknown>).Capacitor = value
}

beforeEach(() => {
  for (const key of Object.keys(h.listeners)) delete h.listeners[key]
  h.plugin.updateState.mockReset().mockResolvedValue(undefined)
  h.plugin.stopSession.mockReset().mockResolvedValue(undefined)
  h.plugin.requestNotificationPermission.mockReset().mockResolvedValue({ granted: false })
  h.plugin.openBatteryOptimizationSettings.mockReset().mockResolvedValue({ opened: false })
  h.plugin.addListener.mockReset()
})

afterEach(() => {
  delete (globalThis as Record<string, unknown>).Capacitor
  vi.clearAllMocks()
})

describe('androidMedia 安卓媒体插件包装', () => {
  it('无 Capacitor 全局时：四个写函数直接短路、不调用插件且不抛错', async () => {
    delete (globalThis as Record<string, unknown>).Capacitor
    await expect(updateAndroidMediaState(payload)).resolves.toBeUndefined()
    await expect(stopAndroidSession()).resolves.toBeUndefined()
    await expect(requestAndroidNotificationPermission()).resolves.toBe(false)
    await expect(openAndroidBatteryOptimizationSettings()).resolves.toBe(false)
    expect(h.plugin.updateState).not.toHaveBeenCalled()
    expect(h.plugin.stopSession).not.toHaveBeenCalled()
    expect(h.plugin.requestNotificationPermission).not.toHaveBeenCalled()
    expect(h.plugin.openBatteryOptimizationSettings).not.toHaveBeenCalled()
  })

  it('isNativePlatform() 返回 false 时同样短路', async () => {
    setCapacitor({ isNativePlatform: () => false })
    await expect(updateAndroidMediaState(payload)).resolves.toBeUndefined()
    await expect(stopAndroidSession()).resolves.toBeUndefined()
    await expect(requestAndroidNotificationPermission()).resolves.toBe(false)
    await expect(openAndroidBatteryOptimizationSettings()).resolves.toBe(false)
    expect(h.plugin.updateState).not.toHaveBeenCalled()
    expect(h.plugin.stopSession).not.toHaveBeenCalled()
    expect(h.plugin.requestNotificationPermission).not.toHaveBeenCalled()
    expect(h.plugin.openBatteryOptimizationSettings).not.toHaveBeenCalled()
  })

  it('native 时透传参数给插件，并按返回结果解析布尔值', async () => {
    setCapacitor({ isNativePlatform: () => true })
    await expect(updateAndroidMediaState(payload)).resolves.toBeUndefined()
    expect(h.plugin.updateState).toHaveBeenCalledWith(payload)

    await expect(stopAndroidSession()).resolves.toBeUndefined()
    expect(h.plugin.stopSession).toHaveBeenCalledTimes(1)

    h.plugin.requestNotificationPermission.mockResolvedValueOnce({ granted: true })
    await expect(requestAndroidNotificationPermission()).resolves.toBe(true)
    h.plugin.requestNotificationPermission.mockResolvedValueOnce({ granted: false })
    await expect(requestAndroidNotificationPermission()).resolves.toBe(false)

    h.plugin.openBatteryOptimizationSettings.mockResolvedValueOnce({ opened: true })
    await expect(openAndroidBatteryOptimizationSettings()).resolves.toBe(true)
    h.plugin.openBatteryOptimizationSettings.mockResolvedValueOnce({ opened: false })
    await expect(openAndroidBatteryOptimizationSettings()).resolves.toBe(false)
  })

  it('native 时插件 reject 不向外抛出，返回约定默认值', async () => {
    setCapacitor({ isNativePlatform: () => true })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      h.plugin.updateState.mockRejectedValueOnce(new Error('updateState 失败'))
      await expect(updateAndroidMediaState(payload)).resolves.toBeUndefined()

      h.plugin.stopSession.mockRejectedValueOnce(new Error('stopSession 失败'))
      await expect(stopAndroidSession()).resolves.toBeUndefined()

      h.plugin.requestNotificationPermission.mockRejectedValueOnce(new Error('权限失败'))
      await expect(requestAndroidNotificationPermission()).resolves.toBe(false)

      h.plugin.openBatteryOptimizationSettings.mockRejectedValueOnce(new Error('打开设置失败'))
      await expect(openAndroidBatteryOptimizationSettings()).resolves.toBe(false)
    } finally {
      warn.mockRestore()
    }
  })

  it('onAndroidMediaEvent：native 注册监听，触发后回调收到 data，dispose 调用 handle.remove()', async () => {
    setCapacitor({ isNativePlatform: () => true })
    const remove = vi.fn(async () => undefined)
    h.plugin.addListener.mockImplementationOnce((eventName: string, cb: (data: unknown) => void) => {
      h.listeners[eventName] = cb
      return Promise.resolve({ remove })
    })
    const cb = vi.fn()
    const dispose = onAndroidMediaEvent('mediaCommand', cb)
    expect(h.plugin.addListener).toHaveBeenCalledWith('mediaCommand', cb)
    await Promise.resolve()
    h.listeners['mediaCommand']?.({ command: 'pause' })
    expect(cb).toHaveBeenCalledWith({ command: 'pause' })

    dispose()
    expect(remove).toHaveBeenCalledTimes(1)
  })

  it('onAndroidMediaEvent：异步注册完成前已 dispose，handle 到达后仍会 remove', async () => {
    setCapacitor({ isNativePlatform: () => true })
    let resolveHandle: ((handle: { remove: () => Promise<void> }) => void) | undefined
    const remove = vi.fn(async () => undefined)
    h.plugin.addListener.mockImplementationOnce(
      () => new Promise<{ remove: () => Promise<void> }>((resolve) => (resolveHandle = resolve)),
    )
    const dispose = onAndroidMediaEvent('memoryTrim', vi.fn())
    dispose()
    resolveHandle?.({ remove })
    await Promise.resolve()
    await Promise.resolve()
    expect(remove).toHaveBeenCalledTimes(1)
  })

  it('onAndroidMediaEvent：非 native 返回 no-op disposer 且不调用 addListener', () => {
    delete (globalThis as Record<string, unknown>).Capacitor
    const dispose = onAndroidMediaEvent('mediaCommand', vi.fn())
    expect(h.plugin.addListener).not.toHaveBeenCalled()
    expect(() => dispose()).not.toThrow()
    expect(() => dispose()).not.toThrow()
  })
})
