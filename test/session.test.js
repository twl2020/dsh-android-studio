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
    session.accept({ type: 'granted', actor: 'human', ttl: 900, target, scope,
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
  return { session, reasons, advance: ms => { time += ms } }
}

test('会话在手机静默十秒后仍然存活', () => {
  const { session, reasons, advance } = clocked('active')
  advance(10_000)
  assert.equal(session.live(), true)
  assert.equal(session.stalled, 10_000, '静默超过一个心跳周期应记下 stalled')
  assert.deepEqual(reasons, [])
})

test('手机静默三十秒后才判定失联', () => {
  const { session, reasons, advance } = clocked('active')
  advance(15_000)
  assert.equal(session.live(), true)
  advance(16_000)
  assert.equal(session.live(), false)
  assert.deepEqual(reasons, ['lost'])
})
