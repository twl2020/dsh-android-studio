import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createHash } from 'node:crypto'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, parse } from 'node:path'
import { Adb, videoSize } from '../lib/adb.js'

const fakePath = join(parse(process.execPath).root, 'Fake SDK', 'platform-tools', process.platform === 'win32' ? 'adb.exe' : 'adb')
const name = 'dev.dsh.androidassistant'
const apk = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0xff, 10, 13])
const sha = createHash('sha256').update(apk).digest('hex')
const base = `/data/app/~~-ABC123_==/${name}-kZGb08aA_w==/base.apk`
const header = 'List of devices attached\r\n'
const list = `${header}TEST123   device usb:1-3 product:blue model:Pixel_8 device:blue transport_id:15\r\n\r\n`
const phone = { serial: 'TEST123', state: 'device', model: 'Pixel_8', id: '15', kind: 'usb' }
const prefix = '-t 15 '
const getUser = `${prefix}shell am get-current-user`
const path = `${prefix}shell pm path --user 0 ${name}`
const sum = `${prefix}shell sha256sum ${base}`
const identity = `${prefix}shell content call --user 0 --uri content://${name}.identity --method identity`
const create = `${prefix}shell cmd package install-create -R --user 0 --pkg ${name} -S ${apk.length}`
const write = `${prefix}exec-in cmd package install-write -S ${apk.length} 777 base -`
const commit = `${prefix}shell cmd package install-commit 777`
const abandon = `${prefix}shell cmd package install-abandon 777`
const open = `${prefix}forward tcp:0 tcp:54987`
const forwards = `${prefix}forward --list`
const remove = `${prefix}forward --remove tcp:49152`
const defaults = {
  'devices -l': list, [getUser]: '0\n', [path]: `package:${base}\n`, [sum]: `${sha}  ${base}\n`,
  [identity]: `Result: Bundle[{fingerprint=${sha}, port=54987}]\n`,
  [create]: 'Success: created install session [777]\n', [write]: '',
  [commit]: 'Success\n', [abandon]: 'Success\n',
  [open]: '49152\r\n', [forwards]: 'TEST123 tcp:49152 tcp:54987\nOTHER tcp:49153 tcp:54987\n', [remove]: ''
}

// Fake at the spawn boundary: exercise the same executable resolution, stdin,
// stream limits and cancellation paths as production without running adb.
function fixture(overrides = {}, file = fakePath) {
  const calls = [], killed = []
  const replies = { ...defaults, ...overrides }
  function spawn(executable, args, options) {
    const command = args.join(' ')
    const child = new EventEmitter()
    const stdout = child.stdout = new EventEmitter()
    stdout.pause = stdout.resume = () => {}
    const stderr = child.stderr = new EventEmitter()
    const stdin = child.stdin = new EventEmitter()
    let ended = false
    child.kill = signal => {
      killed.push({ command, signal })
      ended = true
      queueMicrotask(() => child.emit('close', null))
    }
    stdin.end = input => {
      const entry = { executable, command, args, options, input: input == null ? null : Buffer.from(input) }
      calls.push(entry)
      queueMicrotask(() => {
        if (ended) return
        assert.ok(Object.hasOwn(replies, command), `unexpected ${command}`)
        const reply = typeof replies[command] === 'function' ? replies[command](entry) : replies[command]
        if (reply === null) return // remain pending until killed
        if (reply.error) child.emit('error', new Error(reply.error))
        stdout.emit('data', Buffer.from(typeof reply === 'string' ? reply : reply.out ?? ''))
        if (reply.err) stderr.emit('data', Buffer.from(reply.err))
        if (!ended) child.emit('close', reply.code ?? 0)
      })
    }
    if (args.includes('screenrecord')) stdin.end()
    return child
  }
  return { adb: new Adb({ path: file, spawn }), calls, killed, commands: () => calls.map(c => c.command) }
}

test('display geometry uses only display zero and rejects missing rotation', async () => {
  const cmd = `${prefix}shell dumpsys window displays`
  const main = 'Display: mDisplayId=0 (organized)\n init=1280x2772 cur=1280x2772 app=1280x2700\n'
  const other = 'Display: mDisplayId=2\n cur=640x480 mRotation=1'
  const { adb } = fixture({ [cmd]: other + '\n' + main + ' mRotation=0' })
  assert.deepEqual(await adb.display(phone), { width: 1280, height: 2772, rotation: '0' })
  await assert.rejects(fixture({ [cmd]: main + other }).adb.display(phone), /主屏幕/)
})

test('videoSize scales the long edge to the 720p tier and keeps both sides even', () => {
  assert.equal(videoSize(2880, 1800), '1280x800')
  assert.equal(videoSize(1080, 2400), '576x1280')
  // 已经在档位以内的屏幕不放大，只把奇数尺寸抹平。
  assert.equal(videoSize(720, 1280), '720x1280')
  assert.equal(videoSize(641, 1281), '640x1280')
})

