// Android screenrecord emits Annex B, not MP4. TCP chunks do not delimit pictures.
const LIMIT = 8 * 1024 * 1024
export function annexB(emit) {
  let buf = new Uint8Array(65536), used = 0, scan = 0, slice = false, key = false, codec
  function flush() {
    if (!slice) return
    emit(buf.slice(0, used), key, codec)
    used = scan = 0
    slice = key = false
  }
  function push(bytes) {
    if (used + bytes.length > LIMIT) throw new Error('AVC frame limit')
    if (used + bytes.length > buf.length) {
      const next = new Uint8Array(Math.min(LIMIT, Math.max(used + bytes.length, buf.length * 2)))
      next.set(buf); buf = next
    }
    buf.set(bytes, used); used += bytes.length
    while (scan + 4 < used) {
      if (buf[scan] || buf[scan + 1] || buf[scan + 2] !== 1) { scan++; continue }
      const type = buf[scan + 3] & 31
      if (type === 7 && scan + 6 >= used) break
      const vcl = type === 1 || type === 5
      // first_mb_in_slice == 0 begins with a one bit in unsigned Exp-Golomb.
      if (slice && ((vcl && (buf[scan + 4] & 128)) || [6, 7, 8, 9].includes(type))) {
        const cut = scan > 0 && buf[scan - 1] === 0 ? scan - 1 : scan
        emit(buf.slice(0, cut), key, codec)
        buf.copyWithin(0, cut, used); used -= cut; scan -= cut
        slice = key = false
      }
      if (type === 7) codec = 'avc1.' + Array.from(buf.subarray(scan + 4, scan + 7), b => b.toString(16).padStart(2, '0')).join('')
      if (vcl) { slice = true; key ||= type === 5 }
      scan += 4
    }
  }
  return { push, flush }
}

export async function decode(response, signal, paint, fail) {
  if (!response.ok || !response.headers.get('content-type')?.startsWith('video/h264')) throw new Error('video unavailable')
  const reader = response.body.getReader()
  let idle, codec, started = false, timestamp = 0
  const decoder = new VideoDecoder({
    output(frame) {
      try { if (!signal.aborted) paint(frame) } catch { fail() } finally { frame.close() }
    }, error: fail,
  })
  const parser = annexB((data, key, profile) => {
    if (!profile || (!started && !key)) return
    if (profile !== codec) {
      decoder.configure({ codec: profile, optimizeForLatency: true })
      codec = profile
    }
    if (decoder.decodeQueueSize > 10) throw new Error('decoder backlog')
    started = true
    timestamp = Math.max(timestamp + 1, Math.round(performance.now() * 1000))
    decoder.decode(new EncodedVideoChunk({ type: key ? 'key' : 'delta', timestamp, data }))
  })
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read()
      if (done || signal.aborted) break
      clearTimeout(idle)
      parser.push(value)
      // A still screen may not produce another access unit for several seconds.
      idle = setTimeout(() => { try { parser.flush() } catch { fail() } }, 120)
    }
  } finally {
    clearTimeout(idle)
    if (decoder.state !== 'closed') decoder.close()
    reader.releaseLock()
  }
}
