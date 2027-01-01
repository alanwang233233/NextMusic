/**
 * 渲染层统一媒体控制（Web / PWA / Electron / Android 共用）。
 *
 * - 所有事件来源（navigator.mediaSession action、安卓原生 mediaCommand、Electron
 *   desktop:media-command）统一走 `createMediaCommandHandler`，离散命令 100ms 同源去重
 *   （吸收双通道在同一物理按键上的重复触发）；
 * - 会话活跃标记 `sessionActive`：起播/切歌激活；显式 `stop` 置回 false，期间即使
 *   currentSong 非 null 也不再推安卓状态、不重启服务，直到切歌或再次起播；
 * - `initMediaControls()` 幂等：重复调用先执行上一次的清理，App setup 调一次并注册卸载清理。
 */
import { watch } from 'vue'
import { artistsText, withImageSize } from '@/api/normalize'
import { nextSongPreloader } from '@/player/precache'
import { usePlayerStore } from '@/stores/player'
import { getDesktopBridge } from '@/utils/desktop'
import { isCapacitorNative } from '@/utils/mobile'
import {
  onAndroidMediaEvent,
  requestAndroidNotificationPermission,
  stopAndroidSession,
  updateAndroidMediaState,
  type AndroidMediaStatePayload,
} from '@/utils/androidMedia'
import type { Song } from '@/types/models'

type PlayerStore = ReturnType<typeof usePlayerStore>
type MediaSessionLike = Navigator['mediaSession']

/** Web MediaMetadata 封面三档尺寸（与平台约定一致） */
const WEB_ARTWORK_SIZES = [96, 192, 512] as const
/** 原生通知栏封面尺寸 */
const ANDROID_ARTWORK_SIZE = 300
/** 离散命令同源去重窗口（毫秒） */
const COMMAND_DEDUP_MS = 100
/** 进度同步节流：Web 约 1 秒一次，安卓约 5 秒一次（原生 PlaybackState 自行推算进度） */
const WEB_POSITION_THROTTLE_MS = 1_000
const ANDROID_POSITION_THROTTLE_MS = 5_000
/** 安卓内存压力阈值：UI 隐藏（20）或后台/更低内存（>=40）时回收下一曲预缓存 */
const MEMORY_TRIM_UI_HIDDEN = 20
const MEMORY_TRIM_BACKGROUND = 40
/** 未提供快进快退偏移时的默认步长（秒） */
const DEFAULT_SEEK_OFFSET_SEC = 10

/**
 * 离散命令去重键（按族归一）：play/pause/toggle 为同一物理“播放暂停”键的不同后缀
 * （Chromium mediaSession 发 play/pause，Electron 全局媒体键发 toggle），共用一族；
 * next/prev/stop 各自独立
 */
const DISCRETE_COMMAND_KEYS = new Map<string, string>([
  ['play', 'transport-playpause'],
  ['pause', 'transport-playpause'],
  ['toggle', 'transport-playpause'],
  ['next', 'next'],
  ['prev', 'prev'],
  ['stop', 'stop'],
])
const SEEK_COMMANDS = new Set(['seek', 'seekbackward', 'seekforward'])
const WEB_ACTIONS: MediaSessionAction[] = [
  'play',
  'pause',
  'previoustrack',
  'nexttrack',
  'seekto',
  'seekbackward',
  'seekforward',
  'stop',
]
const ACTION_TO_COMMAND: Partial<Record<MediaSessionAction, string>> = {
  play: 'play',
  pause: 'pause',
  previoustrack: 'prev',
  nexttrack: 'next',
  stop: 'stop',
}

export interface WebArtwork {
  src: string
  sizes: string
}

/** Web MediaMetadata 封面列表：96/192/512 三档，无地址的档位不放入数组 */
export function buildWebArtwork(picUrl?: string): WebArtwork[] {
  const out: WebArtwork[] = []
  for (const size of WEB_ARTWORK_SIZES) {
    const src = withImageSize(picUrl, size)
    if (src) out.push({ src, sizes: `${size}x${size}` })
  }
  return out
}