test('video binds transport, delivers raw bytes, and kills the producer on revoke', async () => {
  // 投屏按 720p 档出场：长边压到 1280，宽高取偶，尺寸随每次开流时读到的几何。
  // 必须是 exec-out：Windows 的 `adb shell` 会把 0x0a 翻成 0x0d 0x0a，码流里的
  // 每个换行都被插进一个 0x0d，浏览器解不出来。这里连 0x0d0x0a 的原始字节一起断言。
  const command = `${prefix}exec-out screenrecord --output-format=h264 --bit-rate 30000000 --size 576x1280 --time-limit 170 -`
  const raw = Buffer.from([0,0,0,1,103,255,13,10])
  const displays = `${prefix}shell dumpsys window displays`
  const { adb, killed } = fixture({
    [displays]: 'Display: mDisplayId=0\n cur=1080x2400 mRotation=0\n',
    [command]: { out: raw },
  })
  let released = 0
  const ac = new AbortController()
  const reader = (await adb.video(phone, ac.signal, () => released++)).getReader()
  assert.deepEqual((await reader.read()).value, raw)
  assert.equal(released, 1)
  // 调用方已经查过几何就直接用，不再多跑一次 dumpsys（少几百毫秒黑屏）。
  const direct = fixture({ [command]: { out: raw } })
  const cached = (await direct.adb.video(phone, ac.signal, () => {}, () => {},
    { width: 1080, height: 2400 })).getReader()
  assert.deepEqual((await cached.read()).value, raw)
  // 降档：码率与长边一起降（流畅 4 Mbps / 640，标准 8 Mbps / 960，高清 30 Mbps / 1280）。
  const standard = `${prefix}exec-out screenrecord --output-format=h264 --bit-rate 8000000 --size 432x960 --time-limit 170 -`
  const lower = fixture({ [standard]: { out: raw } })
  const graded = (await lower.adb.video(phone, ac.signal, () => {}, () => {},
    { width: 1080, height: 2400 }, 'standard')).getReader()
  assert.deepEqual((await graded.read()).value, raw, '画质档位同时改码率与长边')
  const pending = fixture({ [displays]: 'Display: mDisplayId=0\n cur=1080x2400 mRotation=0\n', [command]: null })
  const live = await pending.adb.video(phone, ac.signal, () => released++)
  ac.abort()
  await assert.rejects(live.getReader().read(), /中断/)
  assert.equal(pending.killed[0].command, command)
  assert.equal(released, 2)
})

test('control accepts encoded text up to the UI limit and rejects shell punctuation', async () => {
  const text = 'a%s'.repeat(100)
  const cmd = `${prefix}shell input text ${text}`
  const { adb, commands } = fixture({ [cmd]: '' })
  await adb.input(phone, 'text', [text])
  await assert.rejects(adb.input(phone, 'text', ['a;b']), /输入参数/)
  assert.deepEqual(commands().filter(c => c.includes('shell input')), [cmd])
})

test('version returns no paths, does not inherit Host secrets or use shell or PATH resolution', async () => {
  const { adb, calls } = fixture({ version: 'Android Debug Bridge version 1.0.41\r\nVersion 36.0.0\r\nInstalled as private' })
  assert.equal(await adb.version(), '1.0.41')
  assert.equal(calls[0].executable, fakePath)
  assert.equal(calls[0].options.shell, false)
  assert.equal(calls[0].options.windowsHide, true)
  assert.equal(calls[0].options.env.ADB_SERVER_SOCKET, undefined)
  assert.equal(calls[0].options.env.ANDROID_SERIAL, undefined)
  assert.equal(calls[0].options.env.PATH, undefined)
  for (const file of ['adb', '../adb.exe', `${fakePath}.cmd`, `${fakePath}\0`]) {
    const invalid = fixture({}, file)
    await assert.rejects(invalid.adb.version(), /绝对路径/)
    assert.equal(invalid.calls.length, 0)
  }
})

test('device rows retain unavailable transports as display-only; USB, IPv4 and mDNS kinds', async () => {
  const { adb } = fixture({ 'devices -l': list + '10.0.0.1:39999 offline transport_id:2\n' +
    'adb-SERIAL-xx._adb-tls-connect._tcp unauthorized transport_id:4\n' +
    'NOTARGET device model:Pixel\nBADID device transport_id:15 transport_id:9\n' })
  const rows = await adb.list()
  assert.deepEqual(rows, [phone,
    { serial: '10.0.0.1:39999', state: 'offline', id: '2', model: '', kind: 'wifi' },
    { serial: 'adb-SERIAL-xx._adb-tls-connect._tcp', state: 'unauthorized', id: '4', model: '', kind: 'wifi' },
    { serial: 'NOTARGET', state: 'device', id: '', model: 'Pixel', kind: 'usb' },
    { serial: 'BADID', state: 'device', id: '', model: '', kind: 'usb' }])
  for (const row of rows.slice(1)) await assert.rejects(adb.inspect(row, sha), /在线设备/)
  await assert.rejects(fixture({ 'devices -l': 'unexpected' }).adb.list(), /设备列表/)
})

