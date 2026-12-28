import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { statSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { isIPv4 } from 'node:net'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const PACKAGE = 'dev.dsh.androidassistant'
const BIN = process.platform === 'win32' ? 'adb.exe' : 'adb'
const MAX_OUTPUT = 256 * 1024
// One PNG frame of a 1440×3200 display is ~1 MB; keep a separate ceiling so the
// text commands keep their tight cap.
const MAX_FRAME = 8 * 1024 * 1024
const MAX_APK = 64 * 1024 * 1024
const PORT = /^[1-9]\d{0,4}$/
const SHA = /^[0-9a-f]{64}$/i
const SERIAL = /^[A-Za-z0-9._:[\]%?-]{1,256}$/
// Only accept the package manager's single base APK location. This value is
// subsequently interpreted by the *remote* shell, even though spawn uses argv.
const BASE = /^package:(\/data\/app\/(?:~~[\w-]{1,96}={0,2}\/)?dev\.dsh\.androidassistant-[\w-]{1,96}={0,2}\/base\.apk)$/

function localAbsolute(path) {
  return typeof path === 'string' && isAbsolute(path) && !path.includes('\0') &&
    (process.platform !== 'win32' || /^[a-z]:[\\/]/i.test(path))
}

function locate(path) {
  if (path != null && path !== '') {
    if (!localAbsolute(path) || basename(path).toLowerCase() !== BIN) {
      throw new Error(`请配置本机 ${BIN} 文件的绝对路径`)
    }
    return path
  }
  const { ANDROID_HOME, ANDROID_SDK_ROOT, LOCALAPPDATA, USERPROFILE, HOME } = process.env
  const roots = [ANDROID_HOME, ANDROID_SDK_ROOT]
  if (localAbsolute(LOCALAPPDATA)) roots.push(join(LOCALAPPDATA, 'Android', 'Sdk'))
  if (localAbsolute(USERPROFILE)) roots.push(join(USERPROFILE, 'AppData', 'Local', 'Android', 'Sdk'))
  if (localAbsolute(HOME)) roots.push(join(HOME, 'Android', 'Sdk'), join(HOME, 'Library', 'Android', 'sdk'))
  roots.push(fileURLToPath(new URL('../../.tools/android-sdk/', import.meta.url)))
  for (const root of roots.filter(localAbsolute)) {
    const file = join(root, 'platform-tools', BIN)
    try { if (statSync(file).isFile()) return file } catch { /* try the next SDK */ }
  }
  throw new Error('未找到 ADB，请安装 Android SDK Platform-Tools 并指定绝对路径')
}

// Do not inherit a remote ADB server, implicit serial, tracing or Host secrets.
function environment() {
  const env = {}
  for (const key of ['SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE',
    'LOCALAPPDATA', 'APPDATA', 'ANDROID_USER_HOME', 'ANDROID_SDK_HOME']) {
    if (process.env[key]) env[key] = process.env[key]
  }
  return env
}

function portOf(text) {
  return typeof text === 'string' && PORT.test(text) && Number(text) <= 65535 ? Number(text) : 0
}

function checkEndpoint(value) {
  if (typeof value === 'string' && value.length <= 21) {
    const [ip, port, extra] = value.split(':')
    if (extra === undefined && portOf(port) && isIPv4(ip) && /^(?:10|172\.(?:1[6-9]|2\d|3[01])|192\.168)\./.test(ip)) return
  }
  throw new Error('请输入局域网私有 IPv4 地址和端口，例如 192.168.1.10:37123')
}

function validId(id) {
  return typeof id === 'string' && /^[1-9]\d{0,15}$/.test(id) && Number.isSafeInteger(Number(id))
}

function parseDevices(text) {
  const lines = text.split(/\r?\n/)
  if (lines.shift() !== 'List of devices attached') throw new Error('无法识别 ADB 设备列表，请检查工具版本')
  const rows = []
  for (const line of lines) {
    if (!line.trim()) continue
    const [serial, state, ...fields] = line.trim().split(/\s+/)
    if (!SERIAL.test(serial) || !/^[a-z_-]{1,32}$/.test(state ?? '')) continue
    const ids = fields.filter(x => x.startsWith('transport_id:'))
    const id = ids.length === 1 ? ids[0].slice('transport_id:'.length) : ''
    const model = fields.find(x => /^model:[\w.+-]{1,128}$/.test(x))?.slice(6) ?? ''
    rows.push({ serial, state: state === 'no' ? 'unauthorized' : state, model,
      id: validId(id) ? id : '',
      kind: /:\d+$|\._adb-tls-connect\._tcp/i.test(serial) ? 'wifi' : 'usb' })
  }
  // The same phone can appear twice: once as its mDNS transport name and once
  // as the IP:port transport ADB auto-connected. Keep the addressable one.
  const mdns = (serial) => /\._adb-tls-connect\._tcp$/i.test(serial)
  const direct = (serial) => /^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(serial)
  return rows.filter((row) => !mdns(row.serial) ||
    !rows.some((other) => direct(other.serial) && row.model && other.model === row.model))
}

function validateDevice(device) {
  const { serial, id, state } = device ?? {}
  if (typeof serial !== 'string' || !SERIAL.test(serial) || !validId(id) || state !== 'device') {
    throw new Error('请选择已授权且具备传输标识的在线设备')
  }
  return { serial, id, state }
}

function matches(rows, device) {
  const targets = rows.filter(row => row.id === device.id)
  return targets.length === 1 && targets[0].serial === device.serial && targets[0].state === 'device'
}

function checkDigest(value) {
  if (typeof value !== 'string' || !SHA.test(value)) throw new Error('缺少可信的助手安装包摘要')
  return value.toLowerCase()
}

// A package name is a dotted Java identifier; it is the only app input that
// reaches a shell command, so it is checked here and nowhere else.
const PKG = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)+$/
function checkPackage(value) {
  if (typeof value !== 'string' || value.length > 200 || !PKG.test(value)) throw new Error('应用包名无效')
  return value
}

