# TMPDIR 硬编码修复、安卓后台存活与全平台原生媒体控件设计

日期：2026-12-27
状态：待用户批准
输入：`docs/ANDROID-RUNTIME-ISSUES.md`（问题 1 硬编码路径、问题 3 被杀后台、问题 4 全平台媒体控件）

## 1. 意图与目标

1. 彻底移除 `/data/data/...` 硬编码绝对路径，使应用双开、系统分身、工作资料（Work Profile）、多用户（userId != 0）下内嵌 Node 服务可正常写入临时文件并启动。
2. 让安卓后台播放具备合规存活能力：原生前台服务（`mediaPlayback`）、MediaSession、`MediaStyle` 媒体通知、按需 `PARTIAL_WAKE_LOCK`、前台服务/通知/唤醒锁权限与通知权限处理、国产 ROM 省电设置引导，以及低内存时的低风险预缓存释放；同时建立系统媒体控件桥。
3. 在 Web / PWA、Electron 桌面、Android 原生壳三端都显示可用的系统媒体控件（标题/歌手/封面/进度/播放态 + 播放/暂停/上一首/下一首/进度跳转/快进快退）。

## 2. 非目标与反目标

非目标：
- 不把播放迁移到 ExoPlayer / Media3 `Player`（保留 WebView `<audio>` 与既有 302→JSON 降级链、预缓存语义）。
- 不卸载或替换内嵌 Node 中间层，不重编 Node 运行时，不改 `libnode.so`。
- 不申请 `REQUEST_IGNORE_BATTERY_OPTIMIZATIONS`（Play 政策限制严格，改用系统电池优化设置页引导，无需权限）。
- 不实现 Linux 自绘 MPRIS 服务、macOS Touch Bar、Dock 菜单或系统托盘（避免与 Chromium 自带 MediaSession 冲突导致双响应）。
- 不修复报告中的其他问题（16KB 页大小、冷启动全量拷贝、`timestamp` 缓存击穿等）。

反目标：
- 无曲目/无播放会话时全局抢占系统媒体键（会影响 Spotify/浏览器等其他播放器）。
- 通知栏按钮点击无响应、切歌连跳两首（PendingIntent 标识冲突或双通道重复消费同一指令）。
- 暂停后仍长期持有 WakeLock 造成耗电；或因为进程被杀而残留无法消除的通知/孤立前台服务。
- 纯 Web / 组件测试环境因未定义的 Capacitor 插件方法抛异常或弹出权限框。

## 3. 约束

- minSdk 24、targetSdk/compileSdk 36；Java 源码兼容 Java 21（`capacitor.build.gradle`）。
- 不新增 npm 运行时依赖；Capacitor 包保持 devDependencies（防 electron-builder 塞进 asar）。
- Android 原生侧优先使用平台框架 `android.media.session.MediaSession` 与 `android.app.Notification.MediaStyle`：不新增 Gradle 依赖、离线缓存友好。
- 禁止 emoji；UI 文案与提交信息中文，提交遵循 Conventional Commits；提交前 `npm run typecheck`、`npm test`、`npm run build` 通过，Electron 改动另跑 `npm run typecheck:electron`。
- 跑过 `mobile:build` / `desktop:build` 后 `dist` 为内嵌模式，跑 Web E2E 前必须重新 `npm run build`（见 AGENTS.md）。
- 不碰 `bun.lock`，不夹带工作区已有未跟踪文档（如 `docs/ANDROID-RUNTIME-ISSUES.md` 与旧 specs/plans）；只显式 `git add` 本次文件。

## 4. 调研结论与证据

### 4.1 代码核实

- `src/utils/mobile.ts:36` 定义 `NODE_TMPDIR = '/data/data/cn.nextmusic.app/files/nodejs/tmp'`，`:82` `nodePlugin.start({ env: { TMPDIR: NODE_TMPDIR } })`。
- 插件原生链：`CapacitorNodeJS.java:108-113` 取 `context.getFilesDir()`/`context.getCacheDir()` 并传 `cachePath` 给 `nodeProcess.start(...)`；`NodeProcess.java:32` 先 `Os.setenv("TMPDIR", cachePath, true)`（这里已是当前用户正确 cacheDir），随后 `native-lib.cpp` 对 JS `env` 逐个 `setenv(..., 1)`，把 `TMPDIR` 覆盖成主用户硬编码路径。
- 插件内建模块 `android/src/main/assets/builtin_modules/bridge/dist/index.cjs`：`getDataPath()` 读取 `process.env['DATADIR']`，插件设为 `<filesDir>/nodejs/data`（`CapacitorNodeJS.java:172`），天然按 Android 用户隔离；且 Node 进程内 `os.tmpdir()` 在 bootstrap 期缓存，必须覆写 `require('os').tmpdir`（`mobile-node/src/index.ts` 现有做法保留）。
- 安卓 `AndroidManifest.xml` 仅有 `INTERNET`；`MainActivity.java` 仅 `BridgeActivity` 空壳；无 Service、MediaSession、WakeLock、通知渠道或插件。
- `src/player/engine.ts` 只有 `togglePlay()` / `seek(ms)` / `seek`；`src/stores/player.ts` 有 `togglePlay/next/prev/seekTo(ratio)`，缺少幂等的 `pause/resume` 与按毫秒 seek 入口（`togglePlay` 对正在 loading 的曲目可能误触发重播，见 `engine.ts:227`）。
- Electron `electron/src/main.ts` 无媒体键/任务栏按钮/powerSaveBlocker；`preload.ts` 只暴露 `mainApiBase/persistedAuth/setGeneralUnblock/setPersistedAuth`。
- Capacitor 8 插件注册：`BridgeActivity.registerPlugin(Class)` 调 `bridgeBuilder.addPlugin`，须在 `super.onCreate` 前调用；手动注册的类同样进入 `PluginHandle` 列表并由 `JSExport.getPluginJS` 输出到 `window.Capacitor.PluginHeaders`。JS 侧 `@capacitor/core` 的 `registerPlugin('NextMusicMedia')` 可拿到原生代理及 `addListener`（基类 `Plugin.addListener`/`notifyListeners` 已内建）。权限别名机制见 `Plugin.requestPermissionForAlias` 与 `@PermissionCallback`。
- `android-36` SDK 实测 `javap`：`android.app.Notification$MediaStyle` 的无参构造、`setMediaSession(MediaSession.Token)`、`setShowActionsInCompactView(int...)` 均未标 Deprecated（仅 `MediaStyle(Builder)` 构造器弃用）；`android.media.session.MediaSession` 本身未弃用（仅两个 FLAG 常量与旧 `setMediaButtonReceiver(PendingIntent)` 弃用）；`PlaybackState.Builder.setState(int,long,float,long)` 可用。

### 4.2 外部官方文档与最佳实践

- Android 前台服务类型：<https://developer.android.com/develop/background-work/services/fgs/service-types>
  - `mediaPlayback` 需 `FOREGROUND_SERVICE` + `FOREGROUND_SERVICE_MEDIA_PLAYBACK` 权限，manifest 声明 `foregroundServiceType="mediaPlayback"`，调用 `startForeground` 传 `FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK`，运行时前置条件无（不需要额外运行时权限）。
