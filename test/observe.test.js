import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { boxDownscale, cropFrame, observeFrame } from '../lib/observe.js'

// A 4×2 RGBA image: left half red, right half blue.
function sample() {
  const data = new Uint8Array(4 * 2 * 4)
  for (let y = 0; y < 2; y++) {
    for (let x = 0; x < 4; x++) {
      const at = (y * 4 + x) * 4
      if (x < 2) { data[at] = 255; data[at + 3] = 255 } else { data[at + 2] = 255; data[at + 3] = 255 }
    }
  }
  return { width: 4, height: 2, data }
}

test('observe：整幅不裁剪不缩放时原样返回', () => {
  const image = sample()
  const out = observeFrame(image, undefined, 960)
  assert.equal(out.width, 4)
  assert.equal(out.height, 2)
  assert.equal(out.data, image.data)
})

test('observe：region 裁剪按归一化坐标取像素', () => {
  const out = observeFrame(sample(), { x: 0.5, y: 0, width: 0.5, height: 1 }, 960)
  assert.equal(out.width, 2)
  assert.equal(out.height, 2)
  // Right half is blue: first pixel must be blue, not red.
  assert.equal(out.data[0], 0)
  assert.equal(out.data[2], 255)
})

test('observe：裁剪区域太小直接报错', () => {
  assert.throws(() => observeFrame(sample(), { x: 0, y: 0, width: 0.1, height: 1 }, 960), /区域太小/)
})

test('observe：box 平均把色块按面积混合，长边缩到 maxSide', () => {
  // 2×2 red / 2×2 blue block, downscale to 1×1 → pure mid-mix of both halves.
  const data = new Uint8Array(4 * 4 * 4)
  for (let y = 0; y < 4; y++) {
    for (let x = 0; x < 4; x++) {
      const at = (y * 4 + x) * 4
      if (x < 2) data[at] = 255
      else data[at + 2] = 255
      data[at + 3] = 255
    }
  }
  const out = boxDownscale({ width: 4, height: 4, data }, 1)
  assert.equal(out.width, 1)
  assert.equal(out.height, 1)
  assert.equal(out.data[0], 128)
  assert.equal(out.data[2], 128)
  assert.equal(out.data[3], 255)
})

test('observe：maxSide 不小于最长边时不缩放', () => {
  const image = sample()
  const out = boxDownscale(image, 4)
  assert.equal(out.width, 4)
  assert.equal(out.height, 2)
  assert.equal(out.data, image.data)
})
