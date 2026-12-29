import { randomUUID } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import { appendFile, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Adb, VIDEO_QUALITIES } from './adb.js'
import { packageName, release } from './apk.js'
import { compareReports, filename as caseFile, plan as casePlan, run as caseRun } from './cases.js'
import { gameFile as gameFileName, listGames, readGame, resolveStep } from './games.js'
import { Registry, hostContext, uuidPattern } from './identity.js'
import { escapeText, FRAME_TTL, KEYS, mapPoint, parseFrame, Tickets } from './screen.js'
import { decodePng, encodePng } from './png.js'
import { boxDownscale, observeFrame } from './observe.js'
import { dial, elapsedClock, Session } from './session.js'
import { compareShots } from './visual.js'
import { scanRisk } from './risk.js'
import { zip } from './zip.js'

// 文件名里的时间戳精确到毫秒：同一秒内连跑两次也会得到不同的文件名，
// 不会互相覆盖（`new Date(at)` 用于把历史里的记录时间还原成同名报告）。
function stampName(date = new Date()) {
  return date.toISOString().replace(/[-:.]/g, '')
}

// `adb input` 只有 text / tap / swipe / keyevent 四种动作，面板、模型工具和用例
// 都从这里过一手：长按用同点 swipe(1000) 表达，RECENTS 换成对应的按键码。
const KEY_EVENT = { HOME: 'HOME', BACK: 'BACK', RECENTS: 'KEYCODE_APP_SWITCH', ENTER: 'ENTER' }
function normalizeInput(action, args) {
  if (action === 'hold') {
    const [x, y] = args.map(String)
    return ['swipe', [x, y, x, y, '1000']]
  }
  if (action === 'key') return ['keyevent', [KEY_EVENT[args[0]] ?? args[0]]]
  return [action, args]
}

// 游戏模式预算（GAME.md §3.1）：一次开启最多注入 GAME_ACTIONS 次输入、持续
// GAME_MINUTES 分钟；关掉再开会重置。审计行落在会话文件目录的 game-audit.jsonl。
const GAME_ACTIONS = 300
const GAME_MINUTES = 30

// waitStable 的判稳阈值：缩略图两帧之间的平均单通道差小于它就认为画面停了。
// 游戏里动画 constantly 在跑，取 1.5/255 足够松到忽略压缩噪声、紧到能抓住换页。
const STABLE_DIFF = 1.5

/** 两张同尺寸帧的平均单通道绝对差；尺寸不同直接给满值。 */
function frameDiff(a, b) {
  if (a.width !== b.width || a.height !== b.height) return 255
  const count = a.width * a.height
  let sum = 0
  for (let index = 0; index < count; index++) {
    const at = index * 4
    sum += Math.abs(a.data[at] - b.data[at]) +
      Math.abs(a.data[at + 1] - b.data[at + 1]) +
      Math.abs(a.data[at + 2] - b.data[at + 2])
  }
  return sum / (count * 3)
}

// One line per ended session: which phase it ended from, whether the watchdog
// stopped it, how long the panel had been absent. Local-only diagnostics for
// attributing a stop; never contains a pin, code or grant.
function trace(entry, reason, absentMs) {
  try {
    const line = JSON.stringify({
      at: new Date().toISOString(), reason, autoStop: Boolean(entry.autoStop),
      from: entry.session.endFrom, stopVia: entry.session.stopVia ?? null, absentMs,
    })
    appendFileSync(join(tmpdir(), 'dsh-android-studio-end.log'), line + '\n', 'utf8')
  } catch { /* diagnostics must never break a teardown */ }
}

// Only the authenticated local owner UI has a route to this V0.1 controller.
// There is intentionally no command string, arbitrary APK or model endpoint.
const fields = {
  status: [], leave: [], cancel: [], probe: [], scan: [], pair: ['endpoint', 'code'], connect: ['endpoint'],
  inspect: ['key'], prepare: ['key'], decline: ['key', 'ticket'], install: ['key', 'ticket'],
  open: ['key'], request: ['key', 'sid', 'target', 'scope'], check: ['key', 'sid', 'nonce'],
  pause: ['key', 'sid'], resume: ['key', 'sid'], stop: ['key', 'sid'], forget: ['key', 'sid'], remove: ['deviceId'],
  screen: ['key', 'sid'], tap: ['key', 'sid', 'nx', 'ny'],
  video: ['key', 'sid', 'stream'], endVideo: ['key', 'sid', 'stream'],
  videoGesture: ['key', 'sid', 'stream', 'width', 'height', 'nx', 'ny', 'tx', 'ty'],
  videoHold: ['key', 'sid', 'stream', 'width', 'height', 'nx', 'ny'],
  videoWheel: ['key', 'sid', 'stream', 'width', 'height', 'nx', 'ny', 'dir'],
  record: ['key', 'sid', 'seconds'],
  listApps: ['key', 'sid'], appLaunch: ['key', 'sid', 'pkg'], appStop: ['key', 'sid', 'pkg'],
  appUninstall: ['key', 'sid', 'pkg'], appInstall: ['key', 'sid', 'name'],
  filePull: ['key', 'sid', 'path'],
  logcat: ['key', 'sid', 'lines', 'filter', 'level'], perf: ['key', 'sid', 'pkg'],
  health: ['key', 'sid'], startup: ['key', 'sid', 'pkg'], perfTrend: ['key', 'sid', 'pkg'],
  caseList: ['key', 'sid'], caseRun: ['key', 'sid', 'file'], caseQueue: ['key', 'sid'], caseCancel: ['key', 'sid'], caseReport: ['key', 'sid'],
  caseSave: ['key', 'sid', 'file', 'body'], caseRead: ['key', 'sid', 'file'],
  caseDelete: ['key', 'sid', 'file'], caseHistory: ['key', 'sid'],
  caseDiff: ['key', 'sid', 'file'], caseCompare: ['key', 'sid', 'from', 'to'],
  switch: ['key', 'sid'],
  caseExplore: ['key', 'sid', 'file'],
  bundle: ['key', 'sid'],
  perfHistory: ['key', 'sid'], appVersions: ['key', 'sid'],
  swipe: ['key', 'sid', 'nx', 'ny', 'tx', 'ty', 'duration'], key: ['key', 'sid', 'name'], text: ['key', 'sid', 'text'],
  powerSettings: ['key', 'sid'],
  gameSet: ['key', 'sid', 'on'],
  gameRun: ['key', 'sid', 'game', 'macro'],
}

function validate(body) {
  const { op, view } = body ?? {}
  // 可选字段：endVideo 的 reason（放弃投屏的原因，只写日志）、video 的 quality
  // （老面板不带这一项，缺省按高清）、caseRun / caseExplore 的 params（对象，
  // 不是字符串，形状单独判）。其它字段一律必填，多一个少一个都算格式错误。
  const params = (op === 'caseRun' || op === 'caseExplore' || op === 'gameRun') && Object.hasOwn(body ?? {}, 'params') ? body.params : undefined
  const shaped = params === undefined || (params !== null && typeof params === 'object' && !Array.isArray(params))
  // 允许的键集合 = 该操作的字段 + 公共的 view/op/key/sid + 出现即合法的可选项。
  // 早先按「键的数量」算账，endVideo 带着 video 的 quality 就永远对不上号。
  const allowed = new Set([...(Object.hasOwn(fields, op ?? '') ? fields[op] : []), 'view', 'op', 'key', 'sid'])
  if (typeof body?.reason === 'string') allowed.add('reason')
  if (typeof body?.quality === 'string') allowed.add('quality')
  if (typeof body?.offset === 'string') allowed.add('offset')
  if (params !== undefined) allowed.add('params')
  const missing = (Object.hasOwn(fields, op ?? '') ? fields[op] : []).filter(key => typeof body?.[key] !== 'string')
  const unknown = Object.keys(body ?? {}).filter(key => !allowed.has(key))
  const bad = typeof op !== 'string' || !Object.hasOwn(fields, op) || typeof view !== 'string' || !uuidPattern.test(view) ||
      missing.length > 0 || unknown.length > 0 || !shaped
  if (bad) {
    // 面板只发字符串字段，数字坐标（点击/滑动）会被判成格式错误。报错文案对
    // 用户是统一的，但把出问题的字段打到日志里，省得下次再靠猜。
    const loose = Object.hasOwn(fields, op ?? '') ? fields[op].filter(key => typeof body?.[key] !== 'string') : []
    console.log(`[dsa] rejected ${String(op)}: fields=${Object.keys(body ?? {}).join(',')}${loose.length ? ` bad=${loose.join(',')}` : ''}`)
    throw new Error('请求格式不正确。')
  }
}

const unavailable = '设备状态已变更，请刷新后重新选择。'
const storageError = '无法读写绑定记录，请检查 DSH 凭据服务。'
const noSession = '会话已结束或目标不一致。请重新连接并授权。'

function summary(row) {
  const { key, model, kind, state, id, serial, helper } = row
  return { key, model, kind, state, helper, serial, available: state === 'device' && Boolean(id),
    hint: `${serial.length > 12 ? '…' + serial.slice(-10) : serial} · #${id || '—'}` }
}

export class Studio {
  constructor({ store, adb = new Adb(), getRelease = release, identity = hostContext, link = dial,
    now = elapsedClock(), windows = process.platform === 'win32',
    records = join(tmpdir(), 'dsh-android-studio-records'),
    files = join(tmpdir(), 'dsh-android-studio-files'),
    cases = fileURLToPath(new URL('../cases/', import.meta.url)),
    apks = fileURLToPath(new URL('../apk/', import.meta.url)),
    games = fileURLToPath(new URL('../games/', import.meta.url)) }) {
    this.adb = adb
    this.store = store
    this.records = records
    this.files = files
    this.cases = cases
    this.apks = apks
    this.games = games
    this.registry = new Registry(store)
    this.identity = identity
    this.link = link
    this.now = now
    this.windows = windows
    this.rows = []
    this.phones = []
    this.closed = false
    this.getRelease = getRelease
    // Frame tokens are scoped to the active session and never survive it.
    this.tickets = new Tickets()
    // 安装确认单按设备 key 分开：多设备时互不覆盖（以前是单个全局对象）。
    this.approval = new Map()
    // V1.0 第一步：所有活着的会话按 sid 登记，active 只是「当前聚焦」的那个。
    this.sessions = new Map()
  }

