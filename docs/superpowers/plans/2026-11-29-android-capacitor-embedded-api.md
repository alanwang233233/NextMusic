# NextMusic 安卓版（Capacitor + 内嵌 api-enhanced）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 产出可安装的安卓 debug APK：Capacitor WebView 复用现有 SPA，壳内嵌 Node 18（`@choreruiz/capacitor-node-js`）跑 api-enhanced 于 `127.0.0.1:<port>`，纯 Web 与桌面行为零变化。

**Architecture:** 渲染层经 `initMobileBridge()` 在 app 模块求值前构造「伪装为 DesktopBridge」的安卓桥（`platform: 'android'`），Node 侧复刻 `electron/src/apiServer.ts` 启动配方（探测端口 → generateConfig → serveNcmApi）并经 plugin channel 报告就绪；api-enhanced 以真实文件树进 `dist/nodejs/`（不能单文件打包）。

**Tech Stack:** Capacitor 8 + `@choreruiz/capacitor-node-js`（Node 18.20.4）+ Vue 3/Vite 7（现有）+ esbuild（node 侧打包）。

**Spec:** `docs/superpowers/specs/2026-11-29-android-capacitor-embedded-api-design.md`

## Global Constraints

- 提交信息中文 Conventional Commits；UI 文案中文；**禁止 emoji**（图标走 `AppIcon.vue` 内联 SVG）。
- `npm run build`（vue-tsc -b && vite build）每个任务提交前必须通过；`npm run typecheck:electron` 必须保持通过（本计划不改 `electron/`，但动了共享的 `src/main.ts` 引导链）。
- 反目标：纯 Web 与 Electron 桌面行为零变化。桌面/纯 Web 代码路径不得调用任何新增的移动端函数（`applyMainApiBase`、`initMobileBridge` 除外——后者在非原生环境立即 resolve 且无副作用）。
- `serveNcmApi` 绝不传 port 0（falsy 回退 3000）；必须 `checkVersion: false`；`generateConfig()` 失败不阻塞启动；启动失败重试一次。
- `dist/nodejs/` 必须是真实文件树（含 `node_modules/@neteasecloudmusicapienhanced/api` 及其生产依赖），不得单文件打包。
- `mobile:build` 类脚本强制置空 `VITE_MAIN_API`（防私有地址入包）；跑过之后 dist 为「桌面模式」，Web E2E 前须重新 `npm run build`。
- 渲染层桥接契约：`window.nextmusicDesktop` 形状以 `src/vite-env.d.ts` 的 `DesktopBridge` 为准；安卓桥必须带 `platform: 'android'`。
- channel 消息 payload 必须是可 JSON 序列化的 plain object（plugin 序列化限制）；`bridge` 模块在 esbuild 打包时标 external。
- Capacitor 包（`@capacitor/core`、`@capacitor/android`、`@capacitor/cli`、`@choreruiz/capacitor-node-js`）一律装进 **devDependencies**，防止 electron-builder 把 AAR 收进桌面 asar。
- Node 侧 esbuild 参数：`--platform=node --format=cjs --target=node18`。

## Review Focus

1. **首启解包慢于 30s 门限**：预期行为=照常挂载（桌面兜底语义）+ 迟到 `api-ready` 热更新基址并 toast。→ Task 2 测试「超时安装空基址桥，迟到就绪热更新」。
2. **每次启动/更新后 nodeDir 被重解包**：预期=每次启动重新探测端口、不假设端口持久化。→ Task 2 测试「就绪事件安装安卓桥」每次 init 独立成立。
3. **动态 import 时序**：桥必须在 `src/api/http.ts` 模块求值前挂好，否则基址取不到。→ 结构上由 `initMobileBridge().then(() => import('./bootstrap'))` 保证；Task 2 测试断言 init resolve 时桥已存在，Task 3 全量回归。
4. **channel payload 可序列化**：`api-ready`/`set-general-unblock` payload 只含 number/boolean 的 plain object。→ Task 5 代码按此钉死，Task 6 宿主冒烟覆盖 `api-ready`。
5. **`androidScheme: 'http'` 后 cleartext 被拒**：manifest 漏配则所有 `127.0.0.1` 请求失败。→ Task 7 验证步骤含 manifest 检查，Task 9 设备验收。
6. **Capacitor 依赖进桌面 asar**：装错 dependencies 会污染桌面包。→ Task 7 验证步骤含 `npm ls` 位置检查与 `cap ls` 插件发现检查（失败回退方案见该任务）。

