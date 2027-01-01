import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import type { Song } from '@/types/models'

// vi.mock 工厂提升：安卓原生媒体插件包装以 hoisted 状态整体替换
const androidMock = vi.hoisted(() => {
  const listeners: Record<string, (data: unknown) => void> = {}
  const onAndroidMediaEvent = vi.fn((eventName: string, cb: (data: unknown) => void) => {
    listeners[eventName] = cb
    return vi.fn()
  })
  return {
    listeners,
    updateAndroidMediaState: vi.fn(async (_state: unknown): Promise<void> => undefined),
    stopAndroidSession: vi.fn(async (): Promise<void> => undefined),
    requestAndroidNotificationPermission: vi.fn(async (): Promise<boolean> => false),
    openAndroidBatteryOptimizationSettings: vi.fn(async (): Promise<boolean> => false),
    onAndroidMediaEvent,
  }
})

vi.mock('@/utils/androidMedia', () => androidMock)

// 保留 engine 的纯函数（isTooShort / main302Url 被 precache 使用），仅替换 getEngine
vi.mock('@/player/engine', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/player/engine')>()
  return {
    ...actual,
    getEngine: vi.fn(() => fakeEngine),
  }
})

const fakeEngine = {
  play: vi.fn(async (_song: Song, _level: string, _preloaded?: unknown) =>
    undefined as unknown as Promise<void>),
  togglePlay: vi.fn(),
  pause: vi.fn(),
  resume: vi.fn(),
  seek: vi.fn(),
  setVolume: vi.fn(),
  setOutputDevice: vi.fn(async (_deviceId: string) => undefined),
}

vi.mock('@/api/song', () => ({
  scrobble: vi.fn(async () => ({ code: 200 })),
  // settings 模块加载时注册解灰 provider（song.ts 导出），mock 需覆盖
  bindUnblockProvider: vi.fn(),
  fetchSongDirectUrl: vi.fn(async () => ({ url: '', freeTrialInfo: null })),
  isSongUnblockEnabled: vi.fn(() => false),
}))

vi.mock('@/api/user', () => ({
  likeSong: vi.fn(async () => ({ code: 200 })),
  fetchLikeList: vi.fn(async () => []),
  fetchUserDetail: vi.fn(async () => ({})),
  fetchUserPlaylists: vi.fn(async () => ({ playlists: [], more: false })),
}))

import { usePlayerStore } from '@/stores/player'
import { nextSongPreloader } from '@/player/precache'
import {
  buildAndroidMediaPayload,
  buildWebArtwork,
  createMediaCommandHandler,
  initMediaControls,
} from '@/player/mediaControls'

interface FakeMediaSession {
  metadata: unknown
  playbackState: string
  setActionHandler: ReturnType<typeof vi.fn>
  setPositionState: ReturnType<typeof vi.fn>
}

interface SetupOptions {
  native?: boolean
  mediaSession?: boolean
  electronBridge?: Record<string, unknown>
}

let disposeControls: (() => void) | null = null
let fakeMs: FakeMediaSession | null = null
let handlers: Record<string, ((details?: unknown) => void) | undefined> = {}
let evictSpy: ReturnType<typeof vi.spyOn> | null = null

function makeSong(id: number, overrides: Partial<Song> = {}): Song {
  return {
    id,
    name: `song-${id}`,
    artists: [{ id: id * 10, name: `artist-${id}` }],
    album: { id: id * 100, name: `album-${id}`, picUrl: `http://p1.music.126.net/cover-${id}.jpg` },
    duration: 200_000,
    ...overrides,
  }
}

function setupEnv(options: SetupOptions = {}): { player: ReturnType<typeof usePlayerStore>; ms: FakeMediaSession | null } {
  const globals = globalThis as Record<string, unknown>
  if (options.native) globals.Capacitor = { isNativePlatform: () => true }
  else delete globals.Capacitor

  if (options.mediaSession) {
    handlers = {}
    const ms: FakeMediaSession = {
      metadata: null,
      playbackState: 'none',
      setActionHandler: vi.fn((action: string, cb: ((details?: unknown) => void) | null) => {
        if (cb) handlers[action] = cb
        else delete handlers[action]
      }),
      setPositionState: vi.fn(),
    }
    Object.defineProperty(navigator, 'mediaSession', { value: ms, configurable: true, writable: true })
    globals.MediaMetadata = class {
      init: Record<string, unknown>
      constructor(init: Record<string, unknown>) {
        this.init = init
      }
    }
    fakeMs = ms
  } else {
    delete (navigator as unknown as Record<string, unknown>).mediaSession
    delete globals.MediaMetadata
    fakeMs = null
  }

  if (options.electronBridge) globals.nextmusicDesktop = options.electronBridge
  else delete globals.nextmusicDesktop

  setActivePinia(createPinia())
  disposeControls = initMediaControls()
  return { player: usePlayerStore(), ms: fakeMs }
}

