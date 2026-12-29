import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Studio } from '../lib/studio.js'
import { Session } from '../lib/session.js'
import { encodePng } from '../lib/png.js'
import { EventEmitter } from 'node:events'

// Regression tests for the session-feedback closure (DEVELOPMENT.md T01/T03):
// the end reason must survive a device refresh, and a failed tunnel release
// must be visible. These drive the real Studio controller with fake transports;
// no ADB, TLS or phone is touched.

const SERIAL = 'R58M123ABCD'
const PIN = 'a'.repeat(64)

function fakeStore() {
  return {
    readRecord: async () => undefined,
    modifyRecord: async (name, fn) => fn(undefined),
  }
}

function fakeAdb() {
  return {
    version: async () => '1.0.41',
    list: async () => [{ serial: SERIAL, model: 'Pixel_8', kind: 'usb', state: 'device', id: '42', helper: 'verified' }],
    dispose: async () => {},
  }
}

function makeStudio() {
  const studio = new Studio({
    store: fakeStore(),
    adb: fakeAdb(),
    getRelease: async () => ({ meta: { packageName: 'dev.dsh.androidassistant', version: '0.1.0', sha256: 'b'.repeat(64), signer: 'c'.repeat(64) }, read: async () => Buffer.alloc(0) }),
    windows: true,
    now: () => 0,
  })
  studio.version = '1.0.41'
  studio.apk = { meta: { packageName: 'dev.dsh.androidassistant', version: '0.1.0' } }
  return studio
}

// A minimal ended-session entry. `end()` only needs the tunnel, the session's
// `saving` promise and the stable serial captured at start time.
function fakeEntry(key, { closeFails = false } = {}) {
  return {
    key, serial: SERIAL, view: 'view', pin: PIN, seen: 0, nonce: 'n',
    device: { serial: SERIAL, id: '42', state: 'device' },
    tunnel: { close: async () => { if (closeFails) throw new Error('forward stuck') } },
    session: { saving: Promise.resolve(), snapshot: () => null, live: () => false },
  }
}

test('P1: end reason keeps the stable serial and survives a re-keying refresh', async () => {
  const studio = makeStudio()
  await studio.scan()
  const first = studio.snapshot('view')
  assert.equal(first.devices[0].serial, SERIAL, 'device summary exposes the stable serial')
  const firstKey = first.devices[0].key

  const entry = fakeEntry(firstKey)
  studio.active = entry
  studio.end(entry, 'denied')
  await studio.cleaning

  const ended = studio.snapshot('view')
  assert.equal(ended.active, undefined)
  assert.equal(ended.last.reason, 'denied')
  assert.equal(ended.last.serial, SERIAL, 'last outcome is bound to the serial, not the transient key')

  // A refresh re-issues every device key and clears the UI selection. The
  // outcome must still be matchable to the same physical phone by serial.
  await studio.scan()
  const refreshed = studio.snapshot('view')
  assert.notEqual(refreshed.devices[0].key, firstKey, 'refresh really re-keys the device')
  assert.equal(refreshed.devices[0].serial, SERIAL)
  assert.equal(refreshed.last.serial, refreshed.devices[0].serial, 'UI can still match the end reason after refresh')
  assert.equal(refreshed.last.reason, 'denied')
})

test('P2: a failed tunnel release is surfaced, then cleared by a fresh scan', async () => {
  const studio = makeStudio()
  await studio.scan()
  const key = studio.snapshot('view').devices[0].key

  const entry = fakeEntry(key, { closeFails: true })
  studio.active = entry
  studio.end(entry, 'stopped')
  await studio.cleaning

  assert.equal(studio.snapshot('view').warning, 'tunnel', 'release failure is visible in the snapshot')
  assert.equal(studio.snapshot('view').last.reason, 'stopped')

  await studio.scan()
  assert.equal(studio.snapshot('view').warning, undefined, 'a fresh discovery clears the stale release warning')
})

test('P2: a clean release raises no warning', async () => {
  const studio = makeStudio()
  await studio.scan()
  const key = studio.snapshot('view').devices[0].key
  const entry = fakeEntry(key)
  studio.active = entry
  studio.end(entry, 'stopped')
  await studio.cleaning
  assert.equal(studio.snapshot('view').warning, undefined)
})

test('T03: 面板离开只记时刻，不暂停也不结束会话；手动停止仍记 stopped', async () => {
  const studio = makeStudio()
  await studio.scan()
  const key = studio.snapshot('view').devices[0].key
  const entry = fakeEntry(key)
  entry.session = {
    ...entry.session, phase: 'active', live: () => true,
    pause() { this.paused = true },
    stop(via) { this.stopVia = via },
  }
  studio.active = entry
  studio.abandon(entry)
  assert.equal(entry.session.paused, undefined, '切走面板不该暂停授权')
  assert.equal(entry.session.stopVia, undefined, '更不该结束会话')
  assert.equal(typeof entry.absent, 'number', '只记下缺席时刻供账本排查')
  assert.equal(studio.active, entry, '会话仍然挂在设备上，回来能接着用')

  // 用户显式停止仍然是他的意志，账本照旧记 stopped。
  await studio.scan()
  const manual = fakeEntry(studio.snapshot('view').devices[0].key)
  studio.active = manual
  studio.end(manual, 'stopped')
  await studio.cleaning
  assert.equal(studio.snapshot('view').last.reason, 'stopped')
})

test('T03: 未到 active 阶段的会话也不会因为面板离开被结束', async () => {
  const studio = makeStudio()
  await studio.scan()
  const entry = fakeEntry(studio.snapshot('view').devices[0].key)
  entry.session.phase = 'bound'
  entry.session.stop = function stop(via) { this.stopVia = via }
  studio.active = entry
  studio.abandon(entry)
  assert.equal(entry.session.stopVia, undefined, '离开面板不等于放弃这次会话')
	assert.equal(studio.active, entry)
})

test('T03: 面板重新挂载后能把还活着的会话接回来', async () => {
  const OLD = '11111111-2222-3333-4444-555555555555'
  const NEW = '66666666-7777-8888-9999-aaaaaaaaaaaa'
  const studio = makeStudio()
  await studio.scan()
  const entry = fakeEntry(studio.snapshot('view').devices[0].key)
  entry.view = OLD
  entry.session = { ...entry.session, phase: 'active', live: () => true, sid: 'sid-active',
    snapshot: () => ({ phase: 'active', sid: 'sid-active', scope: 'control' }) }
  studio.active = entry
  studio.abandon(entry) // 旧面板卸载时留下的缺席标记
  assert.equal(studio.snapshot(NEW).active.owner, false)

  await studio.execute({ op: 'status', view: NEW })
  assert.equal(studio.active, entry, '会话本身没变，只是换了主人')
  assert.equal(entry.view, NEW)
  assert.equal(entry.absent, null, '回来就把缺席标记清掉')
  assert.equal(studio.snapshot(NEW).active.owner, true, '新面板拿回控制权')
})

test('T03: 老面板还在发心跳时，另一个视图抢不走会话', async () => {
  const OLD = '11111111-2222-3333-4444-555555555555'
  const NEW = '66666666-7777-8888-9999-aaaaaaaaaaaa'
  const studio = makeStudio()
  await studio.scan()
  const entry = fakeEntry(studio.snapshot('view').devices[0].key)
  entry.view = OLD
  entry.seen = studio.now()
  entry.session = { ...entry.session, phase: 'active', live: () => true, sid: 'sid-active',
    snapshot: () => ({ phase: 'active', sid: 'sid-active', scope: 'control' }) }
  studio.active = entry

  await studio.execute({ op: 'status', view: NEW })
  assert.equal(entry.view, OLD, '两个面板同时活着时维持原主人')
  assert.equal(studio.snapshot(NEW).active.owner, false)
})

// V0.2a preview: the frame must exist and be fresh before any input is sent.
const VIEW = '11111111-1111-4111-8111-111111111111'

function previewStudio({ png = 2400 /* height of a 1080×2400 frame */, scope = 'control' } = {}) {
  const studio = makeStudio()
  studio.rows = []
  const calls = []
  const recorded = [], pulled = [], erased = []
  studio.adb = {
    ...fakeAdb(),
    frame: async () => {
      const head = Buffer.alloc(33)
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(head, 0)
      head.writeUInt32BE(13, 8); head.write('IHDR', 12, 'ascii')
      head.writeUInt32BE(1080, 16); head.writeUInt32BE(png, 20)
      return head
    },
    rotation: async () => 1,
    display: async () => ({ width: 1080, height: 2400 }),
    focus: async () => 'com.miui.home/.launcher',
    // 和真 adb 一样的动作白名单：动作名写错必须在这里就暴露，而不是等上真机
    // （用例的 key/long 曾经直接把 adb 不认识的动词传下去，真机上才报「输入参数无效」）。
    input: async (device, action, argv) => {
      if (!['text', 'tap', 'swipe', 'keyevent'].includes(action)) throw new Error('输入参数无效，请重新操作')
      calls.push({ device, action, argv })
    },
    inspect: async () => 'verified',
    // V0.3 recording never streams to the browser: it writes on the phone,
    // pulls the MP4 and deletes the phone copy.
    record: async (device, signal, file, seconds) => { recorded.push({ file, seconds }); return { bytes: 4096 } },
    pull: async (device, signal, remote, local) => { pulled.push({ remote, local }); return { bytes: 4096 } },
    erase: async (device, file) => { erased.push(file) },
    packages: async () => ['com.example.one', 'com.example.two'],
    versions: async device => {
      calls.push({ device, action: 'versions', argv: [] })
      return { 'com.example.one': '1.2.3', 'com.example.two': '2.0.0-beta.1' }
    },
    uiTree: async device => {
      calls.push({ device, action: 'uiTree', argv: [] })
      return [{ text: '确定', desc: '', id: '', center: { x: 60, y: 40 }, bounds: { x: 10, y: 20, w: 100, h: 40 } }]
    },
    launch: async (device, pkg) => { calls.push({ device, action: 'launch', argv: [pkg] }) },
    // 省电设置只负责把用户送到手机上那一页，本机不做任何判断。
    powerSettings: async (device, pkg) => { calls.push({ device, action: 'powerSettings', argv: [pkg] }) },
    forceStop: async (device, pkg) => { calls.push({ device, action: 'stop', argv: [pkg] }) },
    uninstall: async (device, pkg) => { calls.push({ device, action: 'uninstall', argv: [pkg] }) },
    installApk: async (device, file) => { calls.push({ device, action: 'install', argv: [file] }) },
    pullFile: async (device, signal, remote, local) => {
      calls.push({ device, action: 'pull', argv: [remote, local] })
      await writeFile(local, Buffer.alloc(8))
      return { bytes: 8 }
    },
    logcat: async (device, signal, limit, filter, level) => {
      calls.push({ device, action: 'logcat', argv: [String(limit), filter, level ?? ''] })
      return { text: 'line one\nFATAL EXCEPTION: main\n', lines: 2 }
    },
    perf: async (device, signal, pkg) => {
      calls.push({ device, action: 'perf', argv: [pkg] })
      return { pkg, pssKb: 120345, cpuPct: 12.5, frames: { rendered: 600, janky: 24, p95: 21 },
        frameMs: { samples: 600, p50: 6, p90: 12, p99: 21 } }
    },
    memory: async (device, signal, pkg) => { calls.push({ device, action: 'memory', argv: [pkg] }); return 120345 },
    health: async device => {
      calls.push({ device, action: 'health', argv: [] })
      return { release: '13', sdk: 33, battery: 64, totalMb: 1000, freeMb: 400 }
    },
    startup: async (device, signal, pkg) => {
      calls.push({ device, action: 'startup', argv: [pkg] })
      return { totalMs: 812, waitMs: 900 }
    },
  }
  const session = {
    sid: 'sid-1', phase: 'active', saving: Promise.resolve(),
    scope, grant: 'fixture', lease: new AbortController(),
    live: () => true, snapshot: () => ({ sid: 'sid-1', phase: 'active' }),
  }
  // seen must be current: download() runs the watchdog, which ages an old
  // timestamp into an absence stop.
  studio.active = { key: 'key-1', view: VIEW, session, seen: Date.now(),
    device: { serial: SERIAL, id: '42', state: 'device' } }
  studio.records = join(tmpdir(), `dsh-records-${randomUUID()}`)
  studio.files = join(tmpdir(), `dsh-files-${randomUUID()}`)
  studio.apks = join(tmpdir(), `dsh-apks-${randomUUID()}`)
  studio.cases = join(tmpdir(), `dsh-cases-${randomUUID()}`)
  return { studio, calls, recorded, pulled, erased }
}

