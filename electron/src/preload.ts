/**
 * 预加载脚本（sandbox 模式，仅 contextBridge + ipcRenderer）。
 * 经 additionalArguments 接收主进程内嵌 API 地址，同步 string 注入渲染层，
 * 保证渲染层既有同步链路（requireMainApiBase / main302Url）无需异步化。
 * 登录态快照在 preload 阶段经 sendSync 一次性取回（早于任何渲染层脚本执行）。
 */
import { contextBridge, ipcRenderer } from 'electron'

const MAIN_API_BASE_FLAG = '--nextmusic-main-api-base='

const flag = process.argv.find((arg) => arg.startsWith(MAIN_API_BASE_FLAG))
const mainApiBase = flag ? flag.slice(MAIN_API_BASE_FLAG.length) : ''

const persistedAuthRaw = (() => {
  try {
    return ipcRenderer.sendSync('desktop:auth-get') as unknown
  } catch {
    return null
  }
})()

const persistedAuth = (() => {
  if (typeof persistedAuthRaw !== 'string' || !persistedAuthRaw) return undefined
  try {
    return JSON.parse(persistedAuthRaw)
  } catch {
    return undefined
  }
})()

contextBridge.exposeInMainWorld('nextmusicDesktop', {
  mainApiBase,
  persistedAuth,
  setGeneralUnblock: (enabled: boolean) => ipcRenderer.invoke('desktop:set-general-unblock', enabled),
  // 渲染层必须传 JSON 字符串（reactive Proxy 过不了 contextBridge 克隆），主进程侧再校验
  setPersistedAuth: (raw: string) => ipcRenderer.invoke('desktop:auth-set', raw),
  // 媒体状态同步到主进程（全局媒体键 / Windows 任务栏缩略按钮 / 防休眠）；校验在 main 侧
  updateMediaState: (state: { hasTrack: boolean; playing: boolean; canPrev: boolean; canNext: boolean }) => {
    ipcRenderer.send('desktop:media-state', state)
  },
  // 主进程媒体命令（媒体键 / 缩略图按钮）回调；不返回函数，避免依赖 contextBridge 返回值代理
  onMediaCommand: (callback: (command: string, payload?: { positionMs?: number }) => void) => {
    ipcRenderer.on('desktop:media-command', (_event, command: string, payload?: { positionMs?: number }) =>
      callback(command, payload),
    )
  },
})
