import { describe, expect, it } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { inflateSync } from 'node:zlib'

interface DecodedPng {
  width: number
  height: number
  colorType: number
  rgba: Uint8Array
}

/** 最小 PNG 解码器：仅支持本项目产出的 8-bit 非隔行 RGB/RGBA PNG（校验资源无需引入图像依赖） */
function decodePng(relPath: string): DecodedPng {
  const buf = readFileSync(resolve(process.cwd(), relPath))
  expect(buf.subarray(0, 8), `${relPath} 应为 PNG`).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  let offset = 8
  let width = 0
  let height = 0
  let colorType = 0
  const idat: Buffer[] = []
  while (offset < buf.length) {
    const len = buf.readUInt32BE(offset)
    const type = buf.toString('ascii', offset + 4, offset + 8)
    const data = buf.subarray(offset + 8, offset + 8 + len)
    if (type === 'IHDR') {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      expect(data[8], 'PNG bit depth').toBe(8)
      expect(data[12], 'PNG interlace').toBe(0)
      colorType = data[9]
    } else if (type === 'IDAT') {
      idat.push(data)
    } else if (type === 'IEND') {
      break
    }
    offset += 12 + len
  }
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : 0
  expect([2, 6], `${relPath} 应为 RGB/RGBA PNG`).toContain(colorType)
  const raw = inflateSync(Buffer.concat(idat))
  const rowLen = width * bpp
  const out = Buffer.alloc(height * rowLen)
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (rowLen + 1)]
    const src = raw.subarray(y * (rowLen + 1) + 1, (y + 1) * (rowLen + 1))
    const dst = out.subarray(y * rowLen, (y + 1) * rowLen)
    const prev = y > 0 ? out.subarray((y - 1) * rowLen, y * rowLen) : null
    for (let x = 0; x < rowLen; x++) {
      const a = x >= bpp ? dst[x - bpp] : 0
      const b = prev ? prev[x] : 0
      const c = prev && x >= bpp ? prev[x - bpp] : 0
      let val = src[x]
      if (filter === 1) val += a
      else if (filter === 2) val += b
      else if (filter === 3) val += (a + b) >> 1
      else if (filter === 4) {
        const p = a + b - c
        const pa = Math.abs(p - a)
        const pb = Math.abs(p - b)
        const pc = Math.abs(p - c)
        val += pa <= pb && pa <= pc ? a : pb <= pc ? b : c
      }
      dst[x] = val & 0xff
    }
  }
  const rgba = new Uint8Array(width * height * 4)
  for (let i = 0, j = 0; i < width * height; i++, j += bpp) {
    rgba[i * 4] = out[j]
    rgba[i * 4 + 1] = out[j + 1]
    rgba[i * 4 + 2] = out[j + 2]
    rgba[i * 4 + 3] = bpp === 4 ? out[j + 3] : 255
  }
  return { width, height, colorType, rgba }
}

function pixel(png: DecodedPng, x: number, y: number): [number, number, number, number] {
  const i = (y * png.width + x) * 4
  return [png.rgba[i], png.rgba[i + 1], png.rgba[i + 2], png.rgba[i + 3]]
}

function readRepo(rel: string): string {
  return readFileSync(resolve(process.cwd(), rel), 'utf-8')
}

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