---

### Task 1: `applyMainApiBase` 迟到就绪热更新 + DesktopBridge platform 字段

**Files:**
- Modify: `src/api/http.ts`（`requireMainApiBase` 之后新增导出）
- Modify: `src/vite-env.d.ts:24-31`（DesktopBridge 接口）
- Test: `tests/unit/desktop-api-base.spec.ts`（追加 describe）

**Interfaces:**
- Produces: `applyMainApiBase(base: string): void`（重赋值模块级 `MAIN_API_BASE`，经 `normalizeApiBase` 规范化；仅安卓引导层调用）
- Produces: `DesktopBridge.platform?: 'desktop' | 'android'`（可选；Electron preload 不设置 → 缺省 desktop）

- [ ] **Step 1: 写失败测试**（`tests/unit/desktop-api-base.spec.ts` 末尾追加）

```ts
describe('applyMainApiBase 迟到就绪热更新（仅安卓引导层调用）', () => {
  it('热更新基址并规范化（去尾斜杠），requireMainApiBase 立即生效', async () => {
    stubBridge('')
    vi.stubEnv('VITE_MAIN_API', '')
    vi.resetModules()
    const http = await import('@/api/http')
    http.applyMainApiBase('http://127.0.0.1:34901/')
    expect(http.MAIN_API_BASE).toBe('http://127.0.0.1:34901')
    expect(http.requireMainApiBase()).toBe('http://127.0.0.1:34901')
  })
})
```

- [ ] **Step 2: 跑测试确认失败** — `npx vitest run tests/unit/desktop-api-base.spec.ts`，Expected: FAIL（`applyMainApiBase` 不是函数）
- [ ] **Step 3: 实现** — `src/api/http.ts`：新增导出函数，一行注释说明仅安卓迟到就绪路径调用、桌面/纯 Web 永不调用；函数体：`MAIN_API_BASE = normalizeApiBase(base)`。`src/vite-env.d.ts`：`DesktopBridge` 加 `platform?: 'desktop' | 'android'` 字段（注释：安卓桥标记，缺省视为桌面）。
- [ ] **Step 4: 跑测试确认通过** — 同 Step 2，Expected: PASS；`npm run typecheck` 通过
- [ ] **Step 5: Commit** — `feat(api): applyMainApiBase 支持运行期热更新主 API 基址（安卓迟到就绪）`

### Task 2: `src/utils/mobile.ts` 移动桥初始化（门禁 + 迟到恢复）

**Files:**
- Create: `src/utils/mobile.ts`
- Test: `tests/unit/mobile-bridge.spec.ts`

**Interfaces:**
- Consumes: Task 1 的 `applyMainApiBase`；`@/stores/toast`（迟到 toast，动态 import）
- Produces: `initMobileBridge(): Promise<void>`（**永不 reject**；非 Capacitor 原生环境立即 resolve 且零副作用）；`installMobileBridge(mainApiBase: string): void`（构造伪装桥挂 `window.nextmusicDesktop`，重复调用=更新基址）