beforeEach(() => {
  vi.clearAllMocks()
  for (const key of Object.keys(androidMock.listeners)) delete androidMock.listeners[key]
  evictSpy = vi.spyOn(nextSongPreloader, 'evictExcept').mockImplementation(() => undefined)
})

afterEach(() => {
  disposeControls?.()
  disposeControls = null
  evictSpy?.mockRestore()
  evictSpy = null
  delete (globalThis as Record<string, unknown>).Capacitor
  delete (globalThis as Record<string, unknown>).nextmusicDesktop
  delete (globalThis as Record<string, unknown>).MediaMetadata
  delete (navigator as unknown as Record<string, unknown>).mediaSession
  fakeMs = null
  handlers = {}
})

describe('纯函数：buildWebArtwork / buildAndroidMediaPayload', () => {
  it('buildWebArtwork：96/192/512 三档、http 升级 https、无封面返回空数组', () => {
    expect(buildWebArtwork('http://p1.music.126.net/a.jpg')).toEqual([
      { src: 'https://p1.music.126.net/a.jpg?param=96y96', sizes: '96x96' },
      { src: 'https://p1.music.126.net/a.jpg?param=192y192', sizes: '192x192' },
      { src: 'https://p1.music.126.net/a.jpg?param=512y512', sizes: '512x512' },
    ])
    expect(buildWebArtwork(undefined)).toEqual([])
  })

  it('buildAndroidMediaPayload：字段与任务 3 插件入参一致', () => {
    setActivePinia(createPinia())
    const player = usePlayerStore()
    player.playQueue([makeSong(1), makeSong(2)], 0)
    player.playing = true
    player.currentTimeMs = 5_000
    expect(buildAndroidMediaPayload(player)).toEqual({
      songId: 1,
      title: 'song-1',
      artist: 'artist-1',
      album: 'album-1',
      artworkUrl: 'https://p1.music.126.net/cover-1.jpg?param=300y300',
      durationMs: 200_000,
      positionMs: 5_000,
      playing: true,
      loading: true,
      canPrev: true,
      canNext: true,
    })
  })
})

