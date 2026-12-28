import { connect } from 'node:tls'
import { randomUUID } from 'node:crypto'
import { sha256 } from './apk.js'
import { digestPattern, uuidPattern } from './identity.js'

export const packagePattern = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/
const INTERVAL = 2000
const DEAD = 3 * INTERVAL
// 手机端被系统冻结/休眠时不会发心跳，但会话本身还活着。等它醒来的上限，
// 与 DEAD（请求/停止确认的等待上限）分开，免得一次短暂冻结就判失联。
// 实测被 MIUI 挂起时一次冻结就有 65–71 秒（进程整体不调度），
// 容差必须盖住整段「手机在别的应用里」的时间，而不是几秒钟。
const SILENCE = 300000
const CONSENT = 60000
// ttl 0 = 授权不限时。授权的结束只剩三条路：手机点「立即停止」、电脑端停止、
// 心跳断掉（SILENCE）。时间本身不再能让一次授权失效。
const SCOPE = Object.freeze({ actor: 'human', ttl: 0 })
// 授权截止时刻：不限时就是「永不」（注意 this.lease 是 AbortController，同名不同物）。
const deadline = (at) => (SCOPE.ttl ? at + SCOPE.ttl * 1000 : Number.POSITIVE_INFINITY)
const scopes = new Set(['selfcheck', 'preview', 'control'])
const END = new Set(['denied', 'expired', 'stopped', 'forgotten'])
const decoder = new TextDecoder('utf-8', { fatal: true })

export function shortCode(sid, host, phone) {
  return sha256(`dsh-v1|${sid}|${host}|${phone}`).slice(0, 8).toUpperCase()
}

// This link deliberately uses a per-installation trust anchor rather than a
// public CA. No application bytes are exchanged until the certificate matches
// the shell-only provider of the already verified, signed helper APK.
export function dial({ secureContext, port, pin, signal }) {
  if (!digestPattern.test(pin) || !Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error('助手身份或端口无效。')
  }
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    const socket = connect({ host: '127.0.0.1', port, secureContext, rejectUnauthorized: false, signal })
    const timeout = setTimeout(() => fail(), 6000)
    const cleanup = () => {
      clearTimeout(timeout)
      socket.off('close', fail)
      socket.off('error', fail)
    }
    function fail() {
      cleanup()
      socket.destroy()
      reject(new Error('安全连接未建立。请在手机上重新开启助手，并检查是否已绑定其他电脑。'))
    }
    socket.once('error', fail).once('close', fail)
    socket.once('secureConnect', () => {
      try {
        const cert = socket.getPeerX509Certificate()
        const local = socket.getX509Certificate()
        const now = Date.now()
        if (!cert || !local || socket.getProtocol() !== 'TLSv1.3' || sha256(cert.raw) !== pin ||
            !cert.verify(cert.publicKey) || ![cert, local].every(c => c.validFromDate <= now && c.validToDate > now)) {
          return fail()
        }
        socket.setNoDelay(true)
        const hostPin = sha256(local.raw)
        cleanup()
        resolve({ socket, hostPin })
      } catch { fail() }
    })
  })
}

// A jump forward or resume from sleep expires leases. Winding the wall clock
// backwards never extends one, even after a previous forward jump.
export function elapsedClock() {
  let wall = Date.now(), mono = performance.now(), elapsed = 0
  return () => {
    const w = Date.now(), m = performance.now()
    elapsed += Math.max(0, w - wall, m - mono)
    wall = w
    mono = m
    return elapsed
  }
}

function displayName(value, limit = 128) {
  return typeof value === 'string' && value.length > 0 && value.length <= limit && !/[\p{Cc}\p{Cf}]/u.test(value)
}

// One instance owns one transport, one authorization generation and exactly
// one incoming sequence. It never reconnects, retries, or switches targets.
export class Session {
  constructor({ socket, hostPin, pin, host, known, remember, onEnd, onActive, now = elapsedClock() }) {
    this.socket = socket
    this.host = displayName(host) ? host : 'DSH'
    this.sid = randomUUID()
    this.code = shortCode(this.sid, hostPin, pin)
    this.known = known
    this.remember = remember
    this.onEnd = onEnd
    this.onActive = onActive
    this.now = now
    this.phase = 'hello'
    this.tx = this.rx = 0
    this.buffer = Buffer.alloc(0)
    this.lastBeat = this.lastSent = now()
    this.until = this.lastBeat + CONSENT
    this.done = new Promise(resolve => { this.resolve = resolve })
    socket.on('data', chunk => this.receive(chunk))
    socket.on('error', error => {
      this.note(`socket error ${error?.code || error?.message || 'unknown'}`)
      this.finish('lost')
    })
    socket.once('close', () => {
      this.note('socket closed')
      this.finish('lost')
    })
    socket.once('end', () => {
      this.note('socket ended by peer')
      this.finish('lost')
    })
  }