- Android 15 行为变更：<https://developer.android.com/about/versions/15/behavior-changes-15>
  - 6 小时超时仅针对 `dataSync` 和新增的 `mediaProcessing`，**不包含 `mediaPlayback`**；`BOOT_COMPLETED` 不能启动 `mediaPlayback`（本设计只由用户点击播放、应用在前台时启动，不受影响）。
- Android 17 后台音频收紧（前瞻性约束）：<https://developer.android.google.cn/about/versions/17/changes/bg-audio>
  - 后台音频必须处于可见 Activity 或运行非 `SHORT_SERVICE` 前台服务；target 37 还需 WIU（while-in-use）能力；官方建议"在应用仍处前台、由用户发起播放时启动 `mediaPlayback` FGS"，缓冲等短暂中断期间保持 FGS 存活。因此首次播放/切歌时即在应用前台启动 FGS，缓冲/暂停状态不反复启停 FGS。
- Android 13 通知运行时权限与媒体豁免：<https://developer.android.com/develop/ui/compose/notifications/notification-permission>
  - 与 MediaSession 关联的通知享有豁免（即使拒绝 POST_NOTIFICATIONS 也能显示在媒体控件区域）；但声明 `POST_NOTIFICATIONS` 并在首次播放申请一次可保证抽屉可见性与后续一致性，同时提供手动授权入口能力。
- 媒体模板与锁屏/快捷设置：<https://developer.android.google.cn/design/ui/mobile/guides/home-screen/notifications?hl=zh-cn>、<https://developer.android.com/about/versions/lollipop/android-5.0-changes>
  - "如需显示在快捷设置区域，请创建包含有效 MediaSession 令牌的 MediaStyle 通知"；`MediaStyle` 必须绑定 `MediaSession.getSessionToken()`；`setVisibility(VISIBILITY_PUBLIC)` 才能在安全锁屏上显示控件；频道 `IMPORTANCE_LOW`、无声音震动、`CATEGORY_TRANSPORT`。
- MediaSession 与媒体键路由：<https://d.android.com/training/tv/playback/media-session>、<https://developer.android.com/media/legacy/media-buttons>
  - 播放时 `setActive(true)` 并同步 `PlaybackState`（含 `ACTION_*` 有效动作集合、position、speed、updateTime）与 `MediaMetadata`；Android 8+ 对非活跃会话若无媒体按钮接收器会丢弃事件，因此本会话在曲目存在期间（含暂停）保持 active，仅当曲目清空/会话停止/服务销毁时 `setActive(false)` 并 `release()`。
  - `FLAG_HANDLES_MEDIA_BUTTONS` 与 `FLAG_HANDLES_TRANSPORT_CONTROLS` 自 API 26 已废弃且不再使用，无需调用；默认 `onMediaButtonEvent` 已把按键分发给 `onPlay/onPause/onSkipToNext/...`。
- WakeLock 与 WebView 后台音频实践：WakeLock 不能替代前台服务（无 FGS 时国产 ROM 冻结进程、Doze 限制网络依旧发生）；应在 FGS 存活前提下按播放状态持有 `PARTIAL_WAKE_LOCK`，暂停/停止/销毁时释放，不持屏幕常亮锁。
- 国产 ROM 省电策略：厂商级冻结/休眠无法单靠代码完全关闭，设置页应提供跳转系统「电池优化」设置页的入口让用户设「无限制」（`Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS`）。
- Media Session API：<https://developer.chrome.com/blog/media-session>、<https://googlechrome.github.io/samples/media-session/audio.html>
  - 控件按钮只有设置了 `setActionHandler` 才显示；`setPositionState` 在 Chrome 81+，duration 必须为正有限值，position 须在 [0, duration] 内；部分 action 不支持时 `setActionHandler` 可能抛错，需逐个 try/catch。
- Capacitor 自定义原生插件官方文档：<https://capacitor-docs-zh.vercel.app/docs/android/custom-code>（本地插件、`MainActivity.onCreate` 中 `registerPlugin` 先于 `super.onCreate`、JS `registerPlugin<T>`）。
- Electron 官方文档：
  - globalShortcut <https://electronjs.org/docs/latest/api/global-shortcut>：支持 `MediaPlayPause/MediaNextTrack/MediaPreviousTrack/MediaStop`；macOS 10.14+ 媒体键未授权辅助功能时 `register` 返回 false（文档所列全局限权）；Wayland 走 portal（Electron 45 默认开启 `GlobalShortcutsPortal`），冲突/不支持时返回 false；`will-quit` 必须注销。
  - powerSaveBlocker <https://electron.atom.io/zh/docs/latest/api/power-save-blocker>：音频播放使用 `prevent-app-suspension`（允许息屏），音频暂停即停止，播放视频才用 `prevent-display-sleep`。
  - Windows 缩略图工具栏 <https://electronjs.org/zh/docs/latest/tutorial/windows-taskbar> 与 `ThumbarButton`：最多 7 个按钮，`setThumbarButtons([])` 清除，按钮图标支持 PNG（用 `nativeImage.createFromDataURL` 内嵌，避免打包路径差异）。
  - Electron 45 源码核实（`shell/browser/feature_list.cc`）：Electron 未默认把 `HardwareMediaKeyHandling` / `MediaSessionService` 加入 `disable-features`，因此渲染层 `navigator.mediaSession` 可经 Chromium 正常暴露给 Windows SMTC / macOS Now Playing / Linux MPRIS。自绘 MPRIS 反而会造成双媒体会话冲突，不做。

## 5. 方案比较与已选方案

### 5.1 安卓架构

- 方案 A（选用）：保留 WebView `<audio>` 播放，新增本地 Capacitor 插件 `NextMusicMedia` + 原生前台 Service，Service 持有平台 `MediaSession` + 平台 `Notification.MediaStyle` 通知 + `PARTIAL_WAKE_LOCK`，JS 为主控状态源。
  - 优点：保留全部既有播放降级链、预缓存与音频设备/解灰逻辑；不新增 Gradle/npm 依赖；通过 FGS 类型权限与 WakeLock 获得后台优先级，通过 MediaSession token + MediaStyle 通知同时解决媒体控件与后台存活；改动可控、可构建验证。
  - 缺点：双运行时内存体量仍在（靠 FGS 优先级 + onTrimMemory 释放非当前预缓存缓解，不做架构级去 Node）。
- 方案 B（未选）：Media3 `MediaSessionService` + ExoPlayer 原生播放。
  - 原生音频播放是 Google 首推路径，但要替换 `<audio>` 引擎、重写 302/JSON 降级链、预缓存 Blob 交接与试听判定，并新增 media3 依赖，回归面极大；且报告问题 2/4 并不要求本轮替换音频内核。
- 方案 C（未选）：仅写权限和空 Service、无 MediaSession 状态同步。
  - 没有媒体按钮回调和专辑信息，不满足第 2、3 项目标，且不符合 mediaPlayback 语义。

MediaSession 具体实现选型：选用框架 `android.media.session.MediaSession` + 框架 `Notification.MediaStyle` 而非 Media3 `MediaSession` 或已弃用的 `MediaSessionCompat/NotificationCompat.MediaStyle`——因为音频不在原生 `Player` 内，Media3 需要额外实现/包装 `Player`；框架 `MediaSession` 本身未弃用且平台 `MediaStyle` 关键 API 未弃用，零新增依赖即可满足通知栏、锁屏与快捷设置媒体卡片。