test('P2: preview issues one ticket and records the frame geometry', async () => {
  const { studio } = previewStudio()
  const result = await studio.execute({ op: 'screen', view: VIEW, key: 'key-1', sid: 'sid-1' })
  assert.equal(result.screen.width, 1080)
  assert.equal(result.screen.height, 2400)
  assert.equal(result.screen.rotation, 1, 'rotation is reported to the UI badge')
  assert.match(result.screen.ticket, /^[0-9a-f-]{36}$/)
})

test('P3: a tap needs a fresh frame and is sent as device pixels', async () => {
  const { studio, calls } = previewStudio()
  const body = { op: 'tap', view: VIEW, key: 'key-1', sid: 'sid-1', nx: '0.5', ny: '0.25' }
  await assert.rejects(studio.execute(body), /已过期/, 'no frame yet')
  await studio.execute({ op: 'screen', view: VIEW, key: 'key-1', sid: 'sid-1' })
  await studio.execute(body)
  assert.deepEqual(calls[0], { device: { serial: SERIAL, id: '42', state: 'device' }, action: 'tap', argv: ['540', '600'] },
    'ADB receives the validated handle, never a bare serial')
  const swipe = { op: 'swipe', view: VIEW, key: 'key-1', sid: 'sid-1', nx: '0.5', ny: '0.8', tx: '0.5', ty: '0.2', duration: '300' }
  await studio.execute(swipe)
  assert.deepEqual(calls[1].argv, ['540', '1920', '540', '480', '300'])
  await assert.rejects(studio.execute({ ...swipe, duration: '1' }), /滑动时长无效/)
})

test('P4: keys and text are validated before they reach ADB', async () => {
  const { studio, calls } = previewStudio()
  await studio.execute({ op: 'screen', view: VIEW, key: 'key-1', sid: 'sid-1' })
  await studio.execute({ op: 'key', view: VIEW, key: 'key-1', sid: 'sid-1', name: 'HOME' })
  await studio.execute({ op: 'text', view: VIEW, key: 'key-1', sid: 'sid-1', text: 'hi there' })
  assert.deepEqual(calls.map(call => [call.action, call.argv]), [['keyevent', ['HOME']], ['text', ['hi%sthere']]])
  await assert.rejects(studio.execute({ op: 'key', view: VIEW, key: 'key-1', sid: 'sid-1', name: 'POWER' }), /不支持该按键/)
  await assert.rejects(studio.execute({ op: 'text', view: VIEW, key: 'key-1', sid: 'sid-1', text: '中文' }), /只支持/)
})

test('P5: input is refused unless the session is active', async () => {
  const { studio } = previewStudio()
  studio.active.session.phase = 'paused'
  await assert.rejects(studio.execute({ op: 'screen', view: VIEW, key: 'key-1', sid: 'sid-1' }), /尚未授权/)
  await assert.rejects(studio.execute({ op: 'tap', view: VIEW, key: 'key-1', sid: 'sid-1', nx: '0.5', ny: '0.5' }),
    /尚未授权/)
})

test('P6: the GET ticket hands the same PNG out exactly once', async () => {
  const { studio } = previewStudio()
  await assert.rejects(async () => studio.shot('00000000-0000-4000-8000-000000000000'), /已失效/)
  const { screen } = await studio.execute({ op: 'screen', view: VIEW, key: 'key-1', sid: 'sid-1' })
  const png = studio.shot(screen.ticket)
  assert.equal(png[0], 0x89, 'the browser receives a real PNG')
  assert.throws(() => studio.shot(screen.ticket), /已失效/, 'a replayed ticket is refused')
})

const base = { view: VIEW, key: 'key-1', sid: 'sid-1' }
for (const scope of ['selfcheck', 'preview', 'control']) {
  test(`controller → phone receipt → pause: ${scope}`, async () => {
    const { studio, calls } = previewStudio()
    const socket = new EventEmitter()
    const sent = []
    socket.write = data => { sent.push(JSON.parse(data)); return true }
    socket.destroy = () => {}
    const session = studio.active.session = new Session({ socket, hostPin: PIN, pin: PIN, host: 'test',
      known: true, remember: async () => ({ id: 'fixture' }), onEnd() {}, now: () => 0 })
    session.accept({ type: 'bound', model: 'test' })
    await session.saving
    studio.active.nonce = 'nonce'
    const args = { ...base, sid: session.sid }
    const request = { ...args, op: 'request', target: 'dev.dsh.androidassistant' }
    await assert.rejects(studio.execute(request), /格式/)
    await studio.execute({ ...request, scope })
    assert.equal(sent[0].scope, scope)
    await assert.rejects(studio.execute({ ...args, op: 'screen' }), /未授权/)
    session.accept({ ...sent[0], type: 'granted', grant: VIEW })
    const snapshot = studio.snapshot(VIEW).active
    assert.equal(snapshot.scope, scope)
    assert.equal(snapshot.grant, undefined)
    assert.equal(snapshot.nonce, scope === 'selfcheck' ? 'nonce' : undefined)
    if (scope === 'selfcheck') {
      await studio.execute({ ...args, op: 'check', nonce: 'nonce' })
      assert.equal(sent.at(-1).type, 'check')
      await assert.rejects(studio.execute({ ...args, op: 'screen' }), /未授权/)
    } else {
      await assert.rejects(studio.execute({ ...args, op: 'check', nonce: 'nonce' }), /未授权/)
      await studio.execute({ ...args, op: 'screen' })
      assert.ok(studio.active.shot)
      if (scope === 'control') {
        await studio.execute({ ...args, op: 'key', name: 'RECENTS' })
        assert.deepEqual(calls[0].argv, ['KEYCODE_APP_SWITCH'])
      }
    }
    session.accept({ type: 'paused' })
    assert.equal(studio.active.shot, undefined)
    assert.equal(studio.active.frame, undefined)
    await assert.rejects(studio.execute({ ...args, op: 'text', text: 'test' }), /未授权/)
    await assert.rejects(studio.execute({ ...request, scope: 'control' }), /授权状态/)
  })
}

test('live gestures require current stream, fresh bytes, control and unchanged geometry', async () => {
  const { studio, calls } = previewStudio()
  let rotation = '0', received
  studio.adb.display = async () => ({ width: 1280, height: 2772, rotation })
  studio.adb.video = (_, task, release, tick) => { received = tick; task.addEventListener('abort', release) }
  await studio.execute({ ...base, op: 'video', stream: VIEW })
  const gesture = { ...base, op: 'videoGesture', stream: VIEW, width: '1280', height: '2772', nx: '0.5000', ny: '0.5000', tx: '0.5000', ty: '0.5000' }
  await assert.rejects(studio.execute(gesture))
  received()
  for (const change of [{ stream: 'old' }, { width: '720' }, { nx: '' }, { ty: '1.1000' }]) await assert.rejects(studio.execute({ ...gesture, ...change }))
  studio.active.session.scope = 'preview'
  await assert.rejects(studio.execute(gesture), /授权/)
  studio.active.session.scope = 'control'
  await studio.execute(gesture)
  assert.deepEqual(calls[0].argv, ['640','1386'])
  await studio.execute({ ...gesture, ty: '1.0000' })
  assert.deepEqual(calls[1].argv, ['640','1386','640','2771','280'])
  rotation = '2'
  await assert.rejects(studio.execute(gesture), /方向/)
  assert.equal(calls.length, 2)
})