  async refreshRegistry() {
    try {
      this.phones = await this.registry.list()
      this.registryError = false
    } catch {
      this.phones = []
      this.registryError = true
    }
  }

  async probe() {
    // Opening the panel checks local files and `adb version` only. Discovery
    // (which may start a shared adb server) requires a separate user action.
    const [tool, apk, games] = await Promise.allSettled([this.adb.version(), this.getRelease(), this.refreshRegistry(), this.listApks(), this.gameList()])
    this.version = tool.value
    this.apk = apk.value
    this.gameRows = games.status === 'fulfilled' ? games.value : []
  }

  /** The signed bundles an operator dropped into the plugin's apk/ folder. */
  async listApks() {
    this.apkNames = await readdir(this.apks)
      .then(names => names.filter(name => /^[\w.\- ]{1,120}\.apk$/i.test(name)).sort().slice(0, 20))
      .catch(() => [])
  }

  snapshot(view, target = this.active) {
    const session = target?.session.snapshot()
    const owner = target?.view === view
    return {
      windows: this.windows, version: this.version, apk: this.apk?.meta,
      registryError: this.registryError, warning: this.warning,
      phones: this.phones.map(({ id, model }) => ({ id, model })),
      scanned: this.scanned, devices: this.rows.map(summary), last: this.last, cleaning: Boolean(this.cleaning),
      busy: this.job && { op: this.job.op, owner: view === this.job.view },
      recording: Boolean(target?.record),
      apks: this.apkNames ?? [],
      games: this.gameRows ?? [],
      tabs: [...this.sessions.values()].map(entry => ({
        sid: entry.session.sid, key: entry.key, serial: entry.device.serial, serial8: entry.device.serial.slice(-8),
        focused: entry === this.active, phase: entry.session.phase, scope: entry.session.scope,
        remaining: entry.session.snapshot().remaining,
      })),
      active: session && { ...session, owner, key: target.key,
        code: owner ? session.code : undefined, nonce: owner && session.phase === 'active' && session.scope === 'selfcheck' ? target.nonce : undefined,
        game: target?.game ?? null },
    }
  }

  // 面板不在场只记一笔，既不暂停也不结束会话：会话的寿命由手机心跳和用户
  // 的显式操作决定。用户切走面板通常只是去看别的东西，回来还要接着用，
  // 顺手把授权拆掉是最容易被骂的行为。真正回收靠手机心跳、显式 stop 和
  // 插件卸载三条路。
  // 多设备第一步不是并发，是「都活着、能切过去」。聚焦只换 active 指针：
  // 被切走的会话保留自己的心跳、授权与历史，切回来时状态还在。
  // 操作可以点名会话（面板标签切到后台设备时仍然带着自己的 sid）：sid 命中
  // 且归属同一个 key 就用它；没给或对不上，退回当前聚焦，由操作自己判断。
  pick(sid, key) {
    if (!sid) return this.active
    const hit = this.sessions.get(sid)
    if (!hit || (key && hit.key !== key)) return this.active
    hit.seen = this.now()
    return hit
  }

  focus(view, sid, key) {
    const entry = this.sessions.get(sid)
    if (!entry || entry.key !== key) throw new Error('没有这个设备会话，请刷新后重新选择。')
    if (entry !== this.active) {
      clearInterval(this.timer)
      this.active = entry
      entry.seen = this.now()
      this.last = undefined
      this.timer = setInterval(() => this.watchdog(), 500)
      this.timer.unref?.()
      console.log(`[dsa] focus switched to ${String(sid).slice(0, 8)} (${entry.device.serial.slice(-8)})`)
    }
    return this.snapshot(view)
  }

  watchdog() {
    const active = this.active
    if (!active || !active.session.live()) return
    if (this.now() - active.seen >= 6000) this.abandon(active)
  }

  abandon(active) {
    if (active.absent == null) active.absent = this.now()
  }

  // 面板换了视图但人还是同一个人：旧面板已卸载（或静默到看门狗记了缺席），
  // 新面板拿着同一个 sid 回来，就把会话接过去，别让人卡在「仅可紧急停止」
  // 上干瞪眼。两个面板同时活着时旧视图还在发 status，absent 为空，不会走到
  // 这里 —— 那种情况仍然只给紧急停止。
  adopt(active, view) {
    console.log(`[dsa] session ${String(active.session.sid).slice(0, 8)} handed over ${active.view.slice(0, 8)} → ${view.slice(0, 8)}`)
    active.view = view
    active.seen = this.now()
    active.absent = null
    if (this.job?.view && this.job.view !== view) this.job.view = view
  }

