/**
 * 安卓原生媒体控制插件（Task 3 `NextMusicMedia`）的渲染层包装。
 *
 * 设计取舍：
 * - 纯 Web / 桌面环境完全没有原生插件，所有写调用先经 `isCapacitorNative()` 短路，零副作用；
 * - 原生调用异常一律吞掉（仅 warn），媒体控制失败不得影响播放主流程；
 * - `onAndroidMediaEvent` 的注册是异步的（`addListener` 返回 Promise），disposer 在
 *   handle 到达前被调用时，等 handle 解析出来后立刻 `remove()`，避免监听泄漏。
 */
import { registerPlugin } from '@capacitor/core'
import { isCapacitorNative } from '@/utils/mobile'

/** 与原生 `NextMusicMediaPlugin.updateState` 入参一致（字段名一一对应） */
export interface AndroidMediaStatePayload {
  songId: number
  title: string
  artist: string
  album: string
  artworkUrl: string
  durationMs: number
  positionMs: number
  playing: boolean
  loading: boolean
  canPrev: boolean
  canNext: boolean
}

interface NextMusicMediaPlugin {
  updateState(options: AndroidMediaStatePayload): Promise<void>
  stopSession(): Promise<void>
  requestNotificationPermission(): Promise<{ granted?: boolean }>
  openBatteryOptimizationSettings(): Promise<{ opened?: boolean }>
  addListener(eventName: string, cb: (data: unknown) => void): Promise<{ remove: () => Promise<void> }>
}

const NativeMedia = registerPlugin<NextMusicMediaPlugin>('NextMusicMedia')

const LOG_TAG = '[nextmusic] 原生媒体插件调用失败'

/** 同步播放状态到原生前台服务（非 native 时短路） */
export async function updateAndroidMediaState(state: AndroidMediaStatePayload): Promise<void> {
  if (!isCapacitorNative()) return
  try {
    await NativeMedia.updateState(state)
  } catch (err) {
    console.warn(LOG_TAG, err)
  }
}

/** 停止原生媒体会话（通知移除、服务停止）；非 native 时短路 */
export async function stopAndroidSession(): Promise<void> {
  if (!isCapacitorNative()) return
  try {
    await NativeMedia.stopSession()
  } catch (err) {
    console.warn(LOG_TAG, err)
  }
}

/** 请求通知权限（Android 13+）；非 native 或异常返回 false */
export async function requestAndroidNotificationPermission(): Promise<boolean> {
  if (!isCapacitorNative()) return false
  try {
    const result = await NativeMedia.requestNotificationPermission()
    return result?.granted === true
  } catch (err) {
    console.warn(LOG_TAG, err)
    return false
  }
}

/** 打开电池优化设置页；非 native 或异常返回 false */
export async function openAndroidBatteryOptimizationSettings(): Promise<boolean> {
  if (!isCapacitorNative()) return false
  try {
    const result = await NativeMedia.openBatteryOptimizationSettings()
    return result?.opened === true
  } catch (err) {
    console.warn(LOG_TAG, err)
    return false
  }
}

/**
 * 监听原生事件（`mediaCommand` / `memoryTrim`）。
 * 返回 disposer；非 native 时返回 no-op 且不调用 addListener。
 */
export function onAndroidMediaEvent(
  eventName: 'mediaCommand' | 'memoryTrim',
  cb: (data: unknown) => void,
): () => void {
  if (!isCapacitorNative()) return () => {}
  let disposed = false
  let handle: { remove: () => Promise<void> } | null = null
  NativeMedia.addListener(eventName, cb)
    .then((h) => {
      handle = h
      // 注册完成前已被释放：立即移除，避免监听泄漏
      if (disposed) void h.remove()
    })
    .catch((err) => {
      console.warn(LOG_TAG, err)
    })
  return () => {
    disposed = true
    if (handle) void handle.remove()
  }
}
