/**
 * Minimal PNG codec for evidence screenshots.
 *
 * Only what `adb exec-out screencap -p` and our own encoder produce: 8-bit
 * samples, no interlacing, colour types 0/2/4/6. Anything else is rejected
 * with a readable reason instead of being half-decoded — the caller decides
 * whether a missing diff is acceptable.
 */
import { deflateSync, inflateSync } from 'node:zlib'

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function paeth(a, b, c) {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a
  if (pb <= pc) return b
  return c
}

/** Decode a PNG buffer into `{ width, height, data }` where data is RGBA8. */
export function decodePng(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 33 || !buf.subarray(0, 8).equals(SIGNATURE)) {
    throw new Error('不是一张 PNG 图片。')
  }
  let width = 0
  let height = 0
  let depth = 0
  let colorType = 0
  let interlace = 0
  const parts = []
  for (let at = 8; at + 8 <= buf.length;) {
    const length = buf.readUInt32BE(at)
    const type = buf.toString('ascii', at + 4, at + 8)
    const from = at + 8
    const to = from + length
    if (to + 4 > buf.length) throw new Error('PNG 数据被截断。')
    if (type === 'IHDR') {
      width = buf.readUInt32BE(from)
      height = buf.readUInt32BE(from + 4)
      depth = buf[from + 8]
      colorType = buf[from + 9]
      interlace = buf[from + 12]
    } else if (type === 'IDAT') {
      parts.push(buf.subarray(from, to))
    } else if (type === 'IEND') {
      break
    }
    at = to + 4
  }
  if (!width || !height || !parts.length) throw new Error('PNG 缺少尺寸或像素数据。')
  if (depth !== 8) throw new Error(`只支持 8 位色深的 PNG（这张是 ${depth} 位）。`)
  if (interlace !== 0) throw new Error('不支持隔行扫描的 PNG。')
  const channels = { 0: 1, 2: 3, 4: 2, 6: 4 }[colorType]
  if (!channels) throw new Error(`不支持的 PNG 颜色类型 ${colorType}。`)

  const raw = inflateSync(Buffer.concat(parts))
  const stride = width * channels
  if (raw.length < height * (stride + 1)) throw new Error('PNG 像素数据长度不对。')
  const out = new Uint8Array(width * height * 4)
  const prev = new Uint8Array(stride)
  const line = new Uint8Array(stride)
  let at = 0
  for (let y = 0; y < height; y++) {
    const filter = raw[at++]
    line.set(raw.subarray(at, at + stride))
    at += stride
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? line[x - channels] : 0
      const b = prev[x]
      const c = x >= channels ? prev[x - channels] : 0
      const value = line[x]
      if (filter === 0) continue
      else if (filter === 1) line[x] = (value + a) & 0xff
      else if (filter === 2) line[x] = (value + b) & 0xff
      else if (filter === 3) line[x] = (value + ((a + b) >> 1)) & 0xff
      else if (filter === 4) line[x] = (value + paeth(a, b, c)) & 0xff
      else throw new Error(`PNG 使用了未知的行过滤 ${filter}。`)
    }
    for (let x = 0; x < width; x++) {
      const src = x * channels
      const dst = (y * width + x) * 4
      if (channels === 1) {
        out[dst] = out[dst + 1] = out[dst + 2] = line[src]
        out[dst + 3] = 255
      } else if (channels === 2) {
        out[dst] = out[dst + 1] = out[dst + 2] = line[src]
        out[dst + 3] = line[src + 1]
      } else if (channels === 3) {
        out[dst] = line[src]
        out[dst + 1] = line[src + 1]
        out[dst + 2] = line[src + 2]
        out[dst + 3] = 255
      } else {
        out[dst] = line[src]
        out[dst + 1] = line[src + 1]
        out[dst + 2] = line[src + 2]
        out[dst + 3] = line[src + 3]
      }
    }
    prev.set(line)
  }
  return { width, height, data: out }
}

function chunk(type, body) {
  const head = Buffer.alloc(8)
  head.writeUInt32BE(body.length, 0)
  head.write(type, 4, 'ascii')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body])) >>> 0, 0)
  return Buffer.concat([head, body, crc])
}

let table
function crc32(buf) {
  if (!table) {
    table = new Int32Array(256)
    for (let n = 0; n < 256; n++) {
      let c = n
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      table[n] = c
    }
  }
  let crc = -1
  for (const byte of buf) crc = table[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  return crc ^ -1
}

/** Encode `{ width, height, data }` (RGBA8) as an RGBA PNG. */
export function encodePng({ width, height, data }) {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  const stride = width * 4
  const raw = Buffer.alloc((stride + 1) * height)
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0
    Buffer.from(data.buffer, data.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1)
  }
  return Buffer.concat([
    SIGNATURE,
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 6 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
}
