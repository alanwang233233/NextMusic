/**
 * 桌面主进程媒体控制：全局媒体键、防休眠与状态回调。
 *
 * 纯 TS（不 import electron），便于 Vitest 直接单测；
 * Electron 的 globalShortcut / powerSaveBlocker 由 main.ts 按接口注入。
 */
export interface DesktopMediaState {
  hasTrack: boolean
  playing: boolean
  canPrev: boolean
  canNext: boolean
}

export type MediaCommand = 'play' | 'pause' | 'toggle' | 'next' | 'prev' | 'stop'

export interface MediaMainDeps {
  globalShortcut: {
    register(accelerator: string, callback: () => void): boolean
    unregister(accelerator: string): void
  }
  powerSaveBlocker: {
    start(type: 'prevent-app-suspension'): number
    stop(id: number): void
  }
  onStateChange?: (state: DesktopMediaState) => void
  onCommand: (command: MediaCommand, payload?: { positionMs?: number }) => void
  /** 平台/权限门控（macOS 辅助功能未授权时返回 false，退回 Chromium mediaSession） */
  canRegisterGlobalShortcuts?: () => boolean
  logWarn?: (message: string) => void
}

/** 全局媒体键固定映射（顺序即注册顺序） */
export const MEDIA_SHORTCUTS: ReadonlyArray<readonly [accelerator: string, command: MediaCommand]> = [
  ['MediaPlayPause', 'toggle'],
  ['MediaNextTrack', 'next'],
  ['MediaPreviousTrack', 'prev'],
  ['MediaStop', 'stop'],
]

export class MediaController {
  private attempted = false
  private registered = new Set<string>()
  private blockerId: number | null = null
  private disposed = false
  private lastKey = ''
  private warnedNoShortcut = false
  private hasTrack = false

  constructor(private readonly deps: MediaMainDeps) {}

  update(state: DesktopMediaState): void {
    if (this.disposed) return

    // 只有存在曲目且门控允许时占用全局媒体键；不抢其他播放器
    const canShortcut = state.hasTrack && (this.deps.canRegisterGlobalShortcuts?.() ?? true)
    if (canShortcut && !this.attempted) {
      this.attempted = true
      for (const [accelerator, command] of MEDIA_SHORTCUTS) {
        try {
          if (this.deps.globalShortcut.register(accelerator, () => this.deps.onCommand(command))) {
            this.registered.add(accelerator)
          }
        } catch {
          // 单个注册异常按失败处理，继续尝试其余媒体键
        }
      }
      if (this.registered.size === 0 && !this.warnedNoShortcut) {
        this.warnedNoShortcut = true
        this.deps.logWarn?.('全局媒体键注册失败，已退回系统媒体会话（mediaSession）')
      }
    } else if (!canShortcut && this.attempted) {
      this.unregisterAll()
      this.attempted = false
    }

    // 仅在「有曲目且正在播放」时阻止 app 挂起，避免无曲目后台空耗电
    const shouldBlock = state.hasTrack && state.playing
    if (shouldBlock && this.blockerId === null) {
      this.blockerId = this.deps.powerSaveBlocker.start('prevent-app-suspension')
    } else if (!shouldBlock && this.blockerId !== null) {
      this.deps.powerSaveBlocker.stop(this.blockerId)
      this.blockerId = null
    }

    const key = `${state.hasTrack}|${state.playing}|${state.canPrev}|${state.canNext}`
    if (key !== this.lastKey) {
      this.lastKey = key
      this.hasTrack = state.hasTrack
      this.deps.onStateChange?.({ ...state })
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.unregisterAll()
    this.attempted = false
    if (this.blockerId !== null) {
      this.deps.powerSaveBlocker.stop(this.blockerId)
      this.blockerId = null
    }
    if (this.hasTrack) {
      this.hasTrack = false
      this.lastKey = 'false|false|false|false'
      this.deps.onStateChange?.({ hasTrack: false, playing: false, canPrev: false, canNext: false })
    }
  }

  private unregisterAll(): void {
    for (const accelerator of this.registered) {
      this.deps.globalShortcut.unregister(accelerator)
    }
    this.registered.clear()
  }
}
