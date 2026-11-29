# 设计文档：NextMusic 安卓版（Capacitor + nodejs-mobile 血统 fork 内嵌 api-enhanced）

日期：2026-11-29
状态：已获用户批准（brainstorming 硬门禁通过）

## 意图与动机

NextMusic 现为纯客户端 Web SPA（Vercel 部署）+ Electron 桌面版。桌面版在主进程内嵌 api-enhanced（`@neteasecloudmusicapienhanced/api`）作为本机 HTTP 服务（`127.0.0.1:<port>`），播放链、登录、解灰等全部走本机。目标：把同一架构平移到安卓手机——Capacitor WebView 壳复用整个 Vue SPA，壳内嵌 Node 运行时跑 api-enhanced。用户确认的定位：**先打通核心体验**（浏览、播放、登录、歌词、搜索可用的可安装 APK），后台播放/通知栏控制为后续里程碑。

## 目标 / 非目标 / 反目标

**目标**
- 可直接安装到安卓设备的 debug APK，核心体验可用：首页/搜索/歌单/播放/歌词/扫码登录。
- api-enhanced 以真实文件树内嵌进 APK assets，由嵌入式 Node 运行时在本机 127.0.0.1 提供服务。
- 纯 Web 与 Electron 桌面行为零变化（回归门禁全绿）。

**非目标（v1）**
- 后台播放 / 通知栏 / 锁屏控制（二期：前台服务 + MediaSession）。
- iOS。
- 签名发布、应用商店上架、CI 安卓构建流水线。
- 登录态原生文件镜像（Android WebView localStorage 是应用沙盒内持久存储，无桌面版 Windows 杀软清空问题）。
- 修复桌面既有 quirk（设置里解灰开关不在运行时热生效）——安卓保持同等语义。

**反目标**
- 任何改变纯 Web / 桌面行为的改动。`getDesktopBridge()` 现有消费者（http.ts 基址、settings 覆盖、auth 镜像、SettingsView 条件渲染）的语义不得变化。

## 约束

- api-enhanced `engines: node >= 12`，**零原生依赖**；但运行时靠 `fs.readdirSync(module/)` 动态 require 全部模块，且读取 `util/config.json`、`public/`、`data/`——**不能打包成单文件**，必须以真实文件树（含 express 5、axios、jsdom 24 等生产依赖）进 assets。
- `serveNcmApi` 内部 `Number(options.port || …)` 的 falsy 回退 3000——**绝不传 0**，先 `net` 探测具体端口。
- `generateConfig` 的三个状态文件（`anonymous_token`/`xeapi_public_key`/`neapi_key`）写 `os.tmpdir()`——Android 上需显式注入 `TMPDIR` 指向可写数据目录。
- `checkVersion: false` 是硬要求（设备上无 npm）。
- WebView 默认 `https://localhost` origin 访问 `http://127.0.0.1` 会撞 mixed content——需 `androidScheme: 'http'` + cleartext 放行；cookie 本就走 query/body 注入（CORS 安全），无凭据请求。
- Capacitor 8 要求 JDK 21。
- 上游 nodejs-mobile（janeasystems）停维护；可行的是其血统插件 hampoelz/Capacitor-NodeJS（Node 18.20.4）及其维护 fork `@choreruiz/capacitor-node-js`（2026-02 发版，Capacitor 7+/8 兼容修复）。

## 方案取舍

- **A（选定）**：Capacitor 8 + `@choreruiz/capacitor-node-js`（Node 18.20.4 JIT-less）。开箱即用的 `start()`（可传 env/args）、`whenReady()`、`bridge` channel 双向消息、`getDataPath()`。集成成本最低。代价：上游停维护、Node 18 EOL、前途系于个人 fork；JIT-less V8 性能对 JSON 服务无碍。
- **B（备选，架构上保留切换路径）**：NDK 自编译官方 Node 24 LTS 为 Android arm64 可执行文件（jniLib，`nativeLibraryDir` exec），Kotlin 进程方式托管。完全摆脱停维护依赖、可用最新 Node，但首次交叉编译成本高、桥接/生命周期全自写，工程量约为 A 的 2–3 倍。
- **C（否决为主方案，保留为回退）**：不内嵌，直连远程主 API（与 Web 部署同构）。最快但违背「本地运行 api-enhanced」诉求；作为设置里「主 API 地址覆盖」逃生舱天然存在。
- 否决：Kotlin 重写 API 子集、RN 重写 UI（重写面与维护成本不成比例）、Capawesome 商业 SDK（付费 Insiders 模式）。

用户选择 A，理由：与「先打通核心体验」一致，先用最低成本把最大风险（包树进 assets、WebView cleartext、桥接时序）打通；未来切换 B 的成本被架构隔离压缩。

## 核心架构决策

1. **可替换边界**：渲染层只认「`window.nextmusicDesktop` 形状的桥 + 本地 HTTP 端口」协议；Node 运行时藏在 native 层薄桥后面。换运行时（A→B）只动 native 层模块与启动方式，渲染层零改动。
2. **安卓桥「伪装」为 DesktopBridge**：`src/utils/mobile.ts` 在 app 模块求值前构造符合现有 `DesktopBridge` 契约（`mainApiBase: string` + `setGeneralUnblock(enabled): Promise<boolean>`）的对象并挂到 `window.nextmusicDesktop`；`vite-env.d.ts` 给接口加可选 `platform: 'desktop' | 'android'` 字段供 UI 区分（Electron 侧不设置，缺省 desktop）。不注入 `persistedAuth`/`setPersistedAuth`（两者可选，缺省时 auth store 走 localStorage 路径，行为安全）。`setGeneralUnblock` 经 channel 转发到 Node 侧热切 `process.env.ENABLE_GENERAL_UNBLOCK`。
   - **平台门控清单**（builder check 裁决 #1）：SettingsView「桌面版」板块在安卓保留的只有**主 API 覆盖**（逃生舱）与解灰开关（本就全平台）；「播放设备」子块仅 `platform === 'desktop'` 渲染（`useAudioOutput` 只在桌面挂载，WebView 无 `setSinkId`）；板块标题按 platform 显示「桌面版 / 安卓版」。反目标的边界解释：反目标保护的是**纯 Web 与桌面**行为不变；安卓是新平台，其渲染属于新增行为而非既有消费者语义变更。