test('投屏画面被缩过时按宽高比判方向，手势仍落到真实屏幕坐标', async () => {
  const { studio, calls } = previewStudio()
  let received
  studio.adb.display = async () => ({ width: 1800, height: 2880, rotation: '0' })
  studio.adb.video = (_, task, release, tick) => { received = tick; task.addEventListener('abort', release) }
  await studio.execute({ ...base, op: 'video', stream: VIEW })
  received()
  // 平板真实屏幕 1800×2880，screenrecord 缩成 800×1280（同比例）；面板发的是
  // 画面尺寸，不该因此被判成「屏幕方向已变化」。
  const gesture = { ...base, op: 'videoGesture', stream: VIEW, width: '800', height: '1280',
    nx: '0.5000', ny: '0.5000', tx: '0.5000', ty: '0.5000' }
  await studio.execute(gesture)
  assert.deepEqual(calls[0].argv, ['900', '1440'], '归一化中心点映射到真实屏幕中心')
  // 真转了向（宽高比翻转）才该拒绝。
  studio.adb.display = async () => ({ width: 2880, height: 1800, rotation: '1' })
  await assert.rejects(studio.execute(gesture), /方向/)
})

test('live hold presses in place and the wheel scrolls a quarter screen', async () => {
  const { studio, calls } = previewStudio()
  let received
  studio.adb.display = async () => ({ width: 1280, height: 2772, rotation: '0' })
  studio.adb.video = (_, task, release, tick) => { received = tick; task.addEventListener('abort', release) }
  await studio.execute({ ...base, op: 'video', stream: VIEW })
  received()
  const at = { ...base, stream: VIEW, width: '1280', height: '2772', nx: '0.5000', ny: '0.5000' }
  await studio.execute({ ...at, op: 'videoHold' })
  assert.deepEqual(calls[0].argv, ['640','1386','640','1386','900'])
  await studio.execute({ ...at, op: 'videoWheel', dir: 'down' })
  assert.deepEqual(calls[1].argv, ['640','1386','640', String(1386 - 693), '160'])
  await studio.execute({ ...at, op: 'videoWheel', dir: 'up' })
  assert.deepEqual(calls[2].argv, ['640','1386','640', String(1386 + 693), '160'])
  await studio.execute({ ...at, op: 'videoWheel', dir: 'down', ny: '1.0000' })
  assert.deepEqual(calls[3].argv, ['640', String(2771), '640', String(2771 - 693), '160'])
  for (const change of [{ dir: 'sideways' }, { dir: undefined }, { nx: '2.0000' }]) {
    await assert.rejects(studio.execute({ ...at, op: 'videoWheel', dir: 'up', ...change }))
  }
  await assert.rejects(studio.execute({ ...at, op: 'videoHold', stream: 'old' }))
  await assert.rejects(studio.execute({ ...at, op: 'videoHold', width: '720' }))
  assert.equal(calls.length, 4)
  assert.equal(studio.active.video.pressing, false)
})

test('a rotated phone re-syncs live geometry instead of ending the stream', async () => {
  const { studio, calls } = previewStudio()
  let size = { width: 1280, height: 2772, rotation: '0' }
  let received
  studio.adb.display = async () => ({ ...size })
  studio.adb.video = (_, task, release, tick) => { received = tick; task.addEventListener('abort', release) }
  await studio.execute({ ...base, op: 'video', stream: VIEW })
  received()
  const gesture = { ...base, op: 'videoGesture', stream: VIEW, nx: '0.5000', ny: '0.5000', tx: '0.5000', ty: '0.5000' }
  const portrait = { ...gesture, width: '1280', height: '2772' }
  await studio.execute(portrait)
  assert.deepEqual(calls.at(-1).argv, ['640', '1386'])
  size = { width: 2772, height: 1280, rotation: '1' }
  // The frame decoded before the turn no longer matches; nothing is dispatched.
  await assert.rejects(studio.execute(portrait), /方向/)
  assert.equal(calls.length, 1)
  // The next segment brings a landscape frame, and gestures land again.
  await studio.execute({ ...gesture, width: '2772', height: '1280' })
  assert.deepEqual(calls.at(-1).argv, ['1386', '640'])
  assert.deepEqual(studio.active.video.display, size)
})

test('live video requires a preview grant, enforces one reader and honours lease abort', async () => {
  const { studio } = previewStudio()
  const request = { ...base, op: 'video', stream: VIEW }
  const session = studio.active.session
  session.scope = 'selfcheck'
  await assert.rejects(studio.execute(request), /未授权/)
  session.scope = 'control'
  let signal
  let grade
  studio.adb.video = (_, task, release, _received, _display, quality = 'high') => {
    signal = task
    grade = quality
    task.addEventListener('abort', release)
    return new ReadableStream()
  }
  // 画质档位走可选字段：老面板不传按高清，传了就透传给 adb，乱传直接拒。
  await assert.rejects(studio.execute({ ...request, quality: 'ultra' }), /画质档位无效/)
  assert.equal(studio.active.video, undefined, '档位无效不应该占住投屏')
  await studio.execute({ ...request, quality: 'standard' })
  assert.equal(grade, 'standard')
  await studio.execute({ ...request, op: 'endVideo' })
  await studio.execute(request)
  assert.equal(grade, 'high', '不带 quality 时按高清')
  await assert.rejects(studio.execute(request), /投屏/)
  // Keys stay available on a live stream, but never inside a running gesture.
  studio.active.video.pressing = true
  await assert.rejects(studio.execute({ ...base, op: 'key', name: 'HOME' }), /触控/)
  studio.active.video.pressing = false
  await studio.execute({ ...base, op: 'key', name: 'HOME' })
  await studio.execute({ ...request, op: 'endVideo', stream: 'old' })
  assert.equal(signal.aborted, false)
  await studio.execute({ ...request, op: 'endVideo' })
  assert.equal(signal.aborted, true)
  await studio.execute(request)
  session.lease.abort()
  assert.equal(signal.aborted, true)
  assert.equal(studio.active.video, undefined)
})

for (const scope of [undefined, 'selfcheck', 'preview', 'unknown']) {
  test(`scope ${scope}: reject every input before dispatch`, async () => {
    const { studio, calls } = previewStudio()
    studio.active.session.scope = scope
    if (scope === 'preview') {
      const { screen } = await studio.execute({ ...base, op: 'screen' })
      assert.equal(studio.shot(screen.ticket)[0], 0x89)
    } else {
      studio.adb.frame = () => assert.fail('unexpected capture')
      await assert.rejects(studio.execute({ ...base, op: 'screen' }), /未授权/)
      assert.throws(() => studio.shot('unused'), /未授权/)
    }
    for (const input of [{ op: 'key', name: 'HOME' }, { op: 'text', text: 'abc' },
      { op: 'tap', nx: '0', ny: '0' }, { op: 'swipe', nx: '0', ny: '0', tx: '1', ty: '1', duration: '300' }]) {
      await assert.rejects(studio.execute({ ...base, ...input }), /未授权/)
    }
    assert.deepEqual(calls, [])
  })
}

test('revocation during capture prevents metadata reads and ticket issuance', async () => {
  const { studio } = previewStudio()
  const entry = studio.active
  studio.adb.rotation = () => assert.fail('revoked')
  const pending = studio.execute({ ...base, op: 'screen' })
  entry.session.lease.abort()
  await assert.rejects(pending, /未授权/)
  assert.equal(entry.shot, undefined)
})

test('paused grant cannot redeem a previously issued ticket or send keys', async () => {
  const { studio, calls } = previewStudio()
  const { screen } = await studio.execute({ ...base, op: 'screen' })
  studio.active.session.phase = 'paused'
  assert.throws(() => studio.shot(screen.ticket), /未授权/)
  await assert.rejects(studio.execute({ ...base, op: 'key', name: 'HOME' }), /未授权/)
  assert.deepEqual(calls, [])
})

test('V0.3 录屏：手机写文件、拉回本地并删除手机副本', async () => {
  const { studio, recorded, pulled, erased } = previewStudio()
  const out = await studio.execute({ op: 'record', view: VIEW, key: 'key-1', sid: 'sid-1', seconds: '5' })
  assert.match(recorded[0].file, /^\/sdcard\/dsh-[0-9a-z]{8}\.mp4$/, 'writes one temp file on the phone')
  assert.equal(recorded[0].seconds, 5)
  assert.equal(pulled[0].remote, recorded[0].file)
  assert.match(pulled[0].local, /sid-1-[0-9a-z]{8}\.mp4$/)
  assert.deepEqual(out.recorded, { file: 'sid-1-' + pulled[0].local.slice(-12), seconds: 5, size: 4096 })
  assert.equal(out.recording, false, 'the lease is released once the MP4 lands')
  assert.deepEqual(erased, [recorded[0].file], 'the phone copy is always deleted')

  const name = out.recorded.file
  assert.equal(await studio.download('key-1', name), pulled[0].local, 'the recorded name is downloadable')
  assert.throws(() => studio.download('key-2', name), /已结束/, 'another key cannot fetch it')
  assert.throws(() => studio.download('key-1', '../' + name), /已清理/, 'a path is never a file name')
  assert.throws(() => studio.download('key-1', 'sid-1-ffffffff.mp4'), /已清理/, 'an unknown name is refused')
})

test('V0.3 录屏：与投屏互斥，且非法时长不会启动 screenrecord', async () => {
  const { studio, recorded } = previewStudio()
  await assert.rejects(studio.execute({ op: 'record', view: VIEW, key: 'key-1', sid: 'sid-1', seconds: '0' }), /录制时长无效/)
  await assert.rejects(studio.execute({ op: 'record', view: VIEW, key: 'key-1', sid: 'sid-1', seconds: '181' }), /录制时长无效/)
  studio.active.video = { stream: 'one' }
  await assert.rejects(studio.execute({ op: 'record', view: VIEW, key: 'key-1', sid: 'sid-1', seconds: '5' }), /先停止投屏/)
  await assert.rejects(studio.execute({ op: 'video', view: VIEW, key: 'key-1', sid: 'sid-1', stream: 'two' }), /视频请求无效或已在投屏/)
  delete studio.active.video
  studio.active.record = { id: 'abcd1234', name: 'sid-1-abcd1234.mp4', abort: new AbortController() }
  await assert.rejects(studio.execute({ op: 'video', view: VIEW, key: 'key-1', sid: 'sid-1', stream: 'three' }), /录制进行中/)
  await assert.rejects(studio.execute({ op: 'record', view: VIEW, key: 'key-1', sid: 'sid-1', seconds: '5' }), /录制进行中/)
  assert.deepEqual(recorded, [], 'no screenrecord was started by the rejected calls')
})

