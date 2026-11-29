/**
 * 平台无关启动器。
 *
 * 安卓原生环境先完成移动桥初始化（内嵌 API 就绪或 30s 超时降级），
 * 再动态 import 应用引导模块。必须动态 import：静态 import 会在初始化前
 * 求值 src/api/http.ts 的模块级 MAIN_API_BASE（模块加载期读桥）。
 * 纯 Web / Electron 桌面下 initMobileBridge 立即 resolve，行为与原引导完全一致。
 */
import { initMobileBridge } from './utils/mobile'

void initMobileBridge().then(() => import('./bootstrap'))
