# TMPDIR、安卓后台存活与全平台媒体控件 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 移除内嵌 Node 的 `/data/data/...` 硬编码，补齐安卓原生前台服务/MediaSession/WakeLock/权限与后台存活，并为 Web/PWA、Electron、Android 三端接入原生媒体控件。

**Architecture:** 渲染层 `src/player/mediaControls.ts` 为唯一状态分发中心（读取 Pinia `player` store，统一分发 `navigator.mediaSession`、安卓插件事件、Electron IPC 命令到播放器）；安卓播放内核仍是 WebView `<audio>`，本地 Capacitor 插件 `NextMusicMedia` 驱动 `PlaybackService`（平台 `MediaSession` + 平台 `MediaStyle` 通知 + `PARTIAL_WAKE_LOCK`）；Electron 由纯 TS `MediaController` 管快捷键/防休眠，主进程接 thumbar 与 IPC。

**Tech Stack:** Vue 3 + Pinia + TypeScript、Vitest（jsdom）、Capacitor 8（Java 插件）、Android Framework `MediaSession`/`Notification.MediaStyle`、Electron 45、JUnit 4、Gradle 8.14.3 / AGP 8.13。

**Spec:** `docs/superpowers/specs/2026-12-27-android-survival-media-controls-tmpdir-design.md`

## Global Constraints

- minSdk 24、targetSdk/compileSdk 36；Java 21；Java 文件位于 `android/app/src/main/java/cn/nextmusic/app/media/`。
- 前台服务类型字面量 `mediaPlayback`，`startForeground` type 用 `ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK`；权限精确为 `FOREGROUND_SERVICE`、`FOREGROUND_SERVICE_MEDIA_PLAYBACK`、`POST_NOTIFICATIONS`、`WAKE_LOCK`（外加原有 `INTERNET`）。
- 通知渠道 id `nextmusic_playback`、通知 id `1001`；Capacitor 插件名与 JS `registerPlugin` 名严格为 `NextMusicMedia`；权限别名 `notifications`；事件名 `mediaCommand` / `memoryTrim`。
- 不新增 npm 运行时依赖或 Gradle 依赖；`@capacitor/*` 保持 devDependencies；Android 原生使用框架 `android.media.session.MediaSession` 与 `android.app.Notification.MediaStyle`（不使用已弃用的 `NotificationCompat.MediaStyle` / `FLAG_HANDLES_*` / `setMediaButtonReceiver`）。
- 禁止 emoji；UI 文案与提交信息中文；提交遵循 Conventional Commits；不要 `git add -A`（只 add 每个任务列出的文件，工作区 `bun.lock` 与既有未跟踪 docs 不碰）。
- 测试遵循 AGENTS.md：`vi.mock` 工厂用 `vi.hoisted` 共享状态，不引用下方常量；涉及 `getEngine` 的测试 mock `@/player/engine`；Node ≥22 内存 localStorage polyfill 不删。
- 跑过 `mobile:build`/`desktop:build` 后 `dist` 为内嵌模式，跑 Web E2E 前必须重新 `npm run build`。

## Review Focus

1. 分身/工作资料/多用户路径（userId ≠ 0）或 `DATADIR` 可用而 `TMPDIR` 缺失：绝不产生 `/data/data/cn.nextmusic.app` 字面路径（Task 1 单测锁定）。
2. 播放链在弱网下异步解析途中用户点了暂停（通知栏、锁屏或耳机），解析完成后不得自动起播，随后再点播放必须播放当前曲而非上一首残留 src（Task 2 单测锁定）。
3. 显式停止会话（划掉暂停通知 / MediaSession `onStop` / `stop` 命令）后，持续到达的 timeupdate 或 `loading` 变化不得把安卓前台服务重新拉起（Task 4 单测锁定）。
4. 同一硬件媒体键同时经 Chromium `mediaSession` 与 Electron `globalShortcut` 到达：100ms 内同命令只执行一次，间隔 150ms 连续按两次下一首必须执行两次；`seek` 不去重（Task 4 单测锁定）。
5. 插件未注册、权限被拒、封面下载超时/失败或桥调用 reject 时：播放与 UI 不抛未处理异常，服务仍能在 5 秒窗口内无封面启动（Task 4 JS 单测 + Task 3 Gradle 编译/超时设置静态测试锁定）。

---

### Task 1: 移除 TMPDIR 硬编码（分身/多用户修复）

**Files:**
- Create: `mobile-node/src/tmpdir.ts`
- Modify: `mobile-node/src/index.ts`
- Modify: `src/utils/mobile.ts`
- Modify: `AGENTS.md`（仅第 49-50 行 TMPDIR 描述）
- Test: Create `tests/unit/mobile-tmpdir.spec.ts`；Modify `tests/unit/mobile-bridge.spec.ts`

**Interfaces:**
- Consumes: 插件原生 `NodeProcess` 已 `Os.setenv("TMPDIR", cacheDir)`；node 侧内建 `bridge.getDataPath()` 返回 `<filesDir>/nodejs/data`。
- Produces: `resolveTmpDir(envTmpdir: string | undefined, dataPath: string | undefined): string`（Task 4 不直接用，单测与 `mobile-node/src/index.ts` 使用）。

- [ ] **Step 1: 写失败测试**

`tests/unit/mobile-tmpdir.spec.ts`：

```ts
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { resolveTmpDir } from '../../mobile-node/src/tmpdir'

describe('resolveTmpDir', () => {
  it('优先使用原生注入的 TMPDIR', () => {
    expect(resolveTmpDir('/data/user/10/cn.nextmusic.app/cache', '/data/user/10/cn.nextmusic.app/files/nodejs/data')).toBe(
      '/data/user/10/cn.nextmusic.app/cache',
    )
  })
  it('TMPDIR 缺失时回退 bridge.getDataPath()/tmp', () => {
    expect(resolveTmpDir(undefined, '/data/user/10/cn.nextmusic.app/files/nodejs/data/')).toBe(
      path.join('/data/user/10/cn.nextmusic.app/files/nodejs/data', 'tmp'),
    )
    expect(resolveTmpDir('  ', '/files/data')).toBe(path.join('/files/data', 'tmp'))
  })
  it('两者均缺失时抛错而非回退主用户绝对路径', () => {
    expect(() => resolveTmpDir(undefined, undefined)).toThrow()
  })
  it('渲染层与 node 入口源码不再含 /data/data/ 字面量', () => {
    const files = ['src/utils/mobile.ts', ...readdirSync('mobile-node/src').map((f) => `mobile-node/src/${f}`)]
    for (const f of files) {
      expect(readFileSync(f, 'utf-8'), f).not.toContain('/data/data/')
    }
  })
})
```

`tests/unit/mobile-bridge.spec.ts` 第 89 行改为 `expect(NodeJS.start).toHaveBeenCalledWith()`，并删除上方关于 start options env 注入的注释。

- [ ] **Step 2: 运行确认红灯**

Run: `npx vitest run tests/unit/mobile-tmpdir.spec.ts tests/unit/mobile-bridge.spec.ts`
Expected: FAIL（`tmpdir` 模块不存在 + `NodeJS.start` 仍被传入 env）。

- [ ] **Step 3: 最小实现**

- `mobile-node/src/tmpdir.ts`：`import path from 'node:path'`，导出 `resolveTmpDir`：先 `envTmpdir?.trim()`（非空原样返回），再 `dataPath?.trim()` 非空时 `path.join(base, 'tmp')`，否则 `throw new Error('无法确定内嵌 Node 的临时目录')`。注释说明 dataPath 末尾的 `/` 由 `path.join` 归一。
- `src/utils/mobile.ts`：删除 `NODE_TMPDIR` 常量与过时注释，改 `nodePlugin.start().catch(...)`，注释说明 TMPDIR 由原生按 cacheDir 设置、node 入口覆写 `os.tmpdir`。
- `mobile-node/src/index.ts`：
  - `resolveBridge` 改名/扩展返回 `{ channel: BridgeChannel; getDataPath?: () => string }`（成功取 `require('bridge')` 的 `channel` 与 `getDataPath`，失败垫片只给 `channel` 打日志对象）。
  - 新增局部函数 `safeDataPath(mod: { getDataPath?: () => string }): string | undefined`，try/catch 返回 `undefined`。
  - `main()` 用 `const bridgeModule = resolveBridge(); const channel = bridgeModule.channel; const tmpDir = resolveTmpDir(process.env.TMPDIR, safeDataPath(bridgeModule))`，保留 `mkdirSync`、`osModule.tmpdir = () => tmpDir`、`shimTextDecoderForNoIcu()` 在 require api-enhanced 之前。更新头部 TMPDIR 注释。
