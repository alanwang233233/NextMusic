import { afterAll, describe, expect, it } from 'vitest'
import * as net from 'node:net'
import { probeFreePort, waitForListening } from '../../mobile-node/src/probe'

const openServers: net.Server[] = []

afterAll(async () => {
  await Promise.all(
    openServers.map(
      (server) => new Promise<void>((resolve) => server.close(() => resolve())),
    ),
  )
})

/** 在 127.0.0.1 上绑定端口（port 缺省 = 系统分配），listen 回调触发即 listening 事件已发射 */
function listenOn(server: net.Server, port?: number): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port ?? 0, '127.0.0.1', () => {
      const address = server.address()
      if (address && typeof address !== 'string') resolve(address.port)
      else reject(new Error('监听地址异常'))
    })
  })
}

describe('mobile-node 端口探测助手', () => {
  it('probeFreePort 返回可用端口且该端口可立即绑定', async () => {
    const port = await probeFreePort()
    expect(Number.isInteger(port)).toBe(true)
    const server = net.createServer()
    openServers.push(server)
    const bound = await listenOn(server, port)
    expect(bound).toBe(port)
  })

  it('waitForListening 在真实监听后 resolve', async () => {
    const server = net.createServer()
    openServers.push(server)
    const port = await listenOn(server)
    await expect(waitForListening(server)).resolves.toBeUndefined()
    const address = server.address()
    expect(address).toMatchObject({ port })
  })

  it('waitForListening 超时 reject', async () => {
    const server = new net.Server()
    openServers.push(server)
    await expect(waitForListening(server, 500)).rejects.toThrow()
  })
})
