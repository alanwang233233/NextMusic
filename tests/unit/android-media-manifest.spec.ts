import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const read = (file: string) => readFileSync(file, 'utf-8')

const manifestPath = 'android/app/src/main/AndroidManifest.xml'
const mainActivityPath = 'android/app/src/main/java/cn/nextmusic/app/MainActivity.java'
const playbackServicePath = 'android/app/src/main/java/cn/nextmusic/app/media/PlaybackService.java'
const pluginPath = 'android/app/src/main/java/cn/nextmusic/app/media/NextMusicMediaPlugin.java'
const iconPath = 'android/app/src/main/res/drawable/ic_stat_music.xml'
const stringsPath = 'android/app/src/main/res/values/strings.xml'
const pureJavaPaths = [
  'android/app/src/main/java/cn/nextmusic/app/media/SessionStateStore.java',
  'android/app/src/main/java/cn/nextmusic/app/media/PlaybackCommands.java',
]

const emojiPattern = /[\u{1F300}-\u{1FAFF}]/u

describe('安卓媒体控制清单契约', () => {
  it('AndroidManifest 声明四个权限并保留 INTERNET', () => {
    const xml = read(manifestPath)
    for (const permission of [
      'android.permission.INTERNET',
      'android.permission.FOREGROUND_SERVICE',
      'android.permission.FOREGROUND_SERVICE_MEDIA_PLAYBACK',
      'android.permission.POST_NOTIFICATIONS',
      'android.permission.WAKE_LOCK',
    ]) {
      expect(xml, permission).toContain(`<uses-permission android:name="${permission}"`)
    }
  })

  it('AndroidManifest 声明不导出的 mediaPlayback 前台服务', () => {
    const xml = read(manifestPath)
    const serviceTag = xml.match(/<service\b[^>]*cn\.nextmusic\.app\.media\.PlaybackService[^>]*>/)
    expect(serviceTag, '缺少 PlaybackService 声明').not.toBeNull()
    const tag = serviceTag![0]
    expect(tag).toContain('android:foregroundServiceType="mediaPlayback"')
    expect(tag).toContain('android:exported="false"')
  })

  it('MainActivity 先注册插件再调用 super.onCreate 并覆写 onTrimMemory', () => {
    const src = read(mainActivityPath)
    const registerIndex = src.indexOf('registerPlugin(NextMusicMediaPlugin.class)')
    const superIndex = src.indexOf('super.onCreate(savedInstanceState)')
    expect(registerIndex).toBeGreaterThanOrEqual(0)
    expect(superIndex).toBeGreaterThanOrEqual(0)
    expect(registerIndex).toBeLessThan(superIndex)
    expect(src).toContain('onTrimMemory')
    expect(src).toContain('emitMemoryTrim')
  })

  it('PlaybackService 使用框架 MediaSession/MediaStyle 且不含废弃 API', () => {
    const src = read(playbackServicePath)
    for (const forbidden of [
      'FLAG_HANDLES_MEDIA_BUTTONS',
      'FLAG_HANDLES_TRANSPORT_CONTROLS',
      'NotificationCompat.MediaStyle',
      'setMediaButtonReceiver(',
    ]) {
      expect(src, forbidden).not.toContain(forbidden)
    }
    for (const required of [
      'Notification.MediaStyle',
      'PARTIAL_WAKE_LOCK',
      'FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK',
      'VISIBILITY_PUBLIC',
      'HttpURLConnection',
      'setConnectTimeout(5000)',
      'setReadTimeout(5000)',
      'onSeekTo',
      'onRewind',
      'onFastForward',
    ]) {
      expect(src, required).toContain(required)
    }
  })

  it('NextMusicMediaPlugin 声明插件名与通知权限别名', () => {
    const src = read(pluginPath)
    expect(src).toMatch(/@CapacitorPlugin\([\s\S]*?name\s*=\s*"NextMusicMedia"/)
    expect(src).toContain('"android.permission.POST_NOTIFICATIONS"')
    expect(src).toContain('alias = "notifications"')
    expect(src).toContain('@PermissionCallback')
    expect(src).toContain('requestPermissionForAlias("notifications"')
  })

  it('状态与命令类是纯 Java 不依赖 Android', () => {
    for (const file of pureJavaPaths) {
      const src = read(file)
      expect(src, file).not.toMatch(/^import\s+android\./m)
      expect(src, file).not.toMatch(/^import\s+androidx\./m)
    }
  })

  it('通知渠道名称字符串存在', () => {
    expect(read(stringsPath)).toContain('name="media_playback_channel_name"')
  })

  it('通知小图标为单色 vector 且不含位图', () => {
    const xml = read(iconPath)
    expect(xml).toContain('vector')
    expect(xml).not.toContain('<image')
  })

  it('本任务安卓源码不含 emoji', () => {
    const files = [
      manifestPath,
      mainActivityPath,
      playbackServicePath,
      pluginPath,
      iconPath,
      stringsPath,
      ...pureJavaPaths,
    ]
    for (const file of files) {
      expect(read(file), file).not.toMatch(emojiPattern)
    }
  })
})