/** 组装安卓原生 updateState 载荷（无当前曲时返回零值载荷，调用方通常已在有曲时调用） */
export function buildAndroidMediaPayload(player: PlayerStore): AndroidMediaStatePayload {
  const song = player.currentSong
  const canSwitch = player.queue.length > 1
  if (!song) {
    return {
      songId: 0,
      title: '',
      artist: '',
      album: '',
      artworkUrl: '',
      durationMs: 0,
      positionMs: 0,
      playing: false,
      loading: false,
      canPrev: false,
      canNext: false,
    }
  }
  return {
    songId: song.id,
    title: song.name,
    artist: artistsText(song),
    album: song.album?.name ?? '',
    artworkUrl: withImageSize(song.album?.picUrl, ANDROID_ARTWORK_SIZE) ?? '',
    durationMs: player.durationMs || song.duration || 0,
    positionMs: Math.max(0, player.currentTimeMs || 0),
    playing: player.playing,
    loading: player.loading,
    canPrev: canSwitch,
    canNext: canSwitch,
  }
}

export interface MediaCommandHandlerOptions {
  getPlayer: () => PlayerStore
  /** 注入时钟（默认 Date.now），便于单测去重窗口 */
  now?: () => number
  /** 显式停止（通知划掉 / 媒体停止键）：调用方负责置会话状态、停原生服务与 Web 状态 */
  onStop: () => void
  /** 任意 seek 成功后立即刷新位置状态（Web 进度与安卓位置对表） */
  onSeek?: () => void
}

/**
 * 共享媒体命令分发器：`command` 为平台无关命令名；
 * `positionMs` 仅 `seek` 使用（绝对位置，毫秒）；`seekOffsetSec` 仅 `seekbackward/seekforward` 使用（秒）。
 */
export function createMediaCommandHandler(
  options: MediaCommandHandlerOptions,
): (command: string, positionMs?: number, seekOffsetSec?: number) => void {
  const now = options.now ?? (() => Date.now())
  let lastKey: string | null = null
  let lastAt = 0

  return (command: string, positionMs?: number, seekOffsetSec?: number): void => {
    const dedupKey = DISCRETE_COMMAND_KEYS.get(command)
    if (dedupKey) {
      const at = now()
      if (lastKey === dedupKey && at - lastAt < COMMAND_DEDUP_MS) return
      lastKey = dedupKey
      lastAt = at
    } else if (!SEEK_COMMANDS.has(command)) {
      // 未知命令直接忽略，不占用去重窗口
      return
    }

    const player = options.getPlayer()
    switch (command) {
      case 'play':
        if (!player.playing) player.resume()
        break
      case 'pause':
        player.pause()
        break
      case 'toggle':
        if (player.playing || player.loading) player.pause()
        else player.resume()
        break
      case 'next':
        if (player.queue.length) player.next()
        break
      case 'prev':
        if (player.queue.length) player.prev()
        break
      case 'stop':
        // 先暂停再通知调用方置会话状态（同步执行，确保微任务 flush 前 sessionActive 已 false）
        player.pause()
        options.onStop()
        break
      case 'seek':
        if (typeof positionMs === 'number' && Number.isFinite(positionMs)) {
          player.seekToMs(positionMs)
          options.onSeek?.()
        }
        break
      case 'seekbackward':
      case 'seekforward': {
        const offsetSec =
          typeof seekOffsetSec === 'number' && Number.isFinite(seekOffsetSec) && seekOffsetSec > 0
            ? seekOffsetSec
            : DEFAULT_SEEK_OFFSET_SEC
        const deltaMs = offsetSec * 1000 * (command === 'seekforward' ? 1 : -1)
        player.seekToMs(player.currentTimeMs + deltaMs)
        options.onSeek?.()
        break
      }
      default:
        break
    }
  }
}

/** 模块级当前清理函数：重复 init 先清理上一次（避免双 watcher / 双监听） */
let activeCleanup: (() => void) | null = null

/**
 * 初始化统一媒体控制（App setup 调用一次），返回清理函数（App onUnmounted 调用）。
 * 重复调用会先执行上一次清理。
 */