### 5.2 Electron 方案

- 方案 A（选用）：渲染层统一 `navigator.mediaSession`（负责 OS 级 Now Playing / SMTC / MPRIS 卡片与元数据、进度）+ Electron 主进程按曲目状态动态注册 `globalShortcut` 媒体键兜底（负责无焦点后台按键）、Windows `setThumbarButtons`、播放期 `powerSaveBlocker('prevent-app-suspension')`、`webPreferences.backgroundThrottling: false`。
  - 动态注册的意义：只有存在当前曲目时占用全局媒体键，曲目清空/退出即注销，不抢其他播放器；macOS 辅助功能未授权导致注册失败时只记录日志，不弹阻断弹窗（OS 卡片仍由 Chromium mediaSession 提供）。
- 方案 B（未选）：原生 MPRIS（`mpris-service`）/ macOS MediaRemote / 第三方原生模块 + 托盘常驻。额外原生依赖、平台打包与冲突风险高，非目标。

### 5.3 TMPDIR 方案

唯一合理方案：渲染层 `start()` 不传 `env.TMPDIR`，让插件原生 `NodeProcess` 使用 `context.getCacheDir()` 设置的 per-user `TMPDIR`；Node 入口以 `process.env.TMPDIR` 为第一来源、`bridge.getDataPath()` 下 `tmp` 子目录为兜底，继续覆写 `os.tmpdir()`。不再硬编码任何 `/data/data/...` 路径。

## 6. 详细设计

### 6.1 问题 1：TMPDIR 与 Node 入口

**`src/utils/mobile.ts`**
- 删除 `NODE_TMPDIR` 常量并更新顶部/方法注释（说明 `os.tmpdir()` 的缓存由 node 入口覆写 `os.tmpdir` 解决，而非靠硬编码 env）。
- 调用改为 `nodePlugin.start().catch(...)`（不传 `env`；Java 侧 `nodeEnv` 只含默认 `DATADIR`/`NODE_PATH`，`NodeProcess.start` 设置的 `TMPDIR` 不再被覆盖）。
- `DesktopBridge` 伪装桥结构、就绪超时、迟到恢复逻辑保持不变。

**`mobile-node/src/tmpdir.ts`（新建，纯函数便于 TDD）**
```ts
import path from 'node:path'

export function resolveTmpDir(envTmpdir: string | undefined, dataPath: string | undefined): string {
  const fromEnv = envTmpdir?.trim()
  if (fromEnv) return fromEnv
  const base = dataPath?.trim()
  if (base) return path.join(base, 'tmp')
  throw new Error('无法确定内嵌 Node 的临时目录（TMPDIR 与 DATADIR 均缺失）')
}
```
（`bridge.getDataPath()` 返回 `<filesDir>/nodejs/data/tmp`，插件已创建 data 目录，`mkdirSync(..., { recursive: true })` 幂等安全；路径完全来自运行时环境，不含 userId。）

**`mobile-node/src/index.ts`**
- `resolveBridge` 扩展返回 `{ channel, getDataPath?: () => string }`：成功时从 `require('bridge')` 同时取 `channel` 与可选 `getDataPath`；宿主冒烟垫片 `getDataPath` 为 undefined。
- `main()` 中 `const tmpDir = resolveTmpDir(process.env.TMPDIR, safeGetDataPath())`（`getDataPath` 抛错时捕获当 undefined，若 env TMPDIR 已存在仍能用），随后 `mkdirSync(tmpDir, { recursive: true })` 并保留 `osModule.tmpdir = () => tmpDir` 覆写，置于 `require` api-enhanced 之前。
- 更新文件头注释与 `AGENTS.md` 第 49-50 行中过时的 TMPDIR 描述（删掉"TMPDIR 必须由 start options env 注入"的错误表述，改为"原生按 cacheDir 设 TMPDIR + Node 覆写 os.tmpdir"）。

### 6.2 问题 2 & 3A：安卓前台服务、MediaSession、WakeLock、权限与桥接

#### A. Manifest 与资源

`AndroidManifest.xml` 增加：
```xml
<uses-permission android:name="android.permission.FOREGROUND_SERVICE" />
<uses-permission android:name="android.permission.FOREGROUND_SERVICE_MEDIA_PLAYBACK" />
<uses-permission android:name="android.permission.POST_NOTIFICATIONS" />
<uses-permission android:name="android.permission.WAKE_LOCK" />
```
`application` 内声明：
```xml
<service
    android:name="cn.nextmusic.app.media.PlaybackService"
    android:exported="false"
    android:foregroundServiceType="mediaPlayback" />
```
不需要 `<receiver>`（会话在曲目存在期间持续 active，直接走 MediaSession 回调；`android:exported="false"` 防止外部应用显式拉起服务）。

新增资源：
- `android/app/src/main/res/drawable/ic_stat_music.xml`：纯白音符 vector drawable（单色 alpha 图标，无 emoji）。
- `android/app/src/main/res/values/strings.xml`：通知渠道名称 `media_playback_channel_name`（如 `"音乐播放"`）等静态字符串。
- 动作按钮图标使用系统自带 drawable（`android.R.drawable.ic_media_previous` / `ic_media_play` / `ic_media_pause` / `ic_media_next`）或本地白色 vector，避免额外生成位图资源；代码中用 `Notification.Action.Builder(android.graphics.drawable.Icon.createWithResource(...), title, pendingIntent)`（该构造器与 `Notification.Builder.addAction(Action)` 均未弃用）。

#### B. `MainActivity.java`
```java
@Override
public void onCreate(Bundle savedInstanceState) {
    registerPlugin(NextMusicMediaPlugin.class);
    super.onCreate(savedInstanceState);
}

@Override
public void onTrimMemory(int level) {
    super.onTrimMemory(level);
    NextMusicMediaPlugin.emitMemoryTrim(level);
}
```
（`onTrimMemory` 来自 `Activity`/`ComponentCallbacks2`，public 覆写；无 deprecated API 调用，JS 侧对数值做阈值判断。）

#### C. 原生包结构（`cn.nextmusic.app.media`）

1. `SessionStateData.java`（纯 Java、可单测，不依赖 Android 类或仅基础类型）：
   - 字段：`long songId`、`String title`、`String artist`、`String album`、`String artworkUrl`、`long durationMs`、`long positionMs`、`boolean playing`、`boolean loading`、`boolean canPrev`、`boolean canNext`。
   - 同步读写的静态持有者（`SessionStateHolder` 可与其同文件或独立小类）保存当前快照与 `copy` 快照方法，避免 Service 与 Plugin 多线程读写竞争。
   - `notificationSignature()` 返回 `songId|title|artist|album|artworkUrl|playing|loading|canPrev|canNext`，position/duration 高频变化不触发通知重建（MediaSession PlaybackState 自带位置与速度，系统进度条自动推算）。
   - 命令常量与映射纯函数：`PlaybackCommand`（`play/pause/toggle/next/prev/seek/stop`）与 `PlaybackActions`（静态方法由 `action -> command` 映射 Notification Intent 动作），供 Java 单测验证。

