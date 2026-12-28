// Local preview builds only. No production keystore, store password or SDK
// is bundled. Keep the preview key distinct from every other Android app.
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { windowsKey } from '../lib/identity.js'
import { apkName, packageName, sha256, release, version, versionCode } from '../lib/apk.js'

const root = fileURLToPath(new URL('../', import.meta.url))
const tools = resolve(root, '../.tools')
const jdk = process.env.JAVA_HOME || join(tools, 'jdk17')
const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || join(tools, 'android-sdk')
const build = join(sdk, 'build-tools', '35.0.0')
const input = join(root, 'android/app/build/outputs/apk/release/app-release-unsigned.apk')
const output = join(root, 'apk', apkName)
const keyDir = join(root, '.local')
const file = join(keyDir, 'preview.p12')
const seal = join(keyDir, 'preview.dpapi')
const jar = join(build, 'lib/apksigner.jar')
const java = join(jdk, 'bin/java.exe')
const run = (exe, args, env = process.env) => execFileSync(exe, args, { env, timeout: 60000, encoding: 'utf8', windowsHide: true })
const aapt = join(build, 'aapt.exe')
function verifyPackage(apk) {
  const details = run(aapt, ['dump', 'badging', apk])
  if (!details.startsWith(`package: name='${packageName}' versionCode='${versionCode}' versionName='${version}'`) ||
      !details.includes("sdkVersion:'30'") || details.includes('application-debuggable')) {
    throw new Error('Refusing to sign an unknown or debuggable build')
  }
}
verifyPackage(input)
mkdirSync(keyDir, { recursive: true })
mkdirSync(join(root, 'apk'), { recursive: true })
if (existsSync(file) && !existsSync(seal)) throw new Error('Missing preview signing credential, not replacing key')
if (!existsSync(seal)) {
  const encrypted = await windowsKey('seal', randomBytes(32).toString('base64'))
  writeFileSync(seal, encrypted, { flag: 'wx' })
}
const bytes = await windowsKey('open', readFileSync(seal, 'ascii'))
const env = { ...process.env, DSA_PREVIEW_PASSWORD: bytes.toString('hex') }
bytes.fill(0)
if (!existsSync(file)) {
  run(join(jdk, 'bin/keytool.exe'), ['-genkeypair', '-noprompt', '-storetype', 'PKCS12', '-keystore', file,
    '-alias', 'preview', '-keyalg', 'RSA', '-keysize', '3072', '-validity', '1825',
    '-dname', 'CN=DSH Android Assistant Local Preview', '-storepass:env', 'DSA_PREVIEW_PASSWORD'], env)
}
run(java, ['-jar', jar, 'sign', '--ks', file, '--ks-key-alias', 'preview', '--ks-pass', 'env:DSA_PREVIEW_PASSWORD',
  '--v4-signing-enabled', 'false', '--out', output, input], env)
delete env.DSA_PREVIEW_PASSWORD
verifyPackage(output)
const verified = run(java, ['-jar', jar, 'verify', '--verbose', '--print-certs', output])
const signer = verified.match(/Signer #1 certificate SHA-256 digest: ([a-f0-9]{64})/i)?.[1]?.toLowerCase()
if (!signer || !/Verified using v[23] scheme .*: true/.test(verified)) throw new Error('Expected a verified modern APK signature')
const apk = readFileSync(output)
const meta = { file: apkName, packageName, version, versionCode, size: apk.length, sha256: sha256(apk), signer }
writeFileSync(join(root, 'apk/release.json'), JSON.stringify(meta, null, 2) + '\n')
await release()
console.log(meta)
