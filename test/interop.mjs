import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, delimiter, dirname, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { hostContext } from '../lib/identity.js'
import { dial, Session } from '../lib/session.js'

const root = fileURLToPath(new URL('../', import.meta.url))
const android = join(root, 'android')
const offline = join(android, '.gradle/offline')
const bin = join(process.env.JAVA_HOME || join(root, '../.tools/jdk17'), 'bin')

test('Windows host ↔ release Kotlin: mutual TLS 1.3, pin, compare, consent, check, stop, deny and unpair',
  { timeout: 65000 }, async t => {
    const tmp = await mkdtemp(join(tmpdir(), 'dsa-interop-'))
    const p12 = join(tmp, 'peer.p12')
    const cp = [tmp, join(android, 'app/build/tmp/kotlin-classes/release'),
      process.env.DSA_KOTLIN_JAR || join(offline, 'org/jetbrains/kotlin/kotlin-stdlib/2.0.0/kotlin-stdlib-2.0.0.jar'),
      process.env.DSA_GSON_JAR || join(offline, 'com/google/code/gson/gson/2.10.1/gson-2.10.1.jar')].join(delimiter)
    const env = { ...process.env, DSA_FIXTURE_PASSWORD: randomBytes(24).toString('hex') }
    let peer, exit, session
    t.after(async () => {
      session?.finish('cleanup')
      if (peer) { peer.kill(); await exit }
      assert.equal(dirname(tmp), resolve(tmpdir()))
      await rm(tmp, { recursive: true, force: true, maxRetries: 3 })
    })
    const build = (name, args) => execFileSync(join(bin, name + '.exe'), args,
      { cwd: tmp, timeout: 18000, windowsHide: true, env, stdio: ['ignore', 'ignore', 'inherit'] })
    build('javac', ['-encoding', 'UTF-8', '-classpath', cp, '-d', tmp, join(root, 'test/ProtocolPeer.java')])
    build('keytool', ['-genkeypair', '-noprompt', '-storetype', 'PKCS12', '-alias', 'loopback',
      '-keyalg', 'EC', '-groupname', 'secp256r1', '-validity', '2', '-dname', 'CN=Local test peer',
      '-storepass:env', 'DSA_FIXTURE_PASSWORD', '-keystore', p12])
    let record
    const db = { async modifyRecord(key, fn) { return record = (await fn(record)) ?? record } }
    const secureContext = await hostContext(db)
    const reopened = await hostContext(db)
    peer = spawn(join(bin, 'java.exe'), ['-cp', cp, 'dev.dsh.androidassistant.ProtocolPeer', p12],
      { cwd: tmp, windowsHide: true, env, stdio: ['pipe', 'pipe', 'inherit'], timeout: 30000 })
    exit = once(peer, 'close')
    const lines = createInterface({ input: peer.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]()
    const next = async () => {
      const { done, value } = await lines.next()
      assert.ok(!done, 'JVM peer closed before the expected event')
      return value
    }
    async function endpoint() {
      const [port, pin] = (await next()).split(' ')
      return { port: Number(port), pin }
    }
    const wrong = await endpoint()
    await assert.rejects(dial({ ...wrong, secureContext, pin: '0'.repeat(64) }), /安全连接/)
    const id = randomUUID()
    let known, firstHost
    const start = async () => {
      const { port, pin } = await endpoint()
      assert.equal(pin, wrong.pin)
      const link = await dial({ secureContext: known ? reopened : secureContext, port, pin })
      firstHost ??= link.hostPin
      assert.equal(link.hostPin, firstHost)
      session = new Session({ ...link, host: 'Local-DSH', pin, known, onEnd() {},
        remember: async model => (known = { id, model }) })
      session.start()
    }
    const wait = async condition => {
      while (!condition()) {
        assert.notEqual(session.phase, 'ended', 'session terminated while waiting for a frame')
        if (session.phase !== 'saving') await once(session.socket, 'data', { signal: AbortSignal.timeout(4500) })
        await session.saving
      }
    }
    const bound = async () => {
      assert.equal(await next(), 'BOUND:')
      await wait(() => session.phase === 'bound')
      assert.equal(session.snapshot().model, '测试机 A')
      assert.equal(session.snapshot().deviceId, id)
      assert.throws(() => session.check())
    }
    await start()
    const pair = await next()
    await wait(() => session.phase === 'pairing')
    assert.equal(pair, 'PAIR:' + session.snapshot().code)
    peer.stdin.write('PAIR\n')
    await bound()
    session.request('dev.dsh.lanchat')
    assert.equal(await next(), 'REQUEST:')
    assert.throws(() => session.check())
    peer.stdin.write('ALLOW\n')
    assert.equal(await next(), 'ACTIVE:')
    await wait(() => session.phase === 'active')
    session.check()
    await wait(() => session.result)
    assert.equal(session.snapshot().result.android, '15')
    session.pause()
    assert.equal(await next(), 'PAUSED:')
    assert.throws(() => session.check())
    assert.equal(await session.stop(), 'stopped')
    assert.equal(await next(), 'CLOSING:')
    await start()
    await bound()
    session.request('dev.dsh.lanchat')
    assert.equal(await next(), 'REQUEST:')
    peer.stdin.write('DENY\n')
    assert.equal(await session.done, 'denied')
    assert.equal(await next(), 'CLOSING:')
    for (const scope of ['preview', 'control']) {
      await start()
      await bound()
      session.request('dev.dsh.androidassistant', scope)
      assert.equal(await next(), 'REQUEST:')
      peer.stdin.write('ALLOW\n')
      assert.equal(await next(), 'ACTIVE:')
      await wait(() => session.phase === 'active')
      assert.equal(session.snapshot().scope, scope)
      assert.throws(() => session.check(), /未授权/)
      const lease = session.lease.signal
      assert.equal(await session.stop(), 'stopped')
      assert.ok(lease.aborted)
      assert.equal(await next(), 'CLOSING:')
    }
    await start()
    await bound()
    session.forget()
    assert.equal(await session.done, 'forgotten')
    assert.equal(await next(), 'CLOSING:')
    assert.equal((await exit)[0], 0)
  })