2. `PlaybackService.java`（继承 `android.app.Service`）：
   - 常量：通知 id `1001`、渠道 id `"nextmusic_playback"`、Intent action 各按钮唯一字符串（`ACTION_PREV`、`ACTION_PLAY`、`ACTION_PAUSE`、`ACTION_NEXT`、`ACTION_STOP`），避免 PendingIntent filterEquals 冲突。
   - 静态弱/普通引用 `private static PlaybackService activeInstance`（仅主线程读写），提供 `static void requestUpdate(Context context)`：
     - 若 `activeInstance != null`：向主线程 Handler `post` 调用 `refreshFromState()`。
     - 否则：`Context.startForegroundService`（API 26+）/ `startService`（24-25）启动带 `ACTION_SYNC` 的显式 Intent。
   - `static void requestStop(Context context)`：若实例在直接调用其停止流程，否则 `context.stopService(intent)`。
   - `onCreate()`：
     - 创建通知渠道（API 26+，`NotificationManager.IMPORTANCE_LOW`，关闭震动/声音/角标）。
     - 创建 `MediaSession(this, "NextMusic")`：不设废弃 FLAG；`setCallback(...)`（覆盖 `onPlay/onPause/onSkipToNext/onSkipToPrevious/onSeekTo/onStop` 转为 JS `mediaCommand`）；`setPlaybackToLocal(AudioAttributes USAGE_MEDIA/CONTENT_TYPE_MUSIC)`（可选稳妥）；`setSessionActivity(openAppPendingIntent)`；`setActive(true)`。
     - 初始化 `PowerManager.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "NextMusic:playback")` 并 `setReferenceCounted(false)`。
     - 初始化单线程封面下载 `ExecutorService` 与 `synchronized LinkedHashMap` 缓存（上限 8 张，防封面位图堆积）。
   - `onStartCommand`（返回 `START_NOT_STICKY`，避免服务被系统重启时无 WebView/无曲目状态空转）：
     - 立即 `ensureForeground()`（首次调用执行 `startForeground(id, notification, FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK)`，API 29+ 带 type；24-28 调用两参版本）并标记 `foregroundStarted = true`，保证 5 秒时限内进入前台。
     - 若 action 为 `ACTION_PREV/PLAY/PAUSE/NEXT`：转为 `mediaCommand` 事件发给 JS（命令处理主源仍在 JS），随后 `refreshFromState()`。
     - 若 action 为 `ACTION_STOP`（或用户划掉通知触发 `setDeleteIntent`）：先 `emitMediaCommand("stop", null)` 通知 JS 标记会话已结束并暂停，再立即执行 `teardownAndStop()`（`stopForeground(STOP_FOREGROUND_REMOVE)` + `stopSelf()`），不再走 `refreshFromState()` 以免被快照复活。
   - `refreshFromState()`（主线程）：
     - 读快照。若 `songId <= 0`：执行 `teardownAndStop()`（pause WebView 命令可选、`stopForeground(STOP_FOREGROUND_REMOVE)`、释放 session/wakelock、`stopSelf()`）。
     - 计算 PlaybackState：`loading ? STATE_BUFFERING : (playing ? STATE_PLAYING : STATE_PAUSED)`；actions = `PLAY | PAUSE | PLAY_PAUSE | SKIP_TO_NEXT | SKIP_TO_PREVIOUS | SEEK_TO | STOP`；position 取快照、speed = `playing ? 1f : 0f`、updateTime = `SystemClock.elapsedRealtime()`；`mediaSession.setPlaybackState(...)`。
     - 若 `notificationSignature()` 与上次不同或封面 bitmap 刚更新：构建并更新通知。若服务未处于前台先 `startForeground`，否则 `NotificationManager.notify(id, notification)` 更新。
     - WakeLock：当 `playing || loading` 且未持有 -> `wakeLock.acquire()`；否则持有 -> `wakeLock.release()`。
     - `mediaSession.setActive(true)`。
   - 通知构建（`Notification.Builder`）：
     - API 26+ 用 `new Notification.Builder(this, CHANNEL_ID)`，24-25 用 `new Notification.Builder(this)`（避免在新 API 上抛错）。
     - `setSmallIcon(R.drawable.ic_stat_music)`、`setContentTitle(title)`、`setContentText(artist)`、`setLargeIcon(artworkBitmap)`（可空）、`setCategory(Notification.CATEGORY_TRANSPORT)`、`setVisibility(Notification.VISIBILITY_PUBLIC)`、`setOnlyAlertOnce(true)`、`setShowWhen(false)`、`setAutoCancel(false)`、`setOngoing(playing)`（播放中防误滑；暂停时可滑动清除，`setDeleteIntent(ACTION_STOP)` 同步停服务）、`setContentIntent(openAppPendingIntent)`。
     - 添加 3 个按钮 Action：上一首、播放或暂停（图标与 action 依据 `playing || loading`：活跃意图时显示暂停图标并绑 `ACTION_PAUSE`，否则显示播放图标并绑 `ACTION_PLAY`）、下一首，各自唯一 action Intent + 唯一 requestCode + `PendingIntent.FLAG_UPDATE_CURRENT | FLAG_IMMUTABLE`。
     - `style = new Notification.MediaStyle().setMediaSession(mediaSession.getSessionToken()).setShowActionsInCompactView(0, 1, 2)`。
   - MediaSession 回调 → JS 命令映射：`onPlay -> "play"`、`onPause -> "pause"`、`onSkipToNext -> "next"`、`onSkipToPrevious -> "prev"`、`onSeekTo(posMs) -> "seek" (positionMs)`、`onRewind -> "seekbackward"`、`onFastForward -> "seekforward"`（耳机长按/车机快进快退回调，不往 PlaybackState 塞 REWIND/FAST_FORWARD 以免抢占标准三键布局）、`onStop -> "stop"` 并同时执行 `teardownAndStop()`（避免暂停了但 FGS/通知残留或被快照复活）。
   - `onTaskRemoved`：用户划掉最近任务时，`pause` 命令通知 JS（尽力而为）并调用 `teardownAndStop()`。因为 WebView 随任务销毁，音频无法在无 Activity 时继续，不能留孤立前台服务。
   - `onDestroy`：释放 WakeLock、`mediaSession.setActive(false)` + `release()`、`stopForeground(STOP_FOREGROUND_REMOVE)`、关闭下载线程池、清空 `activeInstance`、调用 `super.onDestroy()`。
   - `onBind`：返回 `null`（媒体控制走 MediaSession，不依赖 Service 绑定）。
   - 封面加载：URL 使用渲染层传来的已缩略 HTTPS 地址（`withImageSize(picUrl, 300)`）；`HttpURLConnection` 连接/读取超时各 5 秒，读流 `BitmapFactory.decodeStream`，若边长 > 512 则 `Bitmap.createScaledBitmap` 等比缩小，缓存放内存，加载成功后检查当前 `songId` 未变再触发通知与 `MediaMetadata` 更新（`METADATA_KEY_TITLE/ARTIST/ALBUM/DURATION/ART` 及 `DISPLAY_TITLE/DISPLAY_SUBTITLE`）。失败静默，仅无封面展示，不影响播放。
   - 生命周期/存活边界：暂停时不销毁 Service/会话（保留通知可一键恢复），只释放 WakeLock；曲目清空、`STOP`、划掉任务、Activity 任务移除时停止。这符合官方 mediaPlayback 无常驻超时限制及媒体应用习惯。

