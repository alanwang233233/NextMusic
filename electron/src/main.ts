/**
 * NextMusic 桌面主进程。
 *
 * 安全基线：contextIsolation + sandbox + 禁 nodeIntegration；协议处理器防路径穿越；
 * 外链一律走系统浏览器（deny 新窗口）；仅放行 media 权限（音频设备枚举需要）。
 */
import {
  app,
  BrowserWindow,
  globalShortcut,
  ipcMain,
  nativeImage,
  powerSaveBlocker,
  protocol,
  session,
  shell,
  systemPreferences,
} from 'electron'
import path from 'node:path'
import { readFile } from 'node:fs/promises'
import { startApiServer, probeFreePort } from './apiServer'
import { registerAuthStoreIpc } from './authStore'
import { MediaController, type DesktopMediaState } from './mediaController'
import { nextIconDataUrl, pauseIconDataUrl, playIconDataUrl, prevIconDataUrl } from './mediaIcons'

/** app 协议承载 dist 静态资源（standard+secure 使其成为安全上下文，fetch/媒体可用）；必须 ready 前注册 */
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'app',
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true },
  },
])

// 桌面端放宽自动播放策略（纯 Web 版依赖用户手势，桌面版无此限制）
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required')

// 单实例：防止双开导致两份内嵌 API 服务与共享 tmpdir 引导文件竞争
if (!app.requestSingleInstanceLock()) {
  app.quit()
}

// dist 定位基于编译产物自身位置（electron/dist/main.cjs 的上两级），
// 打包后 __dirname 位于 app.asar 内同样成立；app.getAppPath() 在非打包直启时
// 返回脚本目录（electron/dist）而非仓库根，会导致 404 白屏
const DIST_DIR = path.resolve(__dirname, '../../dist')
const MAIN_API_BASE_FLAG = '--nextmusic-main-api-base='

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json',
  '.txt': 'text/plain; charset=utf-8',
}

/** app://nextmusic/<path> → dist/<path>；无扩展名回退 index.html（SPA 路由），防路径穿越 */
function serveDist(request: Request): Promise<Response> {
  let urlPath: string
  try {
    urlPath = decodeURIComponent(new URL(request.url).pathname)
  } catch {
    return Promise.resolve(new Response('Bad Request', { status: 400 }))
  }
  const filePath = path.normalize(path.join(DIST_DIR, urlPath))
  if (!filePath.startsWith(DIST_DIR + path.sep) && filePath !== DIST_DIR) {
    return Promise.resolve(new Response('Forbidden', { status: 403 }))
  }
  const hasExtension = path.extname(filePath) !== ''
  return readFile(filePath)
    .then((body) => new Response(body, { headers: { 'content-type': MIME_TYPES[path.extname(filePath)] ?? 'application/octet-stream' } }))
    .catch(() => {
      if (hasExtension) return new Response('Not Found', { status: 404 })
      // SPA 回退：非资源路径一律交 index.html（等价 vercel rewrites）
      return readFile(path.join(DIST_DIR, 'index.html'))
        .then((body) => new Response(body, { headers: { 'content-type': MIME_TYPES['.html'] } }))
        .catch(() => new Response('Not Found', { status: 404 }))
    })
}

let mainWindow: BrowserWindow | null = null
let quitting = false
// 媒体控制单例（整个 app 生命周期，不在 createWindow 内重复创建）
let mediaController: MediaController | null = null
let latestMediaState: DesktopMediaState = { hasTrack: false, playing: false, canPrev: false, canNext: false }

/** 向当前可用窗口发送媒体命令（媒体键 / Windows 缩略图按钮） */
function sendMediaCommand(command: string): void {
  const win = mainWindow
  if (win && !win.isDestroyed()) win.webContents.send('desktop:media-command', command)
}

/** Windows 任务栏缩略图按钮：有曲目展示 上一首/播放暂停/下一首，无曲目清空；其余平台不处理 */
function syncThumbar(): void {
  if (process.platform !== 'win32') return
  const win = mainWindow
  if (!win || win.isDestroyed()) return
  try {
    const state = latestMediaState
    if (!state.hasTrack) {
      win.setThumbarButtons([])
      return
    }
    win.setThumbarButtons([
      {
        tooltip: '上一首',
        icon: nativeImage.createFromDataURL(prevIconDataUrl),
        flags: state.canPrev ? ['enabled'] : ['disabled'],
        click: () => sendMediaCommand('prev'),
      },
      {
        tooltip: state.playing ? '暂停' : '播放',
        icon: nativeImage.createFromDataURL(state.playing ? pauseIconDataUrl : playIconDataUrl),
        flags: ['enabled'],
        click: () => sendMediaCommand('toggle'),
      },
      {
        tooltip: '下一首',
        icon: nativeImage.createFromDataURL(nextIconDataUrl),
        flags: state.canNext ? ['enabled'] : ['disabled'],
        click: () => sendMediaCommand('next'),
      },
    ])
  } catch {
    // 窗口销毁过程中设置缩略图按钮可能抛错，忽略
  }
}

