import assert from 'node:assert/strict'
import { test } from 'node:test'
import { decodePng, encodePng } from '../lib/png.js'
import { compareShots } from '../lib/visual.js'

function frame(width, height, rgba) {
  const data = new Uint8Array(width * height * 4)
  for (let i = 0; i < width * height; i++) data.set(rgba, i * 4)
  return { width, height, data }
}

test('PNG：编码再解码，像素逐个对得上', () => {
  const source = frame(3, 2, [10, 20, 30, 255])
  source.data[0] = 200
  source.data[7] = 128
  const png = encodePng(source)
  assert.equal(png[0], 0x89)
  const back = decodePng(png)
  assert.equal(back.width, 3)
  assert.equal(back.height, 2)
  assert.deepEqual([...back.data], [...source.data])
})

test('PNG：不是 PNG 或者缺数据时给出可读的原因', () => {
  assert.throws(() => decodePng(Buffer.from('not a png at all, definitely not')), /不是一张 PNG/)
  const head = Buffer.alloc(33)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(head, 0)
  head.writeUInt32BE(13, 8)
  head.write('IHDR', 12, 'ascii')
  head.writeUInt32BE(8, 16)
  head.writeUInt32BE(8, 20)
  assert.throws(() => decodePng(head), /缺少尺寸或像素数据/)
})

test('视觉回归：同一张图差异为 0，改一个像素就能量出来', () => {
  const same = encodePng(frame(10, 10, [0, 0, 0, 255]))
  const dirty = frame(10, 10, [0, 0, 0, 255])
  dirty.data.set([255, 0, 0, 255], (3 * 10 + 4) * 4)
  const result = compareShots(same, encodePng(dirty))
  assert.equal(result.mismatch, false)
  assert.equal(result.changed, 1)
  assert.equal(result.total, 100)
  assert.equal(result.ratio, 0.01)
  assert.equal(compareShots(same, same).ratio, 0, '一样的截图差异是 0')
  assert.ok(result.diff.length > 0, '差异图也是一张 PNG')
  assert.equal(decodePng(result.diff).width, 10)
})

test('视觉回归：尺寸不同算整体不一致，不能比就直说', () => {
  const small = encodePng(frame(4, 4, [0, 0, 0, 255]))
  const big = encodePng(frame(5, 4, [0, 0, 0, 255]))
  const result = compareShots(small, big)
  assert.equal(result.mismatch, true)
  assert.equal(result.ratio, 1)
  assert.match(result.reason, /尺寸不同/)
  assert.equal(result.diff, null)
  const broken = compareShots(small, Buffer.from('garbage garbage garbage garbage'))
  assert.equal(broken.ratio, null)
  assert.match(broken.reason, /不是一张 PNG/)
})