3. `NextMusicMediaPlugin.java`（`@CapacitorPlugin(name = "NextMusicMedia", permissions = { @Permission(strings = { Manifest.permission.POST_NOTIFICATIONS }, alias = "notifications") })`，继承 `com.getcapacitor.Plugin`）：
   - `@Override public void load()`：保存静态 `activePlugin` 引用。
   - `@Override protected void handleOnDestroy()`：若 `activePlugin == this` 置 null 后 `super.handleOnDestroy()`。
   - `@PluginMethod public void updateState(PluginCall call)`：读取可选字段（使用 `call.getString`/`call.getLong`/`call.getBoolean` 或 `JSObject` 安全转换，避免缺失字段 NPE），写入 `SessionStateHolder`；`songId > 0` 调 `PlaybackService.requestUpdate(getContext())`，否则 `requestStop`；`call.resolve()`。
     - 注意：`PluginCall.getLong` 若不存在或仅 getInt，确认后用 `call.getData().optLong`（`getData()` 返回 JSONObject）统一数值读取，保证编译通过。实施时用 `JSONObject` 安全读取整数/long。
   - `@PluginMethod public void stopSession(PluginCall call)`：清空 state、调用 `requestStop`、resolve。
   - `@PluginMethod public void requestNotificationPermission(PluginCall call)`：
     - `SDK < 33` 或 `ContextCompat.checkSelfPermission(ctx, Manifest.permission.POST_NOTIFICATIONS) == GRANTED` → resolve `{ granted: true }`。
     - 否则 `requestPermissionForAlias("notifications", call, "onNotificationPermissionResult")`。
     - `@PermissionCallback private void onNotificationPermissionResult(PluginCall call)` → resolve `{ granted: checkSelfPermission == GRANTED }`。
   - `@PluginMethod public void openBatteryOptimizationSettings(PluginCall call)`：
     - 优先 `Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS`（不带包名 data，兼容部分 ROM 该 action 直接可打开）；捕获异常回退 `Settings.ACTION_APPLICATION_DETAILS_SETTINGS` + `Uri.fromParts("package", packageName, null)`；`getActivity().startActivity`；resolve `{ opened: true/false }`，绝不 reject 崩溃。
   - 静态事件发送（均切主线程 Handler）：
     - `static void emitMediaCommand(String command, Long positionMs)`：`JSObject` 放入 `command`、非空时 `positionMs`，`activePlugin?.notifyListeners("mediaCommand", data)`（使用 `retainUntilConsumed=false` 默认重载；JS 在挂载时已监听）。
     - `static void emitMemoryTrim(int level)`：`activePlugin?.notifyListeners("memoryTrim", { level })`（若 JS 未监听自动丢弃，无副作用）。

#### D. JS 侧安卓桥与生命周期接线

**`src/utils/androidMedia.ts`（新建）**
- `interface NextMusicMediaPlugin`（纯 TS 接口）：
  - `updateState(options: AndroidMediaStatePayload): Promise<void>`
  - `stopSession(): Promise<void>`
  - `requestNotificationPermission(): Promise<{ granted: boolean }>`
  - `openBatteryOptimizationSettings(): Promise<{ opened: boolean }>`
  - `addListener(eventName: 'mediaCommand' | 'memoryTrim', listener: (event: unknown) => void): Promise<unknown>`
- 使用 `registerPlugin<NextMusicMediaPlugin>('NextMusicMedia')` 创建一次导出（模块内单例）。
- 所有导出包装函数内部先检查 `isCapacitorNative()`（`globalThis.Capacitor?.isNativePlatform?.() === true`）并对插件 Promise `.catch(...)` 兜底（例如插件未注册的旧壳/测试环境绝不向调用方抛未处理拒绝）。事件监听函数同样在 native 环境内注册并返回 remove 句柄；非 native 直接 no-op。

**`src/types` 或 `mediaControls` 载荷约定**
`AndroidMediaStatePayload` 字段：`songId, title, artist, album, artworkUrl, durationMs, positionMs, playing, loading, canPrev, canNext`。`artworkUrl` 用 `withImageSize(song.album.picUrl, 300)`，`title = song.name`、`artist = artistsText(song)`、`album = song.album.name ?? ''`、`durationMs = song.duration || store.durationMs`（`player.durationMs` 在 `playAt` 已置为 `song.duration` 或 metadata 时长）。`canPrev/canNext`：当前 `player.queue.length > 1`（循环/随机均可切歌；队列单曲时 false）。通知播放/暂停用 `playing` 字段，JS 用 `player.playing`（`loading` 单独传）。

**首次播放通知权限**
- 在媒体控制模块内，第一次检测到 `currentSong` 变为非空且 `SDK >= 33` 由原生方法内部判断，直接调用一次 `requestNotificationPermission()`（用模块内 `permissionRequested` 标记，本会话只弹一次）。媒体会话通知本身豁免 POST_NOTIFICATIONS，该请求只是提高抽屉通知可见性的保障，非强制阻断项。

**省电设置入口（`src/views/SettingsView.vue`）**
- 在现有桥接板块内、当 `platform === 'android'` 时新增一项"后台播放与省电"按钮（`data-testid="battery-optimization-settings"`），副标题说明"部分国产 ROM 需在电池优化中允许本应用后台运行，才能长时间锁屏播放"，点击调 `openBatteryOptimizationSettings()` 并在失败时 toast 提示。
- 纯 Web 与桌面不渲染此项；保持现有 `platform` 计算与 `desktop-section` 行为兼容。

#### E. 内存压力释放（低风险降内存）

- 原生 `MainActivity.onTrimMemory(level)` → 插件 `memoryTrim` 事件 → 媒体控制模块监听（`level === 20` 对应 UI_HIDDEN，或 `level >= 40` 对应 BACKGROUND/MODERATE/COMPLETE）时：
  - `nextSongPreloader.evictExcept(player.currentSong?.id ?? -1)`（只释放未播放的预缓存 Blob；`handoff` 与当前曲不受影响）。
  - 若 `player.preloadedNextFor` 非 0，置回 `0`（已释放预缓存，徽标不能撒谎）；保留 `_preloadTriggeredFor` 不变，避免内存压力下立刻重新全曲下载造成抖动。
- 不修改 `precache.ts` 的常规策略，现有预缓存单元/E2E 测试不受影响。

### 6.3 问题 2/3 共用：播放器幂等控制入口（含加载期暂停取消）

Builder Check 发现：现状 `canplay` 事件也会调用 `onPlaybackResumed()` → `callbacks.onPlaying()`，而用户暂停期间若链还在异步解析，稍后 `runChain` 仍会 `audio.play()`，导致锁屏暂停被“延迟起播”覆盖。修复如下（不改常规播放降级顺序）：