test('a phone that ADB exposes twice (mDNS name and IP:port) is listed once', async () => {
  const { adb } = fixture({ 'devices -l': 'List of devices attached\n' +
    'adb-SERIAL-xx._adb-tls-connect._tcp device product:liuqin model:23046RP50C transport_id:1\n' +
    '10.0.0.1:39999 device product:liuqin model:23046RP50C transport_id:2\n' })
  const rows = await adb.list()
  assert.deepEqual(rows, [{ serial: '10.0.0.1:39999', state: 'device', id: '2', model: '23046RP50C', kind: 'wifi' }])
})
test('pair writes code only to stdin; connect is separate; verify exact endpoint', async () => {
  const addr = '192.168.15.1:45127'
  const { adb, calls } = fixture({ [`pair ${addr}`]: `Enter pairing code: Successfully paired to ${addr} [guid=adb-hello]\n` })
  await adb.pair(addr, '001256')
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].args, ['pair', addr])
  assert.equal(calls[0].input.toString(), '001256\n')
  for (const endpoint of ['172.16.1.2:65535', '172.31.2.1:1', '10.0.0.1:37001']) {
    for (const status of ['connected to', 'already connected to']) {
      await fixture({ [`connect ${endpoint}`]: `${status} ${endpoint}` }).adb.connect(endpoint)
    }
  }
  for (const msg of ['failed 001256', 'Successfully paired to 10.0.0.9:3000', { code: 1, err: '001256' }, { error: '001256' }]) {
    await assert.rejects(fixture({ [`pair ${addr}`]: msg }).adb.pair(addr, '001256'), e => !e.stack.includes('001256'))
  }
  await assert.rejects(fixture({ [`connect ${addr}`]: 'failed to connect' }).adb.connect(addr), /连接失败/)
})

test('public, noncanonical and injected endpoints or non-six-digit codes are rejected before launch', async () => {
  const { adb, calls } = fixture()
  for (const addr of ['127.0.0.1:3333', '8.8.8.8:80', '172.32.0.1:55', '172.15.1.1:1', '192.167.1.1:1',
    '::1:33', 'host:8080', '10.2.3.4:0', '10.2.3.4:01', '10.2.3.4:65536', '10.01.2.3:1', '10.1.2.3',
    '10.0.0.1:1:', '10.0.0.1:1\n', '10.0.0.1:2;foo', '10.0.0.1:33 --help', null]) {
    await assert.rejects(adb.connect(addr), /IPv4/)
    await assert.rejects(adb.pair(addr, '456789'), /IPv4/)
  }
  for (const code of [123456, '01234', '１２３４５６', '123456\n', '1234567']) {
    await assert.rejects(adb.pair('10.0.0.1:44', code), /六位/)
  }
  assert.equal(calls.length, 0)
})

test('only current online, unambiguous transport and primary user can be targeted', async () => {
  for (const row of [null, { ...phone, id: '-s' }, { ...phone, id: '0' }, { ...phone, id: 15 },
    { ...phone, serial: 'test;bad' }, { ...phone, state: 'offline' }]) {
    await assert.rejects(fixture().adb.identity(row), /在线设备/)
  }
  for (const output of [header, list.replace('TEST123', 'OTHER'), list.replace(':15', ':16'),
    list.replace(' device ', ' offline '), list + 'OTHER device transport_id:15']) {
    const { adb, commands } = fixture({ 'devices -l': output })
    await assert.rejects(adb.inspect(phone, sha), /重新选择/)
    assert.deepEqual(commands(), ['devices -l'])
  }
  const { adb, commands } = fixture({ [getUser]: '10' })
  await assert.rejects(adb.identity(phone), /主用户/)
  assert.deepEqual(commands(), ['devices -l', getUser])
})

test('inspect verifies only one strictly located base APK, never hashes unknown paths or split APKs', async () => {
  const { adb, commands } = fixture()
  assert.equal(await adb.inspect(phone, sha), 'verified')
  assert.deepEqual(commands(), ['devices -l', getUser, path, sum])
  assert.equal(await fixture({ [path]: { code: 1 } }).adb.inspect(phone, sha), 'missing')
  await assert.rejects(fixture({ [path]: { code: 1, err: 'offline' } }).adb.inspect(phone, sha))
  for (const bad of ['', `package:${base};id`, `package:${base}\npackage:${base}`, 'package:/data/app/../base.apk',
    `package:${base.replace(name, 'other')}`, `package:${base.replace('base.apk', 'split.apk')}`]) {
    const f = fixture({ [path]: bad })
    assert.equal(await f.adb.inspect(phone, sha), 'mismatch')
    assert.equal(f.commands().at(-1), path)
  }
  for (const digest of [`${'0'.repeat(64)}  ${base}`, `${sha}  other.apk`, `${sha}  ${base}\nextra`]) {
    assert.equal(await fixture({ [sum]: digest }).adb.inspect(phone, sha), 'mismatch')
  }
})

