import { describe, expect, it, vi } from 'vitest'
import { MediaController, MEDIA_SHORTCUTS } from '../../electron/src/mediaController'
import type { DesktopMediaState, MediaCommand } from '../../electron/src/mediaController'

const IDLE: DesktopMediaState = { hasTrack: false, playing: false, canPrev: false, canNext: false }
const PLAYING: DesktopMediaState = { hasTrack: true, playing: true, canPrev: true, canNext: true }

function makeDeps() {
  const callbacks = new Map<string, () => void>()
  const deps = {
    globalShortcut: {
      register: vi.fn((acc: string, cb: () => void): boolean => {
        callbacks.set(acc, cb)
        return true
      }),
      unregister: vi.fn((_acc: string): void => undefined),
    },
    powerSaveBlocker: {
      start: vi.fn((_type: 'prevent-app-suspension'): number => 7),
      stop: vi.fn((_id: number): void => undefined),
    },
    onStateChange: vi.fn((_state: DesktopMediaState): void => undefined),
    onCommand: vi.fn((_command: MediaCommand, _payload?: { positionMs?: number }): void => undefined),
    canRegisterGlobalShortcuts: vi.fn((): boolean => true),
    logWarn: vi.fn((_message: string): void => undefined),
  }
  return { callbacks, deps }
}

function setup(overrides: Partial<ReturnType<typeof makeDeps>['deps']> = {}) {
  const { callbacks, deps: base } = makeDeps()
  const deps = { ...base, ...overrides }
  return { deps, callbacks, controller: new MediaController(deps) }
}