- `PlayerEngine`：
  - 新增私有字段 `private userPaused = false`；`play(song, ...)` 开头重置为 `false`（新起点播覆盖旧暂停意图）。
  - `pause(): void`：置 `userPaused = true`，`window.clearTimeout(this.advanceTimer)` 并 `this.audio.pause()`。
  - `resume(): void`：置 `userPaused = false`；若 `this.currentSong && !this.pendingUrl`（尚无解析地址，如链在解析中或已耗尽）则重新 `void this.play(this.currentSong, this.level, this.preloadedFirst ?? undefined)` 走链；否则 `void this.audio.play().catch(err => { if (err?.name === 'NotAllowedError') this.callbacks.onPaused() })`（AbortError 静默忽略）。
  - `runChain` 在 `resolveAttempt` 返回后：保留原有 `token !== this.token` 检查；照常赋值 `pendingUrl` 与 `audio.src = resolution.url`（保证暂停在加载期的曲目已挂正确源），随后 `if (token !== this.token || this.userPaused) return` 不自动 `audio.play()`。
  - `loadedmetadata` 的试听时长推进与 `error` 事件推进在 `userPaused` 时不触发（`advance(reason)` 开头也检查 `if (this.userPaused) return` 兜底）。
  - `togglePlay()` 改为基于 `this.audio.paused` 调 `this.pause()` / `this.resume()`（保留原调用语义，但内部走幂等方法）。
  - 事件拆分：`playing` 事件调 `onBufferingChange?.(false)` 与 `callbacks.onPlaying()`；`canplay` 事件只调 `onBufferingChange?.(false)` 不再调 `onPlaying`（修正缓冲完成即被标记为 playing 的状态偏差，避免暂停后元数据就绪把 playing 翻回 true）。实施时跑全部既有 engine/E2E 测试验证无回归。
  - 保留 `seek/setVolume` 不变。
- `usePlayerStore` actions 新增：
  - `pause()`：`if (!this.hasCurrent) return; getEngine(...).pause(); this.playing = false; this.loading = false`（立即同步 UI 与媒体状态，引擎 pause 事件再次幂等确认）。
  - `resume()`：`if (!this.hasCurrent) return; this.loading = true; getEngine(...).resume()`（play 失败/被拒会经回调复位）。
  - `seekToMs(ms: number)`：`if (this.hasCurrent && Number.isFinite(ms)) getEngine(...).seek(Math.max(0, ms))`。
  - 保留 `togglePlay` 给 UI 播放条原入口，现有键盘快捷键测试不变。

### 6.4 问题 3B：Web / PWA / Electron / Android 统一媒体控制渲染层模块

新建 `src/player/mediaControls.ts`，提供幂等 `initMediaControls(): void`（App 级只调一次）与可测试的内部纯函数/工厂（如 `buildWebMetadata`、`createMediaCommandHandler`、`buildAndroidMediaPayload`、`buildElectronMediaPayload` 导出供单测）。

`src/App.vue` 在 setup 内调用 `initMediaControls()`（根组件始终挂载，登录页切换不会中断媒体会话与音乐）。

#### 会话活跃标记与停止语义（Builder Check 结论，作为本设计取舍）
代码中没有“清空队列”入口，`currentSong` 只要播过就一直非 null，因此不能靠 `songId == null` 判断服务是否该停：
- 媒体控制模块内部维护 `sessionActive`（会话期内）：
  - 初始 `false`；`watch(currentSong.id)` 发现曲目 id 变化，或 `player.playing` 变为 `true` 时，置 `sessionActive = true`（用户起播/切歌即建立媒体会话）。
  - 收到显式 `'stop'` 命令（Android 通知划掉/关闭、MediaSession `onStop`、网页 mediaSession `stop` action）时：置 `sessionActive = false`，执行 `player.pause()`，Android 侧调用 `stopAndroidSession()`（原生侧亦自行停止服务），网页侧 `mediaSession.playbackState = 'none'`。在 `sessionActive === false` 期间，即使 `currentSong` 非 null 且暂停，状态 watcher 也不再向安卓推送 `updateState`、不重启服务；直到曲目切换或 `player.playing` 再次为 true（用户在应用内点播放）才重新激活。
  - 普通 `'pause'` 命令只暂停、保留 `sessionActive = true`（通知保留供一键恢复，WakeLock 释放）。
  - `onTaskRemoved`（划掉最近任务）原生服务直接停自身，不依赖 WebView 回包。

#### 共享命令分发 `applyMediaCommand(command, positionMs?, seekOffsetSec?)`
拿到 `usePlayerStore()` 实例后：
- `'play'`：`if (!player.playing) player.resume()`（`sessionActive = true`）。
- `'pause'`：`player.pause()`。
- `'toggle'`：`if (player.playing || player.loading) player.pause() else player.resume()`。
- `'next'`：`if (player.queue.length) player.next()`。
- `'prev'`：`if (player.queue.length) player.prev()`。
- `'stop'`：`sessionActive = false; player.pause(); stopAndroidSession(); syncWebPlaybackState('none')`。
- `'seek'`：`if (typeof positionMs === 'number' && Number.isFinite(positionMs)) player.seekToMs(positionMs)`，并立即触发一次进度刷新。
- `'seekbackward'` / `'seekforward'`：`const offsetMs = (Number.isFinite(seekOffsetSec) ? seekOffsetSec : 10) * 1000`，按 `currentTimeMs -/+ offsetMs` 调 `player.seekToMs` 并刷新位置状态。

所有事件来源（`navigator.mediaSession` action handler、Android `mediaCommand` 事件、Electron `desktop:media-command`）统一走此函数。为避免双通道在同一物理按键上双触发（见 6.5 桌面策略），分发器对 `'play'|'pause'|'toggle'|'next'|'prev'|'stop'` 做 **100ms 同源命令去重窗**（相同命令距上次执行 <100ms 忽略；`seek*` 不去重）。人类连续点按间隔远大于 100ms，不会吞双击切歌，而双通道转发通常同一帧/几毫秒内到达。分发器以工厂 `createMediaCommandHandler(getStore, now = () => Date.now(), hooks)` 导出，便于用注入时钟单测。

#### `navigator.mediaSession`（所有环境，`'mediaSession' in navigator` 时启用）
- 曲目变化（`watch(() => player.currentSong, ..., { immediate: true })`，加 id/封面指纹对比）：
  - 有曲目：`navigator.mediaSession.metadata = new MediaMetadata({ title: song.name, artist: artistsText(song), album: song.album?.name ?? '', artwork: [96,192,512].map(size => ({ src: withImageSize(song.album?.picUrl, size) ?? '', sizes: `${size}x${size}` })).filter(a => a.src) })`。
  - 无曲目：`navigator.mediaSession.metadata = null`，`playbackState = 'none'`。
- `playbackState`：`player.playing ? 'playing' : (player.currentSong ? 'paused' : 'none')`。
- `setPositionState`（仅当 `'setPositionState' in ms`）：仅在 `duration = (player.durationMs || currentSong?.duration || 0) / 1000` 有限且 > 0 时调用，`position = Math.min(Math.max(player.currentTimeMs / 1000, 0), duration)`、`playbackRate = 1`；包裹 try/catch。通过节流（约 1 秒）监听 `player.currentTimeMs` 更新，并在 play/pause/seek 后立即更新。
- `setActionHandler` 逐个 try/catch 注册：`play/pause/previoustrack/nexttrack/seekto/seekbackward/seekforward/stop`；`seekbackward/seekforward` 使用 `event.seekOffset || 10`（秒）基于当前 `currentTimeMs` 计算后 `seekToMs`。
- 模块清理函数（供测试）把 handlers 置 null、`metadata = null`、`playbackState = 'none'`。

