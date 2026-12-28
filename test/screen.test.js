import { test } from 'node:test'
import assert from 'node:assert/strict'
import { escapeText, mapPoint, parseFrame, Tickets, KEYS } from '../lib/screen.js'

// V0.2a preview helpers. Everything that decides whether a tap lands on the
// right pixel lives here, so these run without a phone or ADB.

function png(width, height) {
  const head = Buffer.alloc(33)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(head, 0)
  head.writeUInt32BE(13, 8)
  head.write('IHDR', 12, 'ascii')
  head.writeUInt32BE(width, 16)
  head.writeUInt32BE(height, 20)
  return head
}

test('S1: frame size comes from IHDR, junk is refused', () => {
  assert.deepEqual(parseFrame(png(1080, 2400)), { width: 1080, height: 2400 })
  assert.throws(() => parseFrame(Buffer.alloc(0)), /不完整/)
  assert.throws(() => parseFrame(Buffer.alloc(64)), /无法识别/)
  const wrong = png(1080, 2400)
  wrong.write('IHDX', 12, 'ascii')
  assert.throws(() => parseFrame(wrong), /无法识别/)
  const huge = png(9000, 100)
  assert.throws(() => parseFrame(huge), /尺寸异常/)
})

test('S2: normalized points map to clamped device pixels', () => {
  const size = { width: 1080, height: 2400 }
  assert.deepEqual(mapPoint({ nx: 0, ny: 0 }, size), { x: 0, y: 0 })
  assert.deepEqual(mapPoint({ nx: 0.5, ny: 0.5 }, size), { x: 540, y: 1200 })
  assert.deepEqual(mapPoint({ nx: 1, ny: 1 }, size), { x: 1079, y: 2399 })
  assert.throws(() => mapPoint({ nx: 1.2, ny: 0.5 }, size), /坐标无效/)
  assert.throws(() => mapPoint({ nx: Number.NaN, ny: 0.5 }, size), /坐标无效/)
  assert.throws(() => mapPoint({ nx: 0.5, ny: 0.5 }, {}), /尚未就绪/)
})

test('S3: text is restricted to shell-safe characters and spaces travel as %s', () => {
  assert.equal(escapeText('hello world'), 'hello%sworld')
  assert.equal(escapeText('a.b_c:d@e/f+g-h'), 'a.b_c:d@e/f+g-h')
  assert.throws(() => escapeText(''), /请输入/)
  assert.throws(() => escapeText('中文'), /只支持/)
  assert.throws(() => escapeText("a'b"), /只支持/)
  assert.throws(() => escapeText('a'.repeat(201)), /最多/)
  assert.equal(KEYS.has('POWER'), false, 'power is deliberately not exposed')
})

test('S4: a ticket is single-use, serial-bound and expires', async () => {
  const tickets = new Tickets()
  const token = tickets.issue('serial-a')
  assert.equal(tickets.consume(token, 'serial-b'), false, 'wrong serial is refused')
  assert.equal(tickets.consume(token, 'serial-a'), false, 'the failed attempt already burned it')

  const second = tickets.issue('serial-a')
  assert.equal(tickets.consume(second, 'serial-a'), true)
  assert.equal(tickets.consume(second, 'serial-a'), false, 'never reusable')

  const stale = tickets.issue('serial-a')
  const realNow = Date.now
  try {
    Date.now = () => realNow() + 60000
    assert.equal(tickets.consume(stale, 'serial-a'), false, 'expired tickets are refused')
  } finally { Date.now = realNow }

  assert.equal(tickets.consume('not-a-uuid', 'serial-a'), false)
})
