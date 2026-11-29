/**
 * 内嵌 API 服务端口助手（安卓版）。
 *
 * 复刻 electron/src/apiServer.ts 的探测/等待逻辑（同款约定）：
 * - 探测到具体端口后先关闭探测 socket 再交给 serveNcmApi——绝不可传 0
 *   （serveNcmApi 内部 `Number(options.port || …)` 的 falsy 回退 3000）；
 * - serveNcmApi 在 listen 被调用（而非监听建立）时即返回，须等待 listening 或超时。
 * 与桌面版的差异：waitForListening 支持已监听状态的快路径
 * （宿主冒烟 / 二次调用场景下监听可能已完成，once('listening') 将不再发射）。
 */
import * as net from 'node:net'

export function probeFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = address && typeof address !== 'string' ? address.port : 0
      server.close(() => (port ? resolve(port) : reject(new Error('端口探测失败'))))
    })
  })
}

export function waitForListening(server: net.Server, timeoutMs = 10_000): Promise<void> {
  return new Promise((resolve, reject) => {
    if (server.listening) {
      resolve()
      return
    }
    const cleanup = (): void => {
      clearTimeout(timer)
      server.off('listening', onListening)
      server.off('error', onError)
    }
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error(`等待本地 API 监听超时（${timeoutMs}ms）`))
    }, timeoutMs)
    const onListening = (): void => {
      cleanup()
      resolve()
    }
    const onError = (err: Error): void => {
      cleanup()
      reject(err)
    }
    server.once('listening', onListening)
    server.once('error', onError)
  })
}
