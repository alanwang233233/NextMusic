import { getCookie, requireMainApiBase } from '@/api/http'
import { fetchSongDirectUrl, isSongUnblockEnabled } from '@/api/song'
import type { Song, UrlSource } from '@/types/models'

/** 播放降级链：0) 预缓存命中 1) 302 端点 2) JSON 直链（解灰开启时，携带 unblock） */
export type AttemptKind = 'main302' | 'mainJson' | 'preloaded'

export const ATTEMPT_CHAIN: AttemptKind[] = ['main302']

export function attemptSource(kind: AttemptKind, preloaded?: UrlResolution): UrlSource {
  if (kind === 'preloaded') return preloaded?.source ?? 'main302'
  return kind
}

/**
 * 构造 302 端点地址（audio 直接跟随 302 到音频直链）。
 * 登录 cookie 需要一并携带，否则登录用户拿不到所选音质等级对应的直链。
 */
export function main302Url(songId: number, level: string): string {
  const base = requireMainApiBase()
  const params = new URLSearchParams({ id: String(songId), level, timestamp: String(Date.now()) })
  const cookie = getCookie()
  if (cookie) params.set('cookie', cookie)
  return `${base}/song/url/v1/302?${params.toString()}`
}

/** 元数据时长是否过短（试听片段判定）：期望 >= 30s 且实际 < 期望 × 0.65 */
export function isTooShort(expectedMs: number, actualSec: number): boolean {
  if (!expectedMs || expectedMs < 30_000) return false
  return actualSec < (expectedMs / 1000) * 0.65
}

export interface UrlResolution {
  url: string
  source: UrlSource
}

/**
 * 对单次尝试求值：
 * - main302：直接返回 302 地址，由 audio 元数据校验
 * - mainJson：主 API JSON 直链（解灰开启时服务端尝试换取完整音频）；试听片段或无链接则推进下一候选
 */
export async function resolveAttempt(kind: AttemptKind, song: Song, level: string): Promise<UrlResolution> {
  if (kind === 'mainJson') {
    const direct = await fetchSongDirectUrl(song.id, level)
    if (!direct.url || direct.freeTrialInfo) {
      throw new Error('JSON 直链不可用（试听片段或无链接）')
    }
    return { url: direct.url, source: 'mainJson' }
  }
  return { url: main302Url(song.id, level), source: attemptSource(kind) }
}

export interface EngineCallbacks {
  onResolved: (resolution: UrlResolution) => void
  /** 全部尝试失败 */
  onFailed: (reason: string) => void
  onPlaying: () => void
  onPaused: () => void
  onEnded: () => void
  onTimeUpdate: (currentTimeMs: number, durationMs: number) => void
  /** 缓冲状态变化：true 表示正在缓冲 */
  onBufferingChange?: (buffering: boolean) => void
}

/**
 * 播放引擎：持有唯一的 audio 元素。
 * play() 触发降级链，事件（error / loadedmetadata 时长校验）驱动下一步尝试。
 */
export class PlayerEngine {
  audio: HTMLAudioElement
  private callbacks: EngineCallbacks
  private chain: AttemptKind[] = []
  private chainIndex = 0
  private currentSong: Song | null = null
  private level: string = 'exhigh'
  private token = 0
  /** 当前尝试赋给 audio 的地址，用于识别旧资源残留的媒体事件 */
  private pendingUrl: string | null = null
  /** 已对当前 token 上报过失败的标记，避免链路耗尽后重复回调 */
  private failedToken = 0
  /** 合并同一 tick 内的多次推进请求（play() 拒绝与 error 事件竞争） */
  private advanceTimer: number | undefined
  /** 预缓存命中的地址（本次播放的第 0 步） */
  private preloadedFirst: UrlResolution | null = null
  /** 用户主动暂停标记：暂停期间异步解析/媒体事件不得起播或推进降级链 */
  private userPaused = false