  async execute(body, signal) {
    validate(body)
    if (this.closed) throw new Error('插件已停止。')
    const { op, view, sid, key } = body
    this.watchdog()
    if (op === 'switch') return this.focus(view, sid, key)
    const active = this.pick(sid, key)
    // 面板只会拿自己那份会话的 sid；后台会话的操作照样落在它自己身上。
    const snap = () => this.snapshot(view, active)
    if (op === 'leave' || op === 'cancel') {
      if (this.job?.view === view) this.job.abort.abort()
      for (const [id, held] of this.approval) if (held.view === view) this.approval.delete(id)
      if (op === 'leave' && active?.view === view) this.abandon(active)
      return {}
    }
    if (op === 'status') {
      // 面板回来就算回来了：清掉缺席标记，账本里不会再写这件事。
      if (active?.view === view) { active.seen = this.now(); active.absent = null }
      else if (active?.absent != null && active.session.live()) this.adopt(active, view)
      await (this.ready ??= this.probe())
      return snap()
    }
    if (Object.hasOwn(body, 'sid')) {
      if (!active || active.key !== key || active.session.sid !== sid) throw new Error(noSession)
      // 投屏/收摊是只读镜像：并排看时另一台会话的历史 view 和当前面板不同，
      // 但它仍属于这台机器上的同一个 Studio，允许继续推流（其余操作不变）。
      const mirror = op === 'video' || op === 'endVideo'
      if (active.view !== view && op !== 'stop' && !mirror) {
        console.log(`[dsa] op ${op} rejected for ${String(sid).slice(0, 8)}: view mismatch`)
        // 老面板还活着就不许抢；老面板走了（absent）才把会话接过来。
        if (active.absent == null || !active.session.live()) throw new Error(noSession)
        this.adopt(active, view)
      }
      const { session } = active
      if (op === 'endVideo') {
        if (body.reason) console.log(`[dsa] client reported: ${String(body.reason).slice(0, 300)}`)
        if (active.video?.id === body.stream) active.video.abort.abort()
        return {}
      }
      if (op === 'video') {
        if (active.record) throw new Error('录制进行中，请等录制结束再投屏。')
        const lease = this.authorize(active)
        if (active.video || !uuidPattern.test(body.stream)) throw new Error('视频请求无效或已在投屏。')
        const quality = body.quality ?? 'high'
        if (!Object.hasOwn(VIDEO_QUALITIES, quality)) throw new Error('画质档位无效')
        active.frame = active.shot = undefined
        const entry = active.video = { id: body.stream, abort: new AbortController() }
        const task = AbortSignal.any([lease, entry.abort.signal, AbortSignal.timeout(180000), ...(signal ? [signal] : [])])
        const release = () => {
          if (active.video === entry) delete active.video
          entry.abort.abort()
        }
        try {
          if (session.scope === 'control' && this.adb.display) {
            entry.display = await this.adb.display(active.device, task).catch(() => null)
            task.throwIfAborted()
          }
          const stream = await this.adb.video(active.device, task, release,
            () => { entry.at = this.now() }, entry.display, quality)
          console.log(`[dsa] video opened ${body.stream.slice(0, 8)} scope=${session.scope} quality=${quality} display=${entry.display ? entry.display.width + 'x' + entry.display.height : 'unknown'}`)
          this.authorize(active)
          return stream
        } catch (error) {
          console.log(`[dsa] video failed ${body.stream.slice(0, 8)}: ${error?.message ?? error}`)
          entry.abort.abort(); release(); throw error
        }
      }
      if (active.video && ['screen', 'tap', 'swipe'].includes(op)) throw new Error('请先退出实时投屏。')
      // V0.3 recording. Preview-level grant is enough: the phone records its own
      // screen and nothing is injected. The MP4 lands in a private temp folder
      // and is deleted when the session ends, on download or not.
      if (op === 'record') {
        if (active.video) throw new Error('投屏进行中，请先停止投屏再录制。')
        if (active.record) throw new Error('录制进行中，请等录制结束再投屏。')
        if (!/^\d{1,3}$/.test(body.seconds) || Number(body.seconds) < 1 || Number(body.seconds) > 180) {
          throw new Error('录制时长无效。')
        }
        const lease = this.authorize(active)
        const seconds = Number(body.seconds)
        const id = randomUUID().replace(/-/g, '').slice(0, 8)
        const name = `${session.sid.slice(0, 8)}-${id}.mp4`
        const local = join(this.records, name)
        const remote = `/sdcard/dsh-${id}.mp4`
        const entry = active.record = { id, name, abort: new AbortController() }
        const task = AbortSignal.any([lease, entry.abort.signal, AbortSignal.timeout((seconds + 30) * 1000)])
        let size = 0
        try {
          await mkdir(this.records, { recursive: true })
          const shot = await this.adb.record(active.device, task, remote, seconds)
          task.throwIfAborted()
          const pulled = await this.adb.pull(active.device, task, remote, local)
          this.authorize(active)
          size = pulled.bytes ?? shot.bytes ?? 0
          active.records = [...(active.records ?? []), local]
        } catch (error) {
          await rm(local, { force: true }).catch(() => {})
          throw task.aborted ? new Error('会话已结束，录制已取消。') : error
        } finally {
          if (active.record === entry) delete active.record
          // Never leave the MP4 on the phone when the grant is gone.
          await this.adb.erase?.(active.device, remote).catch(() => {})
        }
        // The snapshot is taken after the flag is cleared, so the panel does
        // not show a recording that has already finished.
        return { ...snap(), recorded: { file: name, seconds, size } }
      }
      // V0.3 app control. Listing is a read (preview and control); every
      // mutation needs the control grant.
      if (op === 'listApps') {
        if (session.scope !== 'preview' && session.scope !== 'control') {
          throw new Error('当前授权范围不允许读取应用列表。')
        }
        const task = AbortSignal.any([this.authorize(active), ...(signal ? [signal] : [])])
        const apps = await this.adb.packages(active.device, task)
        this.authorize(active)
        return { ...snap(), apps }
      }
      if (op === 'appVersions') {
        if (session.scope !== 'preview' && session.scope !== 'control') {
          throw new Error('当前授权范围不允许读取应用版本。')
        }
        const task = AbortSignal.any([this.authorize(active), ...(signal ? [signal] : [])])
        const versions = await this.adb.versions(active.device, task)
        this.authorize(active)
        return { ...snap(), versions }
      }
      if (op === 'appLaunch' || op === 'appStop') {
        const task = AbortSignal.any([this.authorize(active, true), ...(signal ? [signal] : [])])
        if (op === 'appLaunch') await this.adb.launch(active.device, body.pkg, task)
        else await this.adb.forceStop(active.device, body.pkg, task)
        return { ...snap(), app: { pkg: body.pkg, action: op === 'appLaunch' ? 'launch' : 'stop' } }
      }
      if (op === 'appUninstall') {
        const task = AbortSignal.any([this.authorize(active, true), ...(signal ? [signal] : [])])
        await this.adb.uninstall(active.device, body.pkg, task)
        return { ...snap(), app: { pkg: body.pkg, action: 'uninstall' } }
      }
      // The APK must already sit in the plugin's own apk/ folder: the bridge
      // never accepts a path from the page, so a webpage cannot install
      // whatever it downloads.
      if (op === 'appInstall') {
        if (!/^[\w.\- ]{1,120}\.apk$/i.test(body.name) || basename(body.name) !== body.name) {
          throw new Error('安装包文件名无效。')
        }
        const file = join(this.apks, body.name)
        const info = await stat(file).catch(() => null)
        if (!info?.isFile() || !info.size) throw new Error('安装包不存在或为空。')
        if (info.size > 64 * 1024 * 1024) throw new Error('安装包超过 64 MB。')
        const task = AbortSignal.any([this.authorize(active, true), ...(signal ? [signal] : [])])
        await this.adb.installApk(active.device, file, task)
        return { ...snap(), app: { name: body.name, action: 'install' } }
      }
      // Only the three public shared folders can be exported. The copy lands in
      // a per-session temp folder and is deleted with the session.
      if (op === 'filePull') {
        if (!/^\/sdcard\/(?:Download|DCIM|Documents)\/[\w .\-()+]{1,120}$/.test(body.path)) {
          throw new Error('只允许 Download、DCIM、Documents 目录下的文件。')
        }
        const dir = join(this.files, session.sid.slice(0, 8))
        const local = join(dir, basename(body.path))
        const task = AbortSignal.any([this.authorize(active, true), ...(signal ? [signal] : [])])
        await mkdir(dir, { recursive: true })
        let bytes = 0
        try {
          ({ bytes } = await this.adb.pullFile(active.device, task, body.path, local, 20 * 1024 * 1024))
          this.authorize(active)
        } catch (error) {
          await rm(local, { force: true }).catch(() => {})
          throw error
        }
        active.files = [...new Set([...(active.files ?? []), local])]
        return { ...snap(), file: { name: basename(local), size: bytes } }
      }
      // V0.5 diagnostics. The log dump is written next to exported files, so a
      // report can carry it without a second transport.
      if (op === 'logcat') {
        const limit = Number(body.lines)
        if (!/^\d{1,4}$/.test(body.lines) || limit < 100 || limit > 5000) {
          throw new Error('日志行数无效，范围为 100–5000。')
        }
        if (body.filter && !/^[\w.:/\-]{1,64}$/.test(body.filter)) throw new Error('过滤词无效。')
        if (body.level && !/^[VDIWEF]$/.test(body.level)) throw new Error('日志级别无效。')
        // 翻页偏移：0 是最新一页，往上加一页就是再往前 limit 行。
        const offset = body.offset ? Number(body.offset) : 0
        if (!Number.isInteger(offset) || offset < 0 || offset > 100000) throw new Error('日志翻页偏移无效。')
        const task = AbortSignal.any([this.authorize(active, true), ...(signal ? [signal] : [])])
        const dump = await this.adb.logcat(active.device, task, limit, body.filter, body.level, offset)
        this.authorize(active)
        const dir = join(this.files, session.sid.slice(0, 8))
        await mkdir(dir, { recursive: true })
        const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
        const local = join(dir, `logcat-${stamp}.txt`)
        await writeFile(local, dump.text, 'utf8')
        active.files = [...new Set([...(active.files ?? []), local])]
        // One pass over the dump classifies the four failure families the
        // panel reports, so a 500-line log becomes a one-glance summary.
        const kinds = { crash: 0, anr: 0, denied: 0, network: 0 }
        for (const line of dump.text.split('\n')) {
          if (/\b(FATAL EXCEPTION|AndroidRuntime)\b/.test(line)) kinds.crash++
          else if (/\bANR in\b/.test(line)) kinds.anr++
          else if (/\b(Permission Denial|SecurityException|EACCES)\b/.test(line)) kinds.denied++
          else if (/\b(ECONNREFUSED|ECONNRESET|ETIMEDOUT|NetworkOnMainThread)\b/.test(line)) kinds.network++
        }
        return {
          ...snap(),
          log: { name: basename(local), lines: dump.lines, size: Buffer.byteLength(dump.text), kinds,
            level: body.level || 'V', filter: body.filter || '', offset: dump.offset, more: dump.more },
        }
      }
      // V0.5 收尾：把这一轮的全部证据合成一个 ZIP——截图、导出的日志、报告、
      // 视觉对比图都已在会话目录里，这里只补一份现场日志与摘要，不另存副本。
      // 手机掉线也要能打包，所以日志抓取失败只是少一个文件。
      if (op === 'bundle') {
        this.authorize(active, true)
        const out = await this.bundle(active, signal)
        this.authorize(active)
        return { ...snap(), ...out }
      }
      // V0.5 设备信息：系统版本、电量、剩余存储，和会话一起显示在面板上。
      if (op === 'health') {
        const task = AbortSignal.any([this.authorize(active), ...(signal ? [signal] : [])])
        const health = await this.adb.health(active.device, task)
        this.authorize(active)
        return { ...snap(), health }
      }
      // 冻结治理的最后一公里：把用户送到「省电策略」那一页，改不改由他决定。
      if (op === 'powerSettings') {
        const task = AbortSignal.any([this.authorize(active, true), ...(signal ? [signal] : [])])
        await this.powerSettings(active)
        task.throwIfAborted()
        this.authorize(active)
        return snap()
      }
      // 游戏模式（GAME.md §3.1）：开着的时候每一次注入都要过预算与审计。
      if (op === 'gameSet') {
        if (body.on !== 'true' && body.on !== 'false') throw new Error('on 只接受 true 或 false。')
        this.authorize(active, true)
        this.setGame(active, body.on === 'true')
        return snap()
      }
      // 游戏宏（GAME.md §3.4）：区域坐标按设备真实分辨率换算，报告与用例同一条路。
      if (op === 'gameRun') {
        const stop = new AbortController()
        active.caseAbort = stop
        const result = await this.gameRun(body.game, body.macro, body.params, stop.signal).finally(() => { active.caseAbort = undefined })
        this.authorize(active, true)
        active.lastReport = { report: result.report, file: { name: result.name, size: result.size } }
        return { ...snap(), report: result.report, file: { name: result.name, size: result.size } }
      }
      // 启动耗时要有意地点一次按钮才测：`am start` 本身会把应用拉到前台。
      if (op === 'startup') {
        if (!/^[A-Za-z][\w.]{1,199}$/.test(body.pkg)) throw new Error('应用包名无效。')
        const task = AbortSignal.any([this.authorize(active, true), ...(signal ? [signal] : [])])
        const startup = await this.adb.startup(active.device, task, body.pkg)
        this.authorize(active)
        return { ...snap(), startup: { pkg: body.pkg, ...startup } }
      }
      // 内存趋势：连续采几次，单点上涨不当成泄漏。
      if (op === 'perfTrend') {
        if (!/^[A-Za-z][\w.]{1,199}$/.test(body.pkg)) throw new Error('应用包名无效。')
        const task = AbortSignal.any([this.authorize(active, true), ...(signal ? [signal] : [])])
        const samples = []
        for (let index = 0; index < 4; index++) {
          if (index > 0) await new Promise(resolve => setTimeout(resolve, 1200))
          if (task.aborted) break
          samples.push(await this.adb.memory(active.device, task, body.pkg))
        }
        this.authorize(active)
        const sampledAt = Date.now()
        samples.forEach((kb, index) => {
          if (kb != null) this.recordPerf(active, { at: sampledAt - (samples.length - 1 - index) * 1200, kind: 'trend',
            pkg: body.pkg, pssKb: kb, cpuPct: null, p95: null })
        })
        return { ...snap(), trend: { pkg: body.pkg, kb: samples }, history: active.perfHistory }
      }
      if (op === 'perf') {
        if (!/^[A-Za-z][\w.]{1,199}$/.test(body.pkg)) throw new Error('应用包名无效')
        const task = AbortSignal.any([this.authorize(active, true), ...(signal ? [signal] : [])])
        const perf = await this.adb.perf(active.device, task, body.pkg)
        this.authorize(active)
        this.recordPerf(active, { at: Date.now(), kind: 'perf', pkg: perf.pkg, pssKb: perf.pssKb,
          cpuPct: perf.cpuPct, p95: perf.frames?.p95 ?? null, level: perf.battery?.level ?? null,
          temperatureC: perf.battery?.temperatureC ?? null, rxBytes: perf.net?.rxBytes ?? null,
          txBytes: perf.net?.txBytes ?? null })
        return { ...snap(), perf, history: active.perfHistory }
      }
      // V0.6 性能历史：曲线读的是本次会话攒下的采样，会话结束就清掉。
      if (op === 'perfHistory') {
        this.authorize(active, true)
        return { ...snap(), history: active.perfHistory ?? [] }
      }
      // V0.5 回归用例：面板列出现成的用例并可直接跑一份，报告与日志一样
      // 落在会话文件目录里，随时可以下载。
      if (op === 'caseList') {
        this.authorize(active, true)
        return { ...snap(), cases: await this.caseList() }
      }
      if (op === 'caseRun') {
        const stop = new AbortController()
        active.caseAbort = stop
        const result = await this.caseRun(body.file, body.params, stop.signal).finally(() => { active.caseAbort = undefined })
        this.authorize(active, true)
        // caseRun 方法自己会写历史（队列也走同一条路），这里只记「上一次报告」。
        active.lastReport = { report: result.report, file: { name: result.name, size: result.size } }
        return {
          ...snap(),
          report: result.report,
          file: { name: result.name, size: result.size },
        }
      }
      if (op === 'caseCancel') {
        active.caseAbort?.abort()
        return {}
      }
      if (op === 'caseQueue') {
        const stop = new AbortController()
        const result = await this.caseQueue(active, stop.signal)
        this.authorize(active, true)
        const info = await stat(result.path).catch(() => ({ size: 0 }))
        active.lastQueue = result.summary
        return {
          ...snap(),
          queue: result.summary,
          file: { name: result.name, size: info.size },
        }
      }
      if (op === 'caseReport') {
        if (!active.lastReport) throw new Error('还没有跑过用例，先跑一份再取报告。')
        return { ...snap(), report: active.lastReport.report, file: active.lastReport.file }
      }
      // V0.6 用例库：面板里新建/编辑的用例写回插件自己的 cases/ 目录。
      // 内容先过一遍 plan()，写进去的一文件必然能跑；文件名同样受 filename()
      // 约束（只允许 cases/ 下一层的 .json）。16 KB 足够 40 步。
      if (op === 'caseSave') {
        this.authorize(active, true)
        const file = caseFile(body.file)
        if (body.body.length > 16 * 1024) throw new Error('用例内容超过 16 KB。')
        let parsed
        try { parsed = JSON.parse(body.body) } catch { throw new Error('用例内容不是合法的 JSON。') }
        const plan = casePlan(parsed)
        await mkdir(this.cases, { recursive: true })
        await writeFile(join(this.cases, file), JSON.stringify(plan, null, 2) + '\n', 'utf8')
        return { ...snap(), cases: await this.caseList(),
          draft: { file, name: plan.name, steps: plan.steps, ...(plan.params ? { params: plan.params } : {}) } }
      }
      // 读回来的是校验过的规范形态，面板据此回填编辑器；坏了就报错，不猜。
      if (op === 'caseRead') {
        this.authorize(active, true)
        const file = caseFile(body.file)
        const raw = await readFile(join(this.cases, file), 'utf8').catch(() => {
          throw new Error('没有找到这个用例文件。')
        })
        if (Buffer.byteLength(raw) > 64 * 1024) throw new Error('用例文件超过 64 KB。')
        let parsed
        try { parsed = JSON.parse(raw) } catch { throw new Error('用例文件不是合法的 JSON。') }
        const plan = casePlan(parsed)
        return { ...snap(), draft: { file, name: plan.name, steps: plan.steps, ...(plan.params ? { params: plan.params } : {}) } }
      }
      if (op === 'caseDelete') {
        this.authorize(active, true)
        const file = caseFile(body.file)
        await rm(join(this.cases, file), { force: true })
        return { ...snap(), cases: await this.caseList() }
      }
      if (op === 'caseHistory') {
        this.authorize(active, true)
        return { ...snap(), history: active.caseHistory ?? [] }
      }
      // 两次运行的对比：把两份报告读回来逐条对账，历史里只存摘要不存全文。
      if (op === 'caseCompare') {
        this.authorize(active, true)
        const compare = await this.caseCompare(active, body)
        return { ...snap(), compare }
      }
      // V0.6 视觉回归：取同一用例最近两次带截图的运行，按证据顺序逐张对比，
      // 差异图落在会话目录里。尺寸变了算整体不一致，不硬凑像素。
      if (op === 'caseDiff') {
        this.authorize(active, true)
        const file = caseFile(body.file)
        const runs = (active.caseHistory ?? []).filter(row => row.file === file && row.shots?.length)
        if (runs.length < 2) throw new Error('这个用例要跑过两次（都带截图）才能对比。')
        const [nextRun, baseRun] = runs
        const dir = join(this.files, (active.session.id ?? active.session.sid).slice(0, 8))
        const stamp = stampName()
        const pairs = []
        const count = Math.min(baseRun.shots.length, nextRun.shots.length)
        for (let i = 0; i < count; i++) {
          const base = await readFile(join(dir, baseRun.shots[i])).catch(() => null)
          const next = await readFile(join(dir, nextRun.shots[i])).catch(() => null)
          if (!base || !next) {
            pairs.push({ index: i, ratio: null, mismatch: true, reason: '截图文件已不在会话目录里。', name: '' })
            continue
          }
          const result = compareShots(base, next)
          let name = ''
          if (result.diff) {
            name = `diff-${i + 1}-${stamp}.png`
            await mkdir(dir, { recursive: true })
            const path = join(dir, name)
            await writeFile(path, result.diff)
            active.files = [...new Set([...(active.files ?? []), path])]
          }
          pairs.push({
            index: i, ratio: result.ratio, changed: result.changed, total: result.total,
            mismatch: result.mismatch, reason: result.reason, name,
          })
        }
        const rated = pairs.filter(row => row.ratio !== null)
        const overall = rated.length ? rated.reduce((sum, row) => sum + row.ratio, 0) / rated.length : null
        return {
          ...snap(),
          diff: { base: baseRun.report?.name ?? '', next: nextRun.report?.name ?? '', at: Date.now(), overall, pairs },
        }
      }
      // V0.6 限定范围探索：按用例步骤走，但每一步之前先扫界面，命中高风险区域
      // 就停下并交还人工。复用用例执行的动作实现，保证两条路的行为一致。
      if (op === 'caseExplore') {
        this.authorize(active, true)
        const out = await this.caseExplore(active, body.file, body.params, signal)
        active.lastReport = { report: out.report, file: { name: out.name, size: out.size } }
        return {
          ...snap(),
          report: out.report,
          file: { name: out.name, size: out.size },
          explore: {
            halted: out.report.explore?.halted ?? null,
            reached: out.report.passed,
            total: out.report.total,
          },
        }
      }
      switch (op) {
        case 'videoGesture': {
          const live = this.live(active, body)
          await this.dispatch(active, live, signal, (current, coord) => {
            const from = mapPoint({ nx: coord('nx'), ny: coord('ny') }, current)
            const to = mapPoint({ nx: coord('tx'), ny: coord('ty') }, current)
            return Math.hypot(to.x - from.x, to.y - from.y) < 24
              ? { action: 'tap', args: [from.x, from.y] }
              : { action: 'swipe', args: [from.x, from.y, to.x, to.y, 280] }
          })
          break
        }
        case 'videoHold': {
          const live = this.live(active, body)
          // A same-point swipe is the only long press `input` can express.
          await this.dispatch(active, live, signal, (current, coord) => {
            const at = mapPoint({ nx: coord('nx'), ny: coord('ny') }, current)
            return { action: 'swipe', args: [at.x, at.y, at.x, at.y, 900] }
          })
          break
        }
        case 'videoWheel': {
          if (body.dir !== 'up' && body.dir !== 'down') throw new Error('滚动方向无效。')
          const live = this.live(active, body)
          await this.dispatch(active, live, signal, (current, coord) => {
            const at = mapPoint({ nx: coord('nx'), ny: coord('ny') }, current)
            const step = Math.max(60, Math.round(current.height / 4))
            const to = Math.max(0, Math.min(current.height - 1, at.y + (body.dir === 'up' ? step : -step)))
            return { action: 'swipe', args: [at.x, at.y, at.x, to, 160] }
          })
          break
        }
        case 'stop': session.stop(); break
        case 'pause': session.pause(); break
        case 'resume': session.resume(); break
        case 'request': session.request(body.target, body.scope); break
        case 'forget': session.forget(); break
        case 'check':
          if (body.nonce !== active.nonce) throw new Error('旧的自检请求已失效。')
          active.nonce = randomUUID()
          session.check()
          break
        case 'screen': {
          const screen = await this.preview(active, signal)
          this.authorize(active)
          return { ...snap(), screen }
        }
        case 'tap': {
          const { x, y } = this.point(active, body)
          await this.press(active, 'tap', [String(x), String(y)], signal)
          break
        }
        case 'swipe': {
          const from = this.point(active, body)
          const to = this.point(active, { nx: body.tx, ny: body.ty })
          const duration = /^\d{3,4}$/.test(body.duration) ? Number(body.duration) : NaN
          if (!(duration >= 100 && duration <= 2000)) throw new Error('滑动时长无效，请重新操作')
          await this.press(active, 'swipe',
            [String(from.x), String(from.y), String(to.x), String(to.y), String(duration)], signal)
          break
        }
        case 'key':
          if (!KEYS.has(body.name)) throw new Error('不支持该按键')
          await this.press(active, 'key', [body.name], signal)
          break
        case 'text': await this.press(active, 'text', [escapeText(body.text)], signal); break
        default: throw new Error(noSession)
      }
      return snap()
    }
    if (this.job || this.cleaning) throw new Error('请先结束当前连接，等待资源释放后重试。')
    const abort = new AbortController()
    const taskSignal = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal
    const job = this.job = { view, op, abort }
    try {
      job.work = this.bootstrap(body, taskSignal)
      const result = await job.work
      return { ...snap(), busy: undefined, ...result }
    } finally { this.job = undefined }
  }

