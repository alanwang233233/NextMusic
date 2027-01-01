import path from 'node:path'

/**
 * 解析内嵌 Node 的临时目录：
 * 1. 优先用原生侧注入的 process.env.TMPDIR（插件原生在 spawn 前设为 context.getCacheDir()，
 *    分身/多用户下即各自沙盒内的 cache 目录）；
 * 2. 缺失时回退 bridge.getDataPath()/tmp（dataPath 末尾的 `/` 由 path.join 归一）；
 * 3. 两者均缺失时抛错，绝不回退主用户绝对路径（分身/多用户下会指向他人的不可写目录）。
 */
export function resolveTmpDir(envTmpdir: string | undefined, dataPath: string | undefined): string {
  const env = envTmpdir?.trim()
  if (env) return env
  const base = dataPath?.trim()
  if (base) return path.join(base, 'tmp')
  throw new Error('无法确定内嵌 Node 的临时目录')
}