describe('Web mediaSession 同步', () => {
  it('有 mediaSession：同步元数据、播放态与进度钳制', async () => {
    const { player, ms } = setupEnv({ mediaSession: true })
    player.playQueue([makeSong(1), makeSong(2)], 0)
    await nextTick()

    const metadata = ms!.metadata as {
      init: { title: string; artist: string; album: string; artwork: { src: string; sizes: string }[] }
    }
    expect(metadata.init.title).toBe('song-1')
    expect(metadata.init.artist).toBe('artist-1')
    expect(metadata.init.album).toBe('album-1')
    expect(metadata.init.artwork.map((a) => a.sizes)).toEqual(['96x96', '192x192', '512x512'])
    expect(metadata.init.artwork.every((a) => a.src.startsWith('https://'))).toBe(true)
    expect(metadata.init.artwork[2]?.src).toBe('https://p1.music.126.net/cover-1.jpg?param=512y512')

    player.playing = true
    await nextTick()
    expect(ms!.playbackState).toBe('playing')

    player.currentTimeMs = 999_999_999
    await nextTick()
    expect(ms!.setPositionState).toHaveBeenLastCalledWith({ duration: 200, position: 200, playbackRate: 1 })
  })

  it('duration 为 0 时不调用 setPositionState', async () => {
    const { player, ms } = setupEnv({ mediaSession: true })
    player.playQueue([makeSong(1, { duration: 0 })], 0)
    await nextTick()
    player.playing = true
    player.currentTimeMs = 5_000
    await nextTick()
    expect(ms!.setPositionState).not.toHaveBeenCalled()
  })

  it('无 mediaSession 环境：不抛错且基本播放正常', async () => {
    const { player, ms } = setupEnv({ mediaSession: false })
    expect(ms).toBeNull()
    player.playQueue([makeSong(1), makeSong(2)], 0)
    await nextTick()
    player.playing = true
    await nextTick()
    player.currentTimeMs = 1_000
    await nextTick()
    expect(player.currentSong?.id).toBe(1)
    expect(player.playing).toBe(true)
    expect(fakeEngine.play).toHaveBeenCalled()
  })

  it('web action handlers 注册并映射到播放器命令', async () => {
    const { player } = setupEnv({ mediaSession: true })
    player.playQueue([makeSong(1), makeSong(2)], 0)
    await nextTick()
    expect(Object.keys(handlers).sort()).toEqual(
      ['nexttrack', 'pause', 'play', 'previoustrack', 'seekbackward', 'seekforward', 'seekto', 'stop'].sort(),
    )

    handlers['nexttrack']?.()
    await nextTick()
    expect(player.currentSong?.id).toBe(2)

    player.currentTimeMs = 50_000
    handlers['seekbackward']?.({ seekOffset: 30 })
    expect(fakeEngine.seek).toHaveBeenLastCalledWith(20_000)
    handlers['seekforward']?.({})
    expect(fakeEngine.seek).toHaveBeenLastCalledWith(60_000)
    handlers['seekto']?.({ seekTime: 12.5 })
    expect(fakeEngine.seek).toHaveBeenLastCalledWith(12_500)
  })

  it('web stop action 停止会话且不复活，重新播放后恢复', async () => {
    const { player, ms } = setupEnv({ native: true, mediaSession: true })
    player.playQueue([makeSong(1), makeSong(2)], 0)
    player.playing = true
    await nextTick()
    const callsBeforeStop = androidMock.updateAndroidMediaState.mock.calls.length
    expect(callsBeforeStop).toBeGreaterThan(0)

    handlers['stop']?.()
    expect(androidMock.stopAndroidSession).toHaveBeenCalledTimes(1)
    expect(player.playing).toBe(false)
    await nextTick()
    expect(ms!.playbackState).toBe('none')
    expect(androidMock.updateAndroidMediaState.mock.calls.length).toBe(callsBeforeStop)

    player.playing = true
    await nextTick()
    expect(androidMock.updateAndroidMediaState.mock.calls.length).toBeGreaterThan(callsBeforeStop)
    expect(ms!.playbackState).toBe('playing')
  })
})