test('V0.3 录屏：拉取超时会清理手机副本并释放租约', async () => {
  const { studio, erased } = previewStudio()
  studio.adb.pull = async () => { throw new Error('拉取失败') }
  await assert.rejects(studio.execute({ op: 'record', view: VIEW, key: 'key-1', sid: 'sid-1', seconds: '5' }), /拉取失败/)
  assert.equal(studio.active.record, undefined, 'the recording flag is cleared on failure')
  assert.equal(erased.length, 1, 'the phone copy is removed even when the pull fails')
  assert.deepEqual(await readdir(studio.records), [], 'no half-written file is kept')
})

test('V0.3 应用：列表只要 preview，启动/停止/卸载/安装要 control', async () => {
  const { studio, calls } = previewStudio()
  const listed = await studio.execute({ op: 'listApps', view: VIEW, key: 'key-1', sid: 'sid-1' })
  assert.deepEqual(listed.apps, ['com.example.one', 'com.example.two'])

  await studio.execute({ op: 'appLaunch', view: VIEW, key: 'key-1', sid: 'sid-1', pkg: 'com.example.one' })
  await studio.execute({ op: 'appStop', view: VIEW, key: 'key-1', sid: 'sid-1', pkg: 'com.example.two' })
  await studio.execute({ op: 'appUninstall', view: VIEW, key: 'key-1', sid: 'sid-1', pkg: 'com.example.two' })
  assert.deepEqual(calls.map(call => call.action), ['launch', 'stop', 'uninstall'])

  const preview = previewStudio({ scope: 'preview' })
  assert.deepEqual((await preview.studio.execute({ op: 'listApps', view: VIEW, key: 'key-1', sid: 'sid-1' })).apps,
    ['com.example.one', 'com.example.two'], 'preview may read the list')
  for (const op of ['appLaunch', 'appStop', 'appUninstall']) {
    await assert.rejects(preview.studio.execute({ op, view: VIEW, key: 'key-1', sid: 'sid-1', pkg: 'com.example.one' }),
      /仅允许|授权范围|控制/, `${op} must not run under preview`)
  }
  assert.deepEqual(preview.calls, [], 'nothing reached ADB')

  const selfcheck = previewStudio({ scope: 'selfcheck' })
  await assert.rejects(selfcheck.studio.execute({ op: 'listApps', view: VIEW, key: 'key-1', sid: 'sid-1' }),
    /授权范围不允许/)
})

test('V0.3 应用：安装包只能来自插件的 apk/ 目录', async () => {
  const { studio, calls } = previewStudio()
  await mkdir(studio.apks, { recursive: true })
  await writeFile(join(studio.apks, 'demo-app.apk'), Buffer.alloc(2048))
  await writeFile(join(studio.apks, 'empty.apk'), '')
  const body = { op: 'appInstall', view: VIEW, key: 'key-1', sid: 'sid-1' }
  await assert.rejects(studio.execute({ ...body, name: '../demo-app.apk' }), /文件名无效/)
  await assert.rejects(studio.execute({ ...body, name: 'demo-app.txt' }), /文件名无效/)
  await assert.rejects(studio.execute({ ...body, name: 'missing.apk' }), /不存在或为空/)
  await assert.rejects(studio.execute({ ...body, name: 'empty.apk' }), /不存在或为空/)
  await studio.execute({ ...body, name: 'demo-app.apk' })
  assert.deepEqual(calls.map(call => call.action), ['install'])
  assert.match(calls[0].argv[0], /demo-app\.apk$/)
})

test('V0.3 受限文件：只导出三个公共目录，落盘后可下载且随会话清理', async () => {
  const { studio, calls } = previewStudio()
  const body = { op: 'filePull', view: VIEW, key: 'key-1', sid: 'sid-1' }
  await assert.rejects(studio.execute({ ...body, path: '/data/data/x/y' }), /只允许/)
  await assert.rejects(studio.execute({ ...body, path: '/sdcard/Download/../../../etc/passwd' }), /只允许/)
  const out = await studio.execute({ ...body, path: '/sdcard/Download/report.pdf' })
  assert.deepEqual(out.file, { name: 'report.pdf', size: 8 })
  assert.match(calls[0].argv[1], /sid-1[/\\]report\.pdf$/)
  assert.equal(await studio.downloadFile('key-1', 'report.pdf'), calls[0].argv[1])
  assert.throws(() => studio.downloadFile('other', 'report.pdf'), /已结束/)
  assert.throws(() => studio.downloadFile('key-1', 'other.pdf'), /已清理/)
  assert.throws(() => studio.downloadFile('key-1', '../../report.pdf'), /已清理/)
  studio.end(studio.active, 'stopped')
  await studio.cleaning
  await assert.rejects(stat(calls[0].argv[1]), 'the exported copy goes away with the session')
})

test('V0.5 日志导出：落盘、可下载、行数与过滤词受校验', async () => {
  const { studio, calls } = previewStudio()
  const body = { op: 'logcat', view: VIEW, key: 'key-1', sid: 'sid-1', lines: '500', filter: 'AndroidRuntime', level: '' }
  const out = await studio.execute(body)
  assert.match(out.log.name, /^logcat-[\dTZ-]+\.txt$/)
  assert.equal(out.log.lines, 2)
  assert.equal(out.log.size, Buffer.byteLength('line one\nFATAL EXCEPTION: main\n'))
  assert.deepEqual(calls[0].argv, ['500', 'AndroidRuntime', ''])
  const local = studio.downloadFile('key-1', out.log.name)
  assert.match(local, /sid-1[/\\]logcat-/)

  await assert.rejects(studio.execute({ ...body, lines: '50' }), /日志行数无效/)
  await assert.rejects(studio.execute({ ...body, lines: '9000' }), /日志行数无效/)
  await assert.rejects(studio.execute({ ...body, filter: 'rm -rf /' }), /过滤词无效/)
  await assert.rejects(studio.execute({ ...body, level: 'X' }), /日志级别无效/)

  // 只留警告与更严重的日志时，级别原样透传给 adb。
  const warn = await studio.execute({ ...body, filter: '', level: 'W' })
  assert.equal(warn.log.level, 'W')
  assert.equal(calls.at(-1).argv[2], 'W')

  const preview = previewStudio({ scope: 'preview' })
  await assert.rejects(preview.studio.execute(body), /仅允许|授权范围|控制/)
})

// Central-directory reader for the bundle tests: a ZIP has to be parseable by
// something other than the writer that produced it.
function zipNames(buffer) {
  const end = buffer.length - 22
  const count = buffer.readUInt16LE(end + 10)
  let offset = buffer.readUInt32LE(end + 16)
  const names = []
  for (let i = 0; i < count; i += 1) {
    const length = buffer.readUInt16LE(offset + 28)
    names.push(buffer.subarray(offset + 46, offset + 46 + length).toString('utf8'))
    offset += 46 + length + buffer.readUInt16LE(offset + 30) + buffer.readUInt16LE(offset + 32)
  }
  return names
}

// Extract one stored entry by name, using only the central directory.
function zipEntry(buffer, wanted) {
  const end = buffer.length - 22
  const count = buffer.readUInt16LE(end + 10)
  let offset = buffer.readUInt32LE(end + 16)
  for (let i = 0; i < count; i += 1) {
    const length = buffer.readUInt16LE(offset + 28)
    const name = buffer.subarray(offset + 46, offset + 46 + length).toString('utf8')
    const size = buffer.readUInt32LE(offset + 24)
    const local = buffer.readUInt32LE(offset + 42)
    if (name === wanted) {
      const localName = buffer.readUInt16LE(local + 26)
      const extra = buffer.readUInt16LE(local + 28)
      const start = local + 30 + localName + extra
      return buffer.subarray(start, start + size)
    }
    offset += 46 + length + buffer.readUInt16LE(offset + 30) + buffer.readUInt16LE(offset + 32)
  }
  throw new Error(`no such entry: ${wanted}`)
}

test('V0.5 证据打包：会话目录 + 现场日志合成 ZIP，可下载且不嵌套旧包', async () => {
  const { studio } = previewStudio()
  const body = { view: VIEW, key: 'key-1', sid: 'sid-1' }
  const log = await studio.execute({ ...body, op: 'logcat', lines: '500', filter: '', level: '' })

  const out = await studio.execute({ ...body, op: 'bundle' })
  assert.match(out.bundle.name, /^bundle-[\dTZ-]+\.zip$/)
  assert.ok(out.bundle.size > 0)
  const local = studio.downloadFile('key-1', out.bundle.name)
  assert.match(local, /sid-1[/\\]bundle-/)

  const names = zipNames(await readFile(local))
  assert.deepEqual(names.sort(), [log.log.name, 'logcat-now.txt', 'state.json', 'summary.md'].sort())

  // state.json 带上只活在内存里的会话状态（性能采样、用例历史、上次报告）。
  const state = JSON.parse(zipEntry(await readFile(local), 'state.json').toString('utf8'))
  assert.equal(state.device.serial, SERIAL)
  assert.equal(state.session.scope, 'control')
  assert.ok(Array.isArray(state.perf))
  assert.ok(Array.isArray(state.history))

  // 再打一次：上一次的 ZIP 不能被卷进来（否则每次打包都翻倍）。
  const again = await studio.execute({ ...body, op: 'bundle' })
  const second = zipNames(await readFile(studio.downloadFile('key-1', again.bundle.name)))
  assert.deepEqual(second.sort(), [log.log.name, 'logcat-now.txt', 'state.json', 'summary.md'].sort())
  assert.ok(!second.some(name => name.endsWith('.zip')))
})

test('V0.5 性能快照：控制权下读取，返回内存与帧摘要', async () => {
  const { studio } = previewStudio()
  const out = await studio.execute({ op: 'perf', view: VIEW, key: 'key-1', sid: 'sid-1', pkg: 'com.example.one' })
  assert.deepEqual(out.perf, { pkg: 'com.example.one', pssKb: 120345, cpuPct: 12.5,
    frames: { rendered: 600, janky: 24, p95: 21 }, frameMs: { samples: 600, p50: 6, p90: 12, p99: 21 } })
  await assert.rejects(studio.execute({ op: 'perf', view: VIEW, key: 'key-1', sid: 'sid-1', pkg: '-x' }), /包名无效/)
})