// Exported files live only in the three public shared folders: never another
// app's private data, never /data, never a shell expression.
const SHARED = /^\/sdcard\/(?:Download|DCIM|Documents)\/[\w .\-()+]{1,120}$/
function checkShared(value) {
  if (typeof value !== 'string' || !SHARED.test(value)) {
    throw new Error('只允许 Download、DCIM、Documents 目录下的文件')
  }
  return value
}

// 投屏按 720p 档编码：原生 2880×1800 一块屏，手机上编码、浏览器里解码都要
// 多花一倍以上时间，实测掉到十几帧。等比压到长边 1280 后同一台机器能稳在
// 24 帧以上（DEVELOPMENT §7 的验收口径就是「同网 720p 档平均至少 24 帧/秒」）。
// 宽高对齐到 8 的倍数：编码器按宏块切，奇数或非 8 对齐的尺寸在部分机型上
// 会直接拒绝配置；等比缩放本身看不出来，最多差一两个像素。
const VIDEO_LONG_EDGE = 1280
// 30 Mbps 是 720p 档的「几乎无损」档位：翻页、滚动这类整屏变化在 8 Mbps 下
// 会发虚，30 Mbps 下基本看不出压缩痕迹。链路撑不住时 screenrecord 自己会
// 阻塞在写上，表现为帧率下降而不是花屏，所以这一档是安全的。
const VIDEO_BIT_RATE = 30000000
// 画质档位：无线调试链路撑不住 30 Mbps 时，降档比掉帧好受——码率和长边一起降，
// 手机上编码和浏览器解码都轻。名字进协议，数值只在本文件里。
export const VIDEO_QUALITIES = Object.freeze({
  smooth: { longEdge: 640, bitRate: 4000000 },
  standard: { longEdge: 960, bitRate: 8000000 },
  high: { longEdge: VIDEO_LONG_EDGE, bitRate: VIDEO_BIT_RATE },
})
export function videoSize(width, height, longEdge = VIDEO_LONG_EDGE) {
  const scale = Math.min(1, longEdge / Math.max(width, height))
  const align = value => Math.max(8, Math.round(value * scale / 8) * 8)
  return `${align(width)}x${align(height)}`
}

function decode(value) {
  return value.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'").replace(/&amp;/g, '&')
}

// uiautomator writes one line of nested <node> tags; only nodes an operator can
// see or press are kept, and the list is capped so a dense screen stays readable.
function parseTree(xml) {
  const nodes = []
  const tag = /<node\b([^>]*?)\/?>/g
  for (let match = tag.exec(xml), count = 0; match && count < 500; match = tag.exec(xml)) {
    const attrs = match[1]
    const attr = name => new RegExp(`\\b${name}="([^"]*)"`).exec(attrs)?.[1] ?? ''
    const box = /\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/.exec(attr('bounds'))
    if (!box) continue
    const [x1, y1, x2, y2] = box.slice(1).map(Number)
    const text = decode(attr('text'))
    const desc = decode(attr('content-desc'))
    const id = attr('resource-id')
    const clickable = attr('clickable') === 'true'
    if (!text && !desc && !clickable && !id) continue
    nodes.push({
      text, desc, id, cls: attr('class'), clickable, enabled: attr('enabled') !== 'false',
      bounds: { x: x1, y: y1, w: x2 - x1, h: y2 - y1 },
      center: { x: Math.round((x1 + x2) / 2), y: Math.round((y1 + y2) / 2) },
    })
    count++
  }
  return nodes
}

function parseIdentity(text) {
  const bundle = /^(?:Result:\s*)?Bundle\[\{([^{}\r\n]+)\}\]$/.exec(text)
  const fields = bundle?.[1].split(/,\s*/) ?? []
  const fingerprint = fields.find(x => /^fingerprint=[a-f0-9]{64}$/.test(x))?.slice(12)
  const port = portOf(fields.find(x => x.startsWith('port='))?.slice(5))
  if (fields.length !== 2 || !fingerprint || !port) throw new Error('未获得有效助手身份，请在手机上打开助手并开启连接')
  return { fingerprint, port }
}

// logcat threadtime lines carry the priority letter between the tid and the
// tag: `12-28 11:00:00.123  1234  5678 E Tag: message`.
const LEVELS = { V: 0, D: 1, I: 2, W: 3, E: 4, F: 5 }
function priority(line) {
  const hit = /\s([VDIWEF])\s/.exec(line)
  return hit ? LEVELS[hit[1]] : -1
}

// Frame times come from `gfxinfo … framestats`: one CSV row per frame whose
// second and last columns are intended vsync and frame-completed, in ns.
function frameTimes(text) {
  const times = []
  for (const line of text.split('\n')) {
    const cells = line.trim().split(',')
    if (cells.length < 14 || !/^\d+$/.test(cells[0])) continue
    const intended = Number(cells[1])
    const done = Number(cells[cells.length - 1])
    if (!Number.isFinite(intended) || !Number.isFinite(done) || done <= intended) continue
    const ms = (done - intended) / 1e6
    if (ms >= 1 && ms <= 5000) times.push(ms)
  }
  return times
}

function percentile(sorted, ratio) {
  if (sorted.length === 0) return null
  const at = Math.min(sorted.length - 1, Math.max(0, Math.round((sorted.length - 1) * ratio)))
  return Math.round(sorted[at] * 10) / 10
}

// /proc/net/dev: "iface: rxBytes rxPackets … txBytes txPackets …". Loopback is
// dropped; the rest is summed, which is what a "设备流量" reading should mean.
function netBytes(text) {
  let rx = 0
  let tx = 0
  let seen = false
  for (const line of String(text ?? '').split('\n')) {
    const at = line.indexOf(':')
    if (at <= 0) continue
    const name = line.slice(0, at).trim()
    if (name === 'lo' || /^Inter-|face$/.test(name)) continue
    const cells = line.slice(at + 1).trim().split(/\s+/)
    if (cells.length < 9) continue
    const read = Number(cells[0])
    const write = Number(cells[8])
    if (!Number.isFinite(read) || !Number.isFinite(write)) continue
    rx += read
    tx += write
    seen = true
  }
  return seen ? { rxBytes: rx, txBytes: tx } : null
}