  constructor(callbacks: EngineCallbacks) {
    this.callbacks = callbacks
    this.audio = new Audio()
    this.audio.preload = 'auto'
    this.audio.addEventListener('error', () => {
      // 旧歌曲/旧尝试残留的 error 事件、或用户暂停期间不应推进当前的降级链
      if (this.userPaused || !this.isEventForCurrentAttempt()) return
      this.requestAdvance('音频加载失败')
    })
    this.audio.addEventListener('loadedmetadata', () => {
      if (this.userPaused || !this.isEventForCurrentAttempt()) return
      const duration = this.audio.duration
      if (Number.isFinite(duration) && this.currentSong && isTooShort(this.currentSong.duration, duration)) {
        this.advance('音源时长过短（试听片段）')
      }
    })
    this.audio.addEventListener('playing', () => {
      // 暂停/停止后排队到达的 playing 不得把播放态翻回 true（防止会话被重新激活）
      if (this.userPaused) return
      this.onPlaybackResumed()
    })
    this.audio.addEventListener('canplay', () => {
      // 数据就绪只清缓冲，不代表真正开始播放（暂停期间或自动播放被拒时也会派发 canplay）
      if (!this.isEventForCurrentAttempt()) return
      this.callbacks.onBufferingChange?.(false)
    })
    this.audio.addEventListener('pause', () => this.callbacks.onPaused())
    this.audio.addEventListener('ended', () => this.callbacks.onEnded())
    this.audio.addEventListener('waiting', () => {
      // 旧资源残留的 waiting 不应触发当前歌的缓冲逻辑
      if (!this.isEventForCurrentAttempt()) return
      this.callbacks.onBufferingChange?.(true)
    })
    this.audio.addEventListener('timeupdate', () => {
      this.callbacks.onTimeUpdate(this.audio.currentTime * 1000, this.audio.duration * 1000)
    })
  }

  get current(): Song | null {
    return this.currentSong
  }

  get activeSource(): UrlSource | null {
    return this.activeSourceValue
  }

  private activeSourceValue: UrlSource | null = null

  /** 媒体事件是否属于当前尝试（currentSrc 与刚赋值的地址一致才算） */
  private isEventForCurrentAttempt(): boolean {
    if (!this.pendingUrl) return false
    const currentSrc = this.audio.currentSrc
    return !currentSrc || currentSrc === this.pendingUrl
  }

  /** 缓冲恢复（开始播放或数据就绪） */
  private onPlaybackResumed(): void {
    this.callbacks.onBufferingChange?.(false)
    this.callbacks.onPlaying()
  }

  /**
   * 开始播放歌曲（触发降级链）。
   * @param preloaded 预缓存命中的地址，作为第 0 步直接使用，失败后继续常规链路
   */
  async play(song: Song, level: string, preloaded?: UrlResolution): Promise<void> {
    const myToken = ++this.token
    this.userPaused = false
    this.currentSong = song
    this.level = level
    this.preloadedFirst = preloaded ?? null
    // 解灰开启时在常规链路后追加 JSON 直链候选（携带 unblock=true，服务端尝试换取完整音频）
    this.chain = [
      ...(preloaded ? ['preloaded' as AttemptKind] : []),
      ...ATTEMPT_CHAIN,
      ...(isSongUnblockEnabled() ? (['mainJson'] as AttemptKind[]) : []),
    ]
    this.chainIndex = 0
    this.activeSourceValue = null
    this.pendingUrl = null
    window.clearTimeout(this.advanceTimer)
    this.callbacks.onBufferingChange?.(false)
    await this.runChain(myToken, '开始播放')
  }