test('identity accepts both Bundle orders, rejects invalid identity and port', async () => {
  const expected = { fingerprint: sha, port: 54987 }
  assert.deepEqual(await fixture().adb.identity(phone), expected)
  assert.deepEqual(await fixture({ [identity]: `Bundle[{port=54987, fingerprint=${sha}}]` }).adb.identity(phone), expected)
  for (const text of ['Result: null', 'Bundle[{}]', `Bundle[{port=65536, fingerprint=${sha}}]`,
    `Bundle[{port=1, fingerprint=${sha.toUpperCase()}}]`, `Bundle[{port=2, port=2, fingerprint=${sha}}]`]) {
    await assert.rejects(fixture({ [identity]: text }).adb.identity(phone), /助手/)
  }
})

test('install snapshots input before awaiting, streams only missing helper, then verifies installed bytes', async () => {
  let checks = 0
  const { adb, calls, commands } = fixture({ [path]: () => ++checks === 1 ? { code: 1 } : defaults[path] })
  const mutable = Buffer.from(apk)
  const pending = adb.install(phone, mutable, sha)
  mutable.fill(0)
  await pending
  assert.deepEqual(calls.find(x => x.command === write).input, apk)
  assert.deepEqual(commands(), ['devices -l', getUser, path, 'devices -l', getUser, create, write, commit, 'devices -l', getUser, path, sum])
})

test('install blocks replacement, invalid bytes, target changes, false success and post-install mismatch', async () => {
  const { adb, calls } = fixture()
  for (const bytes of [null, new Uint8Array(apk), Buffer.from('changed'), Buffer.alloc(0)]) await assert.rejects(adb.install(phone, bytes, sha))
  assert.equal(calls.length, 0)
  await assert.rejects(adb.install(phone, apk, sha), /不允许覆盖/)
  let reads = 0
  const changed = fixture({ [path]: { code: 1 }, 'devices -l': () => ++reads === 1 ? list : header })
  await assert.rejects(changed.adb.install(phone, apk, sha), /重新选择/)
  assert.ok(!changed.commands().includes(create))
  // Unparseable or failed create -> no session, never streams.
  for (const out of ['Success', 'Failure [private]', { code: 1, err: 'private' }]) {
    const f = fixture({ [path]: { code: 1 }, [create]: out })
    await assert.rejects(f.adb.install(phone, apk, sha), /未确认成功/)
    assert.ok(!f.commands().includes(write))
  }
  // Exit-code error at write, or false success/error at commit -> reclaim session.
  for (const [stage, out] of [[write, { code: 1, err: 'private' }],
    [commit, 'Failure [private]'], [commit, { code: 1, err: 'private' }]]) {
    const f = fixture({ [path]: { code: 1 }, [stage]: out })
    await assert.rejects(f.adb.install(phone, apk, sha), /未确认成功/)
    assert.ok(f.commands().includes(abandon))
  }
  // Commit succeeds but post-install verification still missing -> reject.
  await assert.rejects(fixture({ [path]: { code: 1 } }).adb.install(phone, apk, sha), /未确认成功/)
})

test('forward releases only the exact lease once, supports dispose and does not touch rebound ports', async () => {
  const { adb, commands } = fixture()
  const handle = await adb.forward(phone, 54987)
  assert.equal(handle.port, 49152)
  await Promise.all([handle.close(), handle.close(), adb.dispose()])
  assert.deepEqual(commands(), ['devices -l', getUser, open, 'devices -l', forwards, remove])
  await assert.rejects(adb.list(), /取消/)
  for (const owners of ['', 'OTHER tcp:49152 tcp:54987', 'TEST123 tcp:49152 tcp:11111', 'TEST123 tcp:9876 tcp:54987']) {
    const f = fixture({ [forwards]: owners })
    await f.adb.forward(phone, 54987)
    await f.adb.dispose()
    assert.ok(!f.commands().includes(remove))
  }
  for (const port of [0, 65536, '54987', -1, 10.1]) await assert.rejects(fixture().adb.forward(phone, port), /无效/)
  await assert.rejects(fixture({ [open]: '0\n' }).adb.forward(phone, 54987), /转发端口/)
})

test('abort during port allocation waits for acknowledgement and cleans up', async () => {
  const ctrl = new AbortController()
  const { adb, commands } = fixture({ [open]: () => { ctrl.abort(); return '49152' } })
  await assert.rejects(adb.forward(phone, 54987, ctrl.signal), /取消/)
  assert.equal(commands().at(-1), remove)
})

test('dispose during allocation waits for targeted cleanup and skips a disconnected transport', async () => {
  let disposal
  const { adb, commands } = fixture({ [open]: () => { disposal = adb.dispose(); return '49152' } })
  await assert.rejects(adb.forward(phone, 54987), /取消/)
  await disposal
  assert.equal(commands().at(-1), remove)
  let reads = 0
  const changed = fixture({ 'devices -l': () => ++reads === 1 ? list : list.replace(':15', ':20') })
  const handle = await changed.adb.forward(phone, 54987)
  await handle.close()
  assert.deepEqual(changed.commands(), ['devices -l', getUser, open, 'devices -l'])
})