**`src/utils/mobile.ts` 行为契约（全部钉死）：**
- 检测：`(globalThis as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor?.isNativePlatform?.() !== true` → 立即 resolve（纯 Web/Electron 路径零动作）。
- 原生路径：`await import('@choreruiz/capacitor-node-js')` 取 `NodeJS`；`dataPath = await NodeJS.getDataPath()`；`await NodeJS.start({ env: { TMPDIR: `${dataPath}/tmp`, NEXTMUSIC_DATA_DIR: dataPath } })`（script/args 不传，走 plugin 配置默认；Task 7 核对 README 后如 start 签名不符在此调整）。
- 监听 `NodeJS.addListener('nextmusic:api-ready', handler)`，payload `{ port: number }`：`mainApiBase = 'http://127.0.0.1:' + port`。若桥未装 → `installMobileBridge(base)` 并 resolve；若已装（迟到就绪）→ `installMobileBridge(base)` 更新 + `applyMainApiBase(base)` + toast「内嵌 API 服务已就绪」（动态 `import('@/stores/toast')`）。
- 超时 `30_000` ms：`installMobileBridge('')`（空串=桌面失败态语义）并 resolve，**保留 ready 监听**（迟到恢复）。用 `Promise.race` + setTimeout，resolve 后监听器不移除。
- 监听 `nextmusic:api-failed`（payload `{ message }`）→ 仅 `console.error`。
- 整个函数体 try/catch 包裹，任何异常 `console.error` 后 resolve。
- 桥对象形状：`{ mainApiBase, platform: 'android', setGeneralUnblock: (enabled: boolean) => NodeJS.send({ eventName: 'nextmusic:set-general-unblock', payload: enabled }).then(() => true, () => false) }`（`NodeJS` 闭包捕获；不注入 `persistedAuth`/`setPersistedAuth`）。
- 事件监听器句柄保存到模块级（本进程生命周期与 App 一致，不做清理）。

- [ ] **Step 1: 写失败测试**（`tests/unit/mobile-bridge.spec.ts`；模式仿 `desktop-api-base.spec.ts`：`globalThis.nextmusicDesktop` 直接挂/删，`vi.resetModules()` + 动态 import）

```ts
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// vi.mock 工厂提升：handlers 经 vi.hoisted 共享，禁止引用工厂下方常量
const h = vi.hoisted(() => ({ handlers: {} as Record<string, (payload: unknown) => void> }))

vi.mock('@choreruiz/capacitor-node-js', () => ({
  NodeJS: {
    start: vi.fn().mockResolvedValue(undefined),
    getDataPath: vi.fn().mockResolvedValue('/data/io.nextmusic.app/files'),
    send: vi.fn().mockResolvedValue(undefined),
    addListener: vi.fn((event: string, cb: (payload: unknown) => void) => {
      h.handlers[event] = cb
      return Promise.resolve({ remove: () => undefined })
    }),
  },
}))

vi.mock('@/stores/toast', () => ({
  useToastStore: () => ({ info: vi.fn(), error: vi.fn(), success: vi.fn() }),
}))

function stubCapacitorNative(): void {
  ;(globalThis as Record<string, unknown>).Capacitor = { isNativePlatform: () => true }
}

beforeEach(() => { delete h.handlers['nextmusic:api-ready'] })
afterEach(() => {
  delete (globalThis as Record<string, unknown>).nextmusicDesktop
  delete (globalThis as Record<string, unknown>).Capacitor
  vi.restoreAllMocks()
})
```

用例 2/3/4 各自先调 `stubCapacitorNative()`（用例 1 保持无 Capacitor 全局）。

