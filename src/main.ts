/**
 * 平台无关启动器。
 *
 * 安卓原生环境异步初始化移动桥并**立即挂载应用**（不等内嵌 API 就绪）：
 * 设备上依赖树解包 + 模块加载约 15-25s，门禁式等待会让用户面对白屏；
 * 桥就绪时经 applyMainApiBase 热更新基址，期间的请求收到「内嵌 API 启动中」提示。
 * 纯 Web / Electron 桌面下 initMobileBridge 立即 resolve，行为与原引导完全一致。
 */
import { initMobileBridge } from './utils/mobile'

void initMobileBridge()
void import('./bootstrap')
