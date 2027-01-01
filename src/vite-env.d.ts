/// <reference types="vite/client" />

declare module '*.vue' {
  import type { DefineComponent } from 'vue'
  const component: DefineComponent<Record<string, never>, Record<string, never>, unknown>
  export default component
}

interface ImportMetaEnv {
  readonly VITE_MAIN_API?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}

/** 构建期注入的当前提交短哈希（vite define；git 不可用时为 unknown） */
declare const __APP_COMMIT__: string

/**
 * Electron 桌面版由 preload 注入的桥接（纯 Web 环境不存在该对象）。
 * mainApiBase 为本地 api-enhanced 服务地址；服务启动失败时为空串。
 * 安卓版由 src/utils/mobile.ts 构造同形状桥（platform: 'android'）。
 */
interface DesktopBridge {
  mainApiBase: string
  /** 平台标记：安卓桥显式携带；Electron preload 不设置，缺省视为桌面 */
  platform?: 'desktop' | 'android'
  setGeneralUnblock(enabled: boolean): Promise<boolean>
  /** 主进程持久化的登录态快照（启动期同步注入；纯 Web / 无快照时为 undefined） */
  persistedAuth?: unknown
  /** 登录态镜像到主进程文件（userData/nextmusic-auth.json）；载荷为 JSON 字符串。
   * 可选：安卓桥不注入（Android WebView localStorage 为沙盒内持久存储），缺省即跳过镜像 */
  setPersistedAuth?(raw: string): Promise<boolean>
  /** 媒体状态同步到主进程（Windows 缩略图工具栏 / 系统媒体卡片）；可选：安卓桥与旧 preload 不注入 */
  updateMediaState?(state: { hasTrack: boolean; playing: boolean; canPrev: boolean; canNext: boolean }): void
  /** 主进程媒体命令（媒体键 / 缩略图按钮）回调；可选：安卓桥与旧 preload 不注入 */
  onMediaCommand?(callback: (command: string, payload?: { positionMs?: number }) => void): void
}

interface Window {
  nextmusicDesktop?: DesktopBridge
}