用例（断言全部钉死）：
1. `纯 Web（无 Capacitor）立即 resolve 且不安装桥`：不 stub Capacitor → `initMobileBridge()` resolve → `globalThis.nextmusicDesktop` 为 undefined，`NodeJS.start` 未被调用。
2. `就绪事件安装安卓桥（platform=android，基址指向探测端口）`：init 过程中（不 await 完成前）从 `h.handlers['nextmusic:api-ready']` 触发 `{ port: 34901 }` → await init → 桥存在：`mainApiBase === 'http://127.0.0.1:34901'`、`platform === 'android'`、`setGeneralUnblock(true)` resolves true；`NodeJS.start` 被调一次且 `env.TMPDIR` 以 `/tmp` 结尾、`env.NEXTMUSIC_DATA_DIR === '/data/io.nextmusic.app/files'`。
3. `超时安装空基址桥，迟到就绪热更新基址并 toast`：`vi.useFakeTimers()`；触发 init 后 `vi.advanceTimersByTime(30_000)` → await init → 桥存在且 `mainApiBase === ''`；之后触发 ready `{ port: 34901 }` → 桥 `mainApiBase` 更新、`requireMainApiBase()` 返回新基址（`@/api/http` 动态 import 验证 live binding 生效）、toast mock 被调用 `info`。
4. `setGeneralUnblock 发送 channel 消息`：在用例 2 基础上调用桥的 `setGeneralUnblock(false)` → `NodeJS.send` 以 `{ eventName: 'nextmusic:set-general-unblock', payload: false }` 被调用。

- [ ] **Step 2: 跑测试确认失败** — `npx vitest run tests/unit/mobile-bridge.spec.ts`，Expected: FAIL（模块不存在）
- [ ] **Step 3: 按「行为契约」实现 `src/utils/mobile.ts`**（顶部注释说明：安卓引导层；桥伪装为 DesktopBridge 契约使 `getDesktopBridge()` 全部消费者零改动生效；超时 30s 对应首启解包，迟到恢复见设计文档决策 3）
- [ ] **Step 4: 跑测试确认通过** — 同 Step 2 Expected: PASS；`npm run typecheck` 通过
- [ ] **Step 5: Commit** — `feat(mobile): 安卓移动桥初始化（30s 门禁 + api-ready 迟到恢复）`

### Task 3: 引导重构——`main.ts` 启动器化 + `bootstrap.ts`

**Files:**
- Create: `src/bootstrap.ts`（现 `src/main.ts` 的 createApp 流程**原样搬入**，不改一行语义）
- Modify: `src/main.ts`（整体替换为启动器）

**Interfaces:**
- Consumes: Task 2 的 `initMobileBridge(): Promise<void>`（永不 reject）
- Produces: 无新导出；`main.ts` 全量内容固定为：

```ts
/** 平台无关启动器：安卓原生环境先完成移动桥初始化（内嵌 API 就绪或 30s 超时），再挂载应用。
 * 必须动态 import：静态 import 会在初始化前求值 src/api/http.ts 的模块级 MAIN_API_BASE。 */
import { initMobileBridge } from './utils/mobile'

void initMobileBridge().then(() => import('./bootstrap'))
```

- [ ] **Step 1: 创建 `src/bootstrap.ts`**，内容 = 当前 `src/main.ts` 原文（含注释原样保留）
- [ ] **Step 2: 替换 `src/main.ts`** 为上述启动器内容
- [ ] **Step 3: 验证** — `npm run typecheck && npm run test`（全绿=纯 Web 回归：现有单测/组件测不受动态 import 影响）；`npm run build` 通过
- [ ] **Step 4: Commit** — `refactor(bootstrap): main.ts 启动器化——安卓先初始化移动桥再动态挂载应用`

### Task 4: SettingsView 平台门控

**Files:**
- Modify: `src/views/SettingsView.vue`（script 顶部与桌面板块模板）
- Test: `tests/components/SettingsView.spec.ts`（追加用例 + 扩展 stubBridge 签名）

**Interfaces:**
- Consumes: Task 1 的 `DesktopBridge.platform`

**改动钉死：**
- script：`const platform = getDesktopBridge()?.platform ?? 'desktop'`；`audioState` 仅在 `isDesktop && platform === 'desktop'` 时挂载 `useAudioOutput()`。
- 模板：桌面板块 `SectionHeader` 标题用计算值（`platform === 'android' ? '安卓版' : '桌面版'`，subtitle 相应「NextMusic 安卓客户端专属设置」/原文）；「播放设备」子块（含 `<AppIcon name="speaker">` 的整个 div）加 `v-if="platform === 'desktop'"`；主 API 子块与板块门控不变。