describe('媒体命令分发与 100ms 去重', () => {
  it('同命令 100ms 内去重、不同命令互不吞、未知命令忽略', () => {
    setActivePinia(createPinia())
    const player = usePlayerStore()
    player.playQueue([makeSong(1), makeSong(2), makeSong(3), makeSong(4)], 0)
    player.playing = true
    let fakeNow = 1_000
    const dispatch = createMediaCommandHandler({
      getPlayer: () => player,
      now: () => fakeNow,
      onStop: vi.fn(),
      onSeek: vi.fn(),
    })

    dispatch('next')
    expect(player.index).toBe(1)
    dispatch('next')
    expect(player.index).toBe(1)
    fakeNow += 150
    dispatch('next')
    expect(player.index).toBe(2)
    // 同 100ms 内换命令（next → prev → next）都执行
    dispatch('prev')
    expect(player.index).toBe(1)
    dispatch('next')
    expect(player.index).toBe(2)
    // 未知命令直接忽略
    dispatch('not-a-command')
    expect(player.index).toBe(2)
  })

  it('seek / seekbackward / seekforward 计算目标毫秒并触发 onSeek', () => {
    setActivePinia(createPinia())
    const player = usePlayerStore()
    player.playQueue([makeSong(1), makeSong(2)], 0)
    const onSeek = vi.fn()
    const dispatch = createMediaCommandHandler({ getPlayer: () => player, onStop: vi.fn(), onSeek })
    player.currentTimeMs = 30_000

    dispatch('seekbackward')
    expect(fakeEngine.seek).toHaveBeenLastCalledWith(20_000)
    dispatch('seekbackward', undefined, 30)
    expect(fakeEngine.seek).toHaveBeenLastCalledWith(0)
    dispatch('seekforward', undefined, 30)
    expect(fakeEngine.seek).toHaveBeenLastCalledWith(60_000)
    dispatch('seek', 42_000)
    expect(fakeEngine.seek).toHaveBeenLastCalledWith(42_000)
    expect(onSeek).toHaveBeenCalledTimes(4)

    dispatch('seek', Number.NaN)
    expect(fakeEngine.seek).toHaveBeenCalledTimes(4)
    expect(onSeek).toHaveBeenCalledTimes(4)
  })

  it('play/pause/toggle/stop 映射到播放器', () => {
    setActivePinia(createPinia())
    const player = usePlayerStore()
    player.playQueue([makeSong(1), makeSong(2)], 0)
    let fakeNow = 5_000
    const onStop = vi.fn()
    const dispatch = createMediaCommandHandler({ getPlayer: () => player, now: () => fakeNow, onStop })

    dispatch('play')
    expect(fakeEngine.resume).toHaveBeenCalledTimes(1)
    expect(player.loading).toBe(true)

    player.playing = true
    fakeNow += 150
    dispatch('pause')
    expect(fakeEngine.pause).toHaveBeenCalledTimes(1)
    expect(player.playing).toBe(false)

    fakeNow += 150
    dispatch('toggle')
    expect(fakeEngine.resume).toHaveBeenCalledTimes(2)

    player.playing = true
    fakeNow += 150
    dispatch('toggle')
    expect(fakeEngine.pause).toHaveBeenCalledTimes(2)

    fakeNow += 150
    dispatch('stop')
    expect(fakeEngine.pause).toHaveBeenCalledTimes(3)
    expect(onStop).toHaveBeenCalledTimes(1)
  })

  it('播放/暂停/切换共用去重族：pause 后 50ms 内 toggle/play 被去重，150ms 后正常执行', () => {
    setActivePinia(createPinia())
    const player = usePlayerStore()
    player.playQueue([makeSong(1), makeSong(2)], 0)
    player.playing = true
    let fakeNow = 10_000
    const onStop = vi.fn()
    const dispatch = createMediaCommandHandler({ getPlayer: () => player, now: () => fakeNow, onStop })

    dispatch('pause')
    expect(fakeEngine.pause).toHaveBeenCalledTimes(1)
    expect(player.playing).toBe(false)

    // 双通道毫秒级先后到达：Chromium 发 pause，Electron 全局媒体键发 toggle
    fakeNow += 50
    dispatch('toggle')
    dispatch('play')
    expect(fakeEngine.resume).not.toHaveBeenCalled()
    expect(player.playing).toBe(false)

    // 其他命令族仍互不吞
    dispatch('stop')
    expect(onStop).toHaveBeenCalledTimes(1)

    // 去重窗口过后 toggle 正常恢复
    fakeNow += 150
    dispatch('toggle')
    expect(fakeEngine.resume).toHaveBeenCalledTimes(1)
  })

  it('空队列时 next/prev 不动作', () => {
    setActivePinia(createPinia())
    const player = usePlayerStore()
    const dispatch = createMediaCommandHandler({ getPlayer: () => player, onStop: vi.fn() })
    dispatch('next')
    dispatch('prev')
    expect(player.index).toBe(-1)
  })
})

