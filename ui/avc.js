// Android screenrecord emits Annex B, not MP4. TCP chunks do not delimit pictures.
const LIMIT = 8 * 1024 * 1024
// 只发射「确定的完整访问单元」：解析器看到下一个 NAL 起始码才切上一帧，
// 缓冲区里最后那一段可能只是 TCP 分片，绝不能提前当一帧交给解码器——截断的
// 关键帧会让 VideoDecoder 直接进入 error 状态，整条流当场结束。等待的代价
// 最多一帧（动起来时 33 ms，静止画面由 screenrecord 自己的 1 帧/秒左右推动）。
export function annexB(emit) {
  let buf = new Uint8Array(65536), used = 0, scan = 0, slice = false, key = false, codec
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
  return { push }
}

export async function decode(response, signal, paint, fail) {
  if (!response.ok || !response.headers.get('content-type')?.startsWith('video/h264')) throw new Error('video unavailable')
  const reader = response.body.getReader()
  let codec, frames = 0, timestamp = 0, needKey = true, dead = false
  // 默认走软件解码（1280×800 软解毫无压力），硬件只在软件失败时再试一次。换解码
  // 器时把刚收到的关键帧原样补投一次，否则静止画面要干等下一个 IDR——那可能
  // 永远不来，表现就是点开投屏后一直黑屏。
  let mode = 'prefer-software'
  let decoder, replay
  const pending = []
  function unit(data, key, at) {
    return new EncodedVideoChunk({ type: key ? 'key' : 'delta', timestamp: at, data })
  }
  function open(acceleration) {
    if (decoder && decoder.state !== 'closed') decoder.close()
    mode = acceleration
    codec = undefined
    needKey = true
    decoder = new VideoDecoder({
      output(frame) {
        frames++
        try { if (!signal.aborted) paint(frame) } catch { fail() } finally { frame.close() }
      },
      error(error) {
        if (dead) return
        const next = mode === 'prefer-software' ? 'no-preference' : null
        if (!next) { dead = true; fail(error); return }
        open(next)
      },
    })
    if (replay) {
      codec = replay.codec
      configure()
      decoder.decode(unit(replay.data, true, replay.at))
      needKey = false
    }
  }
  function configure() {
    const base = { codec, optimizeForLatency: true, hardwareAcceleration: mode }
    // 明确告诉浏览器这是 Annex B，别让它去猜长度前缀。
    try { decoder.configure({ ...base, avc: { format: 'annexb' } }) }
    catch { decoder.configure(base) }
  }
  open('prefer-software')
  const parser = annexB((data, key, profile) => {
    if (dead || !profile || (needKey && !key)) return
    if (codec !== profile) { codec = profile; configure() }
    needKey = false
    timestamp = Math.max(timestamp + 1, Math.round(performance.now() * 1000))
    if (key) replay = { data, codec: profile, at: timestamp }
    pending.push(unit(data, key, timestamp))
  })
  // screenrecord 一次 flush 就是几十个访问单元（开流那一下尤其明显）。以前这里
  // 队列超过 10 就直接抛错拆掉整条流，页面随即退回截图模式——表现就是点了投屏
  // 一两秒后画面消失。现在改成背压：解码器落后就 await 等它，不再丢流；等待期
  // 间 reader 停读，TCP 自然把压力回给 screenrecord，由它自己降速。
  async function drain() {
    while (pending.length && !signal.aborted) {
      if (dead || decoder.state !== 'configured') { pending.length = 0; return }
      if (decoder.decodeQueueSize > 8) { await new Promise(resolve => setTimeout(resolve, 3)); continue }
      decoder.decode(pending.shift())
    }
  }
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read()
      if (done || signal.aborted) break
      parser.push(value)
      await drain()
    }
  } finally {
    pending.length = 0
    if (decoder.state !== 'closed') decoder.close()
    reader.releaseLock()
  }
  // 流读完了却一帧都没解出来：这不算正常结束，交给调用方重开一次。
  if (!signal.aborted && !frames) throw new Error('解码器没有输出画面')
}