test('pre-abort, abort, dispose, timeout and oversized streams do not leak errors or processes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { adb, calls, killed } = fixture({ version: null })
  await assert.rejects(adb.list(AbortSignal.abort()), /取消/)
  await assert.rejects(adb.list({}), /取消信号/)
  assert.equal(calls.length, 0)
  const controller = new AbortController()
  const first = adb.version(controller.signal)
  controller.abort()
  await assert.rejects(first, /取消/)
  const second = adb.version()
  t.mock.timers.tick(10000)
  await assert.rejects(second, /超时/)
  const third = adb.version()
  await Promise.all([assert.rejects(third, /取消/), adb.dispose(), adb.dispose()])
  assert.equal(killed.length, 3)
  const oversized = 'x'.repeat(256 * 1024 + 1)
  for (const version of [oversized, { err: oversized }]) await assert.rejects(fixture({ version }).adb.version(), /超出限制/)
})

test('V0.3: recording writes, reports and pulls one MP4, then erases it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-record-'))
  const local = join(dir, 'clip.mp4')
  await writeFile(local, Buffer.alloc(2048))
  const remote = '/sdcard/dsh-abcd1234.mp4'
  const { adb, commands } = fixture({
    [`${prefix}shell screenrecord --bit-rate 4000000 --time-limit 15 ${remote}`]: '',
    [`${prefix}shell stat -c %s ${remote}`]: '12345\n',
    [`${prefix}pull ${remote} ${local}`]: '',
    [`${prefix}shell rm -f ${remote}`]: '',
  })
  assert.deepEqual(await adb.record(phone, undefined, remote, 15), { bytes: 12345 }, 'size comes from the phone copy')
  assert.deepEqual(await adb.pull(phone, undefined, remote, local), { bytes: 2048 }, 'size comes from the landed file')
  await adb.erase(phone, remote)
  // The fake spawn sees stdin.end twice for screenrecord (auto + explicit), so
  // the assertion counts distinct commands rather than spawn events.
  const touched = new Set(commands().filter(command => command.endsWith(remote)))
  assert.equal(touched.size, 3, 'record, stat and erase touch the same file')
})

test('V0.3: a bad recording path, duration or an empty landing file is refused', async () => {
  const { adb } = fixture()
  await assert.rejects(adb.record(phone, undefined, '/sdcard/evil.mp4', 15), /路径无效/)
  await assert.rejects(adb.record(phone, undefined, '/sdcard/dsh-abcd1234.mp4', 0), /时长无效/)
  await assert.rejects(adb.record(phone, undefined, '/sdcard/dsh-abcd1234.mp4', 181), /时长无效/)
  await assert.rejects(adb.pull(phone, undefined, '/data/local/tmp/x.mp4', join(tmpdir(), 'x.mp4')), /路径无效/)
  const dir = await mkdtemp(join(tmpdir(), 'dsh-record-'))
  const empty = join(dir, 'empty.mp4')
  await writeFile(empty, '')
  const fail = fixture({
    [`${prefix}shell screenrecord --bit-rate 4000000 --time-limit 5 /sdcard/dsh-abcd1234.mp4`]: { out: '', code: 1, err: 'Error: Unable to open video encoder' },
    [`${prefix}pull /sdcard/dsh-abcd1234.mp4 ${empty}`]: '',
  })
  await assert.rejects(fail.adb.record(phone, undefined, '/sdcard/dsh-abcd1234.mp4', 5), /录制失败/)
  // An empty landing file would look like success; it is reported as a failure.
  await assert.rejects(fail.adb.pull(phone, undefined, '/sdcard/dsh-abcd1234.mp4', empty), /为空/)
})

test('V0.3 应用层：列包、启动、停止、卸载与安装都以命令回执判定', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-apps-'))
  const apkFile = join(dir, 'demo.apk')
  await writeFile(apkFile, Buffer.alloc(1024))
  const { adb, commands } = fixture({
    [`${prefix}shell pm list packages -3`]: 'package:com.example.one\r\npackage:com.example.two\r\npackage:com.example.one\r\n',
    [`${prefix}shell monkey -p com.example.one -c android.intent.category.LAUNCHER 1`]: 'Events injected: 1\n',
    [`${prefix}shell am force-stop com.example.one`]: '',
    [`${prefix}shell pm uninstall --user 0 com.example.two`]: 'Success\n',
    [`${prefix}install -r -t ${apkFile}`]: 'Performing Streamed Install\nSuccess\n',
  })
  assert.deepEqual(await adb.packages(phone, undefined), ['com.example.one', 'com.example.two'], 'duplicates collapse')
  await adb.launch(phone, 'com.example.one', undefined)
  await adb.forceStop(phone, 'com.example.one', undefined)
  await adb.uninstall(phone, 'com.example.two', undefined)
  await adb.installApk(phone, apkFile, undefined)
  assert.ok(commands().includes(`${prefix}shell monkey -p com.example.one -c android.intent.category.LAUNCHER 1`))
  await assert.rejects(adb.launch(phone, 'rm -rf /', undefined), /包名无效/)
  await assert.rejects(adb.uninstall(phone, 'com.example.one; reboot', undefined), /包名无效/)
})

