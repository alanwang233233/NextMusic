import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

function read(path: string): string {
  return readFileSync(path, 'utf-8')
}

describe('Electron 媒体控制接线', () => {
  it('preload 暴露 updateMediaState / onMediaCommand 与对应 IPC 通道', () => {
    const preload = read('electron/src/preload.ts')
    expect(preload).toContain("'desktop:media-state'")
    expect(preload).toContain("'desktop:media-command'")
    expect(preload).toContain('updateMediaState')
    expect(preload).toContain('onMediaCommand')
  })

  it('main.ts 接线缩略图按钮、防节流、MediaController、辅助功能门控与 will-quit 清理', () => {
    const main = read('electron/src/main.ts')
    expect(main).toContain('setThumbarButtons')
    expect(main).toContain('backgroundThrottling: false')
    expect(main).toContain('new MediaController')
    expect(main).toContain('isTrustedAccessibilityClient(false)')
    expect(main).toContain('will-quit')
    // 不禁用 Chromium 硬件媒体键处理（保留系统 Now Playing / SMTC 卡片）
    expect(main).not.toContain("appendSwitch('disable-features', 'HardwareMediaKeyHandling")
  })

  it('DesktopBridge 类型声明包含可选媒体控制方法', () => {
    const dts = read('src/vite-env.d.ts')
    expect(dts).toContain('updateMediaState')
    expect(dts).toContain('onMediaCommand')
  })

  it('mediaIcons 导出四个合法 32x32 PNG data URL', async () => {
    const icons = await import('../../electron/src/mediaIcons')
    const names = ['prevIconDataUrl', 'playIconDataUrl', 'pauseIconDataUrl', 'nextIconDataUrl'] as const
    for (const name of names) {
      const value: string = icons[name]
      expect(typeof value, name).toBe('string')
      expect(value.startsWith('data:image/png;base64,'), name).toBe(true)
      expect(value, name).not.toContain('\n')
      const buf = Buffer.from(value.slice('data:image/png;base64,'.length), 'base64')
      expect(buf.length, name).toBeGreaterThan(100)
      expect([...buf.subarray(0, 8)], name).toEqual([137, 80, 78, 71, 13, 10, 26, 10])
      expect(buf.readUInt32BE(16), name).toBe(32)
      expect(buf.readUInt32BE(20), name).toBe(32)
    }
  })
})