  authorize(active, input = false) {
    const session = active?.session
    const known = active === this.active || this.sessions.get(session?.sid) === active
    if (this.closed || !session || !known || !session.live() || session.phase !== 'active' ||
        !session.grant || !session.lease || session.lease.signal.aborted ||
        !(session.scope === 'control' || (!input && session.scope === 'preview'))) {
      throw new Error(input ? '会话尚未授权控制手机。' : '会话尚未授权预览画面。')
    }
    return session.lease.signal
  }

  /** Input that targets the live stream rather than a PNG. The page reports the
   *  size of the frame it is showing; only that frame's geometry may be used. */
  live(active, body) {
    const lease = this.authorize(active, true)
    const entry = active.video
    if (!entry || entry.id !== body.stream || entry.pressing || entry.at == null || this.now() - entry.at > FRAME_TTL) {
      throw new Error('实时画面已变化，请等画面刷新后再操作。')
    }
    const coord = name => {
      const value = body[name]
      if (!/^(?:0\.\d{4}|1\.0000)$/.test(value)) throw new Error('操作坐标无效。')
      return +value
    }
    return { lease, entry, coord, width: body.width, height: body.height }
  }

  /** The phone may rotate between frame and dispatch, so the geometry is read
   *  again here and the gesture is mapped against it. A stale frame is refused,
   *  the entry keeps the new geometry, and the page re-opens the stream. */
  async dispatch(active, { lease, entry, coord, width, height }, signal, plan) {
    if (!/^\d{3,5}$/.test(width) || !/^\d{3,5}$/.test(height)) throw new Error('画面尺寸无效。')
    const task = AbortSignal.any([lease, entry.abort.signal, AbortSignal.timeout(3500), ...(signal ? [signal] : [])])
    entry.pressing = true
    try {
      const current = await this.adb.display(active.device, task)
      this.authorize(active, true)
      task.throwIfAborted()
      if (this.now() - entry.at > FRAME_TTL) throw new Error('画面已过期，请重新操作。')
      if (entry !== active.video) throw new Error('实时投屏已切换，请重试。')
      const turned = entry.display && entry.display.rotation !== current.rotation
      // 投屏画面会被 screenrecord --size 缩过（这台平板是 1800×2880 的屏、画面
      // 800×1280），像素数本来就不该相等。归一化坐标与分辨率无关，所以只比
      // 宽高比：比例变了才是手机转了向，尺寸不同不该把每次手势都判成方向变化。
      const aspect = Number(width) / Number(height)
      const now = current.width / current.height
      if (turned || Math.abs(aspect - now) > 0.02) {
        entry.display = current
        throw new Error('屏幕方向已变化，请等画面刷新后再操作。')
      }
      entry.display = current
      const { action, args } = plan(current, coord)
      await this.adb.input(active.device, action, args.map(String), task)
    } finally { entry.pressing = false }
  }