test('V0.3 应用层：卸载与安装失败会带回手机上的原因', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-apps-'))
  const apkFile = join(dir, 'demo.apk')
  await writeFile(apkFile, Buffer.alloc(1024))
  const deny = fixture({
    [`${prefix}shell pm uninstall --user 0 com.example.two`]: 'Failure [DELETE_FAILED_DEVICE_POLICY_MANAGER]\n',
    [`${prefix}install -r -t ${apkFile}`]: 'Performing Streamed Install\nFailure [INSTALL_FAILED_VERSION_DOWNGRADE]\n',
  })
  await assert.rejects(deny.adb.uninstall(phone, 'com.example.two', undefined), /DELETE_FAILED_DEVICE_POLICY_MANAGER/)
  await assert.rejects(deny.adb.installApk(phone, apkFile, undefined), /INSTALL_FAILED_VERSION_DOWNGRADE/)
})

test('V0.3 受限文件：只读三个公共目录，先看大小再拉取', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-files-'))
  const local = join(dir, 'report.pdf')
  const remote = '/sdcard/Download/report.pdf'
  const { adb } = fixture({
    [`${prefix}shell stat -c %s ${remote}`]: '2048\n',
    [`${prefix}pull ${remote} ${local}`]: '',
  })
  // The fake pull does not copy bytes; the landing check is the real fs.
  await writeFile(local, Buffer.alloc(2048))
  assert.deepEqual(await adb.pullFile(phone, undefined, remote, local, 20 * 1024 * 1024), { bytes: 2048 })
  for (const bad of ['/data/data/com.example/db', '/sdcard/Android/data/x', '/sdcard/Download/../secret']) {
    await assert.rejects(adb.pullFile(phone, undefined, bad, local, 1024), /只允许/)
  }
  const big = fixture({ [`${prefix}shell stat -c %s ${remote}`]: '99999999\n' })
  await assert.rejects(big.adb.pullFile(phone, undefined, remote, local, 20 * 1024 * 1024), /超过 20 MB/)
  await assert.rejects(fixture({ [`${prefix}shell stat -c %s ${remote}`]: { out: '', code: 1, err: 'No such file' } })
    .adb.pullFile(phone, undefined, remote, local, 1024), /不存在或无法读取/)
})

test('V0.3 受限文件：上传只写 Download，且本地必须存在', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-files-'))
  const local = join(dir, 'note.txt')
  await writeFile(local, 'hello')
  const remote = '/sdcard/Download/note.txt'
  const { adb, commands } = fixture({ [`${prefix}push ${local} ${remote}`]: '1 file pushed\n' })
  assert.deepEqual(await adb.pushFile(phone, undefined, local, remote), { bytes: 5 })
  assert.ok(commands().includes(`${prefix}push ${local} ${remote}`))
  await assert.rejects(adb.pushFile(phone, undefined, local, '/sdcard/other/note.txt'), /只允许/)
  await assert.rejects(adb.pushFile(phone, undefined, join(dir, 'missing.txt'), remote), /不存在或为空/)
})

test('V0.5 日志：一次性导出、按过滤词裁剪、超量按行数截断', async () => {
  const lines = [
    '12-28 10:00:00.000  1234  1234 I ActivityManager: start',
    '12-28 10:00:01.000  1234  1235 E AndroidRuntime: FATAL EXCEPTION: main',
    '12-28 10:00:02.000  1234  1235 I Choreographer: frame',
  ].join('\n')
  const { adb, commands } = fixture({ [`${prefix}shell logcat -d -v threadtime -t 100`]: lines })
  const all = await adb.logcat(phone, undefined, 100, '')
  assert.equal(all.lines, 3)
  assert.match(all.text, /FATAL EXCEPTION/)
  const fatal = await adb.logcat(phone, undefined, 100, 'AndroidRuntime')
  assert.equal(fatal.lines, 1)
  assert.ok(!fatal.text.includes('Choreographer'))
  // 级别过滤在本地做：只留 W 及以上，INFO 行不出现。
  const warn = await adb.logcat(phone, undefined, 100, '', 'W')
  assert.equal(warn.lines, 1)
  assert.match(warn.text, /FATAL EXCEPTION/)
  assert.ok(commands().includes(`${prefix}shell logcat -d -v threadtime -t 100`))
})

