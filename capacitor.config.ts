import type { CapacitorConfig } from '@capacitor/cli'

/**
 * 安卓壳配置。
 * - androidScheme: 'http'：WebView origin 为 http://localhost，访问内嵌 API
 *   http://127.0.0.1:<port> 不构成 mixed content（https origin 下会被拦）；
 * - allowMixedContent 双保险；cleartext 由 AndroidManifest usesCleartextTraffic 放行；
 * - plugins.CapacitorNodeJS：nodeDir 相对 webDir（dist/nodejs，见 mobile-node-build.mjs），
 *   startMode manual —— 由 src/utils/mobile.ts 在引导期调用 NodeJS.start()。
 */
const config: CapacitorConfig = {
  appId: 'cn.nextmusic.app',
  appName: 'NextMusic',
  webDir: 'dist',
  server: { androidScheme: 'http', allowMixedContent: true },
  plugins: {
    CapacitorNodeJS: { nodeDir: 'nodejs', startMode: 'manual' },
    // 深色界面使用浅色状态栏/导航栏图标；首帧即按 cover 处理避免 inset 布局跳动
    // （insetsHandling 默认 css：WebView 140+ 透传 env()/注入变量，旧内核走原生 padding）
    SystemBars: { style: 'DARK', initialViewportFitValueHint: 'cover' },
  },
}

export default config