/** V0.1 bootstrap only. No arbitrary command, package, file or server options. */
export class Adb {
  #path
  #spawn
  #stopped = new AbortController()
  #running = new Set()
  #opening = new Set()
  #leases = new Set()
  #disposal

  constructor({ path, spawn: start = spawn } = {}) {
    this.#path = path
    this.#spawn = start
  }

  #check(signal) {
    if (signal != null && !(signal instanceof AbortSignal)) throw new Error('无效的 ADB 取消信号')
    if (this.#stopped.signal.aborted || signal?.aborted) throw new Error('ADB 操作已取消')
  }

  async #run(args, { signal, input, timeout = 10000, missing = false, critical = false,
    binary = false, limit = MAX_OUTPUT,
    failure = 'ADB 操作失败，请检查工具版本、设备连接和调试授权' } = {}) {
    if (!critical) this.#check(signal)
    const executable = this.#path = locate(this.#path)
    const abort = critical ? null : AbortSignal.any([this.#stopped.signal, ...(signal ? [signal] : [])])
    const task = new Promise((resolve, reject) => {
      let child
      try {
        child = this.#spawn(executable, args, { shell: false, windowsHide: true, cwd: dirname(executable),
          env: environment(), stdio: ['pipe', 'pipe', 'pipe'] })
      } catch { reject(new Error('无法启动 ADB，请检查配置路径及权限')); return }
      let size = 0, errSize = 0, reason
      const chunks = []
      const stop = message => {
        if (reason) return
        reason = message
        child.kill('SIGKILL')
      }
      const cancel = () => stop('ADB 操作已取消')
      const timer = setTimeout(() => stop('ADB 操作超时，请核实设备状态'), timeout)
      abort?.addEventListener('abort', cancel, { once: true })
      child.on('error', () => { reason ??= '无法运行 ADB，请检查配置路径及权限' })
      for (const stream of [child.stdout, child.stderr, child.stdin]) {
        stream.on('error', () => stop(failure))
      }
      child.stdout.on('data', data => {
        size += data.length
        if (size + errSize > limit) stop('ADB 输出超出限制')
        else chunks.push(data)
      })
      child.stderr.on('data', data => {
        errSize += data.length
        if (size + errSize > limit) stop('ADB 输出超出限制')
      })
      child.once('close', code => {
        clearTimeout(timer)
        abort?.removeEventListener('abort', cancel)
        if (reason) reject(new Error(reason))
        // pm path reports absence as exit 1 with *both* streams empty.
        else if (missing && code === 1 && size === 0 && errSize === 0) resolve(null)
        else if (code !== 0) reject(new Error(failure))
        else resolve(binary ? Buffer.concat(chunks) : Buffer.concat(chunks).toString('utf8').trim())
      })
      if (abort?.aborted) cancel()
      else child.stdin.end(input)
    })
    this.#running.add(task)
    try { return await task } finally { this.#running.delete(task) }
  }

  async version(signal) {
    const text = await this.#run(['version'], { signal })
    const result = /^Android Debug Bridge version (\d{1,3}\.\d{1,3}\.\d{1,4})$/m.exec(text)
    if (!result) throw new Error('无法识别 ADB 版本')
    return result[1]
  }

  async list(signal) {
    return parseDevices(await this.#run(['devices', '-l'], { signal }))
  }

  async pair(endpoint, code, signal) {
    checkEndpoint(endpoint)
    if (typeof code !== 'string' || !/^\d{6}$/.test(code)) throw new Error('配对码必须为六位数字')
    const failure = '配对失败，请重新检查配对端口与手机显示的配对码'
    const input = Buffer.from(code + '\n')
    try {
      const text = await this.#run(['pair', endpoint], { signal, input, timeout: 30000, failure })
      const paired = /^(?:Enter pairing code:\s*)?Successfully paired to (\S+)(?: \[guid=[\w.-]+\])?$/.exec(text)
      if (paired?.[1] !== endpoint) throw new Error(failure)
    } finally { input.fill(0) }
  }

  async connect(endpoint, signal) {
    checkEndpoint(endpoint)
    const failure = '连接失败，请检查无线调试是否开启并使用连接端口而非配对端口'
    const text = await this.#run(['connect', endpoint], { signal, timeout: 20000, failure })
    if (text !== `connected to ${endpoint}` && text !== `already connected to ${endpoint}`) throw new Error(failure)
  }

  // display: 调用方已经查过主屏几何时直接传进来，省一次 dumpsys 往返（投屏
  // 打开的那一下能少几百毫秒黑屏）。
  async video(device, signal, release, received = () => {}, display = null, quality = 'high') {
    const abort = AbortSignal.any([signal, this.#stopped.signal])
    const target = await this.#target(validateDevice(device), abort)
    this.#check(abort)
    const executable = locate(this.#path)
    const grade = VIDEO_QUALITIES[quality] ?? VIDEO_QUALITIES.high
    // 每段流开始前重读一次主屏几何：手机转过方向后页面会重开一段，尺寸随之
    // 换成新的长宽比；读不到就按原生尺寸走，不让一次 dumpsys 失败挡住投屏。
    const size = display?.width > 0 && display?.height > 0
      ? videoSize(display.width, display.height, grade.longEdge)
      : await this.display(device, abort)
        .then(screen => videoSize(screen.width, screen.height, grade.longEdge), () => '')
    // 必须用 exec-out：Windows 上的 `adb shell` 会把 stdout 的 \n 翻成 \r\n（文本模式），
    // H.264 里每 0x0a 都被塞进一个 0x0d，码流直接解不出来（浏览器报 Decoding error.）。
    // `shell -T` 只是关掉 PTY，不做任何换行转换——exec-out 才是原始字节。
    const child = this.#spawn(executable, [...target, 'exec-out', 'screenrecord',
      '--output-format=h264', '--bit-rate', String(grade.bitRate), ...(size ? ['--size', size] : []),
      '--time-limit', '170', '-'], {
      shell: false, windowsHide: true, cwd: dirname(executable), env: environment(), stdio: ['ignore', 'pipe', 'pipe'],
    })
    let done = false, controller, bytes = 0, code = null, noise = ''
    const at = Date.now()
    // screenrecord 断流时退出码和 stderr 是唯一能说明「为什么断」的东西，之前
    // 两者都被丢弃，页面上只剩一句「视频流已中断」。打到 stdout 上去，重启脚本
    // 的日志文件里就能按 [dsa] 前缀翻到。
    child.stderr.on('data', (chunk) => { noise = (noise + chunk).trim().slice(-400) })
    const closed = new Promise(resolve => child.once('close', resolve))
    this.#running.add(closed)
    closed.then(() => this.#running.delete(closed))
    const finish = (failed = true, cancelled = false) => {
      if (done) return
      done = true
      abort.removeEventListener('abort', stop)
      if (child.exitCode == null) child.kill('SIGKILL')
      release()
      if (!cancelled) {
        if (failed) controller.error(new Error(code == null ? '视频流已中断。' : `视频流已中断（screenrecord 退出码 ${code}${noise ? '：' + noise : ''}）。`))
        else controller.close()
      }
    }
    const stop = () => finish()
    return new ReadableStream({
      start(c) {
        controller = c
        child.once('error', stop)
        child.stdout.once('error', stop)
        child.once('close', (value) => {
          code = value
          console.log(`[dsa] screenrecord exit=${value} bytes=${bytes} after ${Date.now() - at}ms size=${size || 'native'}${noise ? ' stderr=' + noise : ''}`)
          finish(value !== 0)
        })
        child.stdout.on('data', chunk => {
          if (done) return
          bytes += chunk.length
          received()
          c.enqueue(chunk)
          if (c.desiredSize <= 0) child.stdout.pause()
        })
        abort.addEventListener('abort', stop, { once: true })
        if (abort.aborted) stop()
      },
      pull() { if (!done) child.stdout.resume() },
      cancel() {
        console.log(`[dsa] video cancelled by consumer after ${Date.now() - at}ms bytes=${bytes}`)
        finish(true, true)
      },
    }, new ByteLengthQueuingStrategy({ highWaterMark: 262144 }))
  }

  async #target(device, signal) {
    if (!matches(await this.list(signal), device)) throw new Error('设备离线或传输标识变化，请刷新并重新选择')
    const target = ['-t', device.id]
    const user = await this.#run([...target, 'shell', 'am', 'get-current-user'], { signal })
    if (user !== '0') throw new Error('仅支持手机主用户（用户 0），请切换后重试')
    return target
  }

  async inspect(device, sha256, signal) {
    const expected = checkDigest(sha256)
    const target = await this.#target(validateDevice(device), signal)
    const path = await this.#run([...target, 'shell', 'pm', 'path', '--user', '0', PACKAGE], { signal, missing: true })
    if (path === null) return 'missing'
    const base = BASE.exec(path)?.[1]
    if (!base) return 'mismatch'
    const sum = await this.#run([...target, 'shell', 'sha256sum', base], { signal, timeout: 20000 })
    const parts = sum.split(/[ \t]+/)
    return parts.length === 2 && parts[0] === expected && parts[1] === base ? 'verified' : 'mismatch'
  }

  async identity(device, signal) {
    const target = await this.#target(validateDevice(device), signal)
    const text = await this.#run([...target, 'shell', 'content', 'call', '--user', '0', '--uri',
      `content://${PACKAGE}.identity`, '--method', 'identity'], { signal, failure: '请在手机上打开助手并开启连接' })
    return parseIdentity(text)
  }

  // V0.2a preview: screencap needs no MediaProjection consent, so it stays a
  // plain authenticated ADB read. Bytes are returned raw and parsed by the Host.
  async frame(device, signal) {
    const target = await this.#target(validateDevice(device), signal)
    return await this.#run([...target, 'exec-out', 'screencap', '-p'], {
      signal, binary: true, limit: MAX_FRAME, timeout: 20000,
      failure: '截屏失败，请点亮并解锁手机后重试',
    })
  }

  async display(device, signal) {
    const target = await this.#target(validateDevice(device), signal)
    const text = await this.#run([...target, 'shell', 'dumpsys', 'window', 'displays'],
      { signal, limit: 2 * 1024 * 1024, timeout: 3000 })
    const main = text.split(/Display:\s+mDisplayId=/).slice(1).find(part => /^0\b/.test(part)) ?? ''
    const size = /\bcur=([1-9]\d{1,4})x([1-9]\d{1,4})\b/.exec(main)
    const rotation = /\bmRotation=(?:ROTATION_)?(0|1|2|3|90|180|270)\b/.exec(main)
    if (!size || !rotation) throw new Error('无法确认主屏幕尺寸和方向。')
    return { width: Number(size[1]), height: Number(size[2]), rotation: rotation[1] }
  }

  async rotation(device, signal) {
    const target = await this.#target(validateDevice(device), signal)
    const text = await this.#run([...target, 'shell', 'dumpsys', 'window', 'displays'],
      { signal, limit: 2 * 1024 * 1024, failure: '读取屏幕方向失败，请重试' })
    const value = /mRotation=([0-3])/.exec(text)?.[1]
    return value === undefined ? 0 : Number(value)
  }

  /** Foreground window, so the UI can explain an all-black preview (FLAG_SECURE). */
  async focus(device, signal) {
    const target = await this.#target(validateDevice(device), signal)
    const text = await this.#run([...target, 'shell', 'dumpsys', 'window'],
      { signal, limit: 2 * 1024 * 1024, failure: '读取前台应用失败，请重试' })
    return /mCurrentFocus=Window\{[0-9a-f]+ \w+ ([^}\s]+)\}/.exec(text)?.[1] ?? ''
  }

  /** One `input` command. Arguments are validated here, not at the call site. */
  async input(device, action, argv, signal) {
    const target = await this.#target(validateDevice(device), signal)
    const valid = action === 'text' ? /^[A-Za-z0-9%._:@/+-]{1,400}$/ : /^[A-Za-z0-9_]{1,64}$/
    if (!['text', 'tap', 'swipe', 'keyevent'].includes(action) || !Array.isArray(argv) || argv.length === 0 || argv.length > 6 ||
        argv.some(arg => typeof arg !== 'string' || !valid.test(arg))) {
      throw new Error('输入参数无效，请重新操作')
    }
    await this.#run([...target, 'shell', 'input', action, ...argv],
      { signal, failure: '手机未接受该操作，请确认屏幕已点亮并已授权' })
  }

  // sha256 must be pinned by the Host to the packaged, signed helper, never
  // accepted from an RPC caller. Snapshot before any await to avoid mutable input.
  async install(device, bytes, sha256, signal) {
    const selected = validateDevice(device)
    const expected = checkDigest(sha256)
    this.#check(signal)
    if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > MAX_APK) throw new Error('助手安装包无效或过大')
    const input = Buffer.from(bytes)
    if (createHash('sha256').update(input).digest('hex') !== expected) throw new Error('助手安装包摘要不匹配')
    if (await this.inspect(selected, expected, signal) !== 'missing') throw new Error('助手已安装或无法核验，不允许覆盖')
    const target = await this.#target(selected, signal)
    const failure = '助手安装未确认成功，请在手机核实结果，勿直接重复安装'
    // Android 11–15 reject the one-shot `cmd package install … -` stdin form
    // ("Unknown option -"); stream through a sized install session instead.
    // The APK bytes must go over `exec-in` (raw stdin): `shell -T` corrupts the
    // binary stream (INSTALL_PARSE_FAILED_NOT_APK). exec-in returns no stdout,
    // so success is judged by its exit code, the commit result and the re-hash.
    const size = String(input.length)
    const created = await this.#run([...target, 'shell', 'cmd', 'package', 'install-create',
      '-R', '--user', '0', '--pkg', PACKAGE, '-S', size], { signal, timeout: 30000, failure })
    const session = /created install session \[(\d+)\]/.exec(created)?.[1]
    if (!session) throw new Error(failure)
    try {
      await this.#run([...target, 'exec-in', 'cmd', 'package', 'install-write',
        '-S', size, session, 'base', '-'], { signal, input, timeout: 120000, failure })
      const committed = await this.#run([...target, 'shell', 'cmd', 'package', 'install-commit', session],
        { signal, timeout: 60000, failure })
      if (committed !== 'Success') throw new Error(failure)
    } catch (error) {
      // Always reclaim the staged session, even on cancellation/dispose.
      await this.#run([...target, 'shell', 'cmd', 'package', 'install-abandon', session],
        { critical: true, timeout: 15000, failure: '安装会话清理失败' }).catch(() => {})
      throw error
    }
    if (await this.inspect(selected, expected, signal) !== 'verified') throw new Error(failure)
  }

  // V0.3 recording: screenrecord writes an MP4 on the phone, then the file is
  // pulled back over the same authenticated transport and the phone copy is
  // removed. Nothing is streamed to the browser while the phone records.
  async record(device, signal, file, seconds) {
    const target = await this.#target(validateDevice(device), signal)
    if (!/^\/sdcard\/dsh-[0-9a-z]{8}\.mp4$/.test(file)) throw new Error('录制文件路径无效。')
    if (!Number.isInteger(seconds) || seconds < 1 || seconds > 180) throw new Error('录制时长无效。')
    await this.#run([...target, 'shell', 'screenrecord', '--bit-rate', '4000000',
      '--time-limit', String(seconds), file],
    { signal, timeout: (seconds + 15) * 1000, failure: '录制失败，请点亮并解锁手机后重试' })
    const text = await this.#run([...target, 'shell', 'stat', '-c', '%s', file],
      { signal, missing: true, failure: '读取录制文件失败' }).catch(() => null)
    const bytes = /^\d{1,12}$/.test(text ?? '') ? Number(text) : null
    return { bytes }
  }

  async pull(device, signal, remote, local) {
    const target = await this.#target(validateDevice(device), signal)
    if (!/^\/sdcard\/dsh-[0-9a-z]{8}\.mp4$/.test(remote)) throw new Error('录制文件路径无效。')
    await this.#run([...target, 'pull', remote, local],
      { signal, timeout: 120000, failure: '导出录制文件失败，请重试' })
    const info = await stat(local).catch(() => null)
    if (!info?.size) throw new Error('录制文件为空，请确认手机屏幕已点亮')
    return { bytes: info.size }
  }

  /** Best effort: a leftover MP4 on the phone is a privacy leak, not a failure. */
  async erase(device, file, signal) {
    if (!/^\/sdcard\/dsh-[0-9a-z]{8}\.mp4$/.test(file)) return
    const target = await this.#target(validateDevice(device), signal).catch(() => null)
    if (!target) return
    await this.#run([...target, 'shell', 'rm', '-f', file], { signal, timeout: 15000, failure: 'delete' }).catch(() => {})
  }

  // V0.3 app surface: one command per action, stdout is the verdict. Only
  // third-party (non-system) packages are listed, and the list is capped so a
  // phone with hundreds of apps cannot flood the bridge.
  async packages(device, signal) {
    const target = await this.#target(validateDevice(device), signal)
    const text = await this.#run([...target, 'shell', 'pm', 'list', 'packages', '-3'],
      { signal, timeout: 30000, failure: '读取应用列表失败，请确认手机已解锁' })
    const set = new Set()
    for (const line of text.split(/\r?\n/)) {
      const pkg = /^package:([\w.]+)$/.exec(line.trim())?.[1]
      if (pkg && PKG.test(pkg) && set.size < 200) set.add(pkg)
    }
    return [...set]
  }

  async launch(device, pkg, signal) {
    const target = await this.#target(validateDevice(device), signal)
    await this.#run([...target, 'shell', 'monkey', '-p', checkPackage(pkg),
      '-c', 'android.intent.category.LAUNCHER', '1'],
    { signal, timeout: 30000, failure: '启动应用失败，可能未安装或没有启动入口' })
  }

  /** V0.6 版本号：`pm list packages` 只给包名，`dumpsys package` 的每个
   *  「Package [...]」块里才有 versionName。一次 dump 全部读回，按块切分，
   *  避免为每个应用单独 fork 一次 adb（几十次往返在无线调试上会卡住面板）。 */
  async versions(device, signal) {
    const target = await this.#target(validateDevice(device), signal)
    const text = await this.#run([...target, 'shell', 'dumpsys', 'package'],
      { signal, timeout: 60000, limit: 8 * 1024 * 1024, failure: '读取应用版本失败，请确认手机已解锁' })
    const out = {}
    let current = null
    let count = 0
    for (const line of text.split(/\r?\n/)) {
      const head = /^\s*Package \[([^\]\s]{1,200})\]/.exec(line)
      if (head) {
        current = PKG.test(head[1]) && count < 400 ? head[1] : null
        if (current) count++
        continue
      }
      if (!current) continue
      const version = /^\s*versionName=([^\s]{1,60})/.exec(line)
      // A package with no versionName keeps the block open until the next head.
      if (version) { out[current] = version[1]; current = null }
    }
    return out
  }

  async forceStop(device, pkg, signal) {
    const target = await this.#target(validateDevice(device), signal)
    await this.#run([...target, 'shell', 'am', 'force-stop', checkPackage(pkg)],
      { signal, timeout: 30000, failure: '停止应用失败，请确认手机已授权' })
  }

  // 后台进程被系统冻结时心跳会停，会话于是被误判成断线。把助手放进省电白名单、
  // 提到 active 桶、允许后台运行能降低被冻结的概率。实测这三项都盖不住 MIUI 的
  // 受控名单，真正的开关在系统界面的「省电策略」，所以这里只是尽力而为：
  // 系统拒绝时返回 false，不影响会话本身，也不拦用户手动去改。
  async power(device, pkg, signal) {
    const target = await this.#target(validateDevice(device), signal)
    const name = checkPackage(pkg)
    const results = []
    for (const argv of [
      ['dumpsys', 'deviceidle', 'whitelist', `+${name}`],
      ['am', 'set-standby-bucket', name, 'active'],
      ['appops', 'set', name, 'RUN_IN_BACKGROUND', 'allow'],
    ]) {
      try {
        await this.#run([...target, 'shell', ...argv], { signal, timeout: 15000, failure: '调整省电策略失败' })
        results.push(true)
      }
      catch { results.push(false) }
    }
    return results
  }

  // 省电策略只有系统界面能改，冻结治理的最后一公里得交给用户。
  // 深链到应用详情页（MIUI 把「省电策略 / 自启动 / 后台限制」都放在这一页），
  // 用户点两下就能把助手设成「无限制」，比让他自己在设置里翻找省事得多。
  async powerSettings(device, pkg, signal) {
    const target = await this.#target(validateDevice(device), signal)
    await this.#run([...target, 'shell', 'am', 'start',
      '-a', 'android.settings.APPLICATION_DETAILS_SETTINGS',
      '-d', `package:${checkPackage(pkg)}`],
    { signal, timeout: 15000, failure: '打开省电设置失败，请手动到「设置 → 应用」里改' })
  }

  async uninstall(device, pkg, signal) {
    const target = await this.#target(validateDevice(device), signal)
    const text = await this.#run([...target, 'shell', 'pm', 'uninstall', '--user', '0', checkPackage(pkg)],
      { signal, timeout: 60000, failure: '卸载失败，请检查手机上的卸载确认' })
    if (!/^Success\s*$/m.test(text)) throw new Error('卸载未成功：' + (text.split(/\r?\n/)[0] || '未知原因'))
  }

  // `adb install` rather than an install session: the APK is already a local
  // file chosen by the user, and the streaming session is only needed for the
  // pinned helper APK above.
  async installApk(device, file, signal) {
    const target = await this.#target(validateDevice(device), signal)
    const text = await this.#run([...target, 'install', '-r', '-t', file],
      { signal, timeout: 180000, failure: '安装失败，请确认手机已解锁并允许安装' })
    // `adb install` prints "Performing Streamed Install" before the verdict, so
    // only a line that is exactly Success counts.
    if (!/^Success\s*$/m.test(text)) {
      const code = /Failure \[([^\]]{1,240})\]/.exec(text)?.[1] ?? '未知原因'
      throw new Error(`安装未成功：${code}`)
    }
  }

  async pullFile(device, signal, remote, local, limit) {
    const target = await this.#target(validateDevice(device), signal)
    const path = checkShared(remote)
    const text = await this.#run([...target, 'shell', 'stat', '-c', '%s', path],
      { signal, missing: true, timeout: 20000, failure: '读取文件大小失败' }).catch(() => null)
    if (!/^\d{1,12}$/.test(text ?? '')) throw new Error('文件不存在或无法读取。')
    if (Number(text) > limit) throw new Error('文件超过 20 MB，无法导出。')
    await this.#run([...target, 'pull', path, local], { signal, timeout: 180000, failure: '导出文件失败' })
    const info = await stat(local).catch(() => null)
    if (!info?.size) throw new Error('导出的文件为空。')
    return { bytes: info.size }
  }

  async pushFile(device, signal, local, remote) {
    const target = await this.#target(validateDevice(device), signal)
    const path = checkShared(remote)
    const info = await stat(local).catch(() => null)
    if (!info?.size) throw new Error('要上传的文件不存在或为空。')
    await this.#run([...target, 'push', local, path], { signal, timeout: 180000, failure: '上传文件失败' })
    return { bytes: info.size }
  }

  // V0.5 logcat: a bounded, one-shot dump. `-d` never follows the live stream,
  // and the byte cap keeps a noisy app from filling the bridge.
  // offset > 0 就是「再往前一页」：logcat -t 只会给最后 N 行，所以先多取
  // offset 行，再把尾部这几行丢掉，剩下的窗口正好是上一页。
  async logcat(device, signal, limit, filter, level, offset = 0) {
    const target = await this.#target(validateDevice(device), signal)
    const back = Math.max(0, Math.min(offset, 100000))
    const want = Math.min(limit + back, 7000)
    const text = await this.#run([...target, 'shell', 'logcat', '-d', '-v', 'threadtime', '-t', String(want)],
      { signal, timeout: 60000, failure: '读取日志失败，请确认手机已授权' })
    const all = text.split(/\r?\n/)
    const window = back > 0 ? all.slice(0, Math.max(0, all.length - back)) : all
    const kept = window.filter(line =>
      (!level || priority(line) >= LEVELS[level]) && (!filter || line.includes(filter)))
    // more：这一页取满说明缓冲里还有更早的行可翻。
    const more = back > 0 ? window.length >= limit : all.length >= want
    return { text: kept.join('\n').slice(0, 2 * 1024 * 1024), lines: kept.length, offset: back, more }
  }

  // Device facts the diagnostics page shows next to the session: system
  // version, battery and remaining storage, all read with one shell round trip
  // per command and never written anywhere.
  async health(device, signal) {
    const target = await this.#target(validateDevice(device), signal)
    const [props, battery, disk] = await Promise.all([
      this.#run([...target, 'shell', 'getprop'], { signal, timeout: 20000, failure: '读取系统信息失败' }).catch(() => ''),
      this.#run([...target, 'shell', 'dumpsys', 'battery'],
        { signal, missing: true, timeout: 20000, failure: '读取电量失败' }).catch(() => ''),
      this.#run([...target, 'shell', 'df', '-k', '/data'],
        { signal, missing: true, timeout: 20000, failure: '读取存储空间失败' }).catch(() => ''),
    ])
    const prop = name => new RegExp(`\\[${name.replace(/\./g, '\\.')}\\]: \\[([^\\]]*)\\]`).exec(props)?.[1] ?? null
    const level = /level:\s*(\d{1,3})/.exec(battery ?? '')?.[1]
    // `df -k /data` 一行是「设备 总KB 已用KB 可用KB 使用率 挂载点」，挂载点在第 6 列。
    const row = (disk ?? '').split('\n').map(line => line.trim()).find(line => /(^|\s)\/data$/.test(line))
    const cells = row ? row.split(/\s+/) : []
    const totalKb = cells.length >= 4 ? Number(cells[1]) : null
    const freeKb = cells.length >= 4 ? Number(cells[3]) : null
    return {
      release: prop('ro.build.version.release'),
      sdk: Number(prop('ro.build.version.sdk')) || null,
      battery: level ? Number(level) : null,
      totalMb: Number.isFinite(totalKb) ? Math.round(totalKb / 1024) : null,
      freeMb: Number.isFinite(freeKb) ? Math.round(freeKb / 1024) : null,
    }
  }

  // V0.5 startup cost: `am start -W` waits for the launch and prints the two
  // timings the acceptance script records.
  async startup(device, signal, pkg) {
    const target = await this.#target(validateDevice(device), signal)
    const name = checkPackage(pkg)
    const text = await this.#run([...target, 'shell', 'am', 'start', '-W',
      '-a', 'android.intent.action.MAIN', '-c', 'android.intent.category.LAUNCHER', '-p', name],
      { signal, timeout: 60000, failure: '测量启动耗时失败，请确认应用已安装' })
    const total = /TotalTime:\s*(\d{1,6})/.exec(text)?.[1]
    const wait = /WaitTime:\s*(\d{1,6})/.exec(text)?.[1]
    if (!total) throw new Error('这次启动没有返回耗时，请重试一次')
    return { totalMs: Number(total), waitMs: wait ? Number(wait) : null }
  }

  /** One memory sample; the panel repeats it to show a trend instead of a spike. */
  async memory(device, signal, pkg) {
    const target = await this.#target(validateDevice(device), signal)
    const name = checkPackage(pkg)
    const mem = await this.#run([...target, 'shell', 'dumpsys', 'meminfo', name],
      { signal, missing: true, timeout: 30000, failure: '读取内存信息失败' }).catch(() => '')
    const pss = /^\s*TOTAL\s+([\d,]{1,15})\b/m.exec(mem ?? '')?.[1]?.replace(/,/g, '')
    return pss ? Number(pss) : null
  }

  // V0.5 performance: memory and frame stats for one package, read from the two
  // dumpsys services that exist on every supported API level.
  async perf(device, signal, pkg) {
    const target = await this.#target(validateDevice(device), signal)
    const name = checkPackage(pkg)
    const [mem, gfx, frames, cpu, batt, traffic] = await Promise.all([
      this.#run([...target, 'shell', 'dumpsys', 'meminfo', name],
        { signal, missing: true, timeout: 30000, failure: '读取内存信息失败' }).catch(() => ''),
      this.#run([...target, 'shell', 'dumpsys', 'gfxinfo', name],
        { signal, missing: true, timeout: 30000, failure: '读取帧信息失败' }).catch(() => ''),
      this.#run([...target, 'shell', 'dumpsys', 'gfxinfo', name, 'framestats'],
        { signal, missing: true, timeout: 30000, failure: '读取帧耗时失败' }).catch(() => ''),
      this.#run([...target, 'shell', 'dumpsys', 'cpuinfo'],
        { signal, missing: true, timeout: 30000, failure: '读取 CPU 占用失败' }).catch(() => ''),
      // 整机电量与温度：dumpsys battery 在各版本都稳定输出 level/temperature（支持小数）。
      this.#run([...target, 'shell', 'dumpsys', 'battery'],
        { signal, missing: true, timeout: 30000, failure: '读取电量失败' }).catch(() => ''),
      // 累计流量：/proc/net/dev 是整机接口计数，逐次差值由面板自己算。
      this.#run([...target, 'shell', 'cat', '/proc/net/dev'],
        { signal, missing: true, timeout: 30000, failure: '读取流量失败' }).catch(() => ''),
    ])
    // Some builds print thousands separators; the TOTAL row is the last one.
    const pss = /^\s*TOTAL\s+([\d,]{1,15})\b/m.exec(mem)?.[1]?.replace(/,/g, '')
    const rendered = /Total frames rendered:\s*(\d{1,10})/.exec(gfx)?.[1]
    const janky = /Janky frames:\s*(\d{1,10})/.exec(gfx)?.[1]
    const p95 = /95th percentile:\s*(\d{1,6})\s*ms/.exec(gfx)?.[1]
    // `dumpsys cpuinfo` prints one row per process: " 12% 1234/com.app: …".
    const share = new RegExp(`^\\s*([\\d.]+)%\\s+\\d+/(?:[\\w.]+:)?${name.replace(/\./g, '\\.')}\\b`, 'm').exec(cpu ?? '')
    const times = frameTimes(frames ?? '').sort((a, b) => a - b)
    const level = /level:\s*(\d{1,3})/.exec(batt ?? '')?.[1]
    const temp = /temperature:\s*(\d{1,5})/.exec(batt ?? '')?.[1]
    const bytes = netBytes(traffic)
    return {
      pkg: name,
      pssKb: pss ? Number(pss) : null,
      cpuPct: share ? Number(share[1]) : null,
      frames: rendered ? { rendered: Number(rendered), janky: Number(janky ?? 0), p95: p95 ? Number(p95) : null } : null,
      frameMs: times.length >= 5
        ? { samples: times.length, p50: percentile(times, 0.5), p90: percentile(times, 0.9), p99: percentile(times, 0.99) }
        : null,
      // 整机指标：和目标应用无关，面板会明确标注，避免被读成应用耗电。
      battery: level != null || temp != null
        ? { level: level != null ? Number(level) : null, temperatureC: temp != null ? Number(temp) / 10 : null }
        : null,
      net: bytes,
    }
  }

  // Accessibility dump. The XML lands in the phone's public storage for one
  // read and is removed immediately; the bridge receives only the parsed nodes.
  async uiTree(device, signal) {
    const target = await this.#target(validateDevice(device), signal)
    // MIUI/HyperOS 第一次 dump 常在界面切换时超时，第二次大多成功：重试一次
    // 比把整份用例直接判失败有用。取消信号仍然立刻生效，不会被重试吞掉。
    const dump = first => this.#run([...target, 'shell', 'uiautomator', 'dump', '/sdcard/dsh-ui.xml'],
      { signal, timeout: first ? 30000 : 45000, failure: '读取界面结构失败，请确认手机已解锁并停留在目标界面' })
    try { await dump(true) } catch (error) {
      if (signal?.aborted) throw error
      await new Promise(resolve => setTimeout(resolve, 400))
      signal?.throwIfAborted()
      await dump(false)
    }
    try {
      const xml = await this.#run([...target, 'shell', 'cat', '/sdcard/dsh-ui.xml'],
        { signal, timeout: 30000, limit: 4 * 1024 * 1024, failure: '读取界面结构失败' })
      return parseTree(xml)
    } finally {
      await this.#run([...target, 'shell', 'rm', '-f', '/sdcard/dsh-ui.xml'],
        { critical: true, timeout: 15000, failure: 'delete' }).catch(() => {})
    }
  }

  async forward(device, remotePort, signal) {
    const selected = validateDevice(device)
    if (!Number.isInteger(remotePort) || !portOf(String(remotePort))) throw new Error('无效的助手端口')
    const target = await this.#target(selected, signal)
    this.#check(signal)
    // Once allocated, always collect the local port even on cancellation so it
    // can be released. Only this small section and cleanup defer cancellation.
    const opening = this.#open(selected, target, remotePort, signal)
    this.#opening.add(opening)
    try { return await opening } finally { this.#opening.delete(opening) }
  }

  async #open(device, target, remotePort, signal) {
    const remote = `tcp:${remotePort}`
    const text = await this.#run([...target, 'forward', 'tcp:0', remote], { critical: true, timeout: 5000 })
    const port = portOf(text)
    if (!port) throw new Error('ADB 未返回有效转发端口，请检查工具版本')
    let closing
    const close = () => closing ??= this.#release(device, target, `tcp:${port}`, remote)
      .finally(() => this.#leases.delete(close))
    this.#leases.add(close)
    try {
      this.#check(signal)
      return { port, close }
    } catch (error) {
      await close()
      throw error
    }
  }

  async #release(device, target, local, remote) {
    const opts = { critical: true, timeout: 5000 }
    // ADB removes by local port. A disconnected device can free a port which
    // another client then acquires: never remove based on local port alone.
    if (!matches(parseDevices(await this.#run(['devices', '-l'], opts)), device)) return
    const list = await this.#run([...target, 'forward', '--list'], opts)
    const bindings = list.split(/\r?\n/).map(line => line.trim().split(/\s+/)).filter(row => row[1] === local)
    if (bindings.length === 1 && bindings[0].length === 3 && bindings[0][0] === device.serial && bindings[0][2] === remote) {
      await this.#run([...target, 'forward', '--remove', local], opts)
    }
  }

  dispose() {
    return this.#disposal ??= this.#stop()
  }

  async #stop() {
    this.#stopped.abort()
    await Promise.allSettled([...this.#running, ...this.#opening])
    await Promise.allSettled([...this.#leases].map(close => close()))
  }
}