- `AGENTS.md` 第 49 行“TMPDIR 必须经 start options env 在 spawn 前注入……”改为“TMPDIR 由插件原生按 `context.getCacheDir()` 设置（渲染层不得再传 `env.TMPDIR` 覆盖成分身错误路径），node 入口以 `process.env.TMPDIR` → `bridge.getDataPath()/tmp` 解析并覆写 `os.tmpdir()`”；第 50 行末尾“TMPDIR 由本入口经 `bridge.getDataPath()` 自设”改为“TMPDIR 由本入口按 env/bridge.getDataPath() 动态解析”。

- [ ] **Step 4: 运行确认绿灯**

Run: `npx vitest run tests/unit/mobile-tmpdir.spec.ts tests/unit/mobile-bridge.spec.ts tests/unit/mobile-node-probe.spec.ts`
Expected: PASS（全部通过）。

- [ ] **Step 5: Commit**

```bash
git add mobile-node/src/tmpdir.ts mobile-node/src/index.ts src/utils/mobile.ts AGENTS.md tests/unit/mobile-tmpdir.spec.ts tests/unit/mobile-bridge.spec.ts
git commit -m "fix(mobile): 移除 TMPDIR 硬编码绝对路径以兼容分身与多用户"
```

---

### Task 2: 播放器幂等 pause/resume/seekToMs 与加载期暂停取消

**Files:**
- Modify: `src/player/engine.ts`
- Modify: `src/stores/player.ts`
- Test: Modify `tests/unit/engine-chain.spec.ts`、`tests/unit/player-store.spec.ts`

**Interfaces:**
- Produces（Task 4 使用）:
  - `PlayerEngine.pause(): void`、`PlayerEngine.resume(): void`（引擎字段 `userPaused: boolean` 私有）。
  - `usePlayerStore().pause(): void`、`usePlayerStore().resume(): void`、`usePlayerStore().seekToMs(ms: number): void`。

- [ ] **Step 1: 写失败测试**

在 `tests/unit/engine-chain.spec.ts` 的 `FakeAudio` 中给 `play()` 补 `this.paused = false` 与 `this.dispatch('playing')`（或仅保持手动 dispatch——本测试自行控制 dispatch，**不要**改 `play()` 自动 dispatch，避免其他用例副作用；只补 `this.paused = false`），并新增 describe：

```ts
describe('PlayerEngine 幂等暂停/恢复与加载期取消', () => {
  beforeEach(() => {
    FakeAudio.instances = []
    vi.stubGlobal('Audio', FakeAudio as unknown as typeof Audio)
    resetEngineForTest()
    unblockEnabledMock.mockReturnValue(false)
    fetchSongDirectUrlMock.mockReset().mockResolvedValue(JSON_FULL)
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('play 发起后立即 pause：异步解析恢复时只挂 src 不调用 audio.play，resume 后起播当前曲', async () => {
    const { callbacks } = makeCallbacks()
    const onPlaying = vi.fn()
    const engine = new PlayerEngine({ ...callbacks, onPlaying })
    const fakeAudio = engine.audio as unknown as FakeAudio
    const playPromise = engine.play(song, 'exhigh')
    engine.pause()
    await playPromise
    expect(fakeAudio.playAttempts).toBe(0)
    expect(fakeAudio.src).toContain('/song/url/v1/302')
    engine.resume()
    expect(fakeAudio.playAttempts).toBe(1)
    expect(onPlaying).not.toHaveBeenCalled() // 未派发 playing 事件不回调
  })

  it('userPaused 期间 canplay 只清缓冲不回调 onPlaying，error/试听不推进链路', async () => {
    const onPlaying = vi.fn()
    const base = makeCallbacks()
    const engine = new PlayerEngine({ ...base.callbacks, onPlaying })
    const fakeAudio = engine.audio as unknown as FakeAudio
    await engine.play(song, 'exhigh')
    const srcBefore = fakeAudio.src
    engine.pause()
    fakeAudio.currentSrc = srcBefore
    fakeAudio.duration = 5 // 若误判试听会推进到 JSON 直链
    fakeAudio.dispatch('loadedmetadata')
    fakeAudio.dispatch('canplay')
    fakeAudio.dispatch('error')
    await new Promise((r) => setTimeout(r, 10))
    expect(onPlaying).not.toHaveBeenCalled()
    expect(fetchSongDirectUrlMock).not.toHaveBeenCalled()
    expect(fakeAudio.src).toBe(srcBefore)
  })

  it('playing 时 togglePlay 调 pause，未 playing 时调 resume', async () => {
    const engine = new PlayerEngine(makeCallbacks().callbacks)
    const fakeAudio = engine.audio as unknown as FakeAudio
    await engine.play(song, 'exhigh')
    const before = fakeAudio.playAttempts
    fakeAudio.paused = false
    engine.togglePlay()
    expect(fakeAudio.paused).toBe(true)
    engine.togglePlay()
    expect(fakeAudio.playAttempts).toBe(before + 1)
  })
})
```

`tests/unit/player-store.spec.ts` 的 `fakeEngine` 增加 `pause: vi.fn()`, `resume: vi.fn()`，新增用例：

```ts
it('pause/resume/seekToMs 调用引擎对应方法，无曲目时不调用', () => {
  const player = usePlayerStore()
  player.pause()
  player.resume()
  player.seekToMs(1000)
  expect(fakeEngine.pause).not.toHaveBeenCalled()
  expect(fakeEngine.resume).not.toHaveBeenCalled()
  expect(fakeEngine.seek).not.toHaveBeenCalled()
  player.playQueue([makeSong(1)], 0)
  player.playing = true
  player.loading = true
  player.pause()
  expect(fakeEngine.pause).toHaveBeenCalledTimes(1)
  expect(player.playing).toBe(false)
  expect(player.loading).toBe(false)
  player.resume()
  expect(fakeEngine.resume).toHaveBeenCalledTimes(1)
  player.seekToMs(2500)
  expect(fakeEngine.seek).toHaveBeenCalledWith(2500)
  player.seekToMs(Number.NaN)
  expect(fakeEngine.seek).toHaveBeenCalledTimes(1)
})
```

- [ ] **Step 2: 运行确认红灯**

Run: `npx vitest run tests/unit/engine-chain.spec.ts tests/unit/player-store.spec.ts`
Expected: FAIL（`engine.pause`/`player.pause` 不是函数）。

- [ ] **Step 3: 最小实现**

`src/player/engine.ts`：
- 新增私有 `userPaused = false`；`play()` 开头（`++this.token` 附近）置 `this.userPaused = false`。
- 构造函数事件监听改为：
  - `error`：`if (this.userPaused || !this.isEventForCurrentAttempt()) return` 后 `requestAdvance`。
  - `loadedmetadata`：条件加 `!this.userPaused` 再 `advance`。
  - `playing`：调 `onPlaybackResumed()`（内含 `onBufferingChange(false)` + `onPlaying()`）。
  - `canplay`：只调 `this.callbacks.onBufferingChange?.(false)`（并同样受 `isEventForCurrentAttempt()` 保护），不再调 `onPlaying()`。
- `advance(reason)` 第一行 `if (this.userPaused) return`。
- `runChain` 中 `this.audio.src = resolution.url` 之后、`this.audio.play()` 之前插入 `if (token !== this.token || this.userPaused) return`。
- 新增方法：
  - `pause(): void { this.userPaused = true; window.clearTimeout(this.advanceTimer); this.audio.pause() }`
  - `resume(): void { this.userPaused = false; if (this.currentSong && !this.pendingUrl) { void this.play(this.currentSong, this.level, this.preloadedFirst ?? undefined); return } void this.audio.play().catch((err: DOMException) => { if (err && err.name === 'NotAllowedError') this.callbacks.onPaused() }) }`
- `togglePlay()`：`if (this.audio.paused) this.resume(); else this.pause()`。