- [ ] **Step 1: 写失败测试**（`tests/components/SettingsView.spec.ts`：`stubBridge` 加第二参 `platform?: 'desktop' | 'android'` 传入桥对象；新增两用例）
  1. `安卓桥（platform=android）：板块渲染主 API 但隐藏播放设备，标题为安卓版` — `stubBridge('http://127.0.0.1:34567', 'android')` + `stubAudioOutput()` → `desktop-section` 存在、文本含「主 API」与「安卓版」、不含「播放设备」、`useAudioOutput` 未被调用。
  2. `桥缺省（无 platform 字段）按桌面处理` — 现有 `stubBridge()` → 板块标题含「桌面版」、`audio-device-default` 行存在（桌面回归断言并入现有用例亦可）。
- [ ] **Step 2: 跑测试确认失败** — `npx vitest run tests/components/SettingsView.spec.ts`，Expected: 新用例 FAIL
- [ ] **Step 3: 实现改动（按上面钉死清单）**
- [ ] **Step 4: 跑测试确认通过**（该 spec 全绿，现有用例不回归）；`npm run typecheck` 通过
- [ ] **Step 5: Commit** — `feat(mobile): 设置页按平台门控——安卓保留主 API 覆盖、隐藏播放设备`

### Task 5: Node 端入口 `mobile-node`（探测助手 + 启动配方）

**Files:**
- Create: `mobile-node/src/probe.ts`
- Create: `mobile-node/src/index.ts`
- Test: `tests/unit/mobile-node-probe.spec.ts`

**Interfaces:**
- Produces（probe.ts）: `probeFreePort(): Promise<number>`（`net.createServer` listen(0, '127.0.0.1') → 读 `server.address().port` → close → resolve；close 回调中 resolve，对齐 `electron/src/apiServer.ts:90-101`）；`waitForListening(server: net.Server, timeoutMs?: number /* 默认 10000 */): Promise<void>`（once('listening')/once('error') + 超时，带清理，对齐 apiServer.ts:29-52）
- Produces（index.ts 编译产物）: `dist/nodejs/index.js` —— channel 事件：发送 `nextmusic:api-ready`（payload `{ port: number }`）、`nextmusic:api-failed`（payload `{ message: string }`）；监听 `nextmusic:set-general-unblock`（payload boolean）。

**index.ts 行为契约（钉死，复刻 `electron/src/apiServer.ts` 配方）：**
- `resolveBridge()`：`try { return require('bridge') } catch { return 垫片 }`；垫片 channel：`send(e, p) => console.log('[nextmusic]', e, JSON.stringify(p))`、`addListener: () => undefined`（宿主冒烟可跑，设备上真 bridge 生效）。
- `startOnce(port: number)`：`process.env.ENABLE_GENERAL_UNBLOCK = 'true'` → `createRequire(__filename)` require `@neteasecloudmusicapienhanced/api` 与 `/generateConfig` → `await generateConfig().catch(err => console.warn('[nextmusic] API 引导失败（将继续启动）', err))` → `serveNcmApi({ port, host: '127.0.0.1', checkVersion: false })` → `waitForListening` → 返回 `{ port: address.port }`（address 为 string 时抛错）。
- `main()`：`mkdirSync(process.env.TMPDIR || os.tmpdir(), { recursive: true })` → `probeFreePort()` → `startOnce`；失败 `console.warn` 后重试一次；再失败 → `channel.send('nextmusic:api-failed', { message })` + `process.exit(1)`。成功 → `channel.send('nextmusic:api-ready', { port })` → 注册 `set-general-unblock` 监听（`process.env.ENABLE_GENERAL_UNBLOCK = enabled === true ? 'true' : 'false'`）。
- 顶部注释：指向设计文档与 AGENTS 易错点（不传 port 0、checkVersion:false、TMPDIR 经 start env 注入）。
- TypeScript：`mobile-node` 内文件可先以 `// @ts-nocheck`? **否**——用局部 `declare` 或 `as unknown` 收敛 `require('bridge')` 与 api-enhanced 的 any；`vue-tsc` 不覆盖 mobile-node（不在 tsconfig include 内），类型检查以 esbuild 编译通过为准。