  start() {
    if (this.tx || this.phase === 'ended') throw new Error('该连接不可复用。')
    this.send('hello', { host: this.host, known: Boolean(this.known) })
    this.schedule()
  }

  schedule() {
    if (this.phase === 'ended') return
    const due = Math.min(this.until, this.lastBeat + SILENCE, this.lastSent + INTERVAL)
    clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      if (!this.live()) return
      if (this.now() >= this.lastSent + INTERVAL) {
        this.lastSent = this.now()
        this.send('ping')
      }
      this.schedule()
    }, Math.max(1, Math.ceil(due - this.now())))
    this.timer.unref?.()
  }

  live() {
    if (this.phase === 'ended') return false
    const time = this.now()
    const gap = time - this.lastBeat
    if (this.socket.destroyed || gap >= SILENCE) {
      this.note(`heartbeat gap ${gap}ms`)
      this.finish('lost')
    }
    else if (time >= this.until) this.finish(this.phase === 'stopping' ? 'stop-unconfirmed' : 'expired')
    else if (this.pending && time >= this.pending.until) this.finish('check-timeout')
    // 静默超过一个心跳周期只记一笔，这是手机被冻结的早期信号；
    // 恢复时再记一笔，好判断这次到底是「卡了一下」还是「真的没了」。
    if (gap >= DEAD && this.phase !== 'ended' && !this.stalled) {
      this.stalled = Math.round(gap)
      this.note(`heartbeat stalled ${this.stalled}ms`)
    }
    else if (gap < DEAD && this.stalled) {
      this.note(`heartbeat resumed after ${Math.round(gap)}ms`)
      this.stalled = 0
    }
    return this.phase !== 'ended'
  }

  // A stop attributed to `lost` has to name the path that fired: a peer close,
  // a write failure and a stalled heartbeat look identical in the ledger but
  // mean different things on the phone.
  note(message) {
    console.log(`[dsa] ${new Date().toISOString()} ${message} · sid=${this.sid.slice(0, 8)}`)
  }

  send(type, body = {}) {
    if (!this.live()) return
    const frame = { v: 1, sid: this.sid, seq: ++this.tx, type, ...body }
    try {
      if (!this.socket.write(JSON.stringify(frame) + '\n')) {
        this.note(`write returned false at ${frame.type}`)
        this.finish('lost')
      }
    } catch (error) {
      this.note(`write threw at ${frame.type}: ${error?.code || error?.message || 'unknown'}`)
      this.finish('lost')
    }
    return frame.seq
  }

  receive(chunk) {
    if (!this.live()) return
    try {
      let start = 0
      while (start < chunk.length) {
        const lf = chunk.indexOf(10, start)
        const part = chunk.subarray(start, lf === -1 ? chunk.length : lf)
        if (this.buffer.length + part.length > 4096) return this.finish('protocol')
        this.buffer = Buffer.concat([this.buffer, part])
        if (lf === -1) break
        const frame = JSON.parse(decoder.decode(this.buffer))
        this.buffer = Buffer.alloc(0)
        if (!this.live()) return
        if (frame?.v !== 1 || frame.sid !== this.sid || frame.seq !== ++this.rx) return this.finish('protocol')
        this.accept(frame)
        if (this.phase === 'ended') return
        start = lf + 1
      }
    } catch { this.finish('protocol') }
  }

  accept(frame) {
    const { type, model } = frame
    if (type === 'ping') {
      this.lastBeat = this.now()
      // 手机还活着就说明授权仍在使用中：面板切走、用户在看别的页面，
      // 授权都不该到期。授权本身已经不限时（SCOPE.ttl 0），这里只是把
      // 「最后一次心跳 + 租约」的截止时刻一并前推，保持与旧值语义一致。
      if (this.phase === 'active') this.until = deadline(this.lastBeat)
      return
    }
    // A peer 'stopped' received while we are not stopping means the phone
    // initiated the stop; keep it distinct from a local stop it confirms.
    if (END.has(type)) return this.finish(type === 'stopped' && this.phase !== 'stopping' ? 'peer-stopped' : type)
    if (this.phase === 'stopping' || this.phase === 'forgetting') return
    if (type === 'pairing' && this.phase === 'hello' && displayName(model)) {
      this.phase = 'pairing'
      this.model = model
      this.until = this.now() + CONSENT
    } else if (type === 'bound' && displayName(model) && (
      (this.phase === 'hello' && this.known) || (this.phase === 'pairing' && this.model === model)
    )) {
      this.phase = 'saving'
      this.model = model
      this.until = this.now() + CONSENT
      this.saving = this.remember(model).then(record => {
        if (this.live() && this.phase === 'saving') {
          this.deviceId = record.id
          this.phase = 'bound'
        }
      }).catch(() => this.finish('storage'))
    } else if (type === 'granted' && this.phase === 'requesting' && frame.target === this.target &&
               frame.actor === SCOPE.actor && scopes.has(frame.scope) && frame.scope === this.scope && frame.ttl === SCOPE.ttl &&
               typeof frame.grant === 'string' && uuidPattern.test(frame.grant)) {
      this.phase = 'active'
      this.grant = frame.grant
      this.lease = new AbortController()
      this.until = deadline(this.now())
      // 授权刚生效时就该把系统那侧的省电干扰处理掉，等到心跳停了再救就晚了。
      try { this.onActive?.() } catch (error) { this.note(`onActive threw: ${error?.message || 'unknown'}`) }
    } else if (type === 'checked' && this.phase === 'active' && this.pending &&
               frame.grant === this.grant && frame.ref === this.pending.ref && displayName(frame.android, 64)) {
      this.result = { android: frame.android, ms: Math.round(this.now() - this.pending.at), at: Date.now() }
      this.pending = undefined
    } else if (type === 'paused' && ['active', 'paused'].includes(this.phase)) {
      this.pause(false)
    } else {
      this.finish('protocol')
    }
  }

  expect(phase) {
    if (!this.live() || this.phase !== phase) throw new Error('当前授权状态不允许此操作，请核对手机。')
  }

  request(target, scope = 'selfcheck') {
    this.expect('bound')
    if (!scopes.has(scope)) throw new Error('未知的授权范围。')
    if (typeof target !== 'string' || target.length > 255 || !packagePattern.test(target)) {
      throw new Error('请输入完整的 Android 应用包名，如 dev.dsh.lanchat。')
    }
    this.scope = scope
    this.target = target
    this.phase = 'requesting'
    this.until = this.now() + CONSENT
    this.send('request', { target, scope, ...SCOPE })
  }

  check() {
    this.expect('active')
    if (this.scope !== 'selfcheck' || !this.grant) throw new Error('当前会话未授权链路自检。')
    if (this.pending) throw new Error('已有自检在等待手机回执。')
    const at = this.now()
    this.result = undefined
    this.pending = { at, ref: this.tx + 1, until: at + DEAD }
    this.send('check', { grant: this.grant })
  }

  revoke() {
    this.grant = this.pending = this.result = undefined
    this.lease?.abort()
  }

  pause(local = true) {
    if (this.phase === 'paused') return
    this.expect('active')
    this.revoke()
    this.phase = 'paused'
    if (local) this.send('paused')
  }

  // 暂停只是收回授权，绑定与连接都还在。继续时再征询一次，手机会重新
  // 弹出授权页——旧 grant 已经作废，必须由人再点一次「允许」。
  resume() {
    this.expect('paused')
    this.phase = 'requesting'
    this.until = this.now() + CONSENT
    this.send('request', { target: this.target, scope: this.scope, ...SCOPE })
  }

  forget() {
    if (!this.live() || !['active', 'bound', 'paused'].includes(this.phase)) throw new Error('当前无法解除绑定。')
    this.revoke()
    this.phase = 'forgetting'
    this.until = Math.min(this.until, this.now() + DEAD)
    this.send('forget')
  }

  stop(via = 'ui') {
    if (!this.live() || this.phase === 'stopping') return this.done
    this.stopVia = via
    this.revoke()
    this.phase = 'stopping'
    this.until = Math.min(this.until, this.now() + 900)
    this.send('stop')
    this.schedule()
    return this.done
  }

  finish(reason) {
    if (this.phase === 'ended') return
    // Retained for the reason ledger: which phase the session was in when it
    // ended, so a post-mortem can tell a local stop from an auto-stop.
    this.endFrom = this.phase
    const gap = this.now() - this.lastBeat
    console.log(`[dsa] session end reason=${reason} from=${this.phase} beat-gap=${Math.max(0, Math.round(gap))}ms`)
    this.revoke()
    this.phase = 'ended'
    clearTimeout(this.timer)
    this.socket.destroy()
    this.resolve(reason)
    this.onEnd(reason)
  }

  snapshot() {
    if (!this.live()) return null
    return {
      sid: this.sid, phase: this.phase, deviceId: this.deviceId, host: this.host, model: this.model,
      target: this.target, scope: this.scope, code: this.phase === 'pairing' ? this.code : undefined,
      // remaining 为 null 表示授权不限时，面板据此显示「不限时」而不是倒计时。
      remaining: Number.isFinite(this.until) ? Math.max(0, Math.ceil((this.until - this.now()) / 1000)) : null,
      checking: Boolean(this.pending), result: this.result,
    }
  }
}
