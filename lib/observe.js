/**
 * Geometry for the model-facing observe tool: crop a decoded RGBA frame to a
 * normalized region and box-average it down to a maximum side. Pure functions
 * with no I/O, so the tool and its tests share one implementation.
 *
 * Box averaging (not nearest neighbour) keeps game UI text legible after the
 * downscale; the cost is O(pixels) per call, which one observation can pay.
 */

const clamp01 = value => Math.min(1, Math.max(0, value))

/** Crop `{ width, height, data }` (RGBA8) to the normalized rectangle. */
export function cropFrame(image, region) {
  const { width, height, data } = image
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new Error('画面尺寸无效。')
  }
  const x0 = Math.round(clamp01(region.x) * width)
  const y0 = Math.round(clamp01(region.y) * height)
  const x1 = Math.min(width, Math.round(clamp01(region.x + region.width) * width))
  const y1 = Math.min(height, Math.round(clamp01(region.y + region.height) * height))
  if (x1 - x0 < 1 || y1 - y0 < 1) throw new Error('区域太小，裁不出画面。')
  const out = new Uint8Array((x1 - x0) * (y1 - y0) * 4)
  for (let y = y0; y < y1; y++) {
    out.set(data.subarray((y * width + x0) * 4, (y * width + x1) * 4), (y - y0) * (x1 - x0) * 4)
  }
  return { width: x1 - x0, height: y1 - y0, data: out }
}

/** Box-average downscale: every output pixel averages the source block it covers. */
export function boxDownscale(image, maxSide) {
  const { width, height, data } = image
  const longest = Math.max(width, height)
  if (longest <= maxSide) return { width, height, data }
  const scale = longest / maxSide
  const outW = Math.max(1, Math.round(width / scale))
  const outH = Math.max(1, Math.round(height / scale))
  const out = new Uint8Array(outW * outH * 4)
  for (let oy = 0; oy < outH; oy++) {
    const y0 = Math.floor(oy * height / outH)
    const y1 = Math.max(y0 + 1, Math.floor((oy + 1) * height / outH))
    for (let ox = 0; ox < outW; ox++) {
      const x0 = Math.floor(ox * width / outW)
      const x1 = Math.max(x0 + 1, Math.floor((ox + 1) * width / outW))
      let r = 0
      let g = 0
      let b = 0
      let a = 0
      let n = 0
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const at = (y * width + x) * 4
          r += data[at]
          g += data[at + 1]
          b += data[at + 2]
          a += data[at + 3]
          n++
        }
      }
      const at = (oy * outW + ox) * 4
      out[at] = Math.round(r / n)
      out[at + 1] = Math.round(g / n)
      out[at + 2] = Math.round(b / n)
      out[at + 3] = Math.round(a / n)
    }
  }
  return { width: outW, height: outH, data: out }
}

/** Crop (optional region) then downscale to maxSide; the observation pipeline. */
export function observeFrame(image, region, maxSide) {
  const cropped = region ? cropFrame(image, region) : image
  return boxDownscale(cropped, maxSide)
}
