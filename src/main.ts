/**
 * 平台无关启动器。
 *
 * 安卓原生环境先完成移动桥初始化（内嵌 API 就绪或 30s 超时降级）再挂载应用：
 * 设备上依赖树解包 + 无 JIT 模块加载约 15-25s，期间由 index.html 的静态启动屏
 * 覆盖等待期（深色品牌视觉，用户明确知道"正在启动"而非白屏/误导性错误态）。
 * 必须动态 import：静态 import 会在初始化前求值 src/api/http.ts 的模块级
 * MAIN_API_BASE。就绪时经 applyMainApiBase 热更新基址；超时降级后迟到的就绪
 * 由 nextmusic:api-ready 事件驱动错误态视图自动重试。
 * 纯 Web / Electron 桌面下 initMobileBridge 立即 resolve，行为与原引导完全一致。
 */
import { initMobileBridge } from './utils/mobile'
// 样式必须在入口前置：否则 CSS 随动态加载的 bootstrap chunk 才注入，
// 挂载前的启动屏将完全无样式（设备实测白底裸文本）
import './style.css'

// 安卓 WebView 不打印未处理拒绝/脚本错误（设备实测静默），引导链在此显式落日志
window.addEventListener('unhandledrejection', (event) => {
  console.error('[nextmusic] 未处理的 Promise 拒绝', event.reason)
})
window.addEventListener('error', (event) => {
  console.error('[nextmusic] 脚本错误', event.message)
})

console.log('[nextmusic] 引导开始')
void initMobileBridge()
  .then(() => {
    console.log('[nextmusic] 移动桥初始化完成，加载应用模块')
    return import('./bootstrap')
  })
  .then(() => {
    console.log('[nextmusic] 应用挂载完成')
  })
  .catch((err) => {
    console.error('[nextmusic] 应用引导失败', err)
  })