test('V0.5 设备信息：型号之外还给版本、电量与剩余存储', async () => {
  const { studio, calls } = previewStudio()
  const out = await studio.execute({ op: 'health', view: VIEW, key: 'key-1', sid: 'sid-1' })
  assert.deepEqual(out.health, { release: '13', sdk: 33, battery: 64, totalMb: 1000, freeMb: 400 })
  assert.equal(calls.at(-1).action, 'health')
})

test('省电设置：把用户送到手机的应用详情页，本机不替他做决定', async () => {
  const { studio, calls } = previewStudio()
  const out = await studio.execute({ op: 'powerSettings', view: VIEW, key: 'key-1', sid: 'sid-1' })
  assert.equal(calls.at(-1).action, 'powerSettings')
  assert.deepEqual(calls.at(-1).argv, ['dev.dsh.androidassistant'])
  assert.ok(Array.isArray(out.devices), '只回快照，不附加任何猜测')
})

test('V0.5 启动耗时：只测一次真实冷启动，实测值原样返回', async () => {
  const { studio, calls } = previewStudio()
  const out = await studio.execute({ op: 'startup', view: VIEW, key: 'key-1', sid: 'sid-1', pkg: 'com.example.one' })
  assert.deepEqual(out.startup, { pkg: 'com.example.one', totalMs: 812, waitMs: 900 })
  await assert.rejects(studio.execute({ op: 'startup', view: VIEW, key: 'key-1', sid: 'sid-1', pkg: 'a b' }), /包名无效/)
  assert.equal(calls.at(-1).action, 'startup')
})

test('V0.5 内存趋势：连采四次，单点数值不编造', async () => {
  const { studio, calls } = previewStudio()
  const out = await studio.execute({ op: 'perfTrend', view: VIEW, key: 'key-1', sid: 'sid-1', pkg: 'com.example.one' })
  assert.deepEqual(out.trend, { pkg: 'com.example.one', kb: [120345, 120345, 120345, 120345] })
  assert.equal(calls.filter(call => call.action === 'memory').length, 4)
})

test('V0.5 回归用例：列出 cases/ 里的 JSON，跑完把报告写进会话目录', async () => {
  const { studio } = previewStudio()
  await mkdir(studio.cases, { recursive: true })
  await writeFile(join(studio.cases, 'smoke.json'), JSON.stringify({
    name: '冒烟用例',
    steps: [{ do: 'key', name: 'HOME' }, { do: 'wait', ms: 10 }],
  }))
  // 非 JSON 文件不进入清单。
  await writeFile(join(studio.cases, 'notes.txt'), 'x')

  const listed = await studio.execute({ op: 'caseList', view: VIEW, key: 'key-1', sid: 'sid-1' })
  assert.deepEqual(listed.cases, ['smoke.json'])

  const out = await studio.execute({ op: 'caseRun', view: VIEW, key: 'key-1', sid: 'sid-1', file: 'smoke.json' })
  assert.equal(out.report.ok, true)
  assert.equal(out.report.conclusion, 'passed')
  assert.equal(out.report.passed, 2)
  assert.equal(out.report.total, 2)
  assert.match(out.file.name, /^report-[\dTZ-]+\.json$/)
  assert.ok(out.file.size > 0)

  const saved = JSON.parse(await readFile(studio.downloadFile('key-1', out.file.name), 'utf8'))
  assert.equal(saved.name, '冒烟用例')
  assert.deepEqual(saved.steps.map(row => row.do), ['key', 'wait'])

  // 路径与文件名都受白名单约束，绝不允许跳出 cases/。
  const body = { op: 'caseRun', view: VIEW, key: 'key-1', sid: 'sid-1', file: '../x.json' }
  await assert.rejects(studio.execute(body), /用例文件名无效/)
  const missing = { ...body, file: 'nope.json' }
  await assert.rejects(studio.execute(missing), /没有找到这个用例文件/)
})

test('快照带出 games/ 清单：面板据此列出游戏与宏', async () => {
  const { studio } = previewStudio()
  studio.games = join(tmpdir(), `dsh-games-${randomUUID()}`)
  await mkdir(studio.games, { recursive: true })
  await writeFile(join(studio.games, 'demo.json'), JSON.stringify({
    name: '演示游戏', package: 'com.demo.game',
    macros: [{ name: 'm1', steps: [{ do: 'wait', ms: 1 }] }],
  }))
  studio.gameRows = await studio.gameList()
  const snap = studio.snapshot(VIEW)
  assert.equal(snap.games.length, 1)
  assert.deepEqual(snap.games[0], { file: 'demo.json', name: '演示游戏', package: 'com.demo.game',
    macros: ['m1'], regions: 0, riskWords: 0 })
})

test('游戏宏：gameRun 按屏幕尺寸换算区域坐标，报告与历史同用例一条路', async () => {
  const { studio, calls } = previewStudio()
  studio.games = join(tmpdir(), `dsh-games-${randomUUID()}`)
  await mkdir(studio.games, { recursive: true })
  await writeFile(join(studio.games, 'demo.json'), JSON.stringify({
    name: '演示游戏',
    package: 'com.demo.game',
    regions: { bag: { x: 0.5, y: 0.8, width: 0.2, height: 0.1 } },
    macros: [{ name: 'open-bag', steps: [{ do: 'tapRegion', region: 'bag' }, { do: 'wait', ms: 5 }] }],
  }))
  const out = await studio.execute({ op: 'gameRun', view: VIEW, key: 'key-1', sid: 'sid-1', game: 'demo.json', macro: 'open-bag' })
  assert.equal(out.report.conclusion, 'passed')
  assert.equal(out.report.passed, 2)
  // 区域中心 (0.6, 0.85) × 1080×2400 → (648, 2040)。
  const tap = calls.find(row => row.action === 'tap')
  assert.deepEqual(tap.argv, ['648', '2040'])
  const history = await studio.execute({ op: 'caseHistory', view: VIEW, key: 'key-1', sid: 'sid-1' })
  assert.equal(history.history[0].file, 'demo.json#open-bag')
  assert.equal(history.history[0].via, 'game')
  // 配置与宏都按名字找：找不到就报错，不猜。
  await assert.rejects(studio.execute({ op: 'gameRun', view: VIEW, key: 'key-1', sid: 'sid-1', game: 'nope.json', macro: 'x' }),
    /没有找到这个游戏配置/)
  await assert.rejects(studio.execute({ op: 'gameRun', view: VIEW, key: 'key-1', sid: 'sid-1', game: 'demo.json', macro: 'nope' }),
    /没有名为「nope」的宏/)
})

test('V0.5 用例证据：截图进会话目录，报告可回取，取消不谎报通过', async () => {
  const { studio } = previewStudio()
  await mkdir(studio.cases, { recursive: true })
  await writeFile(join(studio.cases, 'shot.json'), JSON.stringify({
    name: '证据用例', steps: [{ do: 'screenshot', as: 'home' }, { do: 'wait', ms: 10 }],
  }))
  const out = await studio.execute({ op: 'caseRun', view: VIEW, key: 'key-1', sid: 'sid-1', file: 'shot.json' })
  assert.equal(out.report.conclusion, 'passed')
  const [shot] = out.report.evidence
  assert.match(shot.file, /^home-[\dTZ-]+\.png$/)
  assert.equal(shot.index, 0)
  assert.match(studio.downloadFile('key-1', shot.file), /sid-1[/\\]home-/)

  // 报告回取不再跑一遍用例。
  const back = await studio.execute({ op: 'caseReport', view: VIEW, key: 'key-1', sid: 'sid-1' })
  assert.equal(back.report.conclusion, 'passed')
  assert.equal(back.file.name, out.file.name)
  const fresh = previewStudio().studio
  await assert.rejects(fresh.execute({ op: 'caseReport', view: VIEW, key: 'key-1', sid: 'sid-1' }), /还没有跑过用例/)

  await assert.rejects(
    studio.execute({ op: 'caseRun', view: VIEW, key: 'key-1', sid: 'sid-1', file: 'shot.json', level: 'W' }),
    /请求格式不正确/)
})

// 并排看的两条投屏请求：video 带 quality、收摊的 endVideo 原样带着它转发，
// 早先按「键的数量」算账，endVideo 每次都判格式错误（日志里 rejected endVideo）。
test('V1.0 多设备：endVideo 允许带 quality，陌生字段仍然被挡', async () => {
  const studio = previewStudio().studio
  const ok = await studio.execute({ op: 'endVideo', view: VIEW, key: 'key-1', sid: 'sid-1',
    stream: '11111111-1111-4111-8111-111111111111', reason: 'no-error · 3 frames', quality: 'smooth' })
  assert.deepEqual(ok, {})
  await assert.rejects(
    studio.execute({ op: 'endVideo', view: VIEW, key: 'key-1', sid: 'sid-1',
      stream: '11111111-1111-4111-8111-111111111111', bogus: 'x' }),
    /请求格式不正确/)
})

test('V0.6 对比：两次运行的报告读回来逐步对账，参数按历史下标选', async () => {
  const { studio } = previewStudio()
  await mkdir(studio.cases, { recursive: true })
  await writeFile(join(studio.cases, 'cmp.json'), JSON.stringify({
    name: '对比用例', steps: [{ do: 'expect', kind: 'text', text: '保存成功', timeout: 1000 }],
  }))
  studio.adb.uiTree = async () => [{ text: '保存成功', desc: '', id: '', center: { x: 60, y: 40 } }]
  await studio.execute({ op: 'caseRun', view: VIEW, key: 'key-1', sid: 'sid-1', file: 'cmp.json' })
  // 第二次跑同样的用例，这回顾不上「保存成功」：应当只有一条 broke。
  studio.adb.uiTree = async () => [{ text: '确定', desc: '', id: '', center: { x: 60, y: 40 } }]
  await studio.execute({ op: 'caseRun', view: VIEW, key: 'key-1', sid: 'sid-1', file: 'cmp.json' })

  const out = await studio.execute({ op: 'caseCompare', view: VIEW, key: 'key-1', sid: 'sid-1', from: '1', to: '0' })
  assert.equal(out.compare.same, false)
  assert.equal(out.compare.before.conclusion, 'passed')
  assert.equal(out.compare.after.conclusion, 'failed')
  assert.deepEqual(out.compare.changed.map(row => [row.index, row.state]), [[0, 'broke']])
  assert.equal(out.compare.from.via, 'single')
  assert.equal(studio.active.caseHistory.length, 2, '对比不改历史，只读')

  // 越界、选同一次、报告被清理都要明确拒绝。
  await assert.rejects(studio.execute({ op: 'caseCompare', view: VIEW, key: 'key-1', sid: 'sid-1', from: '1', to: '1' }), /同一次运行/)
  await assert.rejects(studio.execute({ op: 'caseCompare', view: VIEW, key: 'key-1', sid: 'sid-1', from: '5', to: '0' }), /不在历史里/)
  const gone = previewStudio()
  gone.studio.active.caseHistory = [
    { ...studio.active.caseHistory[0], report: { name: 'report-2000-01-01T00-00-00-000Z.json', size: 1 } },
    { ...studio.active.caseHistory[1] },
  ]
  await assert.rejects(gone.studio.execute({ op: 'caseCompare', view: VIEW, key: 'key-1', sid: 'sid-1', from: '1', to: '0' }), /已经被清理/)
})