- [ ] **Step 1: 写失败测试**（`tests/unit/mobile-node-probe.spec.ts`，真实 socket 不 mock）
  1. `probeFreePort 返回可用端口且该端口可立即绑定`：probe → `net.createServer().listen(port, '127.0.0.1')` 监听成功（listening 事件）→ close。
  2. `waitForListening 在真实监听后 resolve`：`listen(0)` 后调用 → resolve 且 `server.address().port` 与绑定端口一致。
  3. `waitForListening 超时 reject`：未监听的 `new net.Server()` + `timeoutMs=500` → rejects。
- [ ] **Step 2: 跑测试确认失败** — `npx vitest run tests/unit/mobile-node-probe.spec.ts`，Expected: FAIL（模块不存在）
- [ ] **Step 3: 实现 probe.ts 与 index.ts（按契约）**
- [ ] **Step 4: 跑测试确认通过**；`npm run typecheck`（不覆盖 mobile-node，确认 src 无误即可）
- [ ] **Step 5: Commit** — `feat(mobile-node): 内嵌 API Node 入口（端口探测 + api-enhanced 启动配方 + channel 就绪通知）`

### Task 6: 打包脚本 `mobile-node-build.mjs` + 宿主冒烟

**Files:**
- Create: `scripts/mobile-node-build.mjs`
- Modify: `package.json`（scripts 加 `"mobile:build:node": "node scripts/mobile-node-build.mjs"`）
- Modify: `.gitignore`（追加 `mobile-node/staging/`）

**Interfaces:**
- Produces: `npm run mobile:build:node` → `dist/nodejs/index.js`（esbuild 产物）+ `dist/nodejs/node_modules/`（真实依赖树）
- Consumes: Task 5 的 `mobile-node/src/index.ts`

**脚本步骤（零依赖编排，仿 `scripts/desktop-build.mjs` 风格：`shell: true`、stdio inherit、`run(cmd, args, opts?)`）：**
1. esbuild：`esbuild mobile-node/src/index.ts --bundle --platform=node --format=cjs --target=node18 --outfile=dist/nodejs/index.js --external:bridge --external:@neteasecloudmusicapienhanced/api`（经 `run(npxCmd, [...])`）。
2. staging：`fs.rmSync('mobile-node/staging', { recursive: true, force: true })` → mkdir -p → 写 `mobile-node/staging/package.json`（`{ private: true, dependencies: { '@neteasecloudmusicapienhanced/api': <从根 package.json dependencies 读取的版本> } }`）→ `run(npmCmd, ['install', '--omit=dev', '--no-audit', '--no-fund'], { cwd: 'mobile-node/staging' })`。
3. 拷贝：`fs.rmSync('dist/nodejs/node_modules', { recursive: true, force: true })` → `fs.cpSync('mobile-node/staging/node_modules', 'dist/nodejs/node_modules', { recursive: true })`。

- [ ] **Step 1: 写脚本 + package.json script + .gitignore**
- [ ] **Step 2: 验证产物** — `npm run mobile:build:node`；`test -f dist/nodejs/index.js && test -d dist/nodejs/node_modules/@neteasecloudmusicapienhanced/api`；`du -sh dist/nodejs` 记录体积（预期 30-60MB）
- [ ] **Step 3: 宿主冒烟（bridge 垫片路径，离线安全）**