// 打包后图标随 dist 进 asar；开发模式（desktop:dev 只起 vite dev server，不产出 dist）回退仓库 assets
const windowIcon = app.isPackaged
  ? path.join(DIST_DIR, 'icons', 'icon-512.png')
  : path.resolve(__dirname, '../../assets/icon.png')

function createWindow(mainApiBase: string): void {
  const win = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 960,
    minHeight: 640,
    show: false,
    // Windows/Linux 窗口与任务栏图标（macOS 由打包 icns 决定）
    icon: windowIcon,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // 最小化/隐藏窗口时不节流渲染层（避免切歌、预载与定时对表被降频）
      backgroundThrottling: false,
      additionalArguments: [`${MAIN_API_BASE_FLAG}${mainApiBase}`],
    },
  })
  mainWindow = win
  // 窗口重建时若仍有曲目（如 macOS 关窗隐藏后重新激活）立即同步缩略图按钮
  if (latestMediaState.hasTrack) syncThumbar()

  // 外链一律走系统浏览器（含 SettingsView target=_blank 与下载 external 回退）
  win.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url)
    return { action: 'deny' }
  })
  // 阻止页面内导航到外部地址
  win.webContents.on('will-navigate', (event, url) => {
    const allowed = url.startsWith('app://') || url === process.env.VITE_DEV_SERVER_URL
    if (!allowed) {
      event.preventDefault()
      void shell.openExternal(url)
    }
  })

  // 仅放行 media 权限：音频输出设备枚举/标签需要；其余默认拒绝
  const appSession = win.webContents.session
  appSession.setPermissionRequestHandler((_wc, permission, callback) => callback(permission === 'media'))
  appSession.setPermissionCheckHandler((_wc, permission) => permission === 'media')

  const devServerUrl = process.env.VITE_DEV_SERVER_URL
  if (devServerUrl) {
    void win.loadURL(devServerUrl)
  } else {
    // 必须加载根路径：历史模式路由读 pathname，加载 /index.html 会命中 404 兜底路由（页面不存在）
    void win.loadURL('app://nextmusic/')
  }
  win.once('ready-to-show', () => {
    win.show()
    syncThumbar()
  })
  // mac 关窗隐藏到后台（音乐继续播放），菜单栏/Dock 重新激活时显示
  win.on('close', (event) => {
    if (process.platform === 'darwin' && !quitting) {
      event.preventDefault()
      win.hide()
    }
  })
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null
  })
}

function focusExistingWindow(): void {
  if (!mainWindow) return
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
}

app.on('second-instance', focusExistingWindow)

app.whenReady().then(async () => {
  protocol.handle('app', serveDist)
  registerAuthStoreIpc()

  // 媒体控制：全局媒体键（按曲目动态注册）、防休眠、Windows 缩略图按钮；IPC 仅注册一次
  mediaController = new MediaController({
    globalShortcut,
    powerSaveBlocker,
    // macOS 未授权辅助功能时不注册全局媒体键（不弹授权窗），交给 Chromium mediaSession
    canRegisterGlobalShortcuts: () =>
      process.platform !== 'darwin' || systemPreferences.isTrustedAccessibilityClient(false),
    onStateChange: (state) => {
      latestMediaState = state
      syncThumbar()
    },
    onCommand: (command) => sendMediaCommand(command),
    logWarn: (message) => console.warn('[nextmusic]', message),
  })

  ipcMain.on('desktop:media-state', (_event, payload: unknown) => {
    if (!payload || typeof payload !== 'object') return
    const p = payload as Record<string, unknown>
    if (typeof p.hasTrack !== 'boolean' || typeof p.playing !== 'boolean') return
    mediaController?.update({
      hasTrack: p.hasTrack,
      playing: p.playing,
      canPrev: p.canPrev !== false,
      canNext: p.canNext !== false,
    })
  })

  ipcMain.handle('desktop:set-general-unblock', (_event, enabled: unknown) => {
    process.env.ENABLE_GENERAL_UNBLOCK = enabled === true ? 'true' : 'false'
    return enabled === true
  })

  let mainApiBase = ''
  try {
    const port = await probeFreePort()
    const handle = await startApiServer(port)
    mainApiBase = `http://127.0.0.1:${handle.port}`
  } catch (err) {
    // 启动失败仍开窗：渲染层三级解析兜底报「本地 API 服务未就绪」
    console.error('[nextmusic] 内嵌 API 服务启动失败', err)
  }
  createWindow(mainApiBase)

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow(mainApiBase)
    } else {
      focusExistingWindow()
    }
  })
})

app.on('before-quit', () => {
  quitting = true
})

// 退出时注销全局媒体键、停止防休眠并按无曲目状态清空任务栏缩略图按钮
app.on('will-quit', () => {
  mediaController?.dispose()
  mediaController = null
})

app.on('window-all-closed', () => {
  // darwin 关窗仅隐藏（见 createWindow close 拦截），理论上不触发；其余平台退出
  if (process.platform !== 'darwin') app.quit()
})