#### Android 原生状态同步（仅 `isCapacitorNative()`）
- 监听 `mediaCommand`（含 `command`、可选 `positionMs`）→ `applyMediaCommand`；监听 `memoryTrim` → 6.2E 的清理逻辑。
- `watch` 立即执行：在 `sessionActive && currentSong` 时把曲目身份/播放态/`loading`/队列长度变化组装为 `AndroidMediaStatePayload` 调 `updateAndroidMediaState`；否则在曾启动过会话或收到停止时调 `stopAndroidSession`（内部去重，避免重复 stop）。
- 安卓按钮显示策略：卡片/通知栏固定标准三键（上一首 / 播放暂停 / 下一首），进度跳转与快进快退经 `onSeekTo` / `onRewind` / `onFastForward` 支持（`seek` / `seekbackward` / `seekforward`），符合主流音乐客户端习惯。
- 位置同步策略：MediaSession 的 `PlaybackState` 自带 position+speed，系统自行推算进度；原生位置更新只需在播放/暂停/曲目变化/seek 时同步，以及播放中每 5 秒定时对表一次（定时器随停止清理），避免每秒跨桥调用。

#### Electron 桥（通过可选 DesktopBridge 成员，纯 Web 不执行）
- `src/vite-env.d.ts` 的 `DesktopBridge` 增加可选成员（不 top-level import，保持全局接口）：
  - `updateMediaState?(state: { hasTrack: boolean; playing: boolean; canPrev: boolean; canNext: boolean }): void`
  - `onMediaCommand?(callback: (command: string, payload?: { positionMs?: number }) => void): void`
- 若 `bridge?.updateMediaState` 与 `bridge?.onMediaCommand` 存在（即 Electron preload），注册命令回调走 `applyMediaCommand`，并在曲目/播放态/队列长度变化时调用 `bridge.updateMediaState(...)`（与 Android 分支互不重叠，因为 Electron 无 Capacitor native）。

### 6.5 Electron 主进程与 Preload

**`src/vite-env.d.ts` & `electron/src/preload.ts`**
- preload `contextBridge.exposeInMainWorld` 增加：
  - `updateMediaState: (state) => { ipcRenderer.send('desktop:media-state', state) }`（校验在 main 侧做；传普通对象字面量）
  - `onMediaCommand: (callback) => { ipcRenderer.on('desktop:media-command', (_e, command, payload) => callback(command, payload)) }`（返回 void，不依赖 contextBridge 返回函数代理行为）

**`electron/src/mediaController.ts`（新建，纯 TS、不 import 'electron'，可用 Vitest 单测）**
```ts
export interface DesktopMediaState {
  hasTrack: boolean
  playing: boolean
  canPrev: boolean
  canNext: boolean
}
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
  onCommand: (command: 'play' | 'pause' | 'toggle' | 'next' | 'prev' | 'stop', payload?: { positionMs?: number }) => void
  canRegisterGlobalShortcuts?: () => boolean
  logWarn?: (message: string) => void
}
```
- 内部快捷键映射固定四项：`MediaPlayPause -> 'toggle'`、`MediaNextTrack -> 'next'`、`MediaPreviousTrack -> 'prev'`、`MediaStop -> 'stop'`。
- **双通道防冲突策略（Builder Check 结论，作为本设计取舍）**：
  - 不修改 Chromium `disable-features`（不禁用 `HardwareMediaKeyHandling`/`MediaSessionService`），保证系统 Now Playing / SMTC 卡片及媒体按钮正常工作。
  - `globalShortcut` 媒体键注册受平台与权限门控（`mediaController` 通过 `deps.canRegisterGlobalShortcuts(): boolean` 决定）：
    - Windows / Linux：允许（存在曲目时注册作为全局兜底；100ms 命令去重窗吸收与网页 `mediaSession` 硬件键回调的重复触发）。
    - macOS：仅当 `systemPreferences.isTrustedAccessibilityClient(false)` 已为 true 时允许注册（不弹辅助功能授权窗）；未授权时不注册全局媒体键，交给 Chromium `mediaSession`（Now Playing / MediaRemote 路径无需该权限），只记一条 info 日志说明。
  - 只有在 `hasTrack=true` 且上述门控允许时才注册，曲目结束/服务 dispose 只注销实际注册成功的项。
- `update(state)`：
  - `state.hasTrack && deps.canRegisterGlobalShortcuts()` 且尚未尝试注册：逐个尝试 `globalShortcut.register`，记录成功的 accelerator 集合；部分失败也正常保留成功的，不因 `every(Boolean)` 漏注销。
  - `(!state.hasTrack || !deps.canRegisterGlobalShortcuts())` 且已尝试注册：仅对成功注册的 accelerator 调 `unregister`，清空集合与标记。
  - `state.playing` 且无 blocker：`blockerId = powerSaveBlocker.start('prevent-app-suspension')`；`!state.playing` 且有 blocker：`powerSaveBlocker.stop(id)` 并置 null。
  - `hasTrack/playing/canPrev/canNext` 任一变化（或首次）时调 `onStateChange`（main 据此更新 Windows thumbar）。
- `dispose()`：注销成功注册的快捷键、停止 blocker。在 `app.on('will-quit', ...)` 调用。

**`electron/src/mediaIcons.ts`（新建）**
- 导出 `prevIconDataUrl / playIconDataUrl / pauseIconDataUrl / nextIconDataUrl` 四个 32x32 RGBA PNG base64 data URL（品牌红 `#dc2626`，浅色/深色任务栏缩略窗口上都清晰；用 Pillow 脚本一次性生成后内嵌为字符串常量，运行时不依赖外部文件路径，打包 asar 无额外配置）。无 emoji。

**`electron/src/main.ts` 接线**
- 引入 `globalShortcut, nativeImage, powerSaveBlocker` 及上述两个模块。
- `BrowserWindow` `webPreferences` 增加 `backgroundThrottling: false`（避免最小化/隐藏窗口时节流影响切歌、预载与定时对表）。
- `app.whenReady().then(...)` 内注册一次：
  - `ipcMain.on('desktop:media-state', (_event, payload) => { ... })`：严格校验 `hasTrack/playing` 为 boolean 后交 `mediaController.update`。实例在整个 app 生命周期单例（不在 `createWindow` 内重复注册 IPC handler）。
  - `DesktopMediaController` 的 `deps.canRegisterGlobalShortcuts`：传入 `() => process.platform !== 'darwin' || systemPreferences.isTrustedAccessibilityClient(false)`（`systemPreferences` 从 electron 导入；未授权时静默 false，只打一次 info 日志）。
  - `DesktopMediaController` 的 `onStateChange`：
    - 仅 `process.platform === 'win32'` 且有窗口：有曲目时构造 3 个 `ThumbarButton`（上一首 `prev`、播放/暂停按 `state.playing` 选 play/pause 图标与 tooltip、下一首 `next`；`flags` 按 `canPrev/canNext` 给 `['enabled']` 或 `['disabled']`；`click` 时 `sendMediaCommand`；无曲目调 `win.setThumbarButtons([])`）。窗口销毁后重新 `createWindow` 时若仍有曲目立即同步一次 thumbar。
  - `onCommand` 发送给当前可用 `mainWindow`：`if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('desktop:media-command', command)`。