```bash
TMPDIR=$(mktemp -d) node dist/nodejs/index.js > /tmp/nm-node-smoke.log 2>&1 &
sleep 10
PORT=$(grep -o '"port":[0-9]*' /tmp/nm-node-smoke.log | head -1 | grep -o '[0-9]*')
curl -sf "http://127.0.0.1:$PORT/" | head -c 120   # 应返回 api-enhanced 首页 HTML（200）
kill %1
```

Expected: log 含 `nextmusic:api-ready`，curl 200。
- [ ] **Step 4: Commit** — `feat(mobile): node 产物打包脚本与宿主冒烟（真实依赖树进 dist/nodejs）`

### Task 7: Capacitor 接入（依赖、配置、android 工程、manifest）

**Files:**
- Modify: `package.json`（devDependencies +4）
- Create: `capacitor.config.ts`
- Create: `android/`（`npx cap add android` 生成，全量入库）
- Modify: `android/app/src/main/AndroidManifest.xml`

**Interfaces:**
- Consumes: Task 6 产物（`dist/nodejs/`）与 `npm run build` 的 `dist/`（cap add 前两者必须存在）
- Produces: 可 `npx cap sync android` 的工程；插件配置 `plugins.NodeJS: { nodeDir: 'nodejs', startMode: 'manual' }`

- [ ] **Step 1: 安装依赖（全部 devDependencies）**

```bash
npm i -D @capacitor/core@^8 @capacitor/android@^8 @capacitor/cli@^8 @choreruiz/capacitor-node-js
```

- [ ] **Step 2: 核对 README** — WebFetch/读取 `github.com/rogelioRuiz/capacitor-node-js` README：确认 config 键名（`plugins.NodeJS.nodeDir/startMode`）、`start()` 签名（是否需要 script 参数）、channel 事件名约定；与本计划不符处**改计划对应的代码**（Task 2 的 start 调用、本任务的 config），并在提交说明里注明。
- [ ] **Step 3: 写 `capacitor.config.ts`**

```ts
import type { CapacitorConfig } from '@capacitor/cli'

const config: CapacitorConfig = {
  appId: 'cn.nextmusic.app',
  appName: 'NextMusic',
  webDir: 'dist',
  server: { androidScheme: 'http', allowMixedContent: true },
  plugins: { NodeJS: { nodeDir: 'nodejs', startMode: 'manual' } },
}
export default config
```

- [ ] **Step 4: 生成工程** — 先 `npm run build && npm run mobile:build:node`（dist 必须存在）→ `npx cap add android`
- [ ] **Step 5: Manifest 放行 cleartext** — `android/app/src/main/AndroidManifest.xml`：确认 `<uses-permission android:name="android.permission.INTERNET" />`（模板缺失则加）；`<application ... android:usesCleartextTraffic="true">`
- [ ] **Step 6: 验证** — `npx cap sync android` 成功且 `npx cap ls` 列出 NodeJS 插件；`ls android/app/src/main/assets/public/nodejs/index.js` 存在（sync 拷入）；`npm ls @capacitor/android` 显示在 devDependencies（防桌面 asar 污染）。**回退方案**：若 `cap ls` 未发现插件（devDependencies 未被扫描），将 `@choreruiz/capacitor-node-js` 移回 dependencies，并在 `electron-builder.yml` 的 `files` 增加 `!node_modules/@capacitor/**`、`!node_modules/@choreruiz/**` 排除。
- [ ] **Step 7: Commit** — `feat(mobile): Capacitor 8 安卓工程接入（内嵌 Node manual 启动 + http scheme + cleartext）`

### Task 8: 一键构建 `mobile:build` + APK 产出

**Files:**
- Create: `scripts/mobile-build.mjs`
- Modify: `package.json`（scripts 加 `"mobile:build": "node scripts/mobile-build.mjs"`）

**Interfaces:**
- Consumes: Task 6 的 `mobile:build:node`；Task 7 的 android 工程
- Produces: `android/app/build/outputs/apk/debug/app-debug.apk`

