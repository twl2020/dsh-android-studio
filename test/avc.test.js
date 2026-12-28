import test from 'node:test'
import assert from 'node:assert/strict'
import { annexB, decode } from '../ui/avc.js'

test('Annex B across every chunk boundary: SPS/PPS, multi-slice IDR, delta and a held-back tail', () => {
  const first = [0,0,0,1,103,100,0,42,0,0,1,104,42,0,0,1,101,128,7,0,0,1,101,64,9]
  const delta = [0,0,0,1,65,128,8]
  const next = [0,0,1,65,128,9]
  const data = Uint8Array.from([...first,...delta])
  for (let n = 1; n <= data.length; n++) {
    const frames = []
    const parser = annexB((bytes, key, codec) => frames.push([[...bytes], key, codec]))
    for (let i = 0; i < data.length; i += n) parser.push(data.slice(i,i+n))
    // The last access unit may still be missing bytes: it is held until the next
    // one starts, never handed to the decoder half-written.
    assert.deepEqual(frames, [[first,true,'avc1.64002a']])
    parser.push(Uint8Array.from(next))
    assert.deepEqual(frames, [[first,true,'avc1.64002a'],[delta,false,'avc1.64002a']])
  }
})

test('a truncated keyframe is never emitted as a frame', () => {
  const head = Uint8Array.from([0,0,0,1,103,100,0,50,0,0,1,104,42,0,0,1,101,128,7,0])
  const frames = []
  const parser = annexB((bytes, key) => frames.push([bytes.length, key]))
  parser.push(head)
  assert.deepEqual(frames, [], 'SPS/PPS alone is not a picture')
  parser.push(Uint8Array.from([0]))
  assert.deepEqual(frames, [], 'still inside the same key picture')
})

test('reject non-video responses and limit malformed video input', async () => {
  await assert.rejects(decode(Response.json({}), new AbortController().signal), /unavailable/)
  assert.throws(() => annexB(() => {}).push(new Uint8Array(8388609)), /limit/)
})