- `app.on('will-quit', ...)` 调 `mediaController.dispose()`（复用/覆盖现无的钩子；保留 `before-quit` 现有 quitting 标志逻辑不动）。

## 7. 测试策略（严格 TDD：先写红灯测试，再最小实现）

1. TMPDIR：
   - 新建 `tests/unit/mobile-tmpdir.spec.ts`：`resolveTmpDir` 优先 env、回退 dataPath/tmp（跨平台 path.join 断言）、两者皆空抛错；读取 `src/utils/mobile.ts` 与 `mobile-node/src/` 源码断言不包含 `/data/data/` 字面量。
   - 更新 `tests/unit/mobile-bridge.spec.ts`：`expect(NodeJS.start).toHaveBeenCalledWith()`（无参调用），删掉硬编码路径断言；现有其他桥测试保持通过。
2. 播放器幂等控制与加载期暂停：
   - `tests/unit/player-store.spec.ts` 与 `engine-chain.spec.ts` 新增用例：
     - store `pause/resume/seekToMs` 调用对应 engine 方法、无曲目时不调用。
     - 引擎：解析未完成时调用 `pause()` 后解析完成不会调用 `audio.play()`（且 `audio.src` 已指向当前曲），随后 `resume()` 播放当前曲；`userPaused` 期间 `canplay`/`error`/试听时长事件不推进链路、不把 store `playing` 翻回 true；`canplay` 单独触发只清缓冲不回调 `onPlaying`。
3. 渲染层媒体控制：
   - `tests/unit/media-controls.spec.ts`：
     - `vi.mock('@/utils/androidMedia')`；mock `nextSongPreloader.evictExcept`。
     - 验证有曲目时设置 `metadata`（title/artist/album/封面尺寸/https）、`playbackState` 随 `playing` 切换、`setPositionState` 在 duration=0/NaN 时不调用、position 超界 clamp。
     - 触发 action handlers（play/pause/previoustrack/nexttrack/seekto/seekbackward/seekforward/stop）与模拟 Android `mediaCommand`、Electron `onMediaCommand` 回调，验证调用 store 动作且不重复跳转；100ms 内同命令双通道输入只执行一次、间隔 >100ms 的连续两次 `next` 均执行、`seek` 不去重。
     - 停止会话语义：发 `'stop'` 后 `sessionActive=false` 并暂停、调用 `stopAndroidSession`、网页 `playbackState='none'`；仅状态 watcher 触发不重启安卓服务；当 `player.playing` 重新变为 true（应用内恢复播放）时重新激活并推送安卓状态。
     - 验证 Android 分支只在 `isCapacitorNative` 为真时调用、首次曲目只请求一次通知权限；`memoryTrim` 事件调用 `evictExcept(currentId)` 且清 `preloadedNextFor` 徽标。
     - 验证 `mediaSession` 不存在的环境（纯 jsdom）不抛错。
   - 注意 AGENTS.md 测试约定：组件/集成测试 mock `@/player/engine` 的 `getEngine` 避免 jsdom HTMLMediaElement 噪音；`vi.mock` 工厂引用 hoisted 对象。
4. Electron 主进程控制器：
   - 新建 `tests/unit/electron-media-controller.spec.ts`（import `../../electron/src/mediaController`，仿 `mobile-node-probe.spec.ts`）：
     - `hasTrack=false` 时不注册全局快捷键、不启动 power blocker、thumbar 回调为无曲目状态。
     - `hasTrack=true` 且 `canRegisterGlobalShortcuts` 为真时注册 4 个快捷键，快捷键回调发出正确命令；为 false 时不注册（如 macOS 未授权辅助功能）但 `powerSaveBlocker` 与 thumbar 仍正常；`playing=true` 启动一次 `prevent-app-suspension`，重复 update 不重复 start；暂停停止一次。
     - 部分快捷键注册失败时，清除曲目只注销成功的快捷键；`dispose()` 幂等。
5. Electron 主进程/预加载与接线测试：
   - 静态资源/契约单测（可放在 `tests/unit/desktop-media-bridge.spec.ts`）：断言 preload 暴露 `updateMediaState`/`onMediaCommand`，`main.ts` 包含 `setThumbarButtons`、`powerSaveBlocker`（通过 `mediaController` 调用或检查接线字符串）、`backgroundThrottling: false`，`mediaIcons.ts` 四个 data URL 解码为合法 PNG 签名。主要保证接线不会被误删。
6. 设置页与资源：
   - `tests/components/SettingsView.spec.ts` 新增安卓电池优化入口显示/点击调用用例，桌面/纯 Web 不显示用例（mock `@/utils/androidMedia`）。
   - Android 资源/清单校验（可放 `tests/unit/android-media-manifest.spec.ts`）：解析/读取 `AndroidManifest.xml` 断言四个权限、`PlaybackService` `foregroundServiceType="mediaPlayback"`、`exported="false"`；`MainActivity` 注册插件；`ic_stat_music.xml` 存在且不含 `<image>`；Java 源包含 `MediaStyle`、`setMediaSession`、`PARTIAL_WAKE_LOCK`、`startForeground` 等关键接线，防止回退。
7. Java 纯逻辑单测：
   - `android/app/src/test/java/cn/nextmusic/app/media/SessionStateDataTest.java`（JUnit 4）：测试快照 copy、notificationSignature 在 position 变化时不变/在 playing 或曲目变化时改变、Notification action 常量到命令的映射唯一且覆盖 prev/play/pause/next/stop。
8. 全量门禁与构建：
   - `npm run typecheck`
   - `npm run typecheck:electron`
   - `npm test`
   - `npm run build`
   - `npm run desktop:build:electron`（esbuild 打包通过）
   - Android：`JAVA_HOME=/Users/error404/Library/Java/JavaVirtualMachines/temurin-21.jdk/Contents/Home ANDROID_HOME=/usr/local/share/android-commandlinetools ./gradlew :app:testDebugUnitTest :app:assembleDebug`（在 `android/` 下运行；会先执行 `npm run build` 或 `cap sync` 保证 manifest 最新——注意 Java/资源改动不依赖 web assets，`assembleDebug` 直接可读 manifest）。也可用 `npm run mobile:build` 做一次完整链验证，随后必须重新 `npm run build` 再跑 Web E2E。
   - Web E2E（`npm run test:e2e`，确保 `dist` 非内嵌模式）确认既有播放器链路无回归。
   - 限制说明：本机 `node_modules/electron` 二进制未下载（`install.js` 缓存缺失），Electron 桌面冒烟（`desktop.smoke`）预计仍按现有逻辑 skip；无安卓真机连接时，锁屏/厂商 ROM 存活效果以官方合规性 + 编译/单测保障，并在最终报告中明确列出真机验证清单。

## 8. 文档同步

- `AGENTS.md`：
  - 修正安卓 TMPDIR 旧描述。
  - 安卓节补充本地插件 `NextMusicMedia`、前台服务 `mediaPlayback` 生命周期与权限/通知要求。
  - 桌面节补充媒体控制 IPC、`mediaController`、媒体键按曲目注册与 Windows thumbar / powerSaveBlocker 约定。
  - 分层节补充 `src/player/mediaControls.ts` 统一命令分发与 `navigator.mediaSession` 约定。