  /** Rotation and focus cost two extra dumpsys calls on a slow link; the panel
   *  shows both, so they travel with every frame rather than a separate op. */
  async preview(active, signal) {
    const lease = this.authorize(active)
    if (!active.cleanupRegistered) {
      active.cleanupRegistered = true
      lease.addEventListener('abort', () => {
        if (active.shot) this.tickets.drop(active.shot.token)
        active.frame = active.shot = undefined
      }, { once: true })
    }
    const task = signal ? AbortSignal.any([signal, lease]) : lease
    const png = await this.adb.frame(active.device, task)
    const { width, height } = parseFrame(png)
    const at = this.now()
    this.authorize(active)
    const rotation = await this.adb.rotation(active.device, task)
    this.authorize(active)
    const focus = await this.adb.focus(active.device, task)
    this.authorize(active)
    task.throwIfAborted()
    if (active.video) throw new Error('请先退出实时投屏。')
    active.frame = { width, height, at }
    const ticket = this.tickets.issue(active.device.serial)
    active.shot = { token: ticket, png, at }
    return { ticket, width, height, at, bytes: png.length, rotation: rotation ?? 0, focus: focus ?? '' }
  }

  /** One-shot frame delivery for the GET route; the PNG is dropped afterwards. */
  shot(token) {
    this.watchdog()
    this.authorize(this.active)
    // 多设备：凭证按流水签发，可能属于后台那台，不能只看当前聚焦的会话。
    let hit = this.active?.shot?.token === token ? this.active : undefined
    if (!hit) for (const entry of this.sessions.values()) if (entry.shot?.token === token) { hit = entry; break }
    if (!hit || !hit.shot) throw new Error('画面已失效，请刷新画面。')
    this.authorize(hit)
    if (!this.tickets.consume(token, hit.device.serial)) throw new Error('画面凭证已失效，请刷新画面。')
    const png = hit.shot.png
    hit.shot = undefined
    return png
  }

  /** The download route has no view; it names the file and the device key, and
   *  both must still belong to the live session that recorded it. */
  download(key, name) {
    this.watchdog()
    const active = this.byKey(key)
    if (!active || active.key !== key) throw new Error('会话已结束，请重新连接后再下载。')
    this.authorize(active)
    const entry = (active.records ?? []).find(file => basename(file) === name)
    if (!/^[\w-]{1,64}\.mp4$/.test(name) || !entry || !name.startsWith(`${active.session.sid.slice(0, 8)}-`)) {
      throw new Error('录制文件已清理，请重新录制。')
    }
    return entry
  }

  /** Same rule as a recording: the key must own the live session, and the name
   *  must be a file that session exported. */
  downloadFile(key, name) {
    this.watchdog()
    const active = this.byKey(key)
    if (!active || active.key !== key) throw new Error('会话已结束，请重新连接后再下载。')
    this.authorize(active)
    const entry = (active.files ?? []).find(file => basename(file) === name)
    if (typeof name !== 'string' || !/^[\w .\-()+]{1,120}$/.test(name) || !entry) {
      throw new Error('文件已清理，请重新导出。')
    }
    return entry
  }

  /** 多设备：下载链接只带 key，会话可能在后台（不是当前聚焦的那台）。 */
  byKey(key) {
    if (this.active?.key === key) return this.active
    for (const entry of this.sessions.values()) if (entry.key === key) return entry
    return undefined
  }

  point(active, body) {
    this.authorize(active, true)
    const frame = active.frame
    if (!frame || this.now() - frame.at > FRAME_TTL) throw new Error('预览画面已过期，请重新打开画面后再操作')
    return mapPoint({ nx: Number(body.nx), ny: Number(body.ny) }, frame)
  }

  async press(active, action, args, signal) {
    const lease = this.authorize(active, true)
    // Keys and text share one input channel with the live stream; interleaving
    // them into a running gesture would split the touch into two.
    if (active.video?.pressing) throw new Error('正在执行触控，请稍后再试。')
    this.gameCharge(active)
    const [verb, argv] = normalizeInput(action, args)
    await this.adb.input(active.device, verb, argv, signal ? AbortSignal.any([signal, lease]) : lease)
    active.pressed = this.now()
    await this.gameAudit(active, verb, argv)
  }

  // ---- 游戏模式（GAME.md §3.1）----
  // 开关本身不做别的：开的时候清零计数并记下起始时间，关的时候保留上一次的
  // 计数供面板显示。预算在 gameCharge 里检查，审计在 gameAudit 里追加。

  setGame(active, on) {
    active.game = on
      ? { on: true, actions: 0, startedAt: this.now() }
      : { on: false, actions: active.game?.actions ?? 0, startedAt: active.game?.startedAt ?? null }
  }

  gameCharge(active) {
    const game = active.game
    if (!game?.on) return
    if (game.actions >= GAME_ACTIONS) {
      throw new Error(`游戏预算用完：已注入 ${GAME_ACTIONS} 次操作。关掉游戏模式再开会重置。`)
    }
    if (this.now() - game.startedAt >= GAME_MINUTES * 60000) {
      throw new Error(`游戏预算用完：已开 ${GAME_MINUTES} 分钟。关掉游戏模式再开会重置。`)
    }
  }

  async gameAudit(active, op, argv) {
    const game = active.game
    if (!game?.on) return
    game.actions += 1
    const dir = join(this.files, (active.session.id ?? active.session.sid).slice(0, 8))
    await mkdir(dir, { recursive: true })
    await appendFile(join(dir, 'game-audit.jsonl'),
      JSON.stringify({ at: new Date().toISOString(), op, argv }) + '\n', 'utf8')
  }

  /** 面板与工具共用的开关入口；返回当前预算状态给调用方显示。 */
  gameMode(on) {
    const active = this.tool('control')
    this.setGame(active, on)
    return { on: active.game.on, actions: active.game.actions, startedAt: active.game.startedAt }
  }

  /** Tools act on the session the panel holds, not on a browser tab: they share
   *  the grant gates but none of the frame tickets, which exist to stop a stale
   *  page from acting on a screen that has already moved on. */
  tool(scope) {
    const active = this.active
    if (!active) {
      throw new Error('安卓真机助手未连接：请让用户打开左侧栏的「安卓真机助手」，等手机确认授权后再试。')
    }
    if (!active.session.live()) {
      throw new Error('安卓真机会话已结束：请让用户在面板中重新发起会话，并在手机上确认授权。')
    }
    const granted = active.session.scope
    if (scope === 'preview' && !['preview', 'control'].includes(granted)) {
      throw new Error('当前授权范围不含画面预览：请让用户重新授权「画面预览」。')
    }
    if (scope === 'control' && granted !== 'control') {
      throw new Error('当前授权范围不含操作控制：请让用户重新授权「操作控制」。')
    }
    return active
  }

  /** One capture for a tool call, written where the model can read it. */
  async toolScreen() {
    const active = this.tool('preview')
    const task = AbortSignal.timeout(15000)
    const png = await this.adb.frame(active.device, task)
    const { width, height } = parseFrame(png)
    const at = this.now()
    const rotation = await this.adb.rotation(active.device, task).catch(() => null)
    const focus = await this.adb.focus(active.device, task).catch(() => '')
    const stamp = stampName(new Date(at))
    const path = join(this.files, `screen-${stamp}.png`)
    await mkdir(this.files, { recursive: true })
    await writeFile(path, png)
    return { path, width, height, rotation: rotation ?? 0, focus: focus ?? '', at }
  }

  /** Game play: one observation for the model — a cropped, downscaled copy of
   *  the frame. Decoding here keeps the tool contract simple (the model gets a
   *  readable file path plus the real pixel geometry), and the pure
   *  `observeFrame` pipeline is unit-tested without a device. */
  async toolObserve(region, maxSide) {
    const active = this.tool('preview')
    const task = AbortSignal.timeout(15000)
    const png = await this.adb.frame(active.device, task)
    const source = decodePng(png)
    const { width, height } = source
    const at = this.now()
    const rotation = await this.adb.rotation(active.device, task).catch(() => null)
    const focus = await this.adb.focus(active.device, task).catch(() => '')
    const view = observeFrame(source, region, maxSide)
    const stamp = stampName(new Date(at))
    const path = join(this.files, `observe-${stamp}.png`)
    await mkdir(this.files, { recursive: true })
    await writeFile(path, encodePng(view))
    return { path, width: view.width, height: view.height, source: { width, height }, rotation: rotation ?? 0, focus: focus ?? '', at }
  }