test('V1.0 日志翻页：offset 多取一段再丢掉尾部，给出的正好是上一页', async () => {
  // logcat -t N 只会给最后 N 行；翻页就要 N+offset 行，再把尾部 offset 行丢掉。
  const all = Array.from({ length: 8 }, (_, i) => `12-29 03:00:0${i}.000  100  200 I Tag: line ${i}`)
  const { adb, commands } = fixture({
    [`${prefix}shell logcat -d -v threadtime -t 5`]: all.slice(3).join('\n'),
  })
  const page = await adb.logcat(phone, undefined, 2, '', '', 3)
  assert.equal(page.lines, 2)
  assert.match(page.text, /line 3/)
  assert.match(page.text, /line 4/)
  assert.ok(!page.text.includes('line 5'))
  assert.equal(page.offset, 3)
  assert.equal(page.more, true)
  assert.ok(commands().includes(`${prefix}shell logcat -d -v threadtime -t 5`))
  // 第一页同样是「取满说明还有更早的行」。
  const head = await adb.logcat(phone, undefined, 5, '', '', 0)
  assert.equal(head.offset, 0)
  assert.equal(head.more, true)
})

test('V0.5 性能：内存、CPU、帧率与帧耗时分布从 dumpsys 解析，缺失数据不编造', async () => {
  const mem = [
    'Applications Memory Usage (in Kilobytes):',
    'Total PSS by process:',
    '    120,000K: com.example.one (pid 4321)',
    '           TOTAL    120,345      TOTAL:',
  ].join('\n')
  const gfx = [
    'Total frames rendered: 600',
    'Janky frames: 24 (4.00%)',
    '95th percentile: 21ms',
  ].join('\n')
  // framestats 的每一行：第 2 列是 VSYNC 计划时间，最后一列是完成时间（ns）。
  const row = (index, ms) => [index, '1000000', '0', '3', '1000000', '1000000', '1000000', '1000000',
    '1000000', '1000000', '1000000', '1000000', '1000000', String(1000000 + ms * 1e6)].join(',')
  const stats = ['---PROFILEDATA---', 'Flags,IntendedVsync,Vsync,OldestInputEvent,NewestInputEvent,'
    + 'HandleInputStart,AnimationStart,PerformTraversalsStart,DrawStart,SyncQueued,SyncStart,IssueDrawCommandsStart,'
    + 'SwapBuffers,FrameCompleted', ...[6, 8, 10, 12, 16].map((ms, index) => row(index + 1, ms)),
  '---PROFILEDATA---'].join('\n')
  const cpu = ['Load: 1.2 / 1.0 / 0.8',
    ' 12.5% 4321/com.example.one: 4.1% user + 8.4% kernel',
    ' 3.0% 4322/com.example.other: 1% user + 2% kernel'].join('\n')
  const batt = ['Current Battery Service state:',
    '  level: 87',
    '  scale: 100',
    '  temperature: 324'].join('\n')
  const dev = ['Inter-|   Receive                                                |  Transmit',
    ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed',
    '    lo: 5000 50 0 0 0 0 0 0 5000 50 0 0 0 0 0 0',
    ' wlan0: 1048576 900 0 0 0 0 0 0 524288 700 0 0 0 0 0 0'].join('\n')
  const { adb } = fixture({
    [`${prefix}shell dumpsys meminfo com.example.one`]: mem,
    [`${prefix}shell dumpsys gfxinfo com.example.one`]: gfx,
    [`${prefix}shell dumpsys gfxinfo com.example.one framestats`]: stats,
    [`${prefix}shell dumpsys cpuinfo`]: cpu,
    [`${prefix}shell dumpsys battery`]: batt,
    [`${prefix}shell cat /proc/net/dev`]: dev,
  })
  assert.deepEqual(await adb.perf(phone, undefined, 'com.example.one'), {
    pkg: 'com.example.one',
    pssKb: 120345,
    cpuPct: 12.5,
    frames: { rendered: 600, janky: 24, p95: 21 },
    frameMs: { samples: 5, p50: 10, p90: 16, p99: 16 },
    battery: { level: 87, temperatureC: 32.4 },
    net: { rxBytes: 1048576, txBytes: 524288 },
  }, '整机电量/温度与流量累加，回环接口不计入')

  const empty = fixture({
    [`${prefix}shell dumpsys meminfo com.example.one`]: { out: '', code: 1, err: 'No process found' },
    [`${prefix}shell dumpsys gfxinfo com.example.one`]: { out: '', code: 1, err: 'No process found' },
    [`${prefix}shell dumpsys gfxinfo com.example.one framestats`]: { out: '', code: 1, err: 'No process found' },
    [`${prefix}shell dumpsys cpuinfo`]: { out: '', code: 1, err: 'No process found' },
    [`${prefix}shell dumpsys battery`]: { out: '', code: 1, err: 'No battery service' },
    [`${prefix}shell cat /proc/net/dev`]: { out: '', code: 1, err: 'Permission denied' },
  })
  assert.deepEqual(await empty.adb.perf(phone, undefined, 'com.example.one'),
    { pkg: 'com.example.one', pssKb: null, cpuPct: null, frames: null, frameMs: null, battery: null, net: null },
    'missing data stays null, never guessed')
})

