import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import HomeView from '@/views/HomeView.vue'
import { fetchPersonalizedPlaylists } from '@/api/playlist'
import { fetchBanners, fetchToplistDetail } from '@/api/recommend'
import { fetchTopArtists } from '@/api/artist'

vi.mock('@/api/recommend', () => ({
  fetchBanners: vi.fn(),
  fetchToplistDetail: vi.fn(),
}))
vi.mock('@/api/playlist', () => ({ fetchPersonalizedPlaylists: vi.fn() }))
vi.mock('@/api/artist', () => ({ fetchTopArtists: vi.fn() }))

const playlist = { id: 1, name: '测试歌单', coverUrl: '', trackCount: 0, creator: { uid: 0, name: '' } } as never

/** 四个首屏接口统一桩：reject 模拟「内嵌 API 启动中」竞态，resolve 模拟就绪后的正常返回 */
function stubAll(mode: 'reject' | 'resolve'): void {
  const settle = (value: unknown): Promise<unknown> =>
    mode === 'reject' ? Promise.reject(new Error('内嵌 API 启动中')) : Promise.resolve(value)
  vi.mocked(fetchPersonalizedPlaylists).mockReset().mockReturnValue(settle([playlist]) as never)
  vi.mocked(fetchTopArtists).mockReset().mockReturnValue(settle({ artists: [] }) as never)
  vi.mocked(fetchToplistDetail).mockReset().mockReturnValue(settle([]) as never)
  vi.mocked(fetchBanners).mockReset().mockReturnValue(settle([]) as never)
}

beforeEach(() => {
  setActivePinia(createPinia())
})

describe('HomeView 内嵌 API 就绪自动重试（安卓启动竞态）', () => {
  it('首屏请求失败后，就绪事件到达触发自动重试一次', async () => {
    stubAll('reject')
    mount(HomeView)
    await flushPromises()
    expect(fetchPersonalizedPlaylists).toHaveBeenCalledTimes(1)
    // stubAll 内部 mockReset 会清空调用历史：重置后恰好 1 次调用即证明重试发生
    stubAll('resolve')
    window.dispatchEvent(new CustomEvent('nextmusic:api-ready'))
    await flushPromises()
    expect(fetchPersonalizedPlaylists).toHaveBeenCalledTimes(1)
  })

  it('首屏请求成功时事件为 no-op，不重复加载', async () => {
    stubAll('resolve')
    mount(HomeView)
    await flushPromises()
    expect(fetchPersonalizedPlaylists).toHaveBeenCalledTimes(1)
    window.dispatchEvent(new CustomEvent('nextmusic:api-ready'))
    await flushPromises()
    expect(fetchPersonalizedPlaylists).toHaveBeenCalledTimes(1)
  })
})