  async toolPress(action, args) {
    const active = this.tool('control')
    await this.press(active, action, args, AbortSignal.timeout(15000))
  }

  /** Tools can install a build straight from the plugin's apk/ directory. */
  async apkPath(name) {
    if (typeof name !== 'string' || basename(name) !== name || !/\.apk$/i.test(name)) {
      throw new Error('只能安装 apk/ 目录下的 .apk 文件。')
    }
    const path = join(this.apks, name)
    const info = await stat(path).catch(() => null)
    if (!info?.isFile()) throw new Error('没有找到这个安装包，请先用 npm run sign:test 生成。')
    if (info.size > 64 * 1024 * 1024) throw new Error('安装包超过 64 MB，拒绝安装。')
    return path
  }

  /** Tool-side pull: same whitelist as the panel, no ticket indirection. */
  async toolLog(limit, filter, level) {
    const active = this.tool('control')
    const { text } = await this.adb.logcat(active.device, AbortSignal.timeout(60000), limit, filter, level)
    const dir = join(this.files, (active.session.id ?? active.session.sid).slice(0, 8))
    const stamp = stampName()
    const path = join(dir, `logcat-${stamp}.txt`)
    await mkdir(dir, { recursive: true })
    await writeFile(path, text)
    return { path, text }
  }

  /** V0.5 用例执行：cases/<名字>.json 按顺序跑一遍，报告写进会话的文件目录，
   *  和导出文件一样受会话、授权与下载白名单约束。
   *  params 是本次运行的参数覆盖值，只覆盖用例里声明过的参数。 */
  async caseRun(name, params, outer, via = 'single') {
    const active = this.tool('control')
    const file = caseFile(name)
    const raw = await readFile(join(this.cases, file), 'utf8').catch(() => {
      throw new Error('没有找到这个用例文件。')
    })
    if (Buffer.byteLength(raw) > 64 * 1024) throw new Error('用例文件超过 64 KB。')
    let parsed
    try { parsed = JSON.parse(raw) } catch { throw new Error('用例文件不是合法的 JSON。') }
    return this.#executePlan(active, casePlan(parsed, { params }), outer, via, file)
  }