  private async runChain(token: number, failureReason: string): Promise<void> {
    if (token !== this.token) return
    if (this.chainIndex >= this.chain.length) {
      if (token === this.token && this.failedToken !== this.token) {
        this.failedToken = this.token
        this.callbacks.onFailed(failureReason)
      }
      return
    }
    const kind = this.chain[this.chainIndex]
    try {
      let resolution: UrlResolution
      if (kind === 'preloaded' && this.preloadedFirst) {
        resolution = this.preloadedFirst
      } else {
        resolution = await resolveAttempt(kind, this.currentSong!, this.level)
      }
      if (token !== this.token) return
      this.activeSourceValue = resolution.source
      this.callbacks.onResolved(resolution)
      this.pendingUrl = resolution.url
      this.audio.src = resolution.url
      // 解析期间用户已暂停（或切歌）：只挂 src 不起播，等待 resume() 或新歌接管
      if (token !== this.token || this.userPaused) return
      await this.audio.play().catch((err: DOMException) => {
        // 自动播放策略拒绝不属于音源问题：保留已加载的 src，等待用户交互后再播
        if (err && (err.name === 'NotAllowedError' || err.name === 'AbortError')) {
          this.callbacks.onPaused()
          return
        }
        this.requestAdvance('浏览器拒绝了播放请求')
      })
    } catch (err) {
      if (token !== this.token) return
      const reason = err instanceof Error ? err.message : String(err)
      this.advance(reason)
    }
  }

  /**
   * 请求推进降级链。play() 拒绝与 error 事件可能对同一次尝试同时触发，
   * 合并到下一个 tick 只推进一次。
   */
  private requestAdvance(reason: string): void {
    const tokenAtRequest = this.token
    window.clearTimeout(this.advanceTimer)
    this.advanceTimer = window.setTimeout(() => {
      if (tokenAtRequest !== this.token) return
      this.advance(reason)
    }, 0)
  }

  /** 当前尝试失败，推进到下一步 */
  private advance(reason: string): void {
    if (this.userPaused) return
    if (this.chainIndex >= this.chain.length - 1) {
      if (this.failedToken !== this.token) {
        this.failedToken = this.token
        this.callbacks.onFailed(reason)
      }
      return
    }
    this.chainIndex++
    const token = this.token
    void this.runChain(token, reason)
  }

  /** 幂等暂停：置 userPaused 并取消待执行的链路推进，阻止异步解析恢复后起播 */
  pause(): void {
    this.userPaused = true
    window.clearTimeout(this.advanceTimer)
    this.audio.pause()
  }

  /**
   * 幂等恢复：尚未解析出地址、或当前 token 的链路已耗尽（失败地址不可再播）则重新走链路，
   * 已挂可用 src 则直接起播当前曲
   */
  resume(): void {
    this.userPaused = false
    if (this.currentSong && (!this.pendingUrl || this.failedToken === this.token)) {
      void this.play(this.currentSong, this.level, this.preloadedFirst ?? undefined)
      return
    }
    void this.audio.play().catch((err: DOMException) => {
      if (err && err.name === 'NotAllowedError') this.callbacks.onPaused()
    })
  }

  togglePlay(): void {
    if (this.audio.paused) this.resume()
    else this.pause()
  }

  seek(ms: number): void {
    if (Number.isFinite(this.audio.duration)) {
      this.audio.currentTime = Math.min(Math.max(ms / 1000, 0), this.audio.duration)
    }
  }

  setVolume(v: number): void {
    this.audio.volume = Math.min(Math.max(v, 0), 1)
  }

  /**
   * 切换音频输出设备（Chromium setSinkId，桌面版设备切换入口使用）。
   * 'default'/空串映射为 ''（系统默认）；sink 设置持久于 audio 元素，切歌无需重设。
   * 不支持 setSinkId 的环境（部分浏览器/jsdom）抛明确错误，由调用方提示。
   */
  async setOutputDevice(deviceId: string): Promise<void> {
    const sinkId = deviceId === 'default' || deviceId === '' ? '' : deviceId
    if (typeof this.audio.setSinkId !== 'function') {
      throw new Error('当前环境不支持切换播放设备')
    }
    await this.audio.setSinkId(sinkId)
  }
}

let engine: PlayerEngine | null = null

/** 惰性创建（浏览器环境才可 new Audio） */
export function getEngine(callbacks: EngineCallbacks): PlayerEngine {
  if (!engine) engine = new PlayerEngine(callbacks)
  return engine
}

export function resetEngineForTest(): void {
  engine = null
}

/** 已创建的引擎实例（不触发创建；设备切换等播放无关操作用） */
export function getExistingEngine(): PlayerEngine | null {
  return engine
}
