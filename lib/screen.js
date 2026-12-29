import { randomUUID } from 'node:crypto'

// V0.2a single-shot preview. `adb exec-out screencap -p` is the only capture
// path here: it needs no root, no MediaProjection consent dialog and no extra
// binary channel, so it stays inside the transport we already authenticated.
// A full 2880×1800 PNG costs ~2.5 s on the device and the wire, so this is a
// diagnostic snapshot (one frame per refresh), never a video mirror.

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
export const MAX_FRAME = 8 * 1024 * 1024
// A frame is the picture the user is looking at, so it stays a valid coordinate
// reference for a while; past this window the phone may have rotated, changed
// app or gone to sleep and the click would land somewhere else.
export const FRAME_TTL = 10000
export const KEYS = new Set(['BACK', 'HOME', 'RECENTS', 'ENTER', 'DEL', 'WAKEUP'])
export const TICKET_TTL = 15000

/** PNG dimensions straight from IHDR, so one capture yields both pixels and size. */
export function parseFrame(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 33) throw new Error('画面数据不完整，请重试')
  if (bytes.length > MAX_FRAME) throw new Error('画面数据过大，请重试')
  if (!bytes.subarray(0, 8).equals(PNG_SIGNATURE)) throw new Error('画面格式无法识别，请更新本插件')
  if (bytes.readUInt32BE(8) !== 13 || bytes.toString('ascii', 12, 16) !== 'IHDR') throw new Error('画面格式无法识别，请更新本插件')
  const width = bytes.readUInt32BE(16)
  const height = bytes.readUInt32BE(20)
  if (width < 1 || height < 1 || width > 8192 || height > 8192) throw new Error('画面尺寸异常，请重试')
  return { width, height }
}

/**
 * Screen-normalized coordinates (0..1 over the *displayed* image) become device
 * pixels. The PNG already carries the current rotation, so a point maps the
 * same way for 0/90/180/270 and no rotation maths belongs here.
 */
export function mapPoint(point, size) {
  const { nx, ny } = point ?? {}
  const { width, height } = size ?? {}
  if (!Number.isFinite(nx) || !Number.isFinite(ny) || nx < 0 || nx > 1 || ny < 0 || ny > 1) {
    throw new Error('操作坐标无效，请重新点击画面')
  }
  if (!(width > 0) || !(height > 0)) throw new Error('画面尚未就绪，请稍后再操作')
  const x = Math.min(width - 1, Math.max(0, Math.round(nx * width)))
  const y = Math.min(height - 1, Math.max(0, Math.round(ny * height)))
  return { x, y }
}

/**
 * `adb shell input text` re-splits its arguments on the remote shell, so the
 * text is restricted to characters that survive without quoting; spaces travel
 * as %s, the one escape `input text` itself defines.
 */
export function escapeText(text) {
  if (typeof text !== 'string' || text.length === 0) throw new Error('请输入要发送的文字')
  if (text.length > 200) throw new Error('一次最多发送 200 个字符')
  if (!/^[A-Za-z0-9 ._:@/+-]+$/.test(text)) throw new Error('文字只支持英文字母、数字和空格及 . _ : @ / + -')
  return text.replaceAll(' ', '%s')
}

/** One-shot tickets for the <img> stream: the frame channel takes no headers. */
export class Tickets {
  #live = new Map()

  issue(serial) {
    const token = randomUUID()
    const expires = Date.now() + TICKET_TTL
    this.#live.set(token, { serial, expires })
    for (const [key, value] of this.#live) if (value.expires < Date.now()) this.#live.delete(key)
    return token
  }

  /** Consumes the ticket: the same token never opens a second stream. */
  consume(token, serial) {
    if (typeof token !== 'string' || token.length !== 36) return false
    const entry = this.#live.get(token)
    this.#live.delete(token)
    return Boolean(entry && entry.serial === serial && entry.expires >= Date.now())
  }

  clear() {
    this.#live.clear()
  }

  /** Drops one ticket without touching the rest (multi-device: one grant aborting
   *  should not invalidate the other device's pending frame). */
  drop(token) {
    this.#live.delete(token)
  }
}