3. **异步门禁式引导 + 迟到恢复**（builder check 裁决 #2）：`src/main.ts` 改为平台无关启动器：检测 Capacitor（`globalThis.Capacitor?.isNativePlatform()`）后 `await initMobileBridge()`（manual startMode → 监听 channel `nextmusic:api-ready`，**30 秒**门限），就绪后再**动态 import** `src/bootstrap.ts`（现 main.ts 的 createApp 流程原样搬入）。动态 import 是关键——静态 import 会在 init 前求值 `src/api/http.ts` 的模块级 `MAIN_API_BASE`。门限超时沿用桌面兜底语义：照常挂载、基址空串、请求报「本地 API 服务未就绪」；但引导层**继续监听 `api-ready`**——内嵌 API 迟到就绪（首启解包 30-60MB 包树可能超门限）时，经 `src/api/http.ts` 新增的 additive 函数 `applyMainApiBase(base)` 热更新模块级 `MAIN_API_BASE`（ESM live binding 生效）并 toast 提示，**不做重启**。`applyMainApiBase` 桌面/纯 Web 永不调用，现有语义零变化。
4. **Node 端入口**（`mobile-node/src/index.ts`，esbuild 打 CJS 单文件，`bridge` external）：复刻 `electron/src/apiServer.ts` 配方——`TMPDIR=<dataPath>/tmp`（经 start options env 注入）→ `ENABLE_GENERAL_UNBLOCK='true'` → require 主入口（模块加载期预建空 `anonymous_token`）→ `generateConfig()` 失败不阻塞 → `net` 探测具体端口 → `serveNcmApi({ port, host: '127.0.0.1', checkVersion: false })` → 等 listening（失败重试一次）→ `bridge.channel.send('nextmusic:api-ready', { port })`；监听 `nextmusic:set-general-unblock`。
5. **包以真实文件树进 assets**：构建脚本在 staging 目录 `npm install --omit=dev`（只装 api-enhanced 及其生产依赖树），连同入口 bundle 一起落到 `dist/nodejs/`（插件 nodeDir 约定）。nodeDir 不放 `public/`，避免 Vercel 部署与桌面 asar 被塞进几十 MB 的 node_modules；由构建脚本在 vite build 后拷入 dist，再 `cap sync`。
6. **WebView 网络**：`capacitor.config.ts` 设 `server.androidScheme: 'http'` + `android.allowMixedContent` 双保险；AndroidManifest `usesCleartextTraffic`。
7. **产物基址策略与桌面一致**：`mobile:build` 强制 `VITE_MAIN_API=''`（防私有地址入包），内嵌为唯一主源，设置覆盖为逃生舱。
8. **appId `cn.nextmusic.app`**（对齐 `electron-builder.yml`）；v1 产出 debug APK。

## 留给实施者的细节

- `@choreruiz/capacitor-node-js` 的具体配置键名（`nodeDir`/`startMode`/自动启动行为）以其 README 为准核对；channel 的 Node 侧 `require('bridge')` 需在 esbuild 标 external。
- 端口探测的 TOCTOU 与桌面一致（探测后关闭再绑定，冲突时重试一次）。
- Node 侧日志经 plugin 落 logcat；渲染层 console 可加 `nextmusic:log` channel 转发（可选）。
- 新增单测：`src/utils/mobile.ts` 初始化/桥工厂（mock 插件模块与 channel）；node 入口端口探测助手（mock net）。
- E2E/组件/单测跑纯 Web，不受引导重构影响（Playwright 自动等待；main.ts 的动态 import 增加一个异步 tick）。
- **music-metadata（ESM-only）注记**（builder check 核实）：api-enhanced 的该依赖仅在 `/cloud` 上传接口内被延迟 require，Node 18 下该接口会失败，但 v1 应用从不调用——记录在案，非阻塞。

## builder check 结论

审阅核实了插件形态（`@choreruiz/capacitor-node-js@1.0.2`，peer `@capacitor/core >=7`）、Node 18.20.4 启动兼容性（启动期依赖全部 CJS）、UI 移动端适配基础。两个裁决：①安卓设置板块的平台门控清单（见决策 2）；②首启解包慢于门限的迟到恢复方案（见决策 3）。

## 验证

- 纯 Web 回归：`npm run typecheck && npm run test && npm run build && npm run test:e2e` 全绿；`npm run typecheck:electron` 通过。
- 设备端到端：`adb install` debug APK → 手动清单：首页数据（内嵌 API）、搜索、歌单单击播放 + 切歌零请求（预缓存 blob）、扫码登录、歌词、解灰开关、设置主 API 覆盖远程地址（逃生舱生效）、logcat 内 node 启动日志。**首启解包最长可能 30 秒才出内容**（迟到恢复兜底），二次启动应显著加快。

## 已知限制

- Node 18 EOL（安全补丁断供）——切换 B 的路径已内置。
- APK 体积：依赖树真实文件进 assets，预计 +30~60MB。
- 锁屏/后台播放中断，二期做前台服务 + MediaSession。
- 解灰开关不在运行时热生效（桌面既有 quirk，安卓保持同等语义）。
