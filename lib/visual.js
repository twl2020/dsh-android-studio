/**
 * Visual regression for case screenshots: compare two evidence PNGs pixel by
 * pixel and produce a diff image where changed pixels are painted red on a
 * dimmed copy of the newer frame.
 *
 * Big frames are sampled down to SAMPLE pixels on the long side before the
 * comparison — an 2880×1800 screenshot has 5.2M pixels and we only need to
 * know *whether* something moved, not its exact area. The diff image keeps the
 * same sampled grid so it stays cheap to look at and to download.
 */
import { decodePng, encodePng } from './png.js'

const SAMPLE = 900
// A channel has to move by more than this to count: JPEG-like noise and
// anti-aliasing on the phone compositor are not regressions.
const THRESHOLD = 8

function sample({ width, height, data }) {
  const step = Math.max(1, Math.ceil(Math.max(width, height) / SAMPLE))
  const w = Math.ceil(width / step)
  const h = Math.ceil(height / step)
  const out = new Uint8Array(w * h * 4)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const src = ((y * step) * width + x * step) * 4
      const dst = (y * w + x) * 4
      out[dst] = data[src]
      out[dst + 1] = data[src + 1]
      out[dst + 2] = data[src + 2]
      out[dst + 3] = data[src + 3]
    }
  }
  return { width: w, height: h, data: out }
}

/**
 * Compare `basePng` (older) with `nextPng` (newer).
 *
 * Returns `{ ratio, changed, total, width, height, mismatch, reason, diff }`
 * where `diff` is a PNG buffer (null when the frames cannot be compared).
 * Sizes that differ count as a full mismatch: a rotated or resized frame is a
 * regression by itself and pairing pixels would be lying.
 */
export function compareShots(basePng, nextPng) {
  let base
  let next
  try {
    base = sample(decodePng(basePng))
    next = sample(decodePng(nextPng))
  } catch (error) {
    return { ratio: null, changed: 0, total: 0, mismatch: true, reason: error.message, diff: null }
  }
  if (base.width !== next.width || base.height !== next.height) {
    return {
      ratio: 1, changed: 0, total: 0, mismatch: true,
      reason: `两次截图尺寸不同（${base.width}×${base.height} / ${next.width}×${next.height}）`,
      diff: null, width: next.width, height: next.height,
    }
  }
  const total = base.width * base.height
  const data = new Uint8Array(next.data.length)
  let changed = 0
  for (let i = 0; i < total; i++) {
    const at = i * 4
    const delta = Math.max(
      Math.abs(base.data[at] - next.data[at]),
      Math.abs(base.data[at + 1] - next.data[at + 1]),
      Math.abs(base.data[at + 2] - next.data[at + 2]),
    )
    const moved = delta > THRESHOLD
    if (moved) changed++
    // Unchanged pixels are dimmed so the red marks are easy to spot.
    data[at] = moved ? 255 : next.data[at] >> 2
    data[at + 1] = moved ? 0 : next.data[at + 1] >> 2
    data[at + 2] = moved ? 0 : next.data[at + 2] >> 2
    data[at + 3] = 255
  }
  return {
    ratio: total ? changed / total : 0,
    changed,
    total,
    width: next.width,
    height: next.height,
    mismatch: false,
    reason: '',
    diff: encodePng({ width: next.width, height: next.height, data }),
  }
}