**脚本步骤（仿 `desktop-build.mjs`：置空 env、shell:true、run()）：**
1. `process.env.VITE_MAIN_API = ''`（进程 env 优先于 .env.local，注释与 desktop-build.mjs:8-9 对齐）。
2. `run(npmCmd, ['run', 'build'])` → `run(npmCmd, ['run', 'mobile:build:node'])` → `run(npxCmd, ['cap', 'sync', 'android'])`。
3. Gradle 环境：`JAVA_HOME` 未设时经 `execSync('/usr/libexec/java_home -v 21')` 解析；`ANDROID_HOME` 未设时默认 `/usr/local/share/android-commandlinetools`（注释：本机默认，环境变量可覆盖）。
4. `run('./gradlew', ['assembleDebug'], { cwd: 'android' })`。

- [ ] **Step 1: 写脚本 + package.json script**
- [ ] **Step 2: 验证** — `npm run mobile:build` 全链路成功；`ls -lh android/app/build/outputs/apk/debug/app-debug.apk` 存在；**随后必须重新 `npm run build` 恢复 dist 才能跑 Web E2E**（与 desktop:build 同款坑）
- [ ] **Step 3: Commit** — `feat(mobile): mobile:build 一键构建（置空 VITE_MAIN_API → web → node → sync → APK）`

### Task 9: 设备安装与端到端验收

**Files:** 无代码改动（验收清单执行）

- [ ] **Step 1: 设备连接** — 手机插 USB + 授权调试；`"$ANDROID_HOME/platform-tools/adb" devices -l` 显示 device（**裸 adb 在本会话受限，一律用 SDK 绝对路径**）
- [ ] **Step 2: 安装** — `adb install -r android/app/build/outputs/apk/debug/app-debug.apk`
- [ ] **Step 3: 手动验收清单**（对照设计文档验证节）：首启 ≤30s 出内容（首启解包属正常耗时）、二次启动明显加快；首页数据经内嵌 API 加载；搜索；歌单单击播放 + 切歌零网络请求（预缓存 blob）；扫码登录；歌词；解灰开关；设置主 API 覆盖远程地址（逃生舱生效）并恢复内置；`adb logcat | grep -iE 'nodejs|nextmusic'` 可见 node 启动与 `api-ready` 日志
- [ ] **Step 4: Web 全量回归** — `npm run build && npm run typecheck:electron && npm run test && npm run test:e2e` 全绿
- [ ] **Step 5: Commit**（如有修正）— `fix(mobile): 设备验收修正`

### Task 10: 文档收尾

**Files:**
- Modify: `README.md`（新增「安卓版」节）
- Modify: `AGENTS.md`（新增安卓段落）

**内容钉死：**
- README 安卓节：环境依赖（JDK 21、Android SDK cmdline-tools、USB 调试）；`npm run mobile:build` 一键构建与产物路径；已知限制（首启解包最长达 30s、锁屏播放中断=二期前台服务、Node 18 EOL 与切换 NDK 自编译 Node 的预留边界）。
- AGENTS.md 安卓段落：`src/utils/mobile.ts` 桥伪装契约（DesktopBridge + platform='android'，`getDesktopBridge()` 消费者全复用）；`mobile-node/` 启动配方与不传 port 0/checkVersion:false/TMPDIR 注入；`dist/nodejs/` 真实文件树约束（不得单文件打包）；`androidScheme: 'http'` + cleartext 的 mixed-content 原因；Capacitor 依赖必须进 devDependencies（electron-builder 收集 production deps 会把 AAR 塞进桌面 asar）；`mobile:build` 后 dist 为「桌面模式」须重新 `npm run build` 才能跑 Web E2E；nodeDir 每次启动/更新被重解包 → 端口每次重新探测（迟到恢复语义见 `applyMainApiBase`）。

- [ ] **Step 1: 写 README + AGENTS.md**
- [ ] **Step 2: Commit** — `docs: 安卓版构建与架构说明（README + AGENTS）`