export function initMediaControls(): () => void {
  activeCleanup?.()

  const player = usePlayerStore()
  const ms: MediaSessionLike | undefined =
    typeof navigator !== 'undefined' && navigator.mediaSession ? navigator.mediaSession : undefined
  const bridge = getDesktopBridge()

  // 会话状态
  let sessionActive = false
  let androidSessionStarted = false
  let permissionRequested = false
  let lastTrackId = -1
  let lastWebPosAt = 0
  let lastAndroidPosAt = 0
  let explicitlyStopped = false
  let disposed = false

  const eventDisposers: (() => void)[] = []
  const registeredActions: MediaSessionAction[] = []

  const setWebPlaybackState = (state: MediaSessionPlaybackState): void => {
    if (!ms) return
    try {
      ms.playbackState = state
    } catch {
      /* 忽略 */
    }
  }

  /** Web 播放态：无曲或会话已停止为 none；播放中 playing；其余 paused */
  const syncPlaybackState = (): void => {
    const state: MediaSessionPlaybackState =
      !player.currentSong || !sessionActive ? 'none' : player.playing ? 'playing' : 'paused'
    setWebPlaybackState(state)
  }

  /** Web 进度：duration 有限且 >0 才上报，position 钳制到 [0, duration] */
  const syncPositionState = (): void => {
    if (!ms || typeof ms.setPositionState !== 'function') return
    const duration = (player.durationMs || player.currentSong?.duration || 0) / 1000
    if (!Number.isFinite(duration) || duration <= 0) return
    const position = Math.min(Math.max((player.currentTimeMs || 0) / 1000, 0), duration)
    try {
      ms.setPositionState({ duration, position, playbackRate: 1 })
    } catch {
      /* 忽略 */
    }
  }

  /** Web 元数据：曲目变化时同步（无 MediaMetadata 构造器时跳过，绝不抛出） */
  const syncMetadata = (): void => {
    if (!ms) return
    const song: Song | null = player.currentSong
    try {
      if (!song || typeof MediaMetadata === 'undefined') {
        ms.metadata = null
        return
      }
      ms.metadata = new MediaMetadata({
        title: song.name,
        artist: artistsText(song),
        album: song.album?.name ?? '',
        artwork: buildWebArtwork(song.album?.picUrl),
      })
    } catch {
      /* 忽略 */
    }
  }

  /** 主动向原生推一次状态（仅 native 且会话有效） */
  const pushAndroidState = (): void => {
    if (!isCapacitorNative() || !sessionActive || explicitlyStopped || !player.currentSong) return
    androidSessionStarted = true
    void updateAndroidMediaState(buildAndroidMediaPayload(player))
    if (!permissionRequested) {
      permissionRequested = true
      void requestAndroidNotificationPermission()
    }
  }

  /** 向 Electron 桥推媒体状态（无桥或 preload 未暴露该成员时跳过） */
  const pushElectronState = (): void => {
    if (typeof bridge?.updateMediaState !== 'function') return
    const canSwitch = player.queue.length > 1
    bridge.updateMediaState({
      hasTrack: Boolean(player.currentSong && sessionActive && !explicitlyStopped),
      playing: player.playing,
      canPrev: canSwitch,
      canNext: canSwitch,
    })
  }

  /** 显式停止：置会话停止、停原生会话、Web 播放态 none（不依赖异步 watcher） */
  const onStop = (): void => {
    sessionActive = false
    explicitlyStopped = true
    if (androidSessionStarted || isCapacitorNative()) {
      androidSessionStarted = false
      void stopAndroidSession()
    }
    setWebPlaybackState('none')
    pushElectronState()
  }

  const onSeek = (): void => {
    syncPositionState()
    if (isCapacitorNative() && sessionActive && !explicitlyStopped && player.currentSong) {
      lastAndroidPosAt = Date.now()
      void updateAndroidMediaState(buildAndroidMediaPayload(player))
    }
  }

  const handler = createMediaCommandHandler({ getPlayer: () => player, onStop, onSeek })

  // 主状态 watcher：曲目身份 / 播放态 / 加载态 / 队列长度
  const stopMainWatcher = watch(
    [
      () => player.currentSong?.id ?? 0,
      () => player.playing,
      () => player.loading,
      () => player.queue.length,
    ],
    (newVals) => {
      const id = newVals[0] ?? 0
      // 曲目 id 变化且非 0（含从 0 首次出现）或开始播放：建立/恢复媒体会话
      if ((id !== 0 && id !== lastTrackId) || player.playing) {
        sessionActive = true
        explicitlyStopped = false
      }
      if (id !== lastTrackId) {
        lastTrackId = id
        syncMetadata()
      }
      syncPlaybackState()
      syncPositionState()

      if (isCapacitorNative()) {
        if (sessionActive && !explicitlyStopped && player.currentSong) {
          pushAndroidState()
        } else if (androidSessionStarted) {
          androidSessionStarted = false
          void stopAndroidSession()
        }
      }
      pushElectronState()
    },
    { immediate: true },
  )

  // 位置 watcher：Web 约 1 秒节流；安卓播放中约 5 秒对表一次
  const stopPositionWatcher = watch(
    () => player.currentTimeMs,
    () => {
      const now = Date.now()
      if (now - lastWebPosAt >= WEB_POSITION_THROTTLE_MS) {
        lastWebPosAt = now
        syncPositionState()
      }
      if (
        isCapacitorNative() &&
        sessionActive &&
        !explicitlyStopped &&
        player.playing &&
        player.currentSong &&
        now - lastAndroidPosAt >= ANDROID_POSITION_THROTTLE_MS
      ) {
        lastAndroidPosAt = now
        void updateAndroidMediaState(buildAndroidMediaPayload(player))
      }
    },
  )

  // Web action handlers：逐项 try/catch（浏览器可能不支持个别 action）
  if (ms && typeof ms.setActionHandler === 'function') {
    for (const action of WEB_ACTIONS) {
      try {
        ms.setActionHandler(action, (details?: MediaSessionActionDetails) => {
          if (disposed) return
          const mapped = ACTION_TO_COMMAND[action]
          if (mapped) {
            handler(mapped)
            return
          }
          if (action === 'seekto') {
            const seekTime = details?.seekTime
            if (typeof seekTime === 'number' && Number.isFinite(seekTime)) handler('seek', seekTime * 1000)
            return
          }
          if (action === 'seekbackward' || action === 'seekforward') {
            handler(action, undefined, details?.seekOffset)
          }
        })
        registeredActions.push(action)
      } catch {
        /* 忽略不支持的 action */
      }
    }
  }

  // 安卓原生事件：仅 native 注册
  if (isCapacitorNative()) {
    eventDisposers.push(
      onAndroidMediaEvent('mediaCommand', (data) => {
        if (disposed) return
        const payload = data as { command?: unknown; positionMs?: unknown } | null | undefined
        if (typeof payload?.command === 'string') {
          handler(payload.command, typeof payload.positionMs === 'number' ? payload.positionMs : undefined)
        }
      }),
    )
    eventDisposers.push(
      onAndroidMediaEvent('memoryTrim', (data) => {
        if (disposed) return
        const raw = typeof data === 'number' ? data : (data as { level?: unknown } | null | undefined)?.level
        const level = typeof raw === 'number' ? raw : Number.NaN
        if (!Number.isFinite(level)) return
        if (level !== MEMORY_TRIM_UI_HIDDEN && level < MEMORY_TRIM_BACKGROUND) return
        const current = player.currentSong
        if (current) nextSongPreloader.evictExcept(current.id)
        player.preloadedNextFor = 0
      }),
    )
  }

  // Electron 媒体命令（preload 注入；纯 Web 无此成员）
  if (typeof bridge?.onMediaCommand === 'function') {
    bridge.onMediaCommand((command, payload) => {
      if (disposed) return
      const positionMs = typeof payload?.positionMs === 'number' ? payload.positionMs : undefined
      handler(command, positionMs)
    })
  }

  const cleanup = (): void => {
    disposed = true
    stopMainWatcher()
    stopPositionWatcher()
    for (const dispose of eventDisposers.splice(0)) {
      try {
        dispose()
      } catch {
        /* 忽略 */
      }
    }
    if (ms) {
      for (const action of registeredActions.splice(0)) {
        try {
          ms.setActionHandler(action, null)
        } catch {
          /* 忽略 */
        }
      }
      try {
        ms.metadata = null
      } catch {
        /* 忽略 */
      }
      setWebPlaybackState('none')
    }
    if (activeCleanup === cleanup) activeCleanup = null
  }
  activeCleanup = cleanup
  return cleanup
}
