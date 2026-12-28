import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { Session } from '../lib/session.js'

// T03 attribution: a phone-initiated stop must not read as a local stop.
// Drives Session.accept with a fake transport; no TLS or phone is touched.
function fakeSession(phase) {
  const socket = new EventEmitter()
  socket.write = () => true
  socket.destroy = () => {}
  const reasons = []
  const session = new Session({
    socket, hostPin: 'p', pin: 'a'.repeat(64), host: 'DSH', known: true,
    remember: async () => ({ id: 'd' }), onEnd: reason => reasons.push(reason), now: () => 0,
  })
  session.phase = phase
  return { session, reasons }
}

test('T03: peer stop while active is peer-stopped', () => {
  const { session, reasons } = fakeSession('active')
  session.accept({ type: 'stopped' })
  assert.deepEqual(reasons, ['peer-stopped'])
})

test('T03: peer stop confirming a local stop stays stopped', () => {
  const { session, reasons } = fakeSession('stopping')
  session.accept({ type: 'stopped' })
  assert.deepEqual(reasons, ['stopped'])
})

test('T03: other end frames keep their own reason', () => {
  const { session, reasons } = fakeSession('active')
  session.accept({ type: 'denied' })
  assert.deepEqual(reasons, ['denied'])
})

test('unknown requests and mismatched phone grants fail closed', () => {
  const target = 'dev.dsh.androidassistant'
  for (const scope of ['control', 'selfcheck', undefined]) {
    const { session, reasons } = fakeSession('bound')
    assert.throws(() => session.request(target, 'all'), /未知/)
    session.request(target, 'preview')
    session.accept({ type: 'granted', actor: 'human', ttl: 0, target, scope,
      grant: '11111111-1111-4111-8111-111111111111' })
    assert.deepEqual(reasons, ['protocol'])
    assert.equal(session.grant, undefined)
  }
})

// 手机被系统挂起时会连着几十秒发不出心跳；这段时间不能判失联，等它醒来。
function clocked(phase) {
  let time = 0
  const socket = new EventEmitter()
  socket.write = () => true
  socket.destroy = () => {}
  const reasons = []
  const session = new Session({
    socket, hostPin: 'p', pin: 'a'.repeat(64), host: 'DSH', known: true,
    remember: async () => ({ id: 'd' }), onEnd: reason => reasons.push(reason), now: () => time,
  })
  session.phase = phase
  // 授权会话的 until 是不限时（Infinity）；默认的 until 只是 60 秒同意窗口，
  // 拿它当「会话还没到期」会让静默用例在 70 秒时被 expired 抢先结束。
  if (phase === 'active') session.until = Number.POSITIVE_INFINITY
  return { session, reasons, advance: ms => { time += ms } }
}

test('会话在手机静默十秒后仍然存活', () => {
  const { session, reasons, advance } = clocked('active')
  advance(10_000)
  assert.equal(session.live(), true)
  assert.equal(session.stalled, 10_000, '静默超过一个心跳周期应记下 stalled')
  assert.deepEqual(reasons, [])
})

test('手机冻结一分钟后仍然存活，五分钟才判定失联', () => {
  const { session, reasons, advance } = clocked('active')
  // 实测 MIUI 冻结一次 65–71 秒，这条用例对齐真实量级。
  advance(70_000)
  assert.equal(session.live(), true)
  assert.equal(session.stalled, 70_000)
  advance(240_000)
  assert.equal(session.live(), false)
  assert.deepEqual(reasons, ['lost'])
})

test('手机心跳持续时租约自动续期，盯着一小时也不会自然到期', () => {
  const { session, reasons, advance } = clocked('active')
  for (let minute = 0; minute < 60; minute += 1) {
    advance(60_000)
    session.accept({ type: 'ping' })
    assert.equal(session.live(), true, `第 ${minute + 1} 分钟应仍然存活`)
  }
  assert.deepEqual(reasons, [], '只有停止、失去心跳或卸载才该结束会话')
})

// 授权本身不带期限：剩下多久不再由时间决定，面板要据 remaining=null 显示「不限时」。
test('授权不限时：面板拿不到剩余秒数，只有停止或失联能结束会话', () => {
  const { session, reasons, advance } = clocked('active')
  assert.equal(session.snapshot().remaining, null)
  advance(8 * 60 * 60 * 1000)
  session.accept({ type: 'ping' })
  assert.equal(session.live(), true)
  assert.equal(session.snapshot().remaining, null)
  assert.deepEqual(reasons, [])
})

test('暂停后可以继续：再发一次 request，范围与目标沿用原会话', () => {
  const target = 'dev.dsh.androidassistant'
  const frames = []
  const socket = new EventEmitter()
  socket.write = (line) => { frames.push(JSON.parse(String(line))); return true }
  socket.destroy = () => {}
  const session = new Session({
    socket, hostPin: 'p', pin: 'a'.repeat(64), host: 'DSH', known: true,
    remember: async () => ({ id: 'd' }), onEnd: () => {}, now: () => 0,
  })
  session.phase = 'active'
  session.target = target
  session.scope = 'control'
  session.pause()
  assert.equal(session.phase, 'paused')
  session.resume()
  assert.equal(session.phase, 'requesting')
  const last = frames.at(-1)
  assert.equal(last.type, 'request')
  assert.equal(last.target, target)
  assert.equal(last.scope, 'control')
  assert.equal(last.ttl, 0)
  // 已经暂停以外的状态不能再「继续」，免得把 active 会话打回征询。
  session.phase = 'active'
  assert.throws(() => session.resume(), /授权状态不允许/)
})
