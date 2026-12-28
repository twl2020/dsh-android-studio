import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomBytes, randomUUID, createHash } from 'node:crypto'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, delimiter } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { connect, createSecureContext } from 'node:tls'

const root = fileURLToPath(new URL('../', import.meta.url))
const android = join(root, 'android')
const offline = join(android, '.gradle/offline')
const bin = join(process.env.JAVA_HOME || join(root, '../.tools/jdk17'), 'bin')

const sha = bytes => createHash('sha256').update(bytes).digest('hex')

function link({ pfx, passphrase, port, pin }) {
  const secureContext = createSecureContext({ pfx, passphrase, minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3' })
  return new Promise((resolve, reject) => {
    const socket = connect({ host: '127.0.0.1', port, secureContext, rejectUnauthorized: false })
    socket.once('error', reject)
    socket.once('secureConnect', () => {
      const remote = socket.getPeerX509Certificate()
      if (!remote || sha(remote.raw) !== pin) return reject(new Error('pin mismatch'))
      socket.off('error', reject)
      resolve(socket)
    })
  })
}

test('T11: the real Kotlin protocol refuses a foreign certificate, an unauthorized check, a foreign sid and an oversized frame',
  { timeout: 65000 }, async t => {
    const tmp = await mkdtemp(join(tmpdir(), 'dsa-hostile-'))
    const host = join(tmp, 'host.p12')
    const evil = join(tmp, 'foreign.p12')
    const cp = [tmp, join(android, 'app/build/tmp/kotlin-classes/release'),
      process.env.DSA_KOTLIN_JAR || join(offline, 'org/jetbrains/kotlin/kotlin-stdlib/2.0.0/kotlin-stdlib-2.0.0.jar'),
      process.env.DSA_GSON_JAR || join(offline, 'com/google/code/gson/gson/2.10.1/gson-2.10.1.jar')].join(delimiter)
    const env = { ...process.env, DSA_FIXTURE_PASSWORD: randomBytes(24).toString('hex') }
    let peer, exit
    t.after(async () => {
      if (peer) { peer.kill(); await exit }
      await rm(tmp, { recursive: true, force: true, maxRetries: 3 })
    })
    const build = (name, args) => execFileSync(join(bin, name + '.exe'), args,
      { cwd: tmp, timeout: 18000, windowsHide: true, env, stdio: ['ignore', 'ignore', 'inherit'] })
    build('javac', ['-encoding', 'UTF-8', '-classpath', cp, '-d', tmp, join(root, 'test/HostilePeer.java')])
    for (const [file, cn] of [[host, 'CN=Honest host'], [evil, 'CN=Foreign host']]) {
      build('keytool', ['-genkeypair', '-noprompt', '-storetype', 'PKCS12', '-alias', 'loopback', '-keyalg', 'RSA',
        '-keysize', '2048', '-validity', '2', '-dname', cn, '-storepass:env', 'DSA_FIXTURE_PASSWORD', '-keystore', file])
    }
    const hostPfx = readFileSync(host)
    const evilPfx = readFileSync(evil)
    const passphrase = env.DSA_FIXTURE_PASSWORD
    peer = spawn(join(bin, 'java.exe'), ['-cp', cp, 'dev.dsh.androidassistant.HostilePeer', host],
      { cwd: tmp, windowsHide: true, env, stdio: ['ignore', 'pipe', 'inherit'], timeout: 55000 })
    exit = once(peer, 'close')
    const lines = createInterface({ input: peer.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]()
    const next = async () => {
      const { done, value } = await lines.next()
      assert.ok(!done, 'JVM peer closed before the expected line')
      return value
    }
    const endpoint = async () => {
      const [port, pin] = (await next()).split(' ')
      return { port: Number(port), pin }
    }
    const frame = (fields) => JSON.stringify(fields) + '\n'

    const first = await endpoint()
    const learning = await link({ pfx: hostPfx, passphrase, ...first })
    assert.match(await next(), /^HOST:[a-f0-9]{64}$/)
    learning.destroy()

    const foreign = await endpoint()
    // Under TLS 1.3 the client can finish its side before the server's trust
    // manager refuses the certificate, so the refusal may surface as a closed
    // socket instead of a handshake error. Either way no frame may get through.
    let intruder = null
    try { intruder = await link({ pfx: evilPfx, passphrase, ...foreign }) } catch { intruder = null }
    if (intruder) {
      intruder.on('error', () => {})
      const closed = once(intruder, 'close')
      intruder.write(frame({ v: 1, type: 'hello', sid: randomUUID(), seq: 1, host: 'Foreign-DSH', known: true }))
      await closed.catch(() => {})
    }
    assert.equal(await next(), 'REJECT:tls')

    const unauthorized = await endpoint()
    const sid = randomUUID()
    const active = await link({ pfx: hostPfx, passphrase, ...unauthorized })
    active.write(frame({ v: 1, type: 'hello', sid, seq: 1, host: 'Foreign-DSH', known: true }))
    assert.equal(await next(), 'BOUND:')
    active.write(frame({ v: 1, type: 'check', sid, seq: 2, grant: '0'.repeat(64) }))
    assert.equal(await next(), 'REJECT:check')
    active.destroy()

    const swapped = await endpoint()
    const other = randomUUID()
    const hijack = await link({ pfx: hostPfx, passphrase, ...swapped })
    hijack.write(frame({ v: 1, type: 'hello', sid: other, seq: 1, host: 'Foreign-DSH', known: true }))
    assert.equal(await next(), 'BOUND:')
    hijack.write(frame({ v: 1, type: 'ping', sid, seq: 2 }))
    assert.equal(await next(), 'REJECT:sid')
    hijack.destroy()

    const oversized = await endpoint()
    const wide = await link({ pfx: hostPfx, passphrase, ...oversized })
    wide.write(frame({ v: 1, type: 'hello', sid: other, seq: 1, host: 'Foreign-DSH', known: true }))
    assert.equal(await next(), 'BOUND:')
    wide.write(JSON.stringify({ v: 1, type: 'ping', sid: other, seq: 2, pad: 'x'.repeat(5000) }) + '\n')
    assert.equal(await next(), 'REJECT:limit')
    wide.destroy()
    assert.equal((await exit)[0], 0)
  })
