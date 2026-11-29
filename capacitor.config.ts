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
  plugins: { CapacitorNodeJS: { nodeDir: 'nodejs', startMode: 'manual' } },
}

export default config
