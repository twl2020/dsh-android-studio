import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { digestPattern } from './identity.js'

export const packageName = 'dev.dsh.androidassistant'
export const version = '0.2.3'
export const versionCode = 5
export const apkName = `DSH-Android-Assistant-${version}-test.apk`
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

// Pin at plugin activation, not from a browser request. A signature mismatch
// and a different build of the same version both fail the whole-APK pin.
export async function release(root = new URL('../apk/', import.meta.url)) {
  const file = new URL(apkName, root)
  const meta = JSON.parse(await readFile(new URL('release.json', root), 'utf8'))
  if (meta.packageName !== packageName || meta.file !== apkName || meta.version !== version ||
      meta.versionCode !== versionCode || !digestPattern.test(meta.sha256) || !digestPattern.test(meta.signer) ||
      !Number.isSafeInteger(meta.size) || meta.size < 1 || meta.size > 64 * 1024 ** 2) {
    throw new Error('测试包清单无效。')
  }
  const read = async () => {
    if ((await stat(file)).size !== meta.size) throw new Error('测试包大小已改变。')
    const bytes = await readFile(file)
    if (sha256(bytes) !== meta.sha256) throw new Error('测试包内容已改变，请重新安装可信插件。')
    return bytes
  }
  await read()
  return Object.freeze({ meta: Object.freeze(meta), read })
}