describe('品牌 Logo 全平台资源', () => {
  it('保留 1536 源图并产出 1024 RGBA Electron 主图标（透明圆角、品牌红底）', () => {
    expect(existsSync(resolve(process.cwd(), 'assets/icon-source.png'))).toBe(true)
    const icon = decodePng('assets/icon.png')
    expect([icon.width, icon.height]).toEqual([1024, 1024])
    expect(icon.colorType).toBe(6)
    expect(pixel(icon, 0, 0)[3]).toBe(0)
    expect(pixel(icon, 512, 120)).toEqual([0xdc, 0x26, 0x26, 255])
    // 中心为 N 内凹处的品牌红；左上方笔画内部为玻璃白
    expect(pixel(icon, 512, 512)).toEqual([0xdc, 0x26, 0x26, 255])
    const glyph = pixel(icon, 400, 350)
    expect(glyph[3]).toBe(255)
    expect(glyph[0]).toBeGreaterThan(220)
    expect(glyph[1]).toBeGreaterThan(200)
  })

  it('Web/PWA 图标规格齐全', () => {
    const expectations: [string, number, boolean][] = [
      ['public/icons/logo-128.png', 128, true],
      ['public/icons/icon-192.png', 192, false],
      ['public/icons/icon-512.png', 512, false],
      ['public/icons/maskable-192.png', 192, false],
      ['public/icons/maskable-512.png', 512, false],
      ['public/apple-touch-icon.png', 180, false],
    ]
    for (const [rel, size, alpha] of expectations) {
      expect(existsSync(resolve(process.cwd(), rel)), `${rel} 应存在`).toBe(true)
      const png = decodePng(rel)
      expect([png.width, png.height], rel).toEqual([size, size])
      if (alpha) {
        expect(png.colorType, `${rel} 应为 RGBA`).toBe(6)
        expect(pixel(png, 0, 0)[3], `${rel} 四角应透明`).toBe(0)
        expect(pixel(png, size / 2, size / 2)[3], `${rel} 中心应不透明`).toBe(255)
      } else {
        // 满方不透明：四角为品牌红
        expect(pixel(png, 0, 0)[3], `${rel} 应为不透明`).toBe(255)
        expect(pixel(png, 0, 0).slice(0, 3), `${rel} 底色应为品牌红`).toEqual([0xdc, 0x26, 0x26])
      }
    }
  })

  it('favicon.ico 为多尺寸 ICO（≥4 帧）', () => {
    const buf = readFileSync(resolve(process.cwd(), 'public/favicon.ico'))
    expect(buf.subarray(0, 4)).toEqual(Buffer.from([0, 0, 1, 0]))
    expect(buf.readUInt16LE(4)).toBeGreaterThanOrEqual(4)
  })

  it('manifest.webmanifest 引用存在且尺寸匹配的图标', () => {
    const raw = readRepo('public/manifest.webmanifest')
    const manifest = JSON.parse(raw) as {
      name: string
      short_name: string
      start_url: string
      display: string
      theme_color: string
      background_color: string
      icons: { src: string; sizes: string; type: string; purpose?: string }[]
    }
    expect(manifest.name).toBe('NextMusic')
    expect(manifest.display).toBe('standalone')
    expect(manifest.theme_color.toLowerCase()).toBe('#dc2626')
    expect(manifest.icons.length).toBeGreaterThanOrEqual(5)
    for (const icon of manifest.icons) {
      const file = resolve(process.cwd(), 'public', icon.src.replace(/^\//, ''))
      expect(existsSync(file), `manifest 图标 ${icon.src} 应存在`).toBe(true)
      const png = decodePng(`public/${icon.src.replace(/^\//, '')}`)
      expect(`${png.width}x${png.height}`).toBe(icon.sizes)
      expect(icon.type).toBe('image/png')
    }
    const purposes = manifest.icons.map((i) => i.purpose ?? 'any')
    expect(purposes).toContain('any')
    expect(purposes).toContain('maskable')
  })

  it('index.html 接入 favicon / apple-touch-icon / manifest / 启动屏 Logo', () => {
    const html = readRepo('index.html')
    expect(html).toContain('rel="icon"')
    expect(html).toContain('/favicon.ico')
    expect(html).toContain('rel="apple-touch-icon"')
    expect(html).toContain('/apple-touch-icon.png')
    expect(html).toContain('rel="manifest"')
    expect(html).toContain('/manifest.webmanifest')
    expect(html).toContain('name="theme-color"')
    expect(html).toContain('src="/icons/logo-128.png"')
    // 旧内联 SVG 音乐图案占位替换为品牌 Logo
    expect(html).not.toContain('M12 3v10.55A4 4 0 1 0 14 17V7h4V3h-6z')
  })

  it('界面品牌位使用统一 Logo 图片（不再用 disc 占位图标）', () => {
    for (const rel of [
      'src/components/layout/TopBar.vue',
      'src/components/layout/SideBar.vue',
      'src/views/LoginView.vue',
      'src/views/SettingsView.vue',
    ]) {
      const src = readRepo(rel)
      expect(src, `${rel} 应引用 Logo`).toContain('/icons/logo-128.png')
    }
    for (const rel of ['src/components/layout/TopBar.vue', 'src/components/layout/SideBar.vue', 'src/views/LoginView.vue']) {
      expect(readRepo(rel), `${rel} 品牌区不应残留 disc 图标`).not.toContain('name="disc"')
    }
  })

  it('Android 自适应图标前景透明且全部落在 66/108dp 安全圆内', () => {
    const densities: [string, number, number][] = [
      ['mdpi', 48, 108],
      ['hdpi', 72, 162],
      ['xhdpi', 96, 216],
      ['xxhdpi', 144, 324],
      ['xxxhdpi', 192, 432],
    ]
    for (const [density, legacy, fg] of densities) {
      const base = `android/app/src/main/res/mipmap-${density}`
      const launcher = decodePng(`${base}/ic_launcher.png`)
      expect([launcher.width, launcher.height]).toEqual([legacy, legacy])
      expect(pixel(launcher, 0, 0)[3], `${density} legacy 圆角透明`).toBe(0)
      const round = decodePng(`${base}/ic_launcher_round.png`)
      expect([round.width, round.height]).toEqual([legacy, legacy])
      expect(pixel(round, 0, 0)[3], `${density} round 圆形透明`).toBe(0)
      const foreground = decodePng(`${base}/ic_launcher_foreground.png`)
      expect([foreground.width, foreground.height]).toEqual([fg, fg])
      expect(foreground.colorType, `${density} foreground 应有透明通道`).toBe(6)
      // 四角透明
      expect(pixel(foreground, 0, 0)[3]).toBe(0)
      const radius = (33 / 108) * fg // 安全圆半径（66dp 直径）
      const cx = fg / 2
      const cy = fg / 2
      let opaquePixels = 0
      let worst = 0
      let worstPixel = ''
      for (let y = 0; y < fg; y++) {
        for (let x = 0; x < fg; x++) {
          if (pixel(foreground, x, y)[3] > 32) {
            opaquePixels++
            const dist = Math.hypot(x + 0.5 - cx, y + 0.5 - cy)
            if (dist > worst) {
              worst = dist
              worstPixel = `(${x},${y})`
            }
          }
        }
      }
      expect(worst, `${density} 最远不透明像素 ${worstPixel} 距中心 ${worst.toFixed(2)} > 安全圆 ${radius.toFixed(2)}`).toBeLessThanOrEqual(radius)
      expect(opaquePixels, `${density} foreground 应有可见图形`).toBeGreaterThan(fg * fg * 0.05)
    }
  })

  it('Android 启动屏替换为品牌深色底 + Logo', () => {
    const splash: [string, number, number][] = [
      ['drawable/splash.png', 480, 320],
      ['drawable-land-mdpi/splash.png', 480, 320],
      ['drawable-land-hdpi/splash.png', 800, 480],
      ['drawable-land-xhdpi/splash.png', 1280, 720],
      ['drawable-land-xxhdpi/splash.png', 1600, 960],
      ['drawable-land-xxxhdpi/splash.png', 1920, 1280],
      ['drawable-port-mdpi/splash.png', 320, 480],
      ['drawable-port-hdpi/splash.png', 480, 800],
      ['drawable-port-xhdpi/splash.png', 720, 1280],
      ['drawable-port-xxhdpi/splash.png', 960, 1600],
      ['drawable-port-xxxhdpi/splash.png', 1280, 1920],
    ]
    for (const [rel, w, h] of splash) {
      const png = decodePng(`android/app/src/main/res/${rel}`)
      expect([png.width, png.height], rel).toEqual([w, h])
      expect(pixel(png, 2, 2).slice(0, 3), `${rel} 底色`).toEqual([0x09, 0x09, 0x0b])
      // 中心区域存在品牌红（Logo 底）与浅色 N
      let red = 0
      let bright = 0
      const x0 = Math.floor(w * 0.35)
      const x1 = Math.ceil(w * 0.65)
      const y0 = Math.floor(h * 0.4)
      const y1 = Math.ceil(h * 0.6)
      for (let y = y0; y < y1; y += 2) {
        for (let x = x0; x < x1; x += 2) {
          const [r, g, b] = pixel(png, x, y)
          if (r > 150 && g < 80 && b < 80) red++
          if (r > 200 && g > 200 && b > 200) bright++
        }
      }
      expect(red, `${rel} 中心应有品牌红`).toBeGreaterThan(0)
      expect(bright, `${rel} 中心应有浅色 N`).toBeGreaterThan(0)
    }
  })

  it('Android 颜色与启动主题 XML 已接线（旧系统用居中 layer-list 防拉伸）', () => {
    expect(readRepo('android/app/src/main/res/values/ic_launcher_background.xml').toLowerCase()).toContain('#dc2626')
    const colors = readRepo('android/app/src/main/res/values/colors.xml')
    expect(colors).toContain('splash_background')
    expect(colors.toUpperCase()).toContain('#09090B')
    const styles = readRepo('android/app/src/main/res/values/styles.xml')
    expect(styles).toContain('windowSplashScreenBackground')
    expect(styles).toContain('@drawable/splash_window')
    const windowBg = readRepo('android/app/src/main/res/drawable/splash_window.xml')
    expect(windowBg).toContain('<layer-list')
    expect(windowBg).toContain('@color/splash_background')
    expect(windowBg).toContain('android:gravity="center"')
    expect(windowBg).toContain('@drawable/splash')
  })

  it('Electron 主进程为窗口接线图标（打包用 dist 图标、dev 用仓库 assets）并识别 webmanifest', () => {
    const main = readRepo('electron/src/main.ts')
    expect(main).toContain('app.isPackaged')
    expect(main).toMatch(/icon:\s*windowIcon/)
    expect(main).toContain('assets/icon.png')
    expect(main).toContain("'icons', 'icon-512.png'")
    expect(main).toContain("'.webmanifest'")
    expect(main).toContain('application/manifest+json')
  })

  it('生成脚本可从源图重生成（避免旧占位脚本覆盖正式图标）', () => {
    expect(existsSync(resolve(process.cwd(), 'scripts/generate-icons.py'))).toBe(true)
    const mjs = readRepo('scripts/generate-icon.mjs')
    expect(mjs).toContain('generate-icons.py')
    expect(mjs).not.toContain('0xdc, 0x26, 0x26')
  })
})