  /** 用例与游戏宏共用的执行尾巴：跑计划、写报告、进历史。
   *  label 是历史里显示的来源文件名（游戏宏形如 fsandroid.json#open-bag）。 */
  async #executePlan(active, plan, outer, via, label) {
    const signal = AbortSignal.any([AbortSignal.timeout(180000), ...(outer ? [outer] : [])])
    const act = async step => {
      if (!active.session.live()) throw new Error('会话已结束。')
      return this.actStep(active, step, signal)
    }
    // 型号来自会话握手；没有就只报序列号，绝不编造。
    const phone = { serial: active.device.serial }
    if (active.session.model) phone.model = active.session.model
    const report = await caseRun(plan, { act, now: () => this.now(), signal: outer, meta: { device: phone } })
    const dir = join(this.files, (active.session.id ?? active.session.sid).slice(0, 8))
    const stamp = stampName()
    const path = join(dir, `report-${stamp}.json`)
    await mkdir(dir, { recursive: true })
    await writeFile(path, JSON.stringify(report, null, 2), 'utf8')
    active.files = [...new Set([...(active.files ?? []), path])]
    const info = await stat(path).catch(() => ({ size: 0 }))
    // 历史回放：单份运行和队列共用这一份记录，只留本次会话最近 20 次。
    await this.archiveAdd(active, {
      file: label, name: report.name, conclusion: report.conclusion,
      passed: report.passed, total: report.total, at: Date.now(), via,
      report: { name: basename(path), size: info.size },
      // 视觉回归要知道这一次截了哪几张：证据文件名按步骤顺序排好，两次运行
      // 就按这个顺序一一对比（第 i 张对第 i 张）。
      shots: (report.evidence ?? []).map(row => row.file),
    })
    return { report, path, name: basename(path), size: info.size }
  }

  // ---- 游戏配置与宏（GAME.md §3.4）----

  /** games/ 目录里所有游戏配置；坏文件带 error 返回，不抛。 */
  async gameList() {
    return listGames(this.games)
  }

  /** 读一份游戏配置。名字可以不带 .json，这里补上再校验。 */
  async gameConfig(name) {
    return readGame(this.games, gameFileName(
      typeof name === 'string' && name && !name.endsWith('.json') ? `${name}.json` : name))
  }

  /** 跑一份游戏宏：区域按设备真实分辨率换算成坐标，其余走用例同一条路。 */
  async gameRun(name, macro, params, outer) {
    const active = this.tool('control')
    const game = await this.gameConfig(name)
    const found = game.macros.find(row => row.name === macro)
    if (!found) throw new Error(`游戏「${game.name}」没有名为「${macro}」的宏。`)
    const file = name.endsWith('.json') ? name : `${name}.json`
    const display = await this.adb.display(active.device, AbortSignal.timeout(10000)).catch(() => null)
    const size = display ?? (game.screen ? { width: game.screen.width, height: game.screen.height } : null)
    if (!size) throw new Error('读不到屏幕尺寸，无法解析区域坐标。')
    const steps = found.steps.map(step => resolveStep(step, game.regions, size))
    const plan = casePlan({ name: `${file}#${found.name}`, steps }, { params })
    return this.#executePlan(active, plan, outer, 'game', `${file}#${found.name}`)
  }
  /** 单个用例的落地动作。用例执行与探索共用这一套动作，避免两条路分叉。 */
  /** 用例历史落盘：面板刷新、换会话、重启 DSH 都能接着回放，最多留 200 条。 */
  archiveFile() { return join(this.files, 'history.jsonl') }

  async archiveList(serial) {
    const raw = await readFile(this.archiveFile(), 'utf8').catch(() => '')
    const rows = []
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue
      let row
      try { row = JSON.parse(line) } catch { continue }
      if (!row || (serial && row.serial !== serial)) continue
      rows.push(row)
    }
    return rows.slice(-20).reverse()
  }

  async archiveAdd(entry, record) {
    await mkdir(this.files, { recursive: true })
    const row = { ...record, serial: entry.device.serial, sid: entry.session.sid }
    await appendFile(this.archiveFile(), JSON.stringify(row) + '\n', 'utf8')
    const all = (await readFile(this.archiveFile(), 'utf8').catch(() => '')).split('\n').filter(Boolean)
    if (all.length > 200) await writeFile(this.archiveFile(), all.slice(-200).join('\n') + '\n', 'utf8')
    const same = old => old.at === record.at && old.file === record.file
    entry.caseHistory = [record, ...(entry.caseHistory ?? []).filter(old => !same(old))].slice(0, 20)
    return entry.caseHistory
  }

  async actStep(active, step, signal) {
    const task = () => AbortSignal.timeout(Math.min(60000, step.do === 'wait' ? step.ms + 5000 : 20000))
    switch (step.do) {
      case 'launch': await this.adb.launch(active.device, step.pkg, task()); return `已启动 ${step.pkg}`
      case 'stop': await this.adb.forceStop(active.device, step.pkg, task()); return `已停止 ${step.pkg}`
      case 'wait': await new Promise(resolve => setTimeout(resolve, step.ms)); return `等待 ${step.ms}ms`
      case 'tap': await this.press(active, 'tap', [String(step.x), String(step.y)], signal); return `点击 (${step.x}, ${step.y})`
      case 'long': await this.press(active, 'hold', [String(step.x), String(step.y)], signal); return `长按 (${step.x}, ${step.y})`
      case 'swipe':
        await this.press(active, 'swipe', [step.x, step.y, step.toX, step.toY, step.ms].map(String), signal)
        return `滑动 (${step.x}, ${step.y}) → (${step.toX}, ${step.toY})`
      case 'text': await this.press(active, 'text', [escapeText(step.text)], signal); return `输入 ${step.text.length} 个字符`
      case 'key': await this.press(active, 'key', [step.name], signal); return `发送 ${step.name}`
      case 'tapRegion': throw new Error('tapRegion 要在宏执行前解析成坐标；单独跑用例请改用 tap。')
      case 'waitStable': return this.stepStable(active, step)
      case 'tapIf': return this.stepTapIf(active, step, signal)
      case 'node': {
        const nodes = await this.adb.uiTree(active.device, task())
        const found = nodes.find(node => [node.text, node.desc, node.id].some(field => field && field.includes(step.text)))
        if (!found) throw new Error(`没有找到包含「${step.text}」的控件。`)
        await this.press(active, 'tap', [String(found.center.x), String(found.center.y)], signal)
        return `点击「${found.text || found.desc || found.id}」`
      }
      case 'expect': {
        // 断言靠轮询 dump 实现：文字出现（text/node）或消失（absent）都算成立。
        // 失败文案只说「N 秒内」，不能写「超时/取消/授权」——cases.js 会把它
        // 当成环境阻塞而报 blocked，但断言不成立应该报 failed。
        const began = Date.now()
        const seconds = step.ms % 1000 === 0 ? String(step.ms / 1000) : (step.ms / 1000).toFixed(1)
        const present = nodes => nodes.some(node =>
          [node.text, node.desc, node.id].some(field => field && field.includes(step.text)))
        for (;;) {
          if (!active.session.live()) throw new Error('会话已结束。')
          const nodes = await this.adb.uiTree(active.device, AbortSignal.timeout(Math.min(20000, step.ms + 5000)))
          const settled = step.kind === 'absent' ? !present(nodes) : present(nodes)
          if (settled) {
            const verb = step.kind === 'absent' ? '消失' : '出现'
            return { note: `断言成立：${verb}「${step.text}」（${Date.now() - began}ms）`,
              expect: { kind: step.kind, text: step.text } }
          }
          if (Date.now() - began >= step.ms) break
          await new Promise(resolve => setTimeout(resolve, 250))
        }
        if (step.kind === 'absent') throw new Error(`断言失败：「${step.text}」${seconds} 秒内没有消失。`)
        throw new Error(`断言失败：${seconds} 秒内没有出现「${step.text}」。`)
      }
      default: {
        // 截图是证据：落在会话文件目录里，报告里记文件名，面板可下载。
        const png = await this.adb.frame(active.device, task())
        const dir = join(this.files, (active.session.id ?? active.session.sid).slice(0, 8))
        const stamp = stampName()
        const shot = `${step.as}-${stamp}.png`
        await mkdir(dir, { recursive: true })
        const path = join(dir, shot)
        await writeFile(path, png)
        active.files = [...new Set([...(active.files ?? []), path])]
        return { note: `截图 ${shot}`, file: shot }
      }
    }
  }

  /** waitStable：轮询截图，直到连续两帧的平均差小于阈值或预算用完。
   *  判稳比的是缩略图（64px 长边），全分辨率的动画噪声不会误判成「还在动」。 */
  async stepStable(active, step) {
    const began = Date.now()
    let prev = null
    for (;;) {
      if (!active.session.live()) throw new Error('会话已结束。')
      const png = await this.adb.frame(active.device, AbortSignal.timeout(20000))
      const small = boxDownscale(decodePng(png), 64)
      if (prev && frameDiff(small, prev) < STABLE_DIFF) return `画面已稳定（${Date.now() - began}ms）`
      prev = small
      if (Date.now() - began >= step.ms) throw new Error(`画面在 ${step.ms}ms 内没有稳定下来。`)
      await new Promise(resolve => setTimeout(resolve, 400))
    }
  }

  /** tapIf：等某个像素变到目标颜色（容差内）再点它一次；超时算这一步失败。 */
  async stepTapIf(active, step, signal) {
    const began = Date.now()
    for (;;) {
      if (!active.session.live()) throw new Error('会话已结束。')
      const png = await this.adb.frame(active.device, AbortSignal.timeout(20000))
      const frame = decodePng(png)
      if (step.x < frame.width && step.y < frame.height) {
        const at = (step.y * frame.width + step.x) * 4
        const distance = Math.abs(frame.data[at] - step.color[0]) +
          Math.abs(frame.data[at + 1] - step.color[1]) +
          Math.abs(frame.data[at + 2] - step.color[2])
        if (distance <= step.tolerance * 3) {
          await this.press(active, 'tap', [String(step.x), String(step.y)], signal)
          return `条件满足，已点击 (${step.x}, ${step.y})`
        }
      }
      if (Date.now() - began >= step.timeout) throw new Error(`颜色条件在 ${step.timeout}ms 内没有满足。`)
      await new Promise(resolve => setTimeout(resolve, 500))
    }
  }

  /** V0.6 限定范围探索：把用例步骤当探索路径，但每一步落地之前先扫一遍界面——
   *  命中支付、删除、权限、会话这类高风险区域就停下、截图留证、把控制权交回
   *  人工。不自动确认弹窗，也不复用「上次已授权」的判断：每次都要重新授权。 */
  async caseExplore(active, file, params, outer) {
    const name = caseFile(file)
    const raw = await readFile(join(this.cases, name), 'utf8').catch(() => {
      throw new Error('没有找到这个用例文件。')
    })
    if (Buffer.byteLength(raw) > 64 * 1024) throw new Error('用例文件超过 64 KB。')
    let parsed
    try { parsed = JSON.parse(raw) } catch { throw new Error('用例文件不是合法的 JSON。') }
    const plan = casePlan(parsed, { params })
    const signal = AbortSignal.any([AbortSignal.timeout(180000), ...(outer ? [outer] : [])])
    const dir = join(this.files, (active.session.id ?? active.session.sid).slice(0, 8))
    const steps = []
    const evidence = []
    let halted = null
    for (let index = 0; index < plan.steps.length; index++) {
      const step = plan.steps[index]
      if (!active.session.live()) throw new Error('会话已结束。')
      // 扫描放在动作之前：只有确认眼前的界面没有高风险区域，才允许点下一步。
      if (step.do !== 'wait') {
        const nodes = await this.adb.uiTree(active.device, AbortSignal.timeout(15000)).catch(() => [])
        const hit = scanRisk(nodes)
        if (hit) {
          const png = await this.adb.frame(active.device, AbortSignal.timeout(15000)).catch(() => null)
          let shot = ''
          if (png) {
            shot = `explore-stop-${stampName()}.png`
            await mkdir(dir, { recursive: true })
            await writeFile(join(dir, shot), png)
            active.files = [...new Set([...(active.files ?? []), join(dir, shot)])]
            evidence.push({ index, file: shot })
          }
          halted = { index, do: step.do, kind: hit.kind, text: hit.text, at: Date.now(), file: shot }
          break
        }
      }
      try {
        const out = await this.actStep(active, step, signal)
        const note = typeof out === 'string' ? out : out?.note ?? ''
        if (out?.file) evidence.push({ index, file: out.file })
        steps.push({ index, do: step.do, note, ok: true })
      } catch (error) {
        halted = { index, do: step.do, kind: 'error', text: error.message, at: Date.now(), file: '' }
        break
      }
    }
    const report = {
      file: name, name: plan.name, startedAt: new Date().toISOString(), ms: 0,
      conclusion: halted ? 'blocked' : 'passed',
      passed: steps.length, total: plan.steps.length, steps, evidence,
      ...(params ? { params } : {}),
      explore: { halted },
    }
    const path = join(dir, `explore-${stampName()}.json`)
    await mkdir(dir, { recursive: true })
    await writeFile(path, JSON.stringify(report, null, 2), 'utf8')
    active.files = [...new Set([...(active.files ?? []), path])]
    const info = await stat(path).catch(() => ({ size: 0 }))
    await this.archiveAdd(active, {
      file: name, name: report.name, conclusion: report.conclusion,
      passed: report.passed, total: report.total, at: Date.now(), via: 'explore',
      report: { name: basename(path), size: info.size },
      shots: evidence.map(row => row.file),
    })
    return { report, path, name: basename(path), size: info.size }
  }

  /** V0.6 队列：cases/ 里的用例按文件名顺序跑，任何一份不是 passed 就停下，
   *  后面的不进报告也不编造结果。每份的报告照常落盘，队列再写一份汇总。 */
  /**
   * 两次运行的对比。from/to 是面板历史列表的下标（0 = 最近一次）。
   * 报告文件在会话目录里按时间戳命名，历史摘要里记着文件名。
   */
  async caseCompare(active, { from, to }) {
    // 面板只发字符串字段（见 validate），下标在这里转回数字。
    const runs = active.caseHistory ?? []
    const pick = (index, label) => {
      if (!Number.isInteger(index) || index < 0 || index >= runs.length) {
        throw new Error(`${label}这次运行不在历史里，刷新列表后再选。`)
      }
      return runs[index]
    }
    const base = pick(Number(from), '基准')
    const next = pick(Number(to), '对比')
    if (base === next) throw new Error('基准和对比选了同一次运行。')
    const dir = join(this.files, (active.session.id ?? active.session.sid).slice(0, 8))
    const load = async (run) => {
      const name = run.report?.name
      const raw = name ? await readFile(join(dir, name)).catch(() => null) : null
      if (!raw) throw new Error('有一份报告已经被清理了，换两次更近的运行再对比。')
      try {
        return JSON.parse(raw.toString('utf8'))
      } catch {
        throw new Error('报告文件读不出来，可能已被覆盖。')
      }
    }
    const compare = compareReports(await load(base), await load(next))
    return {
      ...compare,
      from: { at: base.at, via: base.via },
      to: { at: next.at, via: next.via },
    }
  }

  async caseQueue(active, outer) {
    const names = await this.caseList()
    if (names.length === 0) throw new Error('cases/ 目录里还没有用例。')
    const results = []
    let lastOut
    for (const name of names) {
      const stop = new AbortController()
      active.caseAbort = stop
      let out
      try {
        out = await this.caseRun(name, undefined, AbortSignal.any([stop.signal, ...(outer ? [outer] : [])]), 'queue')
      } finally {
        active.caseAbort = undefined
      }
      lastOut = out
      results.push({
        file: name, conclusion: out.report.conclusion, passed: out.report.passed,
        total: out.report.total, report: out.name,
      })
      if (out.report.conclusion !== 'passed') break
    }
    const last = results[results.length - 1]
    const summary = {
      total: names.length,
      ran: results.length,
      skipped: names.slice(results.length),
      // 全部跑完是 passed；中途停下就是那一份的结论（failed / blocked / cancelled）。
      conclusion: results.every(row => row.conclusion === 'passed') ? 'passed' : last.conclusion,
      results,
    }
    const dir = join(this.files, (active.session.id ?? active.session.sid).slice(0, 8))
    const stamp = stampName()
    const path = join(dir, `queue-${stamp}.json`)
    await mkdir(dir, { recursive: true })
    await writeFile(path, JSON.stringify(summary, null, 2), 'utf8')
    active.files = [...new Set([...(active.files ?? []), path])]
    // 队列跑完，「查看上次报告」应该指最后那一份，而不是上一次单跑的报告。
    active.lastReport = { report: lastOut.report, file: { name: lastOut.name, size: lastOut.size } }
    return { summary, path, name: basename(path) }
  }

  /** cases/ 目录里的用例清单：名字就是文件名，模型按名字挑一份来跑。 */
  async caseList() {
    const names = await readdir(this.cases).catch(() => [])
    return names.filter(name => /\.json$/i.test(name) && !name.startsWith('.')).sort()
  }

  /** V0.6 性能历史：一次 perf 或一组内存采样记一个点，最多留 60 个。
   *  曲线只画本次会话，会话结束随 entry 一起丢失，不落盘。 */
  recordPerf(active, entry) {
    active.perfHistory = [...(active.perfHistory ?? []), entry].slice(-60)
  }

  /** 证据打包：会话目录里已有的文件 + 现场日志 + 内存状态 → 一个 ZIP。
   *  面板与 android_evidence 工具走同一条路径，避免两套清单。 */
  async bundle(active, signal = null) {
    const session = active.session
    const dir = join(this.files, (session.id ?? session.sid).slice(0, 8))
    await mkdir(dir, { recursive: true })
    const pieces = []
    let budget = 30 * 1024 * 1024
    for (const name of await readdir(dir).catch(() => [])) {
      if (!/^[\w .\-()+]{1,120}$/.test(name) || name.endsWith('.zip')) continue
      const path = join(dir, name)
      const info = await stat(path).catch(() => null)
      if (!info?.isFile() || info.size > 5 * 1024 * 1024 || info.size > budget) continue
      pieces.push({ name, data: await readFile(path) })
      budget -= info.size
    }
    let log = ''
    try {
      const task = AbortSignal.any([this.authorize(active, true), ...(signal ? [signal] : [])])
      log = (await this.adb.logcat(active.device, task, 500, '', '')).text
    } catch { /* 掉线时少一份日志，仍然值得打包 */ }
    if (log) pieces.push({ name: 'logcat-now.txt', data: Buffer.from(log, 'utf8') })
    const at = new Date()
    // 会话里还有一部分状态只活在内存里（性能采样、用例历史、上次报告），
    // 它们不落盘但正是复盘时最想看的，所以一并写进 state.json。
    const state = {
      at: at.toISOString(),
      session: { sid: session.sid, scope: session.scope, phase: session.phase },
      device: { serial: active.device?.serial ?? null, model: active.device?.model ?? null },
      perf: active.perfHistory ?? [],
      history: active.caseHistory ?? [],
      lastReport: active.lastReport
        ? { file: active.lastReport.file, report: active.lastReport.report }
        : null,
    }
    pieces.push({ name: 'state.json', data: Buffer.from(JSON.stringify(state, null, 2), 'utf8') })
    const summary = [
      '# 安卓真机会话证据',
      '',
      `- 生成时间：${at.toISOString()}`,
      `- 设备：${active.device?.serial ?? ''}${active.device?.model ? `（${active.device.model}）` : ''}`,
      `- 授权范围：${session.scope}`,
      `- 阶段：${session.phase}`,
      `- 文件：${pieces.length + 1} 个（含本摘要）`,
      '',
      '## 清单',
      '',
      ...pieces.map(piece => `- ${piece.name}（${piece.data.length} B）`),
      '- summary.md（本文件）',
      '',
    ].join('\n')
    pieces.push({ name: 'summary.md', data: Buffer.from(summary, 'utf8') })
    const archive = zip(pieces, at)
    const name = `bundle-${at.toISOString().replace(/[:.]/g, '-').slice(0, 19)}.zip`
    const local = join(dir, name)
    await writeFile(local, archive)
    active.files = [...new Set([...(active.files ?? []), local])]
    return { bundle: { name, size: archive.length, files: pieces.length } }
  }

  async pullToTool(active, remote) {
    const dir = join(this.files, (active.session.id ?? active.session.sid).slice(0, 8))
    const path = join(dir, basename(remote))
    await mkdir(dir, { recursive: true })
    try {
      await this.adb.pullFile(active.device, AbortSignal.timeout(60000), remote, path, 20 * 1024 * 1024)
    } catch (error) {
      await rm(path, { force: true })
      throw error
    }
    const info = await stat(path)
    return { path, size: info.size }
  }

  async scan(signal) {
    this.rows = []
    this.scanned = undefined
    this.warning = undefined
    const devices = await this.adb.list(signal)
    this.rows = devices.map(device => ({ ...device, key: randomUUID() }))
    this.scanned = Date.now()
  }

  async bootstrap(body, signal) {
    const { op, view, key, endpoint, ticket } = body
    // 每台设备各自的安装确认单：多设备时准备第二台不能把第一台的单子冲掉。
    const approval = key ? this.approval.get(key) : undefined
    if (key) this.approval.delete(key)
    else this.approval.clear() // 没有 key 的检查（probe/scan）照旧清空，保持原有安全语义
    if (op === 'probe' || op === 'scan') await (this.ready = this.probe())
    else await (this.ready ??= this.probe())
    signal.throwIfAborted()
    if (op === 'probe') return
    if (op === 'remove') {
      if (!this.phones.some(p => p.id === body.deviceId)) throw new Error(unavailable)
      try { await this.registry.remove(body.deviceId) } catch { throw new Error(storageError) }
      await this.refreshRegistry()
      return
    }
    if (!this.windows || !this.version || !this.apk || this.registryError) throw new Error('请先修复环境检查中的问题。')
    if (op === 'scan') return this.scan(signal)
    if (op === 'pair') return this.adb.pair(endpoint, body.code, signal)
    if (op === 'connect') {
      await this.adb.connect(endpoint, signal)
      return this.scan(signal)
    }
    const row = this.rows.find(item => item.key === key)
    if (!row?.id || row.state !== 'device') throw new Error(unavailable)
    const { sha256, version, signer } = this.apk.meta
    if (op === 'prepare' && row.helper === 'missing') {
      const challenge = { key, view, sha256, version, signer, ticket: randomUUID(), until: this.now() + 60000 }
      this.approval.set(key, challenge)
      return { ticket: challenge.ticket }
    }
    if (op === 'install' || op === 'decline') {
      if (!approval || approval.view !== view || approval.key !== key || approval.ticket !== ticket ||
          approval.sha256 !== sha256 || approval.version !== version || approval.signer !== signer ||
          row.helper !== 'missing' || this.now() >= approval.until) throw new Error('安装确认已失效。请重新检查设备。')
      if (op === 'decline') return
      row.helper = undefined
      let bytes
      try { bytes = await this.apk.read() } catch { throw new Error('测试包已变化，请重新核对插件来源。') }
      if (this.now() >= approval.until) throw new Error('安装确认已过期。')
      await this.adb.install(row, bytes, sha256, signal)
      row.helper = 'verified'
      return
    }
    if (op !== 'inspect' && op !== 'open') throw new Error(unavailable)
    row.helper = undefined
    row.helper = await this.adb.inspect(row, sha256, signal)
    if (op === 'inspect') return
    if (row.helper !== 'verified') throw new Error('请先安装并核验本版手机助手。')
    await this.start(row, view, signal)
  }

  async start(row, view, signal) {
    // 多设备并发要有个上限：每台设备都是独立会话、独立投屏与授权，
    // 连到第四台只会让面板和手机都变慢，不如早点说清楚。
    if (this.sessions.size >= 3) throw new Error('最多同时连 3 台设备：先停掉一台，再连新的。')
    const secureContext = await this.identity(this.store, signal)
    await this.refreshRegistry()
    if (this.registryError) throw new Error(storageError)
    const { fingerprint: pin, port } = await this.adb.identity(row, signal)
    const known = this.phones.find(p => p.pin === pin)
    const tunnel = await this.adb.forward(row, port, signal)
    let socket
    try {
      const connection = await this.link({ secureContext, pin, port: tunnel.port, signal })
      socket = connection.socket
      signal.throwIfAborted()
      if (this.closed) throw new Error('插件已停止。')
      const entry = { key: row.key, view, pin, seen: this.now(), tunnel, nonce: randomUUID(),
        // A device handle is captured once: ADB ops re-validate it, so a swapped
        // transport can never receive an operation meant for another phone.
        device: { serial: row.serial, id: row.id, state: 'device' } }
      const session = entry.session = new Session({
        socket, hostPin: connection.hostPin, pin, host: hostname(), known, now: this.now,
        remember: async model => {
          const device = await this.registry.remember(pin, model)
          await this.refreshRegistry()
          if (this.registryError) throw new Error(storageError)
          return device
        },
        onEnd: reason => this.end(entry, reason),
        onActive: () => { this.protect(entry) },
      })
      this.last = undefined
      this.warning = undefined
      this.active = entry
      this.sessions.set(entry.session.sid, entry)
      // 接着上一轮的用例历史：同一台设备的历史存在磁盘上，面板刷新也不丢。
      entry.caseHistory = await this.archiveList(row.serial)
      this.timer = setInterval(() => this.watchdog(), 500)
      this.timer.unref?.()
      session.start()
    } catch (error) {
      socket?.destroy()
      await this.release(tunnel)
      throw error
    }
  }

  // MIUI 等系统会把后台进程整个冻结，心跳随之停摆，会话就被误判成断线。
  // 授权通过后立刻把助手放进省电白名单、提到 active 桶、允许后台运行：
  // 三条命令都可能被系统拒绝，失败不影响会话，只记录结果供排查。
  async protect(entry) {
    try {
      const [whitelisted, bucketed, background] = await this.adb.power(entry.device, packageName)
      if (!whitelisted || !bucketed || !background) {
        console.log(`[dsa] power guard partial whitelist=${whitelisted} bucket=${bucketed} background=${background}`)
      }
    } catch (error) {
      console.log(`[dsa] power guard skipped: ${error?.message || 'unknown'}`)
    }
  }

  // 把手机的「应用详情」页推到前台，用户在那里把省电策略改成「无限制」。
  // 这只是帮用户少点两下，不做任何校验——改没改成功由下一轮会话自己证明。
  async powerSettings(entry) {
    await this.adb.powerSettings(entry.device, packageName)
    return {}
  }

  async release(tunnel) {
    try { await tunnel.close() } catch { this.warning = 'tunnel' }
  }

  end(entry, reason) {
    this.sessions.delete(entry.session.sid)
    if (this.active !== entry) {
      // 后台会话（非当前聚焦）自己断了：只收它自己的隧道与文件，不动面板状态。
      Promise.allSettled([this.release(entry.tunnel), this.settle(entry, reason),
        ...(entry.files ?? []).map(file => rm(file, { force: true }))])
      return
    }
    trace(entry, reason, entry.absent == null ? null : Math.round(this.now() - entry.absent))
    if (reason === 'stopped' && entry.autoStop) reason = entry.autoStop === 'timeout' ? 'panel-left-timeout' : 'panel-left'
    clearInterval(this.timer)
    this.active = undefined
    entry.shot = undefined
    this.tickets.clear()
    this.last = { key: entry.key, serial: entry.device.serial, reason, at: Date.now() }
    this.cleaning = Promise.all([this.release(entry.tunnel), this.settle(entry, reason)])
      .then(() => Promise.allSettled([
        ...(entry.records ?? []).map(file => rm(file, { force: true })),
        ...(entry.files ?? []).map(file => rm(file, { force: true })),
      ]))
      .finally(() => { this.cleaning = undefined })
  }

  async settle(entry, reason) {
    try {
      await entry.session.saving
      if (reason === 'forgotten') {
        const phone = (await this.registry.list()).find(p => p.pin === entry.pin)
        if (phone) await this.registry.remove(phone.id)
      }
      await this.refreshRegistry()
    } catch { this.registryError = true }
  }

  async dispose() {
    this.closed = true
    this.tickets.clear()
    this.approval.clear()
    this.job?.abort.abort()
    this.active?.session.finish('unloaded')
    await Promise.allSettled([this.job?.work, this.cleaning, this.adb.dispose()])
  }
}