test('V0.6 断言：第一次 dump 就出现文字即通过，报告带断言与设备信息', async () => {
  const { studio } = previewStudio()
  studio.active.session.model = 'Pixel_8'
  await mkdir(studio.cases, { recursive: true })
  await writeFile(join(studio.cases, 'expect.json'), JSON.stringify({
    name: '保存断言', steps: [{ do: 'expect', kind: 'text', text: '保存成功', timeout: 1000 }],
  }))
  studio.adb.uiTree = async () => [{ text: '保存成功', desc: '', id: '', center: { x: 60, y: 40 } }]

  const out = await studio.execute({ op: 'caseRun', view: VIEW, key: 'key-1', sid: 'sid-1', file: 'expect.json' })
  assert.equal(out.report.conclusion, 'passed')
  assert.equal(out.report.assertions.length, 1)
  assert.equal(out.report.assertions[0].ok, true)
  assert.deepEqual(out.report.assertions[0].kind, 'text')
  assert.match(out.report.steps[0].note, /断言成立：出现「保存成功」/)
  assert.deepEqual(out.report.device, { serial: SERIAL, model: 'Pixel_8' })
})

test('V0.6 断言：文字一直不出现报 failed，而不是 blocked', async () => {
  const { studio } = previewStudio()
  await mkdir(studio.cases, { recursive: true })
  await writeFile(join(studio.cases, 'expect.json'), JSON.stringify({
    name: '失败断言', steps: [{ do: 'expect', kind: 'node', text: '保存成功', timeout: 200 }],
  }))
  studio.adb.uiTree = async () => [{ text: '确定', desc: '', id: '', center: { x: 60, y: 40 } }]

  const out = await studio.execute({ op: 'caseRun', view: VIEW, key: 'key-1', sid: 'sid-1', file: 'expect.json' })
  assert.equal(out.report.conclusion, 'failed')
  assert.equal(out.report.assertions[0].ok, false)
  assert.match(out.report.failure, /断言失败：0\.2 秒内没有出现「保存成功」/)
  // cases.js 把含「超时」的失败当阻塞，断言不成立必须走 failed。
  assert.doesNotMatch(out.report.failure, /超时/)
})

test('V0.6 断言：absent 先出现后消失即通过，轮询到消失为止', async () => {
  const { studio } = previewStudio()
  await mkdir(studio.cases, { recursive: true })
  await writeFile(join(studio.cases, 'expect.json'), JSON.stringify({
    name: '消失断言', steps: [{ do: 'expect', kind: 'absent', text: '正在加载', timeout: 1000 }],
  }))
  let dumps = 0
  studio.adb.uiTree = async () => {
    dumps += 1
    return dumps === 1
      ? [{ text: '正在加载', desc: '', id: '', center: { x: 60, y: 40 } }]
      : [{ text: '完成', desc: '', id: '', center: { x: 60, y: 40 } }]
  }

  const out = await studio.execute({ op: 'caseRun', view: VIEW, key: 'key-1', sid: 'sid-1', file: 'expect.json' })
  assert.equal(out.report.conclusion, 'passed')
  assert.equal(out.report.assertions[0].kind, 'absent')
  assert.equal(out.report.assertions[0].ok, true)
  assert.match(out.report.steps[0].note, /断言成立：消失「正在加载」/)
  assert.ok(dumps >= 2, '第一次 dump 还在，靠轮询等它消失')
})

test('V0.6 用例库：写盘前按 plan() 校验，读回是规范形态，删除后从清单消失', async () => {
  const { studio } = previewStudio()
  const base = { view: VIEW, key: 'key-1', sid: 'sid-1' }
  const saved = await studio.execute({ op: 'caseSave', ...base, file: 'login.json',
    body: JSON.stringify({ name: '登录', steps: [{ do: 'tap', x: 10, y: 20 }] }) })
  assert.deepEqual(saved.cases, ['login.json'])
  assert.deepEqual(saved.draft, { file: 'login.json', name: '登录', steps: [{ do: 'tap', x: 10, y: 20 }] })
  assert.deepEqual(JSON.parse(await readFile(join(studio.cases, 'login.json'), 'utf8')),
    { name: '登录', steps: [{ do: 'tap', x: 10, y: 20 }] })

  // 坏内容一律拒绝，且不留下半份文件。
  await assert.rejects(studio.execute({ op: 'caseSave', ...base, file: 'bad.json', body: 'not json' }),
    /不是合法的 JSON/)
  await assert.rejects(studio.execute({ op: 'caseSave', ...base, file: 'bad.json',
    body: JSON.stringify({ name: 'x', steps: [{ do: 'reboot' }] }) }), /只支持/)
  await assert.rejects(studio.execute({ op: 'caseSave', ...base, file: '../escape.json',
    body: JSON.stringify({ name: 'x', steps: [{ do: 'wait', ms: 1 }] }) }), /用例文件名无效/)
  await assert.rejects(studio.execute({ op: 'caseSave', ...base, file: 'big.json', body: 'x'.repeat(17 * 1024) }),
    /超过 16 KB/)
  assert.equal(await readFile(join(studio.cases, 'bad.json'), 'utf8').catch(() => null), null)

  const read = await studio.execute({ op: 'caseRead', ...base, file: 'login.json' })
  assert.equal(read.draft.name, '登录')
  await assert.rejects(studio.execute({ op: 'caseRead', ...base, file: 'nope.json' }), /没有找到/)

  const gone = await studio.execute({ op: 'caseDelete', ...base, file: 'login.json' })
  assert.deepEqual(gone.cases, [])
  assert.equal(await readFile(join(studio.cases, 'login.json'), 'utf8').catch(() => null), null)
})

test('V0.6 应用版本：预览授权即可读，一次往返按包名返回版本号', async () => {
  const { studio, calls } = previewStudio({ scope: 'preview' })
  const out = await studio.execute({ op: 'appVersions', view: VIEW, key: 'key-1', sid: 'sid-1' })
  assert.deepEqual(out.versions, { 'com.example.one': '1.2.3', 'com.example.two': '2.0.0-beta.1' })
  assert.equal(calls.at(-1).action, 'versions')

  const selfcheck = previewStudio({ scope: 'selfcheck' })
  await assert.rejects(selfcheck.studio.execute({ op: 'appVersions', view: VIEW, key: 'key-1', sid: 'sid-1' }),
    /不允许读取应用版本/)
})

test('V0.6 性能历史：perf 与内存趋势都留采样点，只保留本次会话最近 60 个', async () => {
  const { studio } = previewStudio()
  const base = { view: VIEW, key: 'key-1', sid: 'sid-1', pkg: 'com.example.one' }
  const perf = await studio.execute({ op: 'perf', ...base })
  assert.equal(perf.history.length, 1)
  assert.deepEqual({ kind: perf.history[0].kind, pssKb: perf.history[0].pssKb, cpuPct: perf.history[0].cpuPct, p95: perf.history[0].p95 },
    { kind: 'perf', pssKb: 120345, cpuPct: 12.5, p95: 21 })

  const trend = await studio.execute({ op: 'perfTrend', ...base })
  assert.equal(trend.history.length, 5, '一次趋势采样留四个点')
  assert.deepEqual(trend.history.slice(1).map(row => row.kind), ['trend', 'trend', 'trend', 'trend'])
  assert.ok(trend.history.slice(1).every(row => row.cpuPct === null), '趋势只有内存，不编造 CPU')

  const id = { view: VIEW, key: 'key-1', sid: 'sid-1' }
  const hist = await studio.execute({ op: 'perfHistory', ...id })
  assert.equal(hist.history.length, 5)

  for (let index = 0; index < 80; index++) await studio.execute({ op: 'perf', ...base })
  const capped = await studio.execute({ op: 'perfHistory', ...id })
  assert.equal(capped.history.length, 60, '曲线最多 60 个点，超出的旧点被丢弃')
  assert.equal(capped.history.at(-1).kind, 'perf')

  const fresh = previewStudio().studio
  const empty = await fresh.execute({ op: 'perfHistory', ...id })
  assert.deepEqual(empty.history, [], '历史不跨会话')
})

test('V0.6 用例历史：每次运行留一条结论，回放记录可下载对应报告', async () => {
  const { studio } = previewStudio()
  await mkdir(studio.cases, { recursive: true })
  await writeFile(join(studio.cases, 'smoke.json'), JSON.stringify({
    name: '冒烟用例', steps: [{ do: 'key', name: 'HOME' }, { do: 'wait', ms: 10 }],
  }))
  const base = { view: VIEW, key: 'key-1', sid: 'sid-1', file: 'smoke.json' }
  const first = await studio.execute({ op: 'caseRun', ...base })
  const second = await studio.execute({ op: 'caseRun', ...base })
  const history = await studio.execute({ op: 'caseHistory', view: VIEW, key: 'key-1', sid: 'sid-1' })
  assert.equal(history.history.length, 2)
  assert.deepEqual({ file: history.history[0].file, conclusion: history.history[0].conclusion,
    passed: history.history[0].passed, total: history.history[0].total },
    { file: 'smoke.json', conclusion: 'passed', passed: 2, total: 2 })
  assert.equal(history.history[0].report.name, second.file.name, '最新一条排在最前')
  assert.equal(history.history[1].report.name, first.file.name)
  assert.ok(studio.downloadFile('key-1', history.history[0].report.name).endsWith(second.file.name),
    '历史里的报告仍在会话下载白名单内')
})

