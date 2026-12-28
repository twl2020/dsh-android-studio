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
