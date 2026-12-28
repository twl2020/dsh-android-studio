import test from 'node:test'
import assert from 'node:assert/strict'
import { point, finish } from '../ui/gesture.js'

const box = { left: 10, top: 20, width: 400, height: 400 }
const frame = { width: 100, height: 200 }
test('portrait contains pillarboxes and maps visible corners', () => {
  assert.equal(point(box, frame, 109, 20), null)
  assert.equal(point(box, frame, 311, 220), null)
  assert.deepEqual(point(box, frame, 110, 20), { nx: 0, ny: 0 })
  assert.deepEqual(point(box, frame, 310, 420), { nx: 1, ny: 1 })
})
test('landscape excludes letterboxes and zero-sized views', () => {
  const wide = { width: 200, height: 100 }
  assert.equal(point(box, wide, 210, 119), null)
  assert.equal(point(box, wide, 210, 321), null)
  assert.deepEqual(point(box, wide, 110, 270), { nx: .25, ny: .75 })
  assert.equal(point({ ...box, width: 0 }, wide, 10, 220), null)
})
test('release must match pointer, frame, layout and visible content', () => {
  const start = { id: 1, box, frame }
  assert.deepEqual(finish(start, 1, box, frame, 210, 220), { nx: .5, ny: .5 })
  assert.equal(finish(start, 2, box, frame, 210, 220), null)
  assert.equal(finish(start, 1, box, { ...frame }, 210, 220), null)
  assert.equal(finish(start, 1, { ...box, width: 401 }, frame, 210, 220), null)
  assert.equal(finish(start, 1, box, frame, 11, 220), null)
})