`src/stores/player.ts` 新增 actions（放在 `togglePlay` 附近）：
- `pause()`：`if (!this.hasCurrent) return; getEngine(engineCallbacksForStore()).pause(); this.playing = false; this.loading = false`
- `resume()`：`if (!this.hasCurrent) return; this.loading = true; getEngine(engineCallbacksForStore()).resume()`
- `seekToMs(ms: number)`：`if (!this.hasCurrent || !Number.isFinite(ms)) return; getEngine(engineCallbacksForStore()).seek(Math.max(0, ms))`

- [ ] **Step 4: 运行确认绿灯**

Run: `npx vitest run tests/unit/engine-chain.spec.ts tests/unit/player-store.spec.ts tests/unit/engine-output-device.spec.ts`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add src/player/engine.ts src/stores/player.ts tests/unit/engine-chain.spec.ts tests/unit/player-store.spec.ts
git commit -m "fix(player): 增加幂等播放控制并修复加载期暂停后延迟起播"
```

---

### Task 3: 安卓原生前台服务、MediaSession/MediaStyle 通知、WakeLock 与插件

**Files:**
- Create: `android/app/src/main/java/cn/nextmusic/app/media/SessionStateStore.java`
- Create: `android/app/src/main/java/cn/nextmusic/app/media/PlaybackCommands.java`
- Create: `android/app/src/main/java/cn/nextmusic/app/media/PlaybackService.java`
- Create: `android/app/src/main/java/cn/nextmusic/app/media/NextMusicMediaPlugin.java`
- Create: `android/app/src/main/res/drawable/ic_stat_music.xml`
- Modify: `android/app/src/main/java/cn/nextmusic/app/MainActivity.java`
- Modify: `android/app/src/main/AndroidManifest.xml`
- Modify: `android/app/src/main/res/values/strings.xml`
- Test: Create `android/app/src/test/java/cn/nextmusic/app/media/SessionStateStoreTest.java`；Create `tests/unit/android-media-manifest.spec.ts`

**Interfaces:**
- Produces（Task 4 JS 包装层使用）：
  - JS 插件名 `NextMusicMedia`，方法：
    - `updateState(options: { songId: number; title: string; artist: string; album: string; artworkUrl: string; durationMs: number; positionMs: number; playing: boolean; loading: boolean; canPrev: boolean; canNext: boolean }): Promise<void>`
    - `stopSession(): Promise<void>`
    - `requestNotificationPermission(): Promise<{ granted: boolean }>`
    - `openBatteryOptimizationSettings(): Promise<{ opened: boolean }>`
    - `addListener('mediaCommand' | 'memoryTrim', cb)`（原生 `notifyListeners` 事件；`mediaCommand` data 为 `{ command: string, positionMs?: number }`，`memoryTrim` data 为 `{ level: number }`）。

- [ ] **Step 1: 写失败测试（JUnit + Vitest 契约测试）**

`android/app/src/test/java/cn/nextmusic/app/media/SessionStateStoreTest.java`（package `cn.nextmusic.app.media`，JUnit 4 `org.junit.Test` + `Assert`）断言：
- `SessionStateStore.Data d = new SessionStateStore.Data(); d.songId = 42; d.title = "歌"; d.playing = true; d.positionMs = 1000;`
  - `SessionStateStore.copy(d)` 深拷贝（修改副本 `positionMs` 不影响原对象）。
  - position/duration 变化时 `SessionStateStore.notificationSignature(d1).equals(SessionStateStore.notificationSignature(d2))` 为 true；`playing` 或 `songId` 变化时为 false。
- `PlaybackCommands.commandForNotificationAction` 对 `ACTION_PREV/ACTION_PLAY/ACTION_PAUSE/ACTION_NEXT` 分别返回 `"prev"/"play"/"pause"/"next"`，对未知返回 null；各 ACTION 常量互不相等。
- `set/snapshot/clear` 线程安全持有最新副本且 clear 后 `songId == 0`。

`tests/unit/android-media-manifest.spec.ts`（`node:fs` 读取）断言：
- `AndroidManifest.xml` 含四个权限名、`cn.nextmusic.app.media.PlaybackService`、`android:foregroundServiceType="mediaPlayback"`、`android:exported="false"`；同时只检查原 `INTERNET` 仍在。
- `MainActivity.java` 含 `registerPlugin(NextMusicMediaPlugin.class)`、`super.onCreate(savedInstanceState)` 和 `onTrimMemory`。
- `PlaybackService.java` 源码不含 `FLAG_HANDLES_MEDIA_BUTTONS`、`NotificationCompat.MediaStyle`、`setMediaButtonReceiver(`；含 `Notification.MediaStyle`、`PARTIAL_WAKE_LOCK`、`FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK`、`VISIBILITY_PUBLIC`、`HttpURLConnection`、`setConnectTimeout(5000)`、`setReadTimeout(5000)`、`onSeekTo`/`onRewind`/`onFastForward`。
- `ic_stat_music.xml` 含 `vector` 且不含 `<image`；不含 emoji（源码不含 `\u{1F300}`-`\u{1FAFF}` 范围字符）。

- [ ] **Step 2: 运行确认红灯**

Run:
- `npx vitest run tests/unit/android-media-manifest.spec.ts` → Expected FAIL（文件/权限缺失）。
- `cd /Users/error404/NextMusic/android && JAVA_HOME=/Users/error404/Library/Java/JavaVirtualMachines/temurin-21.jdk/Contents/Home ANDROID_HOME=/usr/local/share/android-commandlinetools ./gradlew :app:compileDebugUnitTestJavaWithJavac` → Expected FAIL（`SessionStateStore`/`PlaybackCommands` 不存在）。

- [ ] **Step 3: 实现纯 Java 状态与命令类并跑 JUnit 绿灯**

`SessionStateStore.java`（纯 Java，`cn.nextmusic.app.media`）：
- `public static final class Data`：public 字段 `long songId = 0; String title = ""; String artist = ""; String album = ""; String artworkUrl = ""; long durationMs = 0; long positionMs = 0; boolean playing = false; boolean loading = false; boolean canPrev = false; boolean canNext = false;`。
- 静态方法：`copy(Data src)`、`notificationSignature(Data d)`（拼接 `songId,title,artist,album,artworkUrl,playing,loading,canPrev,canNext`，不含 positionMs/durationMs）、`public static synchronized void set(Data d)`、`public static synchronized Data snapshot()`、`public static synchronized void clear()`（内部 `private static Data current = new Data()`，外部拿到的永远是 copy）。

`PlaybackCommands.java`（纯 Java）：
- 命令常量：`CMD_PLAY="play"`, `CMD_PAUSE="pause"`, `CMD_NEXT="next"`, `CMD_PREV="prev"`, `CMD_STOP="stop"`（`seek`/`seekbackward`/`seekforward` 由回调直接传字面量或补常量 `CMD_SEEK/CMD_SEEKBACKWARD/CMD_SEEKFORWARD`）。
- Action 常量：`ACTION_SYNC = "cn.nextmusic.app.media.action.SYNC"`, `ACTION_PREV = "...PREV"`, `ACTION_PLAY = "...PLAY"`, `ACTION_PAUSE = "...PAUSE"`, `ACTION_NEXT = "...NEXT"`, `ACTION_STOP = "...STOP"`（完整 `cn.nextmusic.app.media.action.*` 前缀）。
- `public static String commandForNotificationAction(String action)` 映射 prev/play/pause/next，其他返回 null。

Run: `cd /Users/error404/NextMusic/android && JAVA_HOME=... ANDROID_HOME=... ./gradlew :app:testDebugUnitTest --tests 'cn.nextmusic.app.media.SessionStateStoreTest'` → PASS。

- [ ] **Step 4: 实现资源、Manifest、MainActivity、Service 与插件 Java 类**

- `ic_stat_music.xml`：24x24 viewport 白色填充音符 path（如 `<path android:fillColor="#FFFFFFFF" android:pathData="M12,3v10.55A4,4 0 1,0 14,17V7h4V3h-6z"/>` 风格的简单音符矢量，确保闭合合法 pathData，可用 `M12 3v10.55A4 4 0 1 0 14 17V7h4V3h-6z` 或直接两条 path 圆+杆），无 `<image>`。
- `strings.xml` 加 `<string name="media_playback_channel_name">音乐播放</string>`。
- `AndroidManifest.xml` 按 Global Constraints 加 4 个 `uses-permission`，`<application>` 内加 `PlaybackService`（`exported="false"`、`foregroundServiceType="mediaPlayback"`，完整类名 `cn.nextmusic.app.media.PlaybackService`）。不删既有 `INTERNET`。
- `MainActivity.java`：`onCreate(Bundle)` 中先 `registerPlugin(NextMusicMediaPlugin.class)` 再 `super.onCreate`；`public void onTrimMemory(int level)` 调 `super.onTrimMemory(level)` 与 `NextMusicMediaPlugin.emitMemoryTrim(level)`。
- `PlaybackService.java` 要点（严格按设计 §6.2C）：
  - `onCreate`：建低重要性通知渠道（API 26+，无声音震动、`setShowBadge(false)`）；建 `MediaSession(this, "NextMusic")`、callback、`setPlaybackToLocal(AudioAttributes USAGE_MEDIA/CONTENT_TYPE_MUSIC)`、`setSessionActivity`（打开 `MainActivity` 的 FLAG_IMMUTABLE PendingIntent）、`setActive(true)`；建 `PARTIAL_WAKE_LOCK`（tag `"NextMusic:playback"`，`setReferenceCounted(false)`）；建单线程封面 `ExecutorService` 与上限 8 张的 `synchronizedMap(new LinkedHashMap<String, Bitmap>())`（覆写 `removeEldestEntry` 返回 `size() > 8`）。
  - `requestUpdate(Context)` / `requestStop(Context)` 静态方法按设计走 `activeInstance` 主线程 `Handler` 或 `startForegroundService`/`stopService`。
  - `onStartCommand`：先 `ensureForeground()`（首次 `startForeground(1001, notification[, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK on API>=29])`）保证 5 秒窗口；处理 `ACTION_STOP`（`emitMediaCommand(CMD_STOP, null)` + `teardownAndStop()` 并 return）与普通按钮命令（`commandForNotificationAction` 非空则 emit，再 `refreshFromState()`）；返回 `START_NOT_STICKY`。
  - `refreshFromState()`：快照 `songId <= 0` 时 `teardownAndStop()`；否则更新 PlaybackState（`loading ? STATE_BUFFERING : playing ? STATE_PLAYING : STATE_PAUSED`，actions = `PLAY|PAUSE|PLAY_PAUSE|SKIP_TO_NEXT|SKIP_TO_PREVIOUS|SEEK_TO|STOP`，position/speed/updateTime 显式 4 参 `setState`），按 `notificationSignature()` 变化或封面更新才重建通知（`setOngoing(playing)`、`setDeleteIntent(ACTION_STOP PendingIntent)`、紧凑三键 `setShowActionsInCompactView(0,1,2)`、`Notification.MediaStyle().setMediaSession(token)`，Action 图标在 `playing || loading` 时用暂停图标并绑 `ACTION_PAUSE`，否则播放图标绑 `ACTION_PLAY`），WakeLock 在 `playing || loading` 持有、否则释放，按需调用 `mediaSession.setMetadata`（bitmap 非空才 `putBitmap`）。
  - 封面异步下载：`URI.create(artworkUrl).toURL().openConnection()` 强转 `HttpURLConnection`，`setConnectTimeout(5000)` / `setReadTimeout(5000)`，decode 后等比缩到 ≤512，校验当前 songId 未变后主线程刷新；异常吞掉不崩；完成时断开 connection。
  - `onTaskRemoved` emit `pause`（尽力）并 `teardownAndStop()`；`onDestroy` 释放 WakeLock、`mediaSession.setActive(false)` + `release()`、`stopForeground(STOP_FOREGROUND_REMOVE)`、线程池 `shutdownNow()`、清 `activeInstance`；`onBind` 返回 null。
  - 避免全部 deprecated API：`Notification.Action.Builder(Icon.createWithResource(...), title, pi)`、`Notification.Builder.addAction(Action)`、API 26+ `new Notification.Builder(this, CHANNEL_ID)` / 24-25 `new Notification.Builder(this)`（仅 API 24/25 分支被 Java 编译器判 deprecated，用 `@SuppressWarnings("deprecation")` 标在 buildNotification 方法上）。禁止 `@Deprecated` 的 `setPriority`/`setSound` 等。
- `NextMusicMediaPlugin.java`：
  - `@CapacitorPlugin(name = "NextMusicMedia", permissions = { @Permission(strings = { "android.permission.POST_NOTIFICATIONS" }, alias = "notifications") })`。
  - `load()` 记 `activePlugin = this`；`protected void handleOnDestroy()` 清引用并 `super.handleOnDestroy()`。
  - `updateState(PluginCall)` 用 `call.getString(k, default)`、`call.getLong(k, 0L)`（注意 null 判空 `Long v = call.getLong(...); data.x = v == null ? 0L : v;`）、`call.getBoolean(k, false)` 组装 `SessionStateStore.Data`；set 后按 `songId > 0` 调 `requestUpdate` 或 `requestStop`；resolve。
  - `stopSession(PluginCall)`：`SessionStateStore.clear()` + `PlaybackService.requestStop(getContext())` + resolve。
  - `requestNotificationPermission(PluginCall)`：`SDK < 33` 或 `getContext().checkSelfPermission("android.permission.POST_NOTIFICATIONS") == PackageManager.PERMISSION_GRANTED` 直接 resolve `{granted:true}`；否则 `requestPermissionForAlias("notifications", call, "onNotificationPermissionResult")`；`@PermissionCallback private void onNotificationPermissionResult(PluginCall call)` 再查 checkSelfPermission 后 resolve `{granted}`。
  - `openBatteryOptimizationSettings(PluginCall)`：try `Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)`，`getActivity().startActivity`；catch 回退 `Settings.ACTION_APPLICATION_DETAILS_SETTINGS` + `Uri.fromParts("package", getContext().getPackageName(), null)`；resolve `{opened: boolean}`，所有异常吞掉并 resolve `{opened:false}`。
  - 静态 `emitMediaCommand(String command, Long positionMs)` / `emitMemoryTrim(int level)`：主线程 Handler `post`，对 `activePlugin`（局部快照防中途置 null）调 `notifyListeners("mediaCommand", obj)` / `notifyListeners("memoryTrim", obj)`；`command` 为 null 时忽略。

- [ ] **Step 5: 编译与测试绿灯**

Run:
```bash
cd /Users/error404/NextMusic
npx vitest run tests/unit/android-media-manifest.spec.ts
cd android && JAVA_HOME=/Users/error404/Library/Java/JavaVirtualMachines/temurin-21.jdk/Contents/Home ANDROID_HOME=/usr/local/share/android-commandlinetools ./gradlew :app:testDebugUnitTest :app:assembleDebug
```
Expected: Vitest PASS；Gradle `BUILD SUCCESSFUL`（`testDebugUnitTest` 全过，`assembleDebug` 三 APK 产出）。

- [ ] **Step 6: Commit**

```bash
git add android/app/src/main/java/cn/nextmusic/app/media/SessionStateStore.java android/app/src/main/java/cn/nextmusic/app/media/PlaybackCommands.java android/app/src/main/java/cn/nextmusic/app/media/PlaybackService.java android/app/src/main/java/cn/nextmusic/app/media/NextMusicMediaPlugin.java android/app/src/main/java/cn/nextmusic/app/MainActivity.java android/app/src/main/AndroidManifest.xml android/app/src/main/res/drawable/ic_stat_music.xml android/app/src/main/res/values/strings.xml android/app/src/test/java/cn/nextmusic/app/media/SessionStateStoreTest.java tests/unit/android-media-manifest.spec.ts
git commit -m "feat(android): 新增媒体前台服务、MediaSession 通知与本地桥接插件"
```

---

### Task 4: 渲染层统一媒体控制与安卓 JS 插件包装

**Files:**
- Create: `src/utils/androidMedia.ts`
- Create: `src/player/mediaControls.ts`
- Modify: `src/vite-env.d.ts`
- Modify: `src/App.vue`
- Test: Create `tests/unit/android-media-wrapper.spec.ts`；Create `tests/unit/media-controls.spec.ts`

**Interfaces:**
- Consumes: Task 2 的 `player.pause()/resume()/seekToMs(ms)`、`nextSongPreloader.evictExcept(id)`、`withImageSize(url, size)`（`@/api/normalize`）、`artistsText(song)`（`@/api/normalize`）、`isCapacitorNative()`（`@/utils/mobile`）。
- Produces（Task 5/6 使用）:
  - `src/utils/androidMedia.ts`：
    - `AndroidMediaStatePayload`（字段与 Task 3 `updateState` 入参一致）
    - `updateAndroidMediaState(state: AndroidMediaStatePayload): Promise<void>`
    - `stopAndroidSession(): Promise<void>`
    - `requestAndroidNotificationPermission(): Promise<boolean>`
    - `openAndroidBatteryOptimizationSettings(): Promise<boolean>`
    - `onAndroidMediaEvent(eventName: 'mediaCommand' | 'memoryTrim', cb: (data: unknown) => void): () => void`
  - `src/player/mediaControls.ts`：`initMediaControls(): () => void`（App setup 调用一次）、`createMediaCommandHandler(...)`、`buildWebArtwork(picUrl?: string): { src: string; sizes: string }[]`、`buildAndroidMediaPayload(...)`（供单测直接调用）。
  - `DesktopBridge` 新增可选：`updateMediaState?(state: { hasTrack: boolean; playing: boolean; canPrev: boolean; canNext: boolean }): void`、`onMediaCommand?(callback: (command: string, payload?: { positionMs?: number }) => void): void`。

- [ ] **Step 1: 写失败测试**

`tests/unit/android-media-wrapper.spec.ts`：
- mock `@capacitor/core` 的 `registerPlugin` 返回 hoisted 的 fake plugin（含 `updateState`、`stopSession`、`requestNotificationPermission`、`openBatteryOptimizationSettings`、`addListener` 均为 `vi.fn`）。
- 用例：
  1. 非 native（`globalThis.Capacitor` 无 `isNativePlatform` 或返回 false）调用四个写函数时不调用 fake plugin 方法且 resolve 不 reject（`request...` 返回 true/false 合理默认值：`request...` false 或 true 定死——定 false 更诚实：`{granted:false}`→false；打开设置返回 false）。
  2. native 为 true 时透传参数给 fake plugin；当 fake plugin 的 `updateState` reject 时 `updateAndroidMediaState` 不 reject。
  3. `onAndroidMediaEvent('mediaCommand', cb)` 注册对应 listener，fake 触发后 cb 收到 data；调用返回的 disposer 会调用返回 handle 的 `remove()`（异步注册完成后才 dispose 或先 dispose 后完成都要 remove，测试后者）。非 native 时返回 no-op disposer 且不调用 `addListener`。

`tests/unit/media-controls.spec.ts`：
- 顶部 `vi.hoisted` 定义 `androidMock`（`updateAndroidMediaState`、`stopAndroidSession`、`requestAndroidNotificationPermission`、`openAndroidBatteryOptimizationSettings` vi.fn、`listeners: Record<string, (d: unknown) => void>`，`onAndroidMediaEvent` 存 cb 并返回 remove vi.fn）。
- `vi.mock('@/utils/androidMedia', ...)`；mock `@/player/engine` 的 `getEngine` 返回 `{ play: vi.fn(async()=>{}), togglePlay: vi.fn(), pause: vi.fn(), resume: vi.fn(), seek: vi.fn(), setVolume: vi.fn() }`；`vi.spyOn(nextSongPreloader, 'evictExcept')`。
- 测试辅助 `setupEnv({ native: boolean, mediaSession: boolean, electronBridge?: Record<string, unknown> })`：设置 `globalThis.Capacitor = { isNativePlatform: () => native }`（清理时 delete）、在 `navigator` 上用 `Object.defineProperty` 注入 fake `mediaSession`（`metadata/playbackState` 可写，`setActionHandler: vi.fn((a, cb) => handlers[a] = cb)`，`setPositionState: vi.fn()`）并 stub `globalThis.MediaMetadata = class { constructor(public init: any) {} }`，调 `setActivePinia(createPinia())` 和 `initMediaControls()`（每个用例结束 `afterEach` 调 disposer 清理 watchers 与 `document.title` 无关状态，避免跨用例串扰）。
- 断言用例（至少）：
  1. **纯 Web 有 mediaSession**：`player.playQueue([song1, song2], 0)` → metadata.title=`song1.name`、artwork 含 512x512 且 https；设 `player.playing = true`（直接赋值 store 触发 watch，或 `await nextTick()`）→ playbackState `'playing'`；duration=0 时 `setPositionState` 不调用；duration 正常且 position 超界时 position clamp 到 `[0, duration]`。
  2. **无 mediaSession 环境**：不抛错，basic 播放正常。
  3. **命令映射与 100ms 去重**：用 `createMediaCommandHandler({ getPlayer: () => player, now: () => fakeNow, onStop })` 直接测：100ms 内两次 `'next'` 只推进一次；`fakeNow += 150` 后再 `'next'` 推进第二次；同 100ms 内 `'next'` 后 `'prev'` 都执行；`'seekbackward'` 默认减 10 秒且带 `seekOffsetSec=30` 减 30 秒（断言 `fakeEngine.seek` 收到目标 ms）。
  4. **Android native 同步与权限一次**：native=true 时 `playQueue` 后 `updateAndroidMediaState` 被调（songId/title/artworkUrl 正确、含 `canPrev/canNext`），`requestAndroidNotificationPermission` 只调用 1 次（切歌不再调）；触发 `mediaCommand` listener `{ command: 'pause' }` 后 `player.playing === false`；触发 `memoryTrim` `{ level: 40 }` 调 `evictExcept(currentSong.id)` 且 `player.preloadedNextFor` 归零；非 native 时 `updateAndroidMediaState` 不被调用。
  5. **停止会话不复活**（Review Focus #3）：`sessionActive` 激活并推过安卓状态后，触发 `'stop'`（从 `mediaCommand` listener 或 web `handlers.stop()`）：调了 `stopAndroidSession`，之后手动 `player.loading = true` 或改 `currentTimeMs` 触发 watcher 后 `updateAndroidMediaState` 的调用次数不再增加；当 `player.playing = true` 时重新调用 `updateAndroidMediaState` 且 web `playbackState === 'playing'`。
  6. **Electron 桥**：stub `window.nextmusicDesktop = { mainApiBase: '', setGeneralUnblock: vi.fn(), updateMediaState: vi.fn(), onMediaCommand: vi.fn(cb => { electronCb = cb }) }`（非 native）：起播后 `updateMediaState` 收到 `{ hasTrack: true, playing: ... }`；调用 `electronCb('next')` 触发切歌；`'stop'` 后 `updateMediaState` 最后收到 `hasTrack: false`。
  7. `App.vue` 源码包含 `initMediaControls()`。

- [ ] **Step 2: 运行确认红灯**

Run: `npx vitest run tests/unit/android-media-wrapper.spec.ts tests/unit/media-controls.spec.ts`
Expected: FAIL（`androidMedia`/`mediaControls` 不存在，`DesktopBridge` 无新方法）。

- [ ] **Step 3: 实现包装模块、类型、控制模块与 App 挂载**

1. `src/vite-env.d.ts` `DesktopBridge` 内加 `updateMediaState?` 和 `onMediaCommand?`（签名见 Interfaces，内联对象类型，勿 top-level import）。
2. `src/utils/androidMedia.ts`：
   - `import { registerPlugin } from '@capacitor/core'`（`@capacitor/core` 已在 devDependencies，纯 TS 类型约束接口 `NextMusicMediaPlugin` 仅声明 4 个 Promise 方法 + `addListener(eventName: string, cb: (data: unknown) => void): Promise<{ remove: () => Promise<void> }>`）。
   - `const NativeMedia = registerPlugin<NextMusicMediaPlugin>('NextMusicMedia')`；非 native 直接短路不调用；native 下所有 Promise 用 `.catch(err => { console.warn('[nextmusic] 原生媒体插件调用失败', err); return 默认值 })` 绝不抛出。`requestAndroidNotificationPermission` 非 native 返回 `false`；`openAndroidBatteryOptimizationSettings` 非 native 或异常返回 `false`。
   - `onAndroidMediaEvent`：`if (!isCapacitorNative()) return () => {}`；`let disposed = false; let handle: { remove: () => Promise<void> } | null = null; NativeMedia.addListener(eventName, cb).then(h => { handle = h; if (disposed) void h.remove() }).catch(() => undefined)`；返回 `() => { disposed = true; if (handle) void handle.remove() }`。
3. `src/player/mediaControls.ts`：
   - 严格按设计 §6.4 实现 `buildWebArtwork`（96/192/512 三档，`withImageSize` 返回非空才放入数组）、`buildAndroidMediaPayload`（`title: song.name`、`artist: artistsText(song)`、`album: song.album?.name ?? ''`、`artworkUrl: withImageSize(song.album?.picUrl, 300) ?? ''`、`canPrev/canNext: player.queue.length > 1`）。
   - `createMediaCommandHandler(opts: { getPlayer: () => ReturnType<typeof usePlayerStore>; now?: () => number; onStop: () => void; onSeek?: () => void }): (command: string, positionMs?: number, seekOffsetSec?: number) => void`：
     - 离散命令 `new Set(['play','pause','toggle','next','prev','stop'])` 做 100ms 去重（`if (lastCommand === command && now() - lastAt < 100) return`；未知命令直接 return 不更新 lastAt）。
     - `'seek'` 有有限 `positionMs` 时 `player.seekToMs(positionMs)`；`'seekbackward'`/`'seekforward'` 用 `offsetSec = Number.isFinite(seekOffsetSec) && seekOffsetSec! > 0 ? seekOffsetSec! : 10`，目标 `currentTimeMs ± offsetSec*1000` 调 `seekToMs`；均调 `onSeek?.()`。
     - `'play'`：`if (!player.playing) player.resume()`；`'pause'`：`player.pause()`；`'toggle'`：`player.playing || player.loading ? player.pause() : player.resume()`；`'next'`/`'prev'` 有队列才调；`'stop'`：先 `player.pause()` 再 `opts.onStop()`（`onStop` 内部改 sessionActive、stop 原生与 web playbackState 'none'；由于 handler 同步执行，watcher 是 Vue 异步队列，sessionActive 在微任务 flush 前已为 false，确保不复活）。
   - `initMediaControls()`：模块级 `let activeCleanup: (() => void) | null = null`，重复调用先执行 `activeCleanup()`，返回 cleanup 并存入 `activeCleanup`。
     - 闭包变量：`sessionActive = false`、`androidSessionStarted = false`、`permissionRequested = false`、`lastTrackId = -1`、`lastWebPosAt = 0`、`lastAndroidPosAt = 0`、`explicitlyStopped = false`。
     - web `syncPlaybackState()`：`!currentSong || !sessionActive ? 'none' : player.playing ? 'playing' : 'paused'`。
     - `onStop` 回调：置 `sessionActive = false; explicitlyStopped = true`；`if (androidSessionStarted || isCapacitorNative()) { void stopAndroidSession(); androidSessionStarted = false }`；`ms.playbackState = 'none'`。
     - 主状态 watcher（`watch([() => player.currentSong?.id ?? 0, () => player.playing, () => player.loading, () => player.queue.length], (newVals, oldVals) => {...}, { immediate: true })`）：
       - 计算 `id = newVals[0]`；曲目 id 变化且非 0（含从 0 首次出现）或 `player.playing` 时 `sessionActive = true`、`explicitlyStopped = false`。
       - `id !== lastTrackId` 时更新 `lastTrackId` 并 `syncMetadata()`；`syncPlaybackState()` 与 `syncPositionState(true)`。
       - 安卓分支（`isCapacitorNative()`）：有 `sessionActive && currentSong` → 推 `updateAndroidMediaState(buildAndroidMediaPayload(...))`、`androidSessionStarted = true`、`if (!permissionRequested) { permissionRequested = true; void requestAndroidNotificationPermission() }`；否则若 `androidSessionStarted` → `void stopAndroidSession(); androidSessionStarted = false`。
       - Electron 分支：若 `bridge?.updateMediaState` → 调 `{ hasTrack: Boolean(currentSong && sessionActive), playing: player.playing, canPrev: player.queue.length > 1, canNext: player.queue.length > 1 }`。
     - 位置 watcher：`watch(() => player.currentTimeMs, () => { const now = Date.now(); if (now - lastWebPosAt >= 1000) { lastWebPosAt = now; syncPositionState(false) } if (isCapacitorNative() && sessionActive && player.playing && now - lastAndroidPosAt >= 5000) { lastAndroidPosAt = now; void updateAndroidMediaState(...) } })`；`onSeek` 回调里立即 `syncPositionState(true)` 并推一次安卓位置。
     - 注册 web action handlers（`setActionHandler` try/catch）：`play/pause/previoustrack/nexttrack/seekto/seekbackward/seekforward/stop`（`seekto` 取 `details.seekTime`，有限值才传 `positionMs = seekTime*1000`；`seekbackward/forward` 把 `details.seekOffset` 传为第三参 `seekOffsetSec`）。
     - 安卓事件注册只在 `isCapacitorNative()` 时执行（存 disposer 数组）：`onAndroidMediaEvent('mediaCommand', d => { const p = d as {command?:unknown; positionMs?:unknown}; if (typeof p?.command === 'string') handler(p.command, typeof p.positionMs === 'number' ? p.positionMs : undefined) })` 与 `memoryTrim` 处理。
     - Electron `onMediaCommand` 注册（若函数存在）：`bridge.onMediaCommand((command) => handler(command))`。
     - cleanup 执行 watchers stop 函数、安卓事件 disposer、把已注册 action handlers 置 null（try/catch）、清 `metadata` 与 `playbackState='none'`、`if (activeCleanup === cleanup) activeCleanup = null`。
4. `src/App.vue`：`import { computed, onUnmounted } from 'vue'`（原只 import computed），加 `import { initMediaControls } from '@/player/mediaControls'`，在 setup 内 `onUnmounted(initMediaControls())`（注意立即调用 `initMediaControls()` 拿 disposer，不是把函数本身传给 onUnmounted）。

- [ ] **Step 4: 运行确认绿灯**

Run: `npx vitest run tests/unit/android-media-wrapper.spec.ts tests/unit/media-controls.spec.ts && npm run typecheck`
Expected: PASS 且 typecheck 无错误（若其他组件测试的 fakeEngine 因新增 store 方法未 mock 而失败，补全对应单测 fakeEngine 的 `pause/resume` 后再跑 `npm test` 全量确认）。

- [ ] **Step 5: Commit**

```bash
git add src/utils/androidMedia.ts src/player/mediaControls.ts src/vite-env.d.ts src/App.vue tests/unit/android-media-wrapper.spec.ts tests/unit/media-controls.spec.ts
# 若有为补齐测试 fakeEngine 而改的其他测试文件，也显式加入上面
git commit -m "feat(player): 接入统一媒体控制并桥接安卓原生媒体会话"
```

---

### Task 5: Electron 媒体键、任务栏按钮、防休眠与 IPC 桥

**Files:**
- Create: `electron/src/mediaController.ts`
- Create: `electron/src/mediaIcons.ts`
- Modify: `electron/src/preload.ts`
- Modify: `electron/src/main.ts`
- Test: Create `tests/unit/electron-media-controller.spec.ts`；Create `tests/unit/desktop-media-bridge.spec.ts`

**Interfaces:**
- Consumes: Task 4 `DesktopBridge` 的 `updateMediaState` / `onMediaCommand` 签名；Task 4 的 `createMediaCommandHandler` 100ms 去重（main 重复发送的 `'toggle'`/`'next'` 等安全吸收）。
- Produces:
  - `electron/src/mediaController.ts`：`export interface DesktopMediaState { hasTrack: boolean; playing: boolean; canPrev: boolean; canNext: boolean }`、`export interface MediaMainDeps`（`globalShortcut: { register(acc: string, cb: () => void): boolean; unregister(acc: string): void }`、`powerSaveBlocker: { start(type: 'prevent-app-suspension'): number; stop(id: number): void }`、`onStateChange?: (state: DesktopMediaState) => void`、`onCommand: (command: 'play' | 'pause' | 'toggle' | 'next' | 'prev' | 'stop') => void`、`canRegisterGlobalShortcuts?: () => boolean`、`logWarn?: (msg: string) => void`）、`export const MEDIA_SHORTCUTS`、`export class MediaController { constructor(deps: MediaMainDeps); update(state: DesktopMediaState): void; dispose(): void }`。
  - `electron/src/mediaIcons.ts`：导出 `prevIconDataUrl`, `playIconDataUrl`, `pauseIconDataUrl`, `nextIconDataUrl`（四个字符串）。

- [ ] **Step 1: 写失败测试**

`tests/unit/electron-media-controller.spec.ts`（用 `import { MediaController, MEDIA_SHORTCUTS } from '../../electron/src/mediaController'`）：
- 假 `deps`（`register` vi.fn 默认 true，`unregister` vi.fn，`powerSaveBlocker.start` vi.fn 返回 7，`stop` vi.fn，`onStateChange` vi.fn，`onCommand` vi.fn，`canRegisterGlobalShortcuts` vi.fn(() => true)）。
- 用例：
  1. `hasTrack:false, playing:true`（异常输入也防）：不注册快捷键、不启动 blocker（只在 `hasTrack && playing` 启动 blocker，避免无曲目后台空耗电）、`onStateChange` 至少被调用一次。
  2. 切到 `hasTrack:true, playing:true`：注册 4 个媒体键 accelerator；模拟执行各注册回调分别触发 `'toggle'/'next'/'prev'/'stop'` 命令给 `onCommand`；`blocker.start` 只调用一次且参数 `'prevent-app-suspension'`；重复 `update` 不重复 start；再 `playing:false` 时 `blocker.stop(7)` 只调一次。
  3. `canRegisterGlobalShortcuts` 返回 false 时：即使 `hasTrack:true, playing:true` 也不注册快捷键，但 blocker 正常启动；再切回 true 时会补注册（`attempted` 重置逻辑）。
  4. `register` 仅 `MediaPlayPause` 返回 true 其余 false：清除 `hasTrack:false` 后只调用 1 次 `unregister('MediaPlayPause')`；调 `dispose()` 不重复注销；`dispose()` 幂等。
  5. `onStateChange` 在 `canPrev`/`canNext` 变化时也触发（thumbar 按钮禁用态依赖它）。

`tests/unit/desktop-media-bridge.spec.ts`：
- 读取 `electron/src/preload.ts`、`electron/src/main.ts`、`src/vite-env.d.ts` 源码：
  - preload 含 `'desktop:media-state'`、`'desktop:media-command'`、`updateMediaState`、`onMediaCommand`。
  - main 含 `setThumbarButtons`、`backgroundThrottling: false`、`new MediaController`、`isTrustedAccessibilityClient(false)`、`will-quit`，不含 `appendSwitch('disable-features', 'HardwareMediaKeyHandling`。
  - `vite-env.d.ts` 含 `updateMediaState` 与 `onMediaCommand`。
- 动态 `import('../../electron/src/mediaIcons')`：四个导出均为 `data:image/png;base64,` 开头，Buffer 解码前 8 字节为 PNG magic `[137,80,78,71,13,10,26,10]`，IHDR 宽高（buf.readUInt32BE(16/20)）均为 32，长度 > 100 字节。

- [ ] **Step 2: 运行确认红灯**

Run: `npx vitest run tests/unit/electron-media-controller.spec.ts tests/unit/desktop-media-bridge.spec.ts`
Expected: FAIL（模块/接线不存在）。

- [ ] **Step 3: 实现 MediaController、mediaIcons、preload 与 main 接线**

1. `electron/src/mediaController.ts` 纯 TS（严禁 `import ... from 'electron'`）：
   - `MEDIA_SHORTCUTS` 顺序 `MediaPlayPause->toggle`、`MediaNextTrack->next`、`MediaPreviousTrack->prev`、`MediaStop->stop`。
   - 私有 `attempted = false`、`registered = new Set<string>()`、`blockerId: number | null = null`、`disposed = false`、`lastKey = ''`、`warnedNoShortcut = false`。
   - `update(state)` 若 `disposed` 直接 return；`canShortcut = state.hasTrack && (this.deps.canRegisterGlobalShortcuts?.() ?? true)`；按设计注册/注销（部分失败只记录成功项，仅当 `registered.size === 0` 且 `logWarn` 尚未输出时 warn 一次）；`blocker` 仅在 `state.hasTrack && state.playing` 开启、否则关闭；`key = ${state.hasTrack}|${state.playing}|${state.canPrev}|${state.canNext}` 变化时回调 `onStateChange({ ...state })`。
   - `dispose()` 幂等：注销 `registered` 内所有项、stop `blockerId`、若当前有过 `hasTrack` 再调 `onStateChange({ hasTrack:false, playing:false, canPrev:false, canNext:false })` 以便 main 清 thumbar。
2. 生成 `electron/src/mediaIcons.ts`（用本机 Pillow，无 emoji，品牌红 `#dc2626` 不透明、透明底）：

```bash
python3 - <<'PY'
import base64, io
from PIL import Image, ImageDraw
def b64(draw_fn):
    im = Image.new('RGBA', (32, 32), (0, 0, 0, 0))
    draw_fn(ImageDraw.Draw(im))
    buf = io.BytesIO(); im.save(buf, format='PNG')
    return 'data:image/png;base64,' + base64.b64encode(buf.getvalue()).decode()
red = (220, 38, 38, 255)
prev = b64(lambda d: (d.polygon([(7,6),(20,16),(7,26)], fill=red), d.rectangle([22,6,26,26], fill=red)))
play = b64(lambda d: d.polygon([(8,5),(26,16),(8,27)], fill=red))
pause = b64(lambda d: (d.rectangle([8,6,13,26], fill=red), d.rectangle([19,6,24,26], fill=red)))
next_ = b64(lambda d: (d.polygon([(25,6),(12,16),(25,26)], fill=red), d.rectangle([6,6,10,26], fill=red)))
with open('electron/src/mediaIcons.ts', 'w') as f:
    f.write('/** 桌面任务栏缩略按钮图标（32x32 RGBA PNG，品牌红，由 Pillow 生成内嵌） */\n')
    for name, val in [('prevIconDataUrl', prev), ('playIconDataUrl', play), ('pauseIconDataUrl', pause), ('nextIconDataUrl', next_)]:
        f.write(f"export const {name} = '{val}'\n")
PY
```

3. `electron/src/preload.ts` 在 expose 对象增加：
   - `updateMediaState: (state: { hasTrack: boolean; playing: boolean; canPrev: boolean; canNext: boolean }) => { ipcRenderer.send('desktop:media-state', state) }`
   - `onMediaCommand: (callback: (command: string, payload?: { positionMs?: number }) => void) => { ipcRenderer.on('desktop:media-command', (_event, command: string, payload?: { positionMs?: number }) => callback(command, payload)) }`

4. `electron/src/main.ts`：
   - 从 electron 多解构 `globalShortcut, nativeImage, powerSaveBlocker, systemPreferences`；导入 `MediaController`/`DesktopMediaState` 与四个 icon 常量。
   - 模块级 `let mediaController: MediaController | null = null`、`let latestMediaState: DesktopMediaState = { hasTrack: false, playing: false, canPrev: false, canNext: false }`。
   - `sendMediaCommand(command: string): void`：`const win = mainWindow; if (win && !win.isDestroyed()) win.webContents.send('desktop:media-command', command)`。
   - `syncThumbar()`：仅 `process.platform === 'win32' && mainWindow && !mainWindow.isDestroyed()`；无曲目传 `[]`；否则传 3 项 `ThumbarButton`（prev flags `canPrev ? ['enabled'] : ['disabled']`、play/pause 图标按 `latestMediaState.playing` 选 pause/play 图标与 tooltip `'暂停'`/`'播放'`、next flags `canNext ? ['enabled'] : ['disabled']`），`click` 分别调 `sendMediaCommand('prev'|'toggle'|'next')`；包 try/catch 忽略窗口将销毁异常。
   - `BrowserWindow` `webPreferences` 加 `backgroundThrottling: false`；在 `createWindow` 的 `mainWindow = win` 后若 `latestMediaState.hasTrack` 调一次 `syncThumbar()`（确保 `win` 变量优先或先更新 `mainWindow` 后再调）。
   - `app.whenReady().then(...)` 内：先实例化 `mediaController = new MediaController({...})`，其中 `deps` 传 `globalShortcut`、`powerSaveBlocker`（直接透传两对象即可，接口方法结构兼容）、`canRegisterGlobalShortcuts: () => process.platform !== 'darwin' || systemPreferences.isTrustedAccessibilityClient(false)`、`onStateChange: (s) => { latestMediaState = s; syncThumbar() }`、`onCommand: (cmd) => sendMediaCommand(cmd)`、`logWarn: (m) => console.warn('[nextmusic]', m)`。随后注册 `ipcMain.on('desktop:media-state', (_e, payload: unknown) => { if (!payload || typeof payload !== 'object') return; const p = payload as Record<string, unknown>; if (typeof p.hasTrack !== 'boolean' || typeof p.playing !== 'boolean') return; mediaController?.update({ hasTrack: p.hasTrack, playing: p.playing, canPrev: p.canPrev !== false, canNext: p.canNext !== false }) })`。
   - 新增 `app.on('will-quit', () => { mediaController?.dispose(); mediaController = null })`。保留既有 `before-quit` 不变。

- [ ] **Step 4: 验证绿灯与 Electron 类型/打包检查**

Run:
- `npx vitest run tests/unit/electron-media-controller.spec.ts tests/unit/desktop-media-bridge.spec.ts`
- `npm run typecheck:electron`
- `npm run desktop:build:electron`
Expected: 全 PASS。跑完 `desktop:build:electron` 不会改 `dist`（只写 `electron/dist`），但后续若跑了 `desktop:build` 需重跑 `npm run build`。

- [ ] **Step 5: Commit**

```bash
git add electron/src/mediaController.ts electron/src/mediaIcons.ts electron/src/preload.ts electron/src/main.ts tests/unit/electron-media-controller.spec.ts tests/unit/desktop-media-bridge.spec.ts
git commit -m "feat(desktop): 接入 Electron 媒体键、任务栏控制与防休眠"
```

---

### Task 6: 安卓省电设置入口、集成验证、AGENTS.md 与收尾门禁

**Files:**
- Modify: `src/views/SettingsView.vue`
- Modify: `tests/components/SettingsView.spec.ts`
- Modify: `AGENTS.md`

**Interfaces:**
- Consumes: Task 4 的 `openAndroidBatteryOptimizationSettings(): Promise<boolean>`、`src/utils/androidMedia.ts`。
- Produces: SettingsView `platform === 'android'` 下的 `[data-testid="battery-optimization-settings"]` 按钮。

- [ ] **Step 1: 写失败组件测试**

`tests/components/SettingsView.spec.ts` 顶部（与现有 `vi.mock('@/composables/useAudioOutput')` 并列）加：
```ts
const androidMediaMock = vi.hoisted(() => ({
  openBattery: vi.fn<() => Promise<boolean>>().mockResolvedValue(true),
}))
vi.mock('@/utils/androidMedia', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/utils/androidMedia')>()
  return { ...actual, openAndroidBatteryOptimizationSettings: androidMediaMock.openBattery }
})
```
注意 hoisted 顺序：`vi.hoisted` 必须在 `vi.mock` 工厂之前定义变量（上面顺序正确）。
`beforeEach` 里 `androidMediaMock.openBattery.mockClear().mockResolvedValue(true)`，并在每个改 bridge 的用例后清理 `delete (globalThis as Record<string, unknown>).nextmusicDesktop`（查看原文件末尾是否已有 afterEach 清理；若没有只给新 describe 加 `afterEach` 清理）。

新用例：
1. `stubBridge('http://127.0.0.1:34567', 'android')` 挂载：存在 `[data-testid="battery-optimization-settings"]`，文案含「电池优化」或「后台」；`trigger('click')` 后 `openBattery` 被调用一次；`openBattery` resolve `false` 时调用 toast（mock toast store 或 spy `useToastStore`）不抛错。
2. `platform` 为 `'desktop'`（或不传 `platform`）时该 testid 不存在；纯 Web 无 bridge 时也不存在。

- [ ] **Step 2: 运行确认红灯**

Run: `npx vitest run tests/components/SettingsView.spec.ts`
Expected: FAIL（找不到 `battery-optimization-settings`）。

- [ ] **Step 3: 实现 SettingsView 入口并更新 AGENTS.md**

`src/views/SettingsView.vue`：
- `import { openAndroidBatteryOptimizationSettings } from '@/utils/androidMedia'`。
- 新增函数 `openBatterySettings()`：`const ok = await openAndroidBatteryOptimizationSettings(); if (!ok) toast.info('请在系统设置中将本应用的电池优化设为无限制')`（或失败 toast.error，文案自然中文即可）。
- 在 `<div class="card-surface divide-y divide-zinc-800/70 overflow-hidden">` 内（`platform === 'desktop'` 播放设备块之后、「主 API」块之前）加 `v-if="platform === 'android'"` 的按钮行（样式对齐主 API 区域：`px-4 py-3`、`w-full text-left` 或 flex justify-between），包含标题「后台播放与省电」、说明「部分厂商 ROM 需将本应用设为电池优化“无限制”，锁屏后才能稳定播放」和右侧 chevron/小按钮，`data-testid="battery-optimization-settings"`，`@click="openBatterySettings"`。无 emoji。

`AGENTS.md` 更新：
- 分层节加一条：`src/player/mediaControls.ts` 在 `App.vue` 初始化，统一 `navigator.mediaSession`、Android `NextMusicMedia` 与 Electron 桥命令到 `player` store；离散命令 100ms 去重防双通道双触发；停止会话用 `sessionActive` 标记防止非空 `currentSong` 把前台服务复活。
- 桌面节补充：`electron/src/mediaController.ts` 纯逻辑（可 Vitest 直测）管理按曲目注册的全局媒体键（macOS 需已信任辅助功能，不弹窗）与 `prevent-app-suspension`；Windows `setThumbarButtons` 图标来自 `electron/src/mediaIcons.ts`；preload 通过 `desktop:media-state` / `desktop:media-command` IPC 与渲染层双向通信；窗口 `backgroundThrottling: false`。
- 安卓节补充：`android/app/src/main/java/cn/nextmusic/app/media/` 为本地 `NextMusicMedia` 插件 + `PlaybackService`（`mediaPlayback` FGS，框架 `MediaSession` + `Notification.MediaStyle`，WakeLock 只在 `playing || loading` 持有；`onStop`/划掉通知走 `ACTION_STOP` 停服务；`onTrimMemory` 通知 JS 释放非当前预缓存）；本地插件在 `MainActivity.onCreate` 的 `super.onCreate` 前 `registerPlugin`。修改播放器 `pause/resume` 必须保持 `userPaused` 在 `canplay`/`loadedmetadata`/链恢复处的语义。

- [ ] **Step 4: 全量门禁与 E2E 验证**

依次执行（工作目录 `/Users/error404/NextMusic`）：
1. `npm run typecheck` → PASS
2. `npm run typecheck:electron` → PASS
3. `npm test` → 全量 Vitest PASS（若旧测试 fakeEngine 因 `resume`/`pause` 被调用而缺方法，补齐测试 fakeEngine 后重跑）
4. `npm run build` → PASS
5. `npm run test:e2e` → 与基线一致（桌面 smoke 因本机无 electron dist 自动 skip，无真实失败）
6. Android 完整构建验证（验证 web + node + cap sync + 原生 Java/manifest 打包全链）：
   `npm run mobile:build`
   - 若 Android Java/资源编译报错，修复后重跑对应步骤。
   - 由于 splits，确认 `android/app/build/outputs/apk/debug/` 下三个 APK 更新时间均为刚才。
   - **跑完立即再执行 `npm run build` 恢复非内嵌 dist**，然后再次 `npm run test:e2e` 确认无回归。
7. `git status --short` 检查：只有本任务预期文件改动，不含 `bun.lock`、不含无关文件；`android/app/src/main/assets` 变化为 gitignore 内（若有被跟踪文件变化需还原确认，已核实未跟踪）。

- [ ] **Step 5: Commit**

```bash
git add src/views/SettingsView.vue tests/components/SettingsView.spec.ts AGENTS.md
git commit -m "feat(android): 设置页增加后台省电引导并同步工程约定文档"
```
（若 Step 4 中为全量测试补充了其他测试 fakeEngine 的 `pause/resume`，一并显式 add。）