test('V0.6 参数：运行覆盖值替换进步骤，报告带实际参数，未声明的名字被拒', async () => {
  const { studio, calls } = previewStudio()
  await mkdir(studio.cases, { recursive: true })
  await writeFile(join(studio.cases, 'param.json'), JSON.stringify({
    name: '参数用例',
    params: { who: 'default', tag: 'home' },
    // 文字走 adb input text，只能是 ASCII：参数本身也可以是英文/数字。
    steps: [{ do: 'text', text: 'hi {{who}}' }, { do: 'expect', kind: 'text', text: '标签 {{tag}}', timeout: 500 }],
  }))
  studio.adb.uiTree = async () => [{ text: '标签 home', desc: '', id: '', center: { x: 60, y: 40 } }]

  const out = await studio.execute({
    op: 'caseRun', view: VIEW, key: 'key-1', sid: 'sid-1', file: 'param.json',
    params: { who: 'lisi' },
  })
  assert.equal(out.report.conclusion, 'passed')
  // 默认值 + 覆盖值合在一起，按字符串写进报告。
  assert.deepEqual(out.report.params, { who: 'lisi', tag: 'home' })
  // 空格按 input text 的规矩传成 %s。
  assert.deepEqual(calls.find(call => call.action === 'text').argv, ['hi%slisi'])

  await assert.rejects(studio.execute({
    op: 'caseRun', view: VIEW, key: 'key-1', sid: 'sid-1', file: 'param.json',
    params: { nobody: 'x' },
  }), /没有在用例里声明/)
})

test('V0.6 队列：按文件名顺序跑，第一份不通过就停下，没跑的不进结果', async () => {  const { studio } = previewStudio()
  await mkdir(studio.cases, { recursive: true })
  await writeFile(join(studio.cases, 'a-pass.json'), JSON.stringify({
    name: '通过的用例', steps: [{ do: 'wait', ms: 10 }],
  }))
  // 断言等不到文字：结论是 failed，不是 blocked。
  await writeFile(join(studio.cases, 'b-fail.json'), JSON.stringify({
    name: '失败的用例', steps: [{ do: 'expect', kind: 'text', text: '绝不存在', timeout: 500 }],
  }))
  await writeFile(join(studio.cases, 'c-after.json'), JSON.stringify({
    name: '不该被跑到的用例', steps: [{ do: 'wait', ms: 10 }],
  }))
  studio.adb.uiTree = async () => [{ text: '首页', desc: '', id: '', center: { x: 60, y: 40 } }]

  const out = await studio.execute({ op: 'caseQueue', view: VIEW, key: 'key-1', sid: 'sid-1' })
  assert.equal(out.queue.conclusion, 'failed')
  assert.equal(out.queue.ran, 2)
  assert.equal(out.queue.total, 3)
  assert.deepEqual(out.queue.skipped, ['c-after.json'])
  assert.deepEqual(out.queue.results.map(row => [row.file, row.conclusion]), [
    ['a-pass.json', 'passed'],
    ['b-fail.json', 'failed'],
  ])
  // 汇总落进会话目录，面板可下载；每份用例的报告也各自留着。
  assert.match(out.file.name, /^queue-[\dTZ-]+\.json$/)
  const doc = JSON.parse(await readFile(studio.downloadFile('key-1', out.file.name), 'utf8'))
  assert.equal(doc.ran, 2)
  assert.equal(doc.results[1].total, 1)
  // 队列替用户跑了 N 份，历史回放也要跟着长（新→旧）；否则面板会显示「还没跑过用例」。
  const hist = await studio.execute({ op: 'caseHistory', view: VIEW, key: 'key-1', sid: 'sid-1' })
  assert.deepEqual(hist.history.map(row => [row.file, row.conclusion]), [
    ['b-fail.json', 'failed'],
    ['a-pass.json', 'passed'],
  ])
  // 队列跑的条目要标出来源，否则历史里三条长得一模一样，分不清谁跑的。
  assert.deepEqual(hist.history.map(row => row.via), ['queue', 'queue'])
  assert.ok(hist.history.every(row => row.report?.name), '历史条目要带报告名，回放才能下载')
  // 「查看上次报告」要指队列最后那一份，而不是队列之前单跑留下的旧报告。
  const last = await studio.execute({ op: 'caseReport', view: VIEW, key: 'key-1', sid: 'sid-1' })
  assert.equal(last.report.conclusion, 'failed')
  assert.equal(last.file.name, out.queue.results[1].report)
  // 全部通过时队列结论是 passed。
  await studio.execute({ op: 'caseDelete', view: VIEW, key: 'key-1', sid: 'sid-1', file: 'b-fail.json' })
  await studio.execute({ op: 'caseDelete', view: VIEW, key: 'key-1', sid: 'sid-1', file: 'c-after.json' })
  const clean = await studio.execute({ op: 'caseQueue', view: VIEW, key: 'key-1', sid: 'sid-1' })
  assert.equal(clean.queue.conclusion, 'passed')
  assert.deepEqual(clean.queue.skipped, [])
})

test('V0.6 视觉回归：同一用例两次运行的截图逐张对比，差异图落在会话目录', async () => {
  const { studio } = previewStudio()
  await mkdir(studio.cases, { recursive: true })
  await writeFile(join(studio.cases, 'vsmoke.json'), JSON.stringify({
    name: '两次截图', steps: [{ do: 'screenshot', as: 'first' }],
  }))
  const solid = (rgb) => {
    const data = new Uint8Array(8 * 8 * 4)
    for (let i = 0; i < 8 * 8; i++) data.set([...rgb, 255], i * 4)
    return encodePng({ width: 8, height: 8, data })
  }
  let call = 0
  studio.adb.frame = async () => (call++ === 0 ? solid([0, 0, 0]) : solid([255, 0, 0]))

  // 只跑一次不能对比：要说清原因，而不是给个空结果。
  await studio.execute({ op: 'caseRun', view: VIEW, key: 'key-1', sid: 'sid-1', file: 'vsmoke.json' })
  await assert.rejects(
    studio.execute({ op: 'caseDiff', view: VIEW, key: 'key-1', sid: 'sid-1', file: 'vsmoke.json' }),
    /跑过两次/,
  )

  await studio.execute({ op: 'caseRun', view: VIEW, key: 'key-1', sid: 'sid-1', file: 'vsmoke.json' })
  const out = await studio.execute({ op: 'caseDiff', view: VIEW, key: 'key-1', sid: 'sid-1', file: 'vsmoke.json' })
  assert.equal(out.diff.pairs.length, 1)
  assert.equal(out.diff.overall, 1, '全黑 → 全红：每个像素都变了')
  assert.match(out.diff.pairs[0].name, /^diff-1-[\dTZ-]+\.png$/)
  assert.match(studio.downloadFile('key-1', out.diff.pairs[0].name), /sid-1[/\\]diff-1-/)
})

test('V0.6 用例步：长按/按键/文字最终都落在 adb 认识的四种动作上', async () => {
  const { studio, calls } = previewStudio()
  await mkdir(studio.cases, { recursive: true })
  await writeFile(join(studio.cases, 'input.json'), JSON.stringify({
    name: '输入动作',
    steps: [
      { do: 'long', x: 10, y: 20 },
      { do: 'key', name: 'RECENTS' },
      { do: 'text', text: 'hi there' },
    ],
  }))
  const out = await studio.execute({ op: 'caseRun', view: VIEW, key: 'key-1', sid: 'sid-1', file: 'input.json' })
  assert.equal(out.report.conclusion, 'passed')
  // 长按 = 同点 swipe(1000)；RECENTS 换成按键码；空格按 input text 的规矩转 %s。
  assert.deepEqual(calls.map(call => [call.action, call.argv]), [
    ['swipe', ['10', '20', '10', '20', '1000']],
    ['keyevent', ['KEYCODE_APP_SWITCH']],
    ['text', ['hi%sthere']],
  ])
  // 中文进不了 adb input text：在 escapeText 就拒绝，而不是发到设备上才失败。
  await writeFile(join(studio.cases, 'cn.json'), JSON.stringify({
    name: '中文用例', steps: [{ do: 'text', text: '中文' }],
  }))
  const cn = await studio.execute({ op: 'caseRun', view: VIEW, key: 'key-1', sid: 'sid-1', file: 'cn.json' })
  assert.equal(cn.report.conclusion, 'failed')
  assert.match(cn.report.failure, /只支持/)
})


test('V0.6 探索：走到支付页就停下，不自动确认，截图交还人工', async () => {
  const { studio } = previewStudio()
  await mkdir(studio.cases, { recursive: true })
  await writeFile(join(studio.cases, 'pay.json'), JSON.stringify({
    name: '走到支付',
    steps: [{ do: 'tap', x: 10, y: 20 }, { do: 'wait', ms: 5 }, { do: 'tap', x: 30, y: 40 }],
  }))
  let dumps = 0
  studio.adb.uiTree = async () => {
    dumps += 1
    return dumps === 1
      ? [{ text: '首页', desc: '', id: '', center: { x: 1, y: 1 } }]
      : [{ text: '确认支付', desc: '', id: '', center: { x: 1, y: 1 } }]
  }
  const out = await studio.execute({ op: 'caseExplore', view: VIEW, key: 'key-1', sid: 'sid-1', file: 'pay.json' })
  assert.equal(out.report.conclusion, 'blocked')
  assert.equal(out.report.passed, 2)
  assert.equal(out.report.total, 3)
  assert.equal(out.report.explore.halted.index, 2)
  assert.equal(out.report.explore.halted.kind, '支付')
  assert.match(out.report.explore.halted.file, /^explore-stop-[\dTZ-]+\.png$/)
  assert.match(out.file.name, /^explore-[\dTZ-]+\.json$/)
  assert.equal(out.explore.halted.kind, '支付')
  assert.equal(studio.active.caseHistory[0].via, 'explore')
  // 低风险路径跑完就是 passed，一次截图都不会多拍
  studio.adb.uiTree = async () => [{ text: '首页', desc: '', id: '', center: { x: 1, y: 1 } }]
  const ok = await studio.execute({ op: 'caseExplore', view: VIEW, key: 'key-1', sid: 'sid-1', file: 'pay.json' })
  assert.equal(ok.report.conclusion, 'passed')
  assert.equal(ok.report.explore.halted, null)
  assert.equal(ok.report.passed, 3)
})