test('V0.5 设备信息：版本、电量与剩余存储缺失时给 null', async () => {
  const props = ['[ro.build.version.release]: [14]', '[ro.build.version.sdk]: [34]'].join('\n')
  const disk = ['Filesystem     1K-blocks     Used Available Use% Mounted on',
    '/dev/block/dm-6 104857600 62914560 41943040  60% /data'].join('\n')
  const { adb } = fixture({
    [`${prefix}shell getprop`]: props,
    [`${prefix}shell dumpsys battery`]: 'Current Battery Service state:\n  level: 64\n  scale: 100',
    [`${prefix}shell df -k /data`]: disk,
  })
  assert.deepEqual(await adb.health(phone, undefined),
    { release: '14', sdk: 34, battery: 64, totalMb: 102400, freeMb: 40960 })

  const empty = fixture({
    [`${prefix}shell getprop`]: '',
    [`${prefix}shell dumpsys battery`]: { out: '', code: 1, err: 'denied' },
    [`${prefix}shell df -k /data`]: { out: '', code: 1, err: 'denied' },
  })
  assert.deepEqual(await empty.adb.health(phone, undefined),
    { release: null, sdk: null, battery: null, totalMb: null, freeMb: null })
})

test('V0.5 启动耗时：解析 TotalTime/WaitTime，没有耗时就如实报错', async () => {
  const ok = ['Starting: Intent { act=android.intent.action.MAIN }',
    'Status: ok', 'LaunchState: COLD', 'TotalTime: 812', 'WaitTime: 900'].join('\n')
  const { adb } = fixture({
    [`${prefix}shell am start -W -a android.intent.action.MAIN -c android.intent.category.LAUNCHER -p com.example.one`]: ok,
  })
  assert.deepEqual(await adb.startup(phone, undefined, 'com.example.one'), { totalMs: 812, waitMs: 900 })

  const quiet = fixture({
    [`${prefix}shell am start -W -a android.intent.action.MAIN -c android.intent.category.LAUNCHER -p com.example.one`]:
      'Error: Activity not started, unable to resolve Intent',
  })
  await assert.rejects(quiet.adb.startup(phone, undefined, 'com.example.one'), /没有返回耗时/)
  await assert.rejects(adb.startup(phone, undefined, '-x'), /包名无效/)
})

test('V0.5 内存采样：单次 TOTAL PSS，读不到给 null', async () => {
  const mem = ['Total PSS by process:', '    98,765K: com.example.one (pid 4321)',
    '           TOTAL    98,765      TOTAL:'].join('\n')
  const { adb } = fixture({ [`${prefix}shell dumpsys meminfo com.example.one`]: mem })
  assert.equal(await adb.memory(phone, undefined, 'com.example.one'), 98765)
  const empty = fixture({ [`${prefix}shell dumpsys meminfo com.example.one`]: { out: '', code: 1, err: 'No process' } })
  assert.equal(await empty.adb.memory(phone, undefined, 'com.example.one'), null)
})

test('V0.6 版本号：一次 dumpsys package 按包块解析 versionName', async () => {
  const dump = [
    'Packages:',
    '  Package [com.example.one] (4b32f1):',
    '    userId=10123',
    '    versionCode=42 minSdk=29 targetSdk=34',
    '    versionName=1.2.3',
    '  Package [com.example.two] (9a1c07):',
    '    versionName=2.0.0-beta.1',
    '    pkgFlags=[ HAS_CODE ]',
    '  Package [android] (1a2b3c):',
    '    versionName=14',
  ].join('\r\n')
  const { adb, commands } = fixture({ [`${prefix}shell dumpsys package`]: dump })
  assert.deepEqual(await adb.versions(phone, undefined),
    { 'com.example.one': '1.2.3', 'com.example.two': '2.0.0-beta.1' },
    'system package android is not a third-party app and is not reported')
  assert.equal(commands().filter(cmd => cmd === `${prefix}shell dumpsys package`).length, 1,
    'one round trip for the whole list')
})

test('V0.6 界面结构：第一次 dump 失败会重试一次，取消信号不被重试吞掉', async () => {
  const xml = '<hierarchy><node text="确定" bounds="[10,20][110,60]" class="android.widget.Button" clickable="true" /></hierarchy>'
  let attempts = 0
  const { adb } = fixture({
    [`${prefix}shell uiautomator dump /sdcard/dsh-ui.xml`]: () => (attempts++ === 0
      ? { out: 'ERROR: could not get idle state.\n', code: 1 }
      : 'UI hierchary dumped to: /sdcard/dsh-ui.xml'),
    [`${prefix}shell cat /sdcard/dsh-ui.xml`]: xml,
    [`${prefix}shell rm -f /sdcard/dsh-ui.xml`]: '',
  })
  const nodes = await adb.uiTree(phone, undefined)
  assert.equal(attempts, 2, 'the dump is retried exactly once')
  assert.equal(nodes[0].text, '确定')

  const stop = new AbortController()
  stop.abort()
  const cancelled = fixture({
    [`${prefix}shell uiautomator dump /sdcard/dsh-ui.xml`]: { out: '', code: 1 },
  })
  await assert.rejects(cancelled.adb.uiTree(phone, stop.signal), /取消/)
  assert.equal(cancelled.calls.length, 0, '已取消的信号连第一次 dump 都不会发出，更不会重试')
})
