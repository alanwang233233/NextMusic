import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { resolveTmpDir } from '../../mobile-node/src/tmpdir'

describe('resolveTmpDir', () => {
  it('优先使用原生注入的 TMPDIR', () => {
    expect(resolveTmpDir('/data/user/10/cn.nextmusic.app/cache', '/data/user/10/cn.nextmusic.app/files/nodejs/data')).toBe(
      '/data/user/10/cn.nextmusic.app/cache',
    )
  })
  it('TMPDIR 缺失时回退 bridge.getDataPath()/tmp', () => {
    expect(resolveTmpDir(undefined, '/data/user/10/cn.nextmusic.app/files/nodejs/data/')).toBe(
      path.join('/data/user/10/cn.nextmusic.app/files/nodejs/data', 'tmp'),
    )
    expect(resolveTmpDir('  ', '/files/data')).toBe(path.join('/files/data', 'tmp'))
  })
  it('两者均缺失时抛错而非回退主用户绝对路径', () => {
    expect(() => resolveTmpDir(undefined, undefined)).toThrow()
  })
  it('渲染层与 node 入口源码不再含 /data/data/ 字面量', () => {
    const files = ['src/utils/mobile.ts', ...readdirSync('mobile-node/src').map((f) => `mobile-node/src/${f}`)]
    for (const f of files) {
      expect(readFileSync(f, 'utf-8'), f).not.toContain('/data/data/')
    }
  })
})