test('V1.0 切换：两个会话并存，switch 只换聚焦，陌生 sid 被拒', async () => {
  const studio = makeStudio()
  const a = fakeEntry('key-1')
  a.session.sid = 'sid-a'
  a.session.snapshot = () => ({ phase: 'active', scope: 'control', remaining: 300 })
  const b = fakeEntry('key-1')
  b.session.sid = 'sid-b'
  b.session.snapshot = () => ({ phase: 'waiting', scope: 'preview', remaining: 60 })
  studio.sessions.set('sid-a', a)
  studio.sessions.set('sid-b', b)
  studio.active = a

  const two = studio.snapshot(VIEW)
  assert.equal(two.tabs.length, 2, '两个会话都在标签里')
  assert.deepEqual(two.tabs.map(tab => [tab.sid, tab.focused]), [['sid-a', true], ['sid-b', false]])

  const switched = await studio.execute({ op: 'switch', view: VIEW, key: 'key-1', sid: 'sid-b' })
  assert.equal(studio.active, b, '聚焦换到 b')
  assert.equal(switched.tabs.find(tab => tab.sid === 'sid-b').focused, true)

  await assert.rejects(studio.execute({ op: 'switch', view: VIEW, key: 'key-1', sid: 'sid-陌生' }), /没有这个设备会话/)
  await assert.rejects(studio.execute({ op: 'switch', view: VIEW, key: 'key-2', sid: 'sid-b' }), /没有这个设备会话/)

  // 切回 a，再让 b 在后台自己断掉：只收它自己，不动当前聚焦的那个。
  await studio.execute({ op: 'switch', view: VIEW, key: 'key-1', sid: 'sid-a' })
  studio.end(b, 'denied')
  assert.equal(studio.sessions.has('sid-b'), false, '结束的会话从表里消失')
  assert.equal(studio.active, a, '聚焦不受后台会话结束影响')
  assert.equal(studio.snapshot(VIEW).active.phase, 'active')
})

test('V1.0 路由：带 sid 的操作落在后台会话上，返回它自己的快照', async () => {
  const { studio } = previewStudio()
  const behind = {
    key: 'key-1', view: VIEW, seen: 0, nonce: 'n-2',
    device: { serial: 'R58M999ZZZZ', id: '77', state: 'device' },
    tunnel: { close: async () => {} },
    session: {
      sid: 'sid-behind', saving: Promise.resolve(), live: () => true,
      snapshot: () => ({ phase: 'active', scope: 'preview', remaining: null }),
    },
  }
  studio.sessions.set('sid-behind', behind)
  const focused = studio.active

  assert.equal(studio.pick('sid-behind', 'key-1'), behind, 'sid 命中就路由到那台')
  assert.equal(studio.active, focused, '路由不改聚焦')
  assert.equal(studio.snapshot(VIEW, behind).active.scope, 'preview', '快照描述被点名的那台')
  assert.equal(studio.snapshot(VIEW, behind).tabs.find(tab => tab.sid === 'sid-behind').focused, false)

  // 陌生 sid、或归属对不上：退回聚焦，不劫持到别人的会话。
  assert.equal(studio.pick('sid-不存在', 'key-1'), focused)
  assert.equal(studio.pick('sid-behind', 'key-2'), focused)
  assert.equal(studio.pick(undefined, 'key-1'), focused)
})

// 面板只认「当前聚焦」那台的截图凭证，后台那台点了刷新就报「画面已失效」。
test('V1.0 多设备：后台会话的画面凭证也能取回，聚焦的那台不受影响', () => {
  const { studio } = previewStudio()
  const serial = 'R58M000CCCC'
  const behind = {
    key: 'key-bg', view: VIEW, seen: 0, device: { serial },
    session: {
      sid: 'sid-bg', phase: 'active', scope: 'control', grant: {},
      lease: { signal: new AbortController().signal }, live: () => true, snapshot: () => ({}),
    },
  }
  const token = studio.tickets.issue(serial)
  behind.shot = { token, png: Buffer.from([1, 2, 3]), at: 0 }
  studio.sessions.set('sid-bg', behind)

  assert.notEqual(studio.active, behind, '后台会话不是聚焦的那台')
  assert.deepEqual([...studio.shot(token)], [1, 2, 3], '凭证落在后台会话上也能取回')
  assert.throws(() => studio.shot(token), /画面已失效|画面凭证已失效/, '同一张凭证只能用一次')
})

// 下载链接只带设备 key：后台那台录的屏、导出的文件同样要能下载。
test('V1.0 多设备：后台会话的录制与导出文件也能下载，别的 key 仍被挡', () => {
  const { studio } = previewStudio()
  const behind = {
    key: 'key-bg', view: VIEW, seen: 0, device: { serial: 'R58M000DDDD' },
    records: ['/tmp/sid-behi-abcd1234.mp4'], files: ['/tmp/export-one.txt'],
    session: {
      sid: 'sid-behind', phase: 'active', scope: 'control', grant: {},
      lease: { signal: new AbortController().signal }, live: () => true, snapshot: () => ({}),
    },
  }
  studio.sessions.set('sid-behind', behind)

  assert.equal(studio.download('key-bg', 'sid-behi-abcd1234.mp4'), '/tmp/sid-behi-abcd1234.mp4')
  assert.equal(studio.downloadFile('key-bg', 'export-one.txt'), '/tmp/export-one.txt')
  assert.throws(() => studio.download('key-nope', 'sid-behi-abcd1234.mp4'), /已结束/)
})

// 以前 approval 是 Studio 上的单个对象：准备第二台会把第一台的确认单冲掉。
test('V1.0 多设备：安装确认单按 key 隔离，准备第二台不会让第一台失效', async () => {
  const studio = makeStudio()
  const sha256 = 'b'.repeat(64), signer = 'c'.repeat(64)
  studio.apk = { meta: { packageName: 'dev.dsh.androidassistant', version: '0.1.0', sha256, signer }, read: async () => Buffer.alloc(0) }
  const installed = []
  studio.adb = { ...fakeAdb(), install: async (row) => { installed.push(row.serial) } }
  studio.rows = [
    { key: 'key-a', id: '42', state: 'device', serial: 'SERIAL-A', helper: 'missing' },
    { key: 'key-b', id: '43', state: 'device', serial: 'SERIAL-B', helper: 'missing' },
  ]

  const a = await studio.execute({ op: 'prepare', view: VIEW, key: 'key-a' })
  const b = await studio.execute({ op: 'prepare', view: VIEW, key: 'key-b' })
  assert.notEqual(a.ticket, b.ticket)
  await studio.execute({ op: 'install', view: VIEW, key: 'key-a', ticket: a.ticket })
  assert.deepEqual(installed, ['SERIAL-A'], '第一台的确认单仍然有效，只装到第一台')
})

test('V1.0 授权：登记在册的后台会话同样能过 authorize，陌生的不行', () => {
  const studio = makeStudio()
  const lease = new AbortController()
  const base = { sid: 'sid-bg', phase: 'active', scope: 'preview', grant: {}, lease: { signal: lease.signal },
    live: () => true, snapshot: () => ({}) }
  const behind = { key: 'key-1', view: VIEW, seen: 0, device: { serial: 'R58M000BBBB' }, session: base }
  const focused = { ...behind, session: { ...base, sid: 'sid-front' } }
  studio.sessions.set('sid-bg', behind)
  studio.active = focused

  assert.equal(studio.authorize(behind), lease.signal, '后台会话照样有授权')
  assert.throws(() => studio.authorize({ ...behind, session: { ...base, sid: 'sid-x' } }), /授权预览画面/)
})
test('V1.0 用例历史：按设备落盘，重开 Studio 也能回放', async () => {
  const files = join(tmpdir(), `dsa-hist-${randomUUID().slice(0, 8)}`)
  const studio = new Studio({
    store: fakeStore(), adb: fakeAdb(), windows: true, now: () => 0, files,
    getRelease: async () => ({ meta: { packageName: 'dev.dsh.androidassistant', version: '0.1.0', sha256: 'b'.repeat(64), signer: 'c'.repeat(64) }, read: async () => Buffer.alloc(0) }),
  })
  const entry = { device: { serial: SERIAL }, session: { sid: 'sid-1' } }
  const record = (at, conclusion) => ({ file: 'smoke.json', name: 'smoke', conclusion, passed: 1, total: 1, at, via: 'single', report: { name: `report-${at}.json`, size: 10 }, shots: [`shot-${at}.png`] })

  await studio.archiveAdd(entry, record(100, 'passed'))
  await studio.archiveAdd(entry, record(200, 'failed'))
  assert.deepEqual(entry.caseHistory.map(row => row.at), [200, 100], '新记录在前')
  assert.deepEqual(await studio.archiveList(SERIAL).then(rows => rows.map(row => row.at)), [200, 100])
  assert.deepEqual(await studio.archiveList('别的序列号'), [], '不串到别的设备')

  // 同一份 files 目录重开一个 Studio：历史照样读得到（面板刷新/重启 DSH 的情形）。
  const again = new Studio({
    store: fakeStore(), adb: fakeAdb(), windows: true, now: () => 0, files,
    getRelease: async () => ({ meta: { packageName: 'dev.dsh.androidassistant', version: '0.1.0', sha256: 'b'.repeat(64), signer: 'c'.repeat(64) }, read: async () => Buffer.alloc(0) }),
  })
  const rows = await again.archiveList(SERIAL)
  assert.deepEqual(rows.map(row => row.conclusion), ['failed', 'passed'])
  assert.equal(rows[0].serial, SERIAL, '落盘记录带设备序列号')
})

test('V1.0 并发上限：已连 3 台时第 4 台直接被挡住', async () => {
  const studio = makeStudio()
  const stub = { key: 'k', view: VIEW, device: { serial: 'S' }, session: { sid: 'sid' } }
  for (const sid of ['a', 'b', 'c']) studio.sessions.set(sid, { ...stub })
  await assert.rejects(() => studio.start({ key: 'key-1', serial: SERIAL, id: '42' }, VIEW), /最多同时连 3 台设备/)
  assert.equal(studio.sessions.size, 3, '被挡住的那次不该登记任何会话')
})
