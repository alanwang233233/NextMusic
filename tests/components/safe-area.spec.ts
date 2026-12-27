import { beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import TopBar from '@/components/layout/TopBar.vue'
import BottomNav from '@/components/layout/BottomNav.vue'
import NowPlaying from '@/components/player/NowPlaying.vue'
import QueueDrawer from '@/components/player/QueueDrawer.vue'
import { usePlayerStore } from '@/stores/player'
import type { Song } from '@/types/models'

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
  useRoute: () => ({ query: {}, params: {} }),
}))

vi.mock('@/player/engine', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/player/engine')>()
  return { ...actual, getEngine: vi.fn(() => fakeEngine) }
})

const fakeEngine = {
  play: vi.fn(async () => undefined),
  togglePlay: vi.fn(),
  seek: vi.fn(),
  setVolume: vi.fn(),
  setOutputDevice: vi.fn(async () => undefined),
}

vi.mock('@/api/song', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/song')>()
  return { ...actual, fetchLyric: vi.fn(async () => ({ lrc: { lyric: '' } })) }
})

const stubs = {
  RouterLink: { template: '<a><slot /></a>' },
  Transition: { template: '<div><slot /></div>' },
  Teleport: { template: '<div><slot /></div>' },
}

function readRepoFile(rel: string): string {
  return readFileSync(resolve(process.cwd(), rel), 'utf-8')
}

function makeSong(id: number): Song {
  return {
    id,
    name: `song-${id}`,
    artists: [{ id: 1, name: 'artist-a' }],
    album: { id: 10, name: 'album-a', picUrl: 'https://p1.music.126.net/x.jpg' },
    duration: 200_000,
  }
}

describe('移动端安全区适配', () => {
  beforeEach(() => {
    localStorage.clear()
    setActivePinia(createPinia())
    vi.clearAllMocks()
  })

  it('TopBar 头部消费顶部安全区', () => {
    const wrapper = mount(TopBar, { global: { stubs } })
    expect(wrapper.find('header').classes()).toContain('pt-safe')
  })

  it('BottomNav 消费底部安全区', () => {
    const wrapper = mount(BottomNav, { global: { stubs } })
    expect(wrapper.find('nav').classes()).toContain('pb-safe')
  })

  it('NowPlaying 全屏容器消费上下安全区', () => {
    const player = usePlayerStore()
    player.playQueue([makeSong(1)], 0)
    player.showNowPlaying = true
    const wrapper = mount(NowPlaying, { global: { stubs } })
    const container = wrapper.find('[data-testid="now-playing"] .pt-safe')
    expect(container.exists()).toBe(true)
    expect(container.classes()).toContain('pb-safe')
  })

  it('QueueDrawer 抽屉面板消费上下安全区', () => {
    const player = usePlayerStore()
    player.playQueue([makeSong(1)], 0)
    player.showQueue = true
    const wrapper = mount(QueueDrawer, { global: { stubs } })
    const panel = wrapper.find('.pt-safe')
    expect(panel.exists()).toBe(true)
    expect(panel.classes()).toContain('pb-safe')
  })

  it('style.css 定义同时兼容 env() 与 Capacitor 注入变量的安全区变量与工具类', () => {
    const css = readRepoFile('src/style.css')
    for (const token of [
      '--safe-top:',
      '--safe-bottom:',
      'env(safe-area-inset-top',
      'env(safe-area-inset-bottom',
      'var(--safe-area-inset-top',
      'var(--safe-area-inset-bottom',
      '.pt-safe',
      '.pb-safe',
      '.pl-safe',
      '.pr-safe',
    ]) {
      expect(css).toContain(token)
    }
  })

  it('LoginView 返回按钮与根容器避开安全区', () => {
    const src = readRepoFile('src/views/LoginView.vue')
    expect(src).toContain('--safe-top')
    expect(src).toContain('--safe-left')
    expect(src).toContain('pt-[calc(')
  })

  it('PlayerBar 移动端位置叠加底部安全区（不随 BottomNav 增高而重叠）', () => {
    const src = readRepoFile('src/components/player/PlayerBar.vue')
    expect(src).toMatch(/bottom-\[calc\(3\.4rem_?\+_?var\(--safe-bottom/)
  })

  it('Capacitor SystemBars 配置为深色样式且首帧 viewport-fit=cover', () => {
    const src = readRepoFile('capacitor.config.ts')
    expect(src).toContain('SystemBars')
    expect(src).toMatch(/style:\s*'DARK'/)
    expect(src).toMatch(/initialViewportFitValueHint:\s*'cover'/)
  })
})