describe('MediaController', () => {
  it('无曲目即使 playing 为 true 也不注册快捷键、不启动 blocker，并回调状态', () => {
    const { deps, controller } = setup()
    controller.update({ hasTrack: false, playing: true, canPrev: false, canNext: false })
    expect(deps.globalShortcut.register).not.toHaveBeenCalled()
    expect(deps.powerSaveBlocker.start).not.toHaveBeenCalled()
    expect(deps.onStateChange).toHaveBeenCalledTimes(1)
    expect(deps.onStateChange).toHaveBeenCalledWith({ hasTrack: false, playing: true, canPrev: false, canNext: false })
  })

  it('有曲目且播放中：注册 4 个媒体键并分发命令，blocker 只启动/停止一次', () => {
    const { deps, controller, callbacks } = setup()
    controller.update(PLAYING)

    expect(MEDIA_SHORTCUTS.map(([acc, cmd]) => [acc, cmd])).toEqual([
      ['MediaPlayPause', 'toggle'],
      ['MediaNextTrack', 'next'],
      ['MediaPreviousTrack', 'prev'],
      ['MediaStop', 'stop'],
    ])
    expect(deps.globalShortcut.register).toHaveBeenCalledTimes(4)
    expect(deps.globalShortcut.register.mock.calls.map((c) => c[0])).toEqual(
      MEDIA_SHORTCUTS.map(([acc]) => acc),
    )

    for (const [acc, cmd] of MEDIA_SHORTCUTS) {
      callbacks.get(acc)?.()
      expect(deps.onCommand).toHaveBeenLastCalledWith(cmd)
    }
    expect(deps.onCommand).toHaveBeenCalledTimes(4)

    expect(deps.powerSaveBlocker.start).toHaveBeenCalledTimes(1)
    expect(deps.powerSaveBlocker.start).toHaveBeenCalledWith('prevent-app-suspension')

    // 重复 update 不重复注册/不重复启动 blocker
    controller.update(PLAYING)
    controller.update({ ...PLAYING, canPrev: false })
    expect(deps.globalShortcut.register).toHaveBeenCalledTimes(4)
    expect(deps.powerSaveBlocker.start).toHaveBeenCalledTimes(1)

    controller.update({ ...PLAYING, playing: false })
    controller.update({ ...PLAYING, playing: false })
    expect(deps.powerSaveBlocker.stop).toHaveBeenCalledTimes(1)
    expect(deps.powerSaveBlocker.stop).toHaveBeenCalledWith(7)
  })

  it('canRegisterGlobalShortcuts 缺省视为允许注册', () => {
    const { deps, controller } = setup({
      canRegisterGlobalShortcuts: undefined as unknown as ReturnType<typeof makeDeps>['deps']['canRegisterGlobalShortcuts'],
    })
    controller.update(PLAYING)
    expect(deps.globalShortcut.register).toHaveBeenCalledTimes(4)
  })

  it('canRegisterGlobalShortcuts 为 false 时不注册但 blocker 正常；恢复后补注册', () => {
    const gate = vi.fn(() => false)
    const { deps, controller } = setup({ canRegisterGlobalShortcuts: gate })
    controller.update(PLAYING)
    expect(deps.globalShortcut.register).not.toHaveBeenCalled()
    expect(deps.powerSaveBlocker.start).toHaveBeenCalledWith('prevent-app-suspension')

    gate.mockReturnValue(true)
    controller.update(PLAYING)
    expect(deps.globalShortcut.register).toHaveBeenCalledTimes(4)

    // 已注册后门控撤销：注销成功项并重置尝试标记，恢复后再次注册
    gate.mockReturnValue(false)
    controller.update(PLAYING)
    expect(deps.globalShortcut.unregister).toHaveBeenCalledTimes(4)

    gate.mockReturnValue(true)
    controller.update(PLAYING)
    expect(deps.globalShortcut.register).toHaveBeenCalledTimes(8)
    expect(deps.powerSaveBlocker.start).toHaveBeenCalledTimes(1)
  })

  it('部分注册成功时仅注销成功项，dispose 不重复注销且幂等', () => {
    const register = vi.fn((acc: string): boolean => acc === 'MediaPlayPause')
    const { deps, controller } = setup({
      globalShortcut: { register, unregister: vi.fn((_acc: string): void => undefined) },
    })
    controller.update({ hasTrack: true, playing: false, canPrev: true, canNext: true })
    expect(register).toHaveBeenCalledTimes(4)

    controller.update(IDLE)
    expect(deps.globalShortcut.unregister).toHaveBeenCalledTimes(1)
    expect(deps.globalShortcut.unregister).toHaveBeenCalledWith('MediaPlayPause')

    controller.dispose()
    controller.dispose()
    expect(deps.globalShortcut.unregister).toHaveBeenCalledTimes(1)
    expect(deps.powerSaveBlocker.stop).not.toHaveBeenCalled()
  })

  it('全部注册失败时仅告警一次', () => {
    const register = vi.fn((): boolean => false)
    const { deps, controller } = setup({
      globalShortcut: { register, unregister: vi.fn((_acc: string): void => undefined) },
    })
    controller.update(PLAYING)
    controller.update({ ...PLAYING, canPrev: false })
    controller.update(IDLE)
    controller.update(PLAYING)
    expect(register).toHaveBeenCalledTimes(8)
    expect(deps.logWarn).toHaveBeenCalledTimes(1)
  })

  it('dispose 注销已注册项、停止 blocker、以无曲目状态回调，重复调用无副作用', () => {
    const { deps, controller } = setup()
    controller.update(PLAYING)
    controller.dispose()

    expect(deps.globalShortcut.unregister).toHaveBeenCalledTimes(4)
    expect(deps.powerSaveBlocker.stop).toHaveBeenCalledTimes(1)
    expect(deps.powerSaveBlocker.stop).toHaveBeenCalledWith(7)
    expect(deps.onStateChange).toHaveBeenLastCalledWith(IDLE)

    deps.onStateChange.mockClear()
    controller.dispose()
    controller.update(PLAYING)
    expect(deps.globalShortcut.register).toHaveBeenCalledTimes(4)
    expect(deps.globalShortcut.unregister).toHaveBeenCalledTimes(4)
    expect(deps.powerSaveBlocker.start).toHaveBeenCalledTimes(1)
    expect(deps.onStateChange).not.toHaveBeenCalled()
  })

  it('canPrev / canNext 变化时也触发 onStateChange（thumbar 禁用态依赖）', () => {
    const { deps, controller } = setup()
    controller.update(PLAYING)
    expect(deps.onStateChange).toHaveBeenCalledTimes(1)

    controller.update({ ...PLAYING })
    expect(deps.onStateChange).toHaveBeenCalledTimes(1)

    controller.update({ ...PLAYING, canPrev: false })
    expect(deps.onStateChange).toHaveBeenCalledTimes(2)
    expect(deps.onStateChange).toHaveBeenLastCalledWith({ ...PLAYING, canPrev: false })

    controller.update({ ...PLAYING, canPrev: false, canNext: false })
    expect(deps.onStateChange).toHaveBeenCalledTimes(3)
    expect(deps.onStateChange).toHaveBeenLastCalledWith({ ...PLAYING, canPrev: false, canNext: false })
  })
})