describe('Android native 同步与事件', () => {
  it('NATIVE：起播同步状态、权限只请求一次、mediaCommand 与 memoryTrim 生效', async () => {
    const { player } = setupEnv({ native: true })
    // 初始状态不得激活会话
    expect(androidMock.updateAndroidMediaState).not.toHaveBeenCalled()
    expect(androidMock.stopAndroidSession).not.toHaveBeenCalled()
    expect(Object.keys(androidMock.listeners).sort()).toEqual(['mediaCommand', 'memoryTrim'])

    player.playQueue([makeSong(1), makeSong(2)], 0)
    await nextTick()
    expect(androidMock.updateAndroidMediaState).toHaveBeenCalled()
    expect(androidMock.updateAndroidMediaState.mock.calls.at(-1)?.[0]).toMatchObject({
      songId: 1,
      title: 'song-1',
      artist: 'artist-1',
      album: 'album-1',
      artworkUrl: 'https://p1.music.126.net/cover-1.jpg?param=300y300',
      canPrev: true,
      canNext: true,
      playing: false,
    })
    expect(androidMock.requestAndroidNotificationPermission).toHaveBeenCalledTimes(1)

    // 切歌：状态再推，权限不重复请求
    player.next()
    await nextTick()
    expect(androidMock.updateAndroidMediaState.mock.calls.at(-1)?.[0]).toMatchObject({ songId: 2, title: 'song-2' })
    expect(androidMock.requestAndroidNotificationPermission).toHaveBeenCalledTimes(1)

    // 通知栏暂停命令
    player.playing = true
    await nextTick()
    androidMock.listeners['mediaCommand']?.({ command: 'pause' })
    expect(player.playing).toBe(false)
    expect(fakeEngine.pause).toHaveBeenCalledTimes(1)

    // 内存压力回收：清理当前曲以外的预载并复位标记
    player.preloadedNextFor = 2
    androidMock.listeners['memoryTrim']?.({ level: 40 })
    expect(evictSpy).toHaveBeenCalledWith(2)
    expect(player.preloadedNextFor).toBe(0)

    // 低级别事件不触发回收
    player.preloadedNextFor = 2
    androidMock.listeners['memoryTrim']?.({ level: 10 })
    expect(evictSpy).toHaveBeenCalledTimes(1)
    expect(player.preloadedNextFor).toBe(2)
  })

  it('非 native：不推安卓状态、不注册安卓事件', async () => {
    const { player } = setupEnv({ mediaSession: true })
    player.playQueue([makeSong(1), makeSong(2)], 0)
    await nextTick()
    player.playing = true
    await nextTick()
    expect(androidMock.updateAndroidMediaState).not.toHaveBeenCalled()
    expect(androidMock.stopAndroidSession).not.toHaveBeenCalled()
    expect(androidMock.requestAndroidNotificationPermission).not.toHaveBeenCalled()
    expect(androidMock.onAndroidMediaEvent).not.toHaveBeenCalled()
  })

  it('停止会话不复活：stop 后状态变更不再推安卓，重新播放才恢复', async () => {
    const { player, ms } = setupEnv({ native: true, mediaSession: true })
    player.playQueue([makeSong(1), makeSong(2)], 0)
    player.playing = true
    await nextTick()
    const callsBeforeStop = androidMock.updateAndroidMediaState.mock.calls.length
    expect(callsBeforeStop).toBeGreaterThan(0)
    expect(androidMock.stopAndroidSession).not.toHaveBeenCalled()

    androidMock.listeners['mediaCommand']?.({ command: 'stop' })
    expect(player.playing).toBe(false)
    expect(androidMock.stopAndroidSession).toHaveBeenCalledTimes(1)
    await nextTick()
    expect(ms!.playbackState).toBe('none')
    const callsAfterStop = androidMock.updateAndroidMediaState.mock.calls.length
    expect(callsAfterStop).toBe(callsBeforeStop)

    // 改 loading / 进度触发 watcher：会话不复活
    player.loading = true
    await nextTick()
    player.currentTimeMs = 12_345
    await nextTick()
    expect(androidMock.updateAndroidMediaState.mock.calls.length).toBe(callsAfterStop)
    expect(androidMock.stopAndroidSession).toHaveBeenCalledTimes(1)

    // 用户重新起播：会话恢复
    player.playing = true
    await nextTick()
    expect(androidMock.updateAndroidMediaState.mock.calls.length).toBeGreaterThan(callsAfterStop)
    expect(ms!.playbackState).toBe('playing')

    // 会话恢复后切歌重新激活推送
    player.next()
    await nextTick()
    expect(androidMock.updateAndroidMediaState.mock.calls.at(-1)?.[0]).toMatchObject({ songId: 2 })
  })
})

describe('Electron 桥', () => {
  it('同步媒体状态、转发媒体命令、stop 后 hasTrack=false', async () => {
    let electronCb: ((command: string, payload?: { positionMs?: number }) => void) | undefined
    const updateMediaState = vi.fn()
    const onMediaCommand = vi.fn((cb: (command: string, payload?: { positionMs?: number }) => void) => {
      electronCb = cb
    })
    const bridge = {
      mainApiBase: '',
      setGeneralUnblock: vi.fn(async () => true),
      updateMediaState,
      onMediaCommand,
    }
    const { player } = setupEnv({ electronBridge: bridge })
    expect(onMediaCommand).toHaveBeenCalledTimes(1)

    player.playQueue([makeSong(1), makeSong(2)], 0)
    await nextTick()
    expect(updateMediaState).toHaveBeenLastCalledWith({ hasTrack: true, playing: false, canPrev: true, canNext: true })

    player.playing = true
    await nextTick()
    expect(updateMediaState).toHaveBeenLastCalledWith({ hasTrack: true, playing: true, canPrev: true, canNext: true })

    electronCb?.('next')
    await nextTick()
    expect(player.currentSong?.id).toBe(2)

    electronCb?.('stop')
    await nextTick()
    expect(player.playing).toBe(false)
    expect(updateMediaState).toHaveBeenLastCalledWith({ hasTrack: false, playing: false, canPrev: true, canNext: true })
  })
})

describe('App 挂载', () => {
  it('App.vue 在 setup 中初始化媒体控制并注册卸载清理', () => {
    const source = readFileSync(resolve(process.cwd(), 'src/App.vue'), 'utf-8')
    expect(source).toContain("import { initMediaControls } from '@/player/mediaControls'")
    expect(source).toContain('onUnmounted(initMediaControls())')
  })
})
