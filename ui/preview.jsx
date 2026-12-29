// Snapshot preview for an authorized session.
//
// `adb exec-out screencap -p` needs about two seconds on a 2880×1800 phone over
// Wi-Fi, so this is a diagnostic snapshot with an optional slow refresh, not a
// video mirror. Every frame is a single PNG delivered once through a
// single-use ticket; nothing is buffered, recorded or sent to the model.
//
// The granted scope gates this whole block: 'preview' is view only, 'control'
// adds manual taps, keys and text. The panel remounts per session (key={sid}),
// and every async path re-checks `live`, so a waiting or in-flight action never
// crosses into a new session.
//
// Frames themselves are never buffered or sent to the model. Recording is an
// explicit, user-requested 15-second screenrecord export kept on this PC for
// download: a single blocking request with no progress and no cancel. While it
// runs the live stream must stay off, and vice versa.
import React, { useCallback, useEffect, useRef, useState } from 'react'
import { Icon } from './icons.jsx'
import { point, finish } from './gesture.js'
import { popout } from './popout.js'
import { Live } from './live.jsx'
import { savePng } from './save.js'
import { RECORD_SECONDS, recordBusyLabel, recordHint, recordSaved, recordUrl } from './messages.js'

// 快照模式是诊断用的兜底通道，一帧要等手机 PNG 编码加一次往返；2 秒一轮
// 基本就是它能给出的上限，再快只会把请求堆在设备上。
const REFRESH_MS = 2000
const TAP_SLOP = 24
const HOLD_MS = 600
// 用例的四种结论：阻塞是环境断了（重连可接着跑），取消是用户中途停下。
const CHANGED = {
  fixed: ['由失败转通过', 'Failed → passed'],
  broke: ['由通过转失败', 'Passed → failed'],
  added: ['这次多了一步', 'Step added'],
  removed: ['这次少了一步', 'Step removed'],
}

const CONCLUSION = {
  passed: ['用例通过', 'Case passed'],
  failed: ['用例失败', 'Case failed'],
  blocked: ['用例阻塞：环境中断', 'Case blocked'],
  cancelled: ['用例已取消', 'Case cancelled'],
}
const KEYS = [['BACK', 'back', '返回', 'Back'], ['HOME', 'home', '主页', 'Home'], ['RECENTS', 'recent', '最近', 'Recent']]

// The bridge validates every coordinate as a string; toFixed returns one.
const round = (value) => value.toFixed(4)

// 整机流量速率：读数按字节/秒给，面板只做单位换算，不四舍五入到 0。
const rate = (value) => (value >= 1048576 ? `${(value / 1048576).toFixed(1)} MB/s`
  : value >= 1024 ? `${(value / 1024).toFixed(0)} KB/s`
    : `${Math.round(value)} B/s`)

// V0.6 用例库：面板里能编辑的就是这十一种动作，字段与 lib/cases.js 的白名单
// 一一对应；保存时服务端再用 plan() 复核一遍，面板只是让人少打 JSON。
const VERBS = [
  ['tap', '点击', 'Tap'], ['long', '长按', 'Long press'], ['swipe', '滑动', 'Swipe'],
  ['key', '按键', 'Key'], ['text', '输入文字', 'Text'], ['node', '按文字点击控件', 'Tap node'],
  ['launch', '启动应用', 'Launch'], ['stop', '停止应用', 'Stop app'],
  ['wait', '等待', 'Wait'], ['screenshot', '截图', 'Screenshot'],
  ['expect', '断言', 'Assert'],
]
const STEP_FIELDS = {
  launch: ['pkg'], stop: ['pkg'], wait: ['ms'], tap: ['x', 'y'], long: ['x', 'y'],
  swipe: ['x', 'y', 'toX', 'toY', 'ms'], text: ['text'], key: ['name'], node: ['text'], screenshot: ['as'],
  expect: ['kind', 'text', 'timeout'],
}
const NUMBERS = new Set(['x', 'y', 'toX', 'toY', 'ms', 'timeout'])
const STEP_KEYS = ['HOME', 'BACK', 'RECENTS', 'ENTER']
// 断言类型的三档语义：text/node 等它出现，absent 等它消失。
const EXPECT_KINDS = [
  ['text', '出现文字', 'Text appears'],
  ['node', '存在节点', 'Node exists'],
  ['absent', '消失', 'Disappears'],
]
const FIELD_LABELS = {
  x: ['X', 'X'], y: ['Y', 'Y'], toX: ['终点 X', 'To X'], toY: ['终点 Y', 'To Y'],
  ms: ['时长 ms', 'Duration ms'], pkg: ['应用包名', 'Package'],
  text: ['文字', 'Text'], name: ['按键', 'Key'], as: ['截图名', 'Shot name'],
  kind: ['断言类型', 'Assert'], timeout: ['等待上限 ms', 'Timeout ms'],
}
const BLANK = {
  tap: { x: 540, y: 1200 }, long: { x: 540, y: 1200 },
  swipe: { x: 540, y: 1800, toX: 540, toY: 600, ms: 300 },
  key: { name: 'HOME' }, text: { text: '' }, node: { text: '' },
  launch: { pkg: '' }, stop: { pkg: '' }, wait: { ms: 500 }, screenshot: { as: 'step' },
  expect: { kind: 'text', text: '', timeout: 3000 },
}

function blankStep(verb) {
  return { do: verb, ...BLANK[verb] }
}

// 参数默认值统一成字符串，文本框里编辑的就是它。
function defaultsOf(draft) {
  const raw = draft?.params && typeof draft.params === 'object' ? draft.params : {}
  const out = {}
  for (const [name, value] of Object.entries(raw)) out[name] = String(value)
  return out
}

// 面板里存的是数字，发出去前再按白名单整形；服务端仍会逐项校验。
function caseBody(draft) {
  return {
    // 参数是文件里声明好的，编辑器不改它，但保存时必须原样带回去，否则会被 plan() 丢掉。
    ...(draft.params && Object.keys(draft.params).length ? { params: draft.params } : {}),
    name: draft.name.trim(),
    steps: draft.steps.map((step) => {
      const out = { do: step.do }
      for (const field of STEP_FIELDS[step.do]) {
        // 后端的 timeout 拒绝 0：清空输入框时回落默认值，而不是发个非法数字。
        out[field] = field === 'timeout'
          ? (Number(step[field]) || 3000)
          : NUMBERS.has(field) ? Number(step[field]) : step[field]
      }
      return out
    }),
  }
}

// 应用没有可跨进程取回的图标：用包名末段做标识块，颜色由包名散列决定，
// 同一个应用每次都是同一块颜色，不需要额外的图片通道。
function monogram(pkg) {
  const tail = pkg.split('.').filter(Boolean).pop() ?? pkg
  return tail.slice(0, 2).toUpperCase()
}

function tint(pkg) {
  let hash = 0
  for (let index = 0; index < pkg.length; index++) hash = (hash * 31 + pkg.charCodeAt(index)) % 360
  return `hsl(${hash} 42% 42%)`
}

/** V0.6 性能曲线：一条折线加首末值，够看趋势就够，不引入图表库。 */
function Trend({ label, points, unit, format = value => value.toFixed(0) }) {
  if (points.length < 2) return null
  const W = 320
  const H = 72
  const PAD = 8
  const values = points.map(point => point.value)
  const max = Math.max(...values)
  const min = Math.min(...values)
  const span = max - min || 1
  const x = index => PAD + (index * (W - PAD * 2)) / (points.length - 1)
  const y = value => H - PAD - ((value - min) / span) * (H - PAD * 2)
  const line = points
    .map((point, index) => `${index === 0 ? 'M' : 'L'}${x(index).toFixed(1)} ${y(point.value).toFixed(1)}`)
    .join(' ')
  const first = points[0].value
  const last = values[values.length - 1]
  const rise = last - first
  return (
    <figure className="dsa-chart">
      <figcaption>
        <strong>{label}</strong>
        <span>{`${format(min)}–${format(max)} ${unit}`}</span>
      </figcaption>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        role="img"
        aria-label={`${label}: ${values.map(format).join(', ')} ${unit}`}
        preserveAspectRatio="none"
      >
        <path d={line} fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" strokeLinecap="round" />
        {points.map((point, index) => (
          <circle key={point.at ?? index} cx={x(index)} cy={y(point.value)} r={index === values.length - 1 ? 2.6 : 1.6} />
        ))}
      </svg>
      <p className="dsa-mono">
        {values.map(format).join(' → ')}
        {` ${unit} · ${rise >= 0 ? '+' : ''}${format(rise)}`}
      </p>
    </figure>
  )
}

/** 报告里的断言汇总：失败最多列 3 条，多的用省略号，不让一行被日志撑爆。 */
function AssertionSummary({ t, list }) {
  if (!Array.isArray(list) || !list.length) return null
  const passed = list.filter(item => item.ok).length
  const failed = list.filter(item => !item.ok)
  return (
    <p className="dsa-record-result" role="status">
      {t(`断言 ${passed}/${list.length}`, `Assertions ${passed}/${list.length}`)}
      {failed.slice(0, 3).map(item => ` · ${t(`第 ${item.index + 1} 步：${item.error ?? '断言失败'}`,
        `step ${item.index + 1}: ${item.error ?? 'assertion failed'}`)}`)}
      {failed.length > 3 ? ' · …' : ''}
    </p>
  )
}

export function Preview({ t, a, run, poll }) {
  const [video, setVideo] = useState(false)
  const [warning, setWarning] = useState('')
  // 画质档位是一台机器一个手感：码率与长边一起降，无线调试链路吃不消时先降档。
  const [quality, setQuality] = useState(() => {
    try {
      const saved = window.localStorage.getItem('dsa-video-quality')
      return ['smooth', 'standard', 'high'].includes(saved) ? saved : 'high'
    } catch { return 'high' }
  })
  const grade = (value) => {
    setQuality(value)
    try { window.localStorage.setItem('dsa-video-quality', value) } catch { /* 隐私模式下存不住，不影响本次 */ }
  }
  if (video) return <Live t={t} a={a} run={run} quality={quality}
    leave={(failed, reason) => { setWarning(failed ? String(reason ?? '') : ''); setVideo(false) }} />
  return <>
    {warning !== '' && <p role="status" className="dsa-warn">{t('实时流已断开，已切回截图预览。', 'Live stream ended. Back to snapshots.')}{warning ? `（${warning}）` : ''}</p>}
    <Snapshots t={t} a={a} run={run} poll={poll} start={() => setVideo(true)} quality={quality} grade={grade} />
  </>
}

function Snapshots({ t, a, run, poll, start, quality = 'high', grade = () => {} }) {
  const [shot, setShot] = useState(null)
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [auto, setAuto] = useState(true)
  const [text, setText] = useState('')
  // Recording state is local to this snapshot view: one blocking request at a
  // time, its result line and its own error line (kept apart from frame notes).
  const [recording, setRecording] = useState(false)
  const [recorded, setRecorded] = useState(null)
  const [recordError, setRecordError] = useState('')
  // 应用与文件区块：列表懒加载后缓存；appBusy 只覆盖本区块的操作，
  // 与取帧的 busy 分开，两类操作互不禁用。
  const [apps, setApps] = useState(null)
  const [appsError, setAppsError] = useState('')
  const [appBusy, setAppBusy] = useState(false)
  const [apkName, setApkName] = useState('')
  const [pullPath, setPullPath] = useState('')
  const [pulled, setPulled] = useState(null)
  // V0.5 排查：日志与性能各自独立忙态，诊断报告由两者拼装成 Markdown。
  const [logInfo, setLogInfo] = useState(null)
  const [logPage, setLogPage] = useState(0)
  const [bundle, setBundle] = useState(null)
  const [logLines, setLogLines] = useState('500')
  const [logFilter, setLogFilter] = useState('')
  const [logLevel, setLogLevel] = useState('')
  const [perf, setPerf] = useState(null)
  const [perfPkg, setPerfPkg] = useState('')
  // V0.5 设备信息、启动耗时与内存趋势：都按需读取，读不到就显示 —，不猜。
  const [health, setHealth] = useState(null)
  const [startup, setStartup] = useState(null)
  const [trend, setTrend] = useState(null)
  const [diagnoseBusy, setDiagnoseBusy] = useState('')
  const [diagnoseError, setDiagnoseError] = useState('')
  // V0.5 回归用例：跑一份就拿到逐步结果与报告；清单与编辑在下面的用例库里。
  const [caseWanted, setCaseWanted] = useState('')
  const [caseBusy, setCaseBusy] = useState(false)
  const [caseInfo, setCaseInfo] = useState(null)
  const [caseError, setCaseError] = useState('')
  // 队列结果：全部跑完是 passed，中途停下说明卡在哪一份。图省事只保留这一次。
  const [caseQueue, setCaseQueue] = useState(null)
  const [caseExplore, setCaseExplore] = useState(null)
  // 本次运行的参数值：选中的用例声明了参数才有内容，默认值来自文件。
  const [caseArgs, setCaseArgs] = useState({})
  // 游戏宏（GAME.md §3.4）：选哪份配置里的哪个宏，点一下就按配置跑。
  const [gameFile, setGameFile] = useState('')
  const [gameMacro, setGameMacro] = useState('')
  // V0.6 用例库：清单 + 编辑器草稿 + 本次会话的运行历史（回放用）。
  const [lib, setLib] = useState(null)
  const [draft, setDraft] = useState(null)
  const [libBusy, setLibBusy] = useState(false)
  const [libError, setLibError] = useState('')
  const [history, setHistory] = useState([])
  // 筛选只影响列表显示；对比默认拿最近一次当基准，可改选更早的一次。
  const [histOnly, setHistOnly] = useState('all')
  const [cmpFrom, setCmpFrom] = useState(1)
  const [compare, setCompare] = useState(null)
  // V0.6 视觉回归：最近两次运行的逐张对比结果。
  const [diff, setDiff] = useState(null)
  // V0.6 应用版本号与性能历史曲线。
  const [versions, setVersions] = useState(null)
  const [perfHistory, setPerfHistory] = useState([])
  const recordingRef = useRef(false)
  const drag = useRef(null)
  const panel = useRef(null)
  const [full, setFull] = useState(false)
  useEffect(() => {
    const cancel = () => { drag.current = null }
    const changed = () => { cancel(); setFull(document.fullscreenElement === panel.current) }
    document.addEventListener('fullscreenchange', changed)
    window.addEventListener('blur', cancel)
    window.addEventListener('resize', cancel)
    return () => {
      document.removeEventListener('fullscreenchange', changed)
      window.removeEventListener('blur', cancel)
      window.removeEventListener('resize', cancel)
    }
  }, [])
  const live = useRef(true)
  const running = useRef(false)
  const latest = useRef(run)
  latest.current = run
  const { key, sid } = a
  const imageRef = useRef(null)
  const popup = useRef(null)
  const remote = useRef(false)
  const callbacks = useRef(null)
  const [detached, setDetached] = useState(false)
  const [taken, setTaken] = useState(false)
  const allowed = a.scope === 'control'
  const canInput = allowed && !taken
  const canRead = a.scope === 'preview' || a.scope === 'control'
  // 列表读取需要 preview 或 control；本组件只在这两种范围下挂载，
  // 仍按服务端契约显式判断。安装包清单优先 a.apks，其次 a.state?.apks，
  // 都缺失时按空目录处理（安装按钮保持禁用）。
  const canList = a.scope === 'preview' || a.scope === 'control'
  const apks = Array.isArray(a.apks) ? a.apks : Array.isArray(a.state?.apks) ? a.state.apks : []
  const games = Array.isArray(a.games) ? a.games : []

  function transfer(next) {
    drag.current = null
    remote.current = next
    setTaken(next)
  }
  function detach() {
    if (popup.current) return popup.current.close()
    const child = popout(t, {
      take: () => { if (callbacks.current.allowed && live.current) transfer(true) },
      refresh: () => again.current(),
      stop: () => latest.current('stop', { key, sid }),
      cancel: () => { drag.current = null },
      down: (e, frame) => callbacks.current.down(e, frame, true),
      up: (e, frame) => callbacks.current.up(e, frame, true),
      closed: () => {
        popup.current = null
        if (live.current) { transfer(false); setDetached(false) }
      },
    })
    if (!child) return setNote(t('独立窗口被拦截，请允许此站点弹窗。', 'Allow pop-ups for this site to open the preview.'))
    popup.current = child
    setDetached(true)
    setNote('')
  }
  callbacks.current = { allowed, down, up }
  useEffect(() => {
    popup.current?.update(allowed, allowed && taken, note)
    popup.current?.draw(imageRef.current, shot)
  }, [allowed, taken, detached, shot, note])

  // Only wait for a free slot. Never replay a dispatched input after an error.
  const call = useCallback(async (op, params) => {
    const occupied = Symbol('not dispatched')
    for (let attempt = 0; attempt < 25 && live.current; attempt++) {
      const value = await latest.current(op, params, occupied)
      if (value !== occupied) return value
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
    return undefined
  }, [])

  const open = useCallback(async () => {
    if (running.current || drag.current) return
    running.current = true
    setBusy(true)
    try {
      // Auto refresh polls quietly: no "working" row at the top of the panel and
      // no stealing the write slot from an install or a recording. A skipped
      // poll just leaves the last frame standing until the next tick.
      const value = poll ? await poll('screen', { key, sid }) : await call('screen', { key, sid })
      if (!live.current || value?.skipped) return
      const screen = value?.screen
      if (!screen) {
        setNote(value?.error || t('没有取到画面，请再试一次。', 'No frame returned. Try again.'))
        return
      }
      setNote('')
      setShot({ ...screen, url: `/api/android-studio/screen?ticket=${screen.ticket}` })
    } catch (error) {
      if (live.current) setNote(error.message)
    } finally {
      running.current = false
      if (live.current) setBusy(false)
    }
  }, [call, key, sid, poll, t])

  const again = useRef(open)
  again.current = open

  // One blocking request; the ref guard also covers double-clicks that arrive
  // before React re-renders the disabled button. No cancel is offered because
  // the server keeps recording until the clip is complete.
  async function record() {
    if (!live.current || busy || recordingRef.current || a.recording) return
    recordingRef.current = true
    setRecording(true)
    setRecordError('')
    setRecorded(null)
    try {
      // The bridge validates every field as a string; seconds travels as '15'.
      const value = await latest.current('record', { key, sid, seconds: String(RECORD_SECONDS) })
      if (!live.current) return
      // The bridge answers with a full snapshot plus `recorded`; only the clip
      // description belongs to this panel, the snapshot would fight the
      // session panel over the same state.
      const clip = value?.recorded
      if (!clip?.file) {
        setRecordError(t('录制没有返回文件，请重试。', 'Recording returned no file. Try again.'))
        return
      }
      setRecorded(clip)
    } catch (error) {
      if (live.current) setRecordError(error.message)
    } finally {
      recordingRef.current = false
      if (live.current) setRecording(false)
    }
  }

  // 应用与文件区块的所有操作共用：appBusy 期间禁用按钮，错误只显示在
  // 区块内的错误行，不用 alert。run() 目前把服务端错误吞进全局提示条，
  // 空结果时这里补一条兜底错误，保证区块内始终有反馈。
  async function appCall(op, params) {
    setAppBusy(true)
    setAppsError('')
    try {
      const value = await latest.current(op, { key, sid, ...params })
      if (!live.current) return undefined
      if (!value) setAppsError(t('操作没有返回结果，请检查手机后重试。', 'No result returned. Check the phone and try again.'))
      return value
    } catch (error) {
      if (live.current) setAppsError(error.message)
      return undefined
    } finally {
      if (live.current) setAppBusy(false)
    }
  }

  // 列表只在展开时拉取一次并缓存；「刷新」按钮重新拉取。
  async function loadApps() {
    if (appBusy) return
    setAppBusy(true)
    setAppsError('')
    try {
      const value = await latest.current('listApps', { key, sid })
      if (!live.current) return
      const list = value?.apps
      setApps(Array.isArray(list) ? list : null)
      if (!Array.isArray(list)) setAppsError(t('没有取到应用列表，请重试。', 'No app list returned. Try again.'))
    } catch (error) {
      if (live.current) setAppsError(error.message)
    } finally {
      if (live.current) setAppBusy(false)
    }
  }

  function launchApp(pkg) { appCall('appLaunch', { pkg }) }
  function stopApp(pkg) { appCall('appStop', { pkg }) }
  // 版本号要一次 `dumpsys package`，所以不跟着列表自动拉，由按钮显式触发。
  async function loadVersions() {
    if (appBusy) return
    setAppBusy(true)
    setAppsError('')
    try {
      const value = await latest.current('appVersions', { key, sid })
      if (!live.current) return
      if (value?.versions && typeof value.versions === 'object') setVersions(value.versions)
      else setAppsError(t('没有取到版本号，请重试。', 'No versions returned. Try again.'))
    } catch (error) {
      if (live.current) setAppsError(error.message)
    } finally {
      if (live.current) setAppBusy(false)
    }
  }
  function uninstallApp(pkg) {
    // 卸载不可逆，确认文案里写明包名与后果。
    if (!window.confirm(t(`卸载 ${pkg}？应用将从手机移除，此操作不可撤销。`, `Uninstall ${pkg}? The app will be removed from the phone and this cannot be undone.`))) return
    appCall('appUninstall', { pkg }).then(value => {
      // 卸载成功后同步本地缓存，列表里不再留下已消失的包名。
      if (value) setApps(list => (list ?? []).filter(item => item !== pkg))
    })
  }
  function installApk() {
    if (!apkName) return
    if (!window.confirm(t(`安装 ${apkName}？手机里同包名的应用会被覆盖。`, `Install ${apkName}? A same-package app on the phone will be replaced.`))) return
    appCall('appInstall', { name: apkName })
  }
  function pullFile() {
    const path = pullPath.trim()
    if (!path) return
    setPulled(null)
    appCall('filePull', { path }).then(value => {
      const file = value?.file
      if (live.current && file) setPulled({ file: file.name, size: file.size })
    })
  }

  // V0.5 排查：日志与性能各走一次普通请求（不是取帧），结果留在本区块，
  // 诊断报告把两者和会话信息拼成 Markdown，由浏览器直接下载。
  async function diagnose(op, params, settle) {
    if (diagnoseBusy) return
    setDiagnoseBusy(op)
    setDiagnoseError('')
    try {
      const value = await latest.current(op, { key, sid, ...params })
      if (live.current && value) settle(value)
    } catch (error) {
      if (live.current) setDiagnoseError(error.message)
    } finally {
      if (live.current) setDiagnoseBusy('')
    }
  }
  // 翻页只改 offset，抓取口径（行数/过滤/级别）沿用当前表单。
  function captureLog(offset = 0) {
    const back = Math.max(0, offset)
    diagnose('logcat', { lines: logLines.trim(), filter: logFilter.trim(), level: logLevel, offset: String(back) }, value => {
      if (value.log) { setLogInfo(value.log); setLogPage(back) }
    })
  }
  // 证据打包：目录里的截图、日志、报告、对比图加一份现场日志，合成一个 ZIP。
  function packBundle() {
    diagnose('bundle', {}, value => {
      if (value.bundle) setBundle(value.bundle)
    })
  }
  function readPerf() {
    const pkg = perfPkg.trim()
    if (!pkg) return
    diagnose('perf', { pkg }, value => {
      if (value.perf) setPerf(value.perf)
      if (Array.isArray(value.history)) setPerfHistory(value.history)
    })
  }
  // 启动耗时会把应用拉到前台，所以只在用户点按钮时测，不跟随自动刷新。
  function readStartup() {
    const pkg = perfPkg.trim()
    if (!pkg) return
    diagnose('startup', { pkg }, value => {
      if (value.startup) setStartup(value.startup)
    })
  }
  function readTrend() {
    const pkg = perfPkg.trim()
    if (!pkg) return
    diagnose('perfTrend', { pkg }, value => {
      if (value.trend) setTrend(value.trend)
      if (Array.isArray(value.history)) setPerfHistory(value.history)
    })
  }
  async function runCase(file = caseWanted) {
    if (caseBusy || !file) return
    setCaseBusy(true)
    setCaseError('')
    try {
      const value = await latest.current('caseRun', {
        key, sid, file,
        ...(Object.keys(caseArgs).length ? { params: caseArgs } : {}),
      })
      if (!live.current || !value?.report) return
      setCaseInfo({ report: value.report, file: value.file })
      loadHistory()
    } catch (error) {
      if (live.current) setCaseError(error.message)
    } finally {
      if (live.current) setCaseBusy(false)
    }
  }

  // 游戏宏：区域坐标由 Host 按设备真实分辨率换算（GAME.md §3.4），
  // 报告与用例走同一条管道，跑完在下面的用例区里看结论。
  async function runGame() {
    if (caseBusy || !gameFile || !gameMacro) return
    setCaseBusy(true)
    setCaseError('')
    try {
      const value = await latest.current('gameRun', { key, sid, game: gameFile, macro: gameMacro })
      if (!live.current || !value?.report) return
      setCaseInfo({ report: value.report, file: value.file })
      loadHistory()
    } catch (error) {
      if (live.current) setCaseError(error.message)
    } finally {
      if (live.current) setCaseBusy(false)
    }
  }

  // 回放就是把历史里那一份再跑一遍：用例文件本身没变，报告是新的一份。
  async function replayCase(file) {
    setCaseWanted(file)
    await runCase(file)
  }
  // 探索：按步骤走，但遇到支付、删除、权限、会话这类高风险界面就停下、
  // 截图留证、把控制权交还人工——不自动确认任何弹窗。
  async function runExplore(file = caseWanted) {
    if (caseBusy || !file) return
    setCaseBusy(true)
    setCaseError('')
    setCaseExplore(null)
    try {
      const value = await latest.current('caseExplore', {
        key, sid, file,
        ...(Object.keys(caseArgs).length ? { params: caseArgs } : {}),
      })
      if (!live.current || !value?.report) return
      setCaseInfo({ report: value.report, file: value.file })
      setCaseExplore(value.explore ?? null)
      loadHistory()
    } catch (error) {
      if (live.current) setCaseError(error.message)
    } finally {
      if (live.current) setCaseBusy(false)
    }
  }
  // 队列：cases/ 里全部用例按文件名顺序跑，第一份不是 passed 就停。
  async function runQueue() {
    if (caseBusy || !lib?.length) return
    setCaseBusy(true)
    setCaseError('')
    setCaseQueue(null)
    try {
      const value = await latest.current('caseQueue', { key, sid })
      if (!live.current || !value?.queue) return
      setCaseQueue({ summary: value.queue, file: value.file })
      const last = value.queue.results[value.queue.results.length - 1]
      // 最后一份的报告就是面板上该显示的那份；只同步结论行，不覆盖历史。
      if (last) setCaseWanted(last.file)
      // 队列替用户跑了 N 份，历史回放也得跟着刷新，否则会显示「还没跑过」。
      loadHistory()
      // 结论行换成队列最后那一份（Host 已把 lastReport 指向它）。
      pullReport()
    } catch (error) {
      if (live.current) setCaseError(error.message)
    } finally {
      if (live.current) setCaseBusy(false)
    }
  }
  // 取消只是停掉当前这一份：已跑完的步骤留在报告里，结论如实写 cancelled。
  async function cancelCase() {
    if (!caseBusy) return
    try {
      await latest.current('caseCancel', { key, sid })
    } catch (error) {
      if (live.current) setCaseError(error.message)
    }
  }
  // 用 caseReport 回取上次报告：换了标签页或刚才收起过，也不用重跑一遍。
  async function pullReport() {
    if (caseBusy) return
    setCaseError('')
    try {
      const value = await latest.current('caseReport', { key, sid })
      if (!live.current || !value?.report) return
      setCaseInfo({ report: value.report, file: value.file })
    } catch (error) {
      if (live.current) setCaseError(error.message)
    }
  }

  // V0.6 用例库。编辑与保存走 libBusy，和取帧的 busy、用例运行的 caseBusy
  // 分开：三块互不禁用，错误也只写在各自的错误行里。
  async function libCall(op, params) {
    setLibBusy(true)
    setLibError('')
    try {
      const value = await latest.current(op, { key, sid, ...params })
      if (live.current && !value) setLibError(t('操作没有返回结果，请重试。', 'No result returned. Try again.'))
      return value
    } catch (error) {
      if (live.current) setLibError(error.message)
      return undefined
    } finally {
      if (live.current) setLibBusy(false)
    }
  }

  async function loadHistory() {
    // 历史只是附加信息：读不到就保持原样，不弹错误。
    try {
      const value = await latest.current('caseHistory', { key, sid })
      if (live.current && Array.isArray(value?.history)) setHistory(value.history)
    } catch { /* 忽略 */ }
  }

  // 视觉回归：把同一用例最近两次的截图逐张对比，差异图可以直接下载。
  // 两次运行的逐步对比：历史里只存摘要，报告正文要按文件名读回来。
  async function compareRun() {
    if (caseBusy || history.length < 2) return
    setCaseBusy(true)
    setCaseError('')
    setCompare(null)
    try {
      const value = await latest.current('caseCompare', { key, sid, from: String(cmpFrom), to: '0' })
      if (!live.current || !value?.compare) return
      setCompare(value.compare)
    } catch (error) {
      if (live.current) setCaseError(error.message)
    } finally {
      if (live.current) setCaseBusy(false)
    }
  }

  async function runDiff() {
    if (caseBusy || !caseWanted) return
    setCaseBusy(true)
    setCaseError('')
    setDiff(null)
    try {
      const value = await latest.current('caseDiff', { key, sid, file: caseWanted })
      if (!live.current || !value?.diff) return
      setDiff(value.diff)
    } catch (error) {
      if (live.current) setCaseError(error.message)
    } finally {
      if (live.current) setCaseBusy(false)
    }
  }

  async function readCase(file) {
    const value = await libCall('caseRead', { file })
    if (!value?.draft || !live.current) return
    setDraft(value.draft)
    // 编辑器打开哪份用例，运行参数就跟着换成它的默认值。
    setCaseArgs(defaultsOf(value.draft))
  }

  // 只切换「要运行的用例」：编辑器里没保存的改动不因为下拉框换人而丢掉。
  async function pickCase(file) {
    setCaseWanted(file)
    const value = await libCall('caseRead', { file })
    if (live.current && value?.draft) setCaseArgs(defaultsOf(value.draft))
  }

  async function loadLib() {
    const value = await libCall('caseList')
    if (!value || !live.current) return
    const list = Array.isArray(value.cases) ? value.cases : []
    setLib(list)
    // 下拉框跟着清单走：当前选中的文件没了就落到第一份。
    setCaseWanted(current => (list.includes(current) ? current : (list[0] ?? '')))
    if (!draft) {
      if (list.length) await readCase(list[0])
      else setDraft({ file: 'case.json', name: t('新用例', 'New case'), steps: [blankStep('tap')] })
    }
    await loadHistory()
  }

  async function saveCase() {
    if (!draft || libBusy) return
    // 不强制用户自己补扩展名：没写 .json 就补上，其余仍交给服务端校验。
    const typed = draft.file.trim()
    const file = /\.json$/i.test(typed) ? typed : `${typed}.json`
    const value = await libCall('caseSave', { file, body: JSON.stringify(caseBody(draft)) })
    if (!value || !live.current) return
    if (Array.isArray(value.cases)) setLib(value.cases)
    if (value.draft) { setDraft(value.draft); setCaseArgs(defaultsOf(value.draft)) }
  }

  async function deleteCase() {
    if (!draft || libBusy) return
    const file = draft.file.trim()
    if (!window.confirm(t(`删除用例 ${file}？文件会从插件 cases/ 目录移除。`,
      `Delete ${file}? The file is removed from the plugin cases/ folder.`))) return
    const value = await libCall('caseDelete', { file })
    if (!value || !live.current) return
    const remaining = Array.isArray(value.cases) ? value.cases : []
    setLib(remaining)
    setCaseWanted(remaining[0] ?? '')
    setDraft({ file: 'case.json', name: t('新用例', 'New case'), steps: [blankStep('tap')] })
  }

  function editStep(index, patch) {
    setDraft(current => current && {
      ...current,
      steps: current.steps.map((step, at) => (at === index ? { ...step, ...patch } : step)),
    })
  }

  function changeVerb(index, verb) {
    setDraft(current => current && {
      ...current,
      steps: current.steps.map((step, at) => (at === index ? blankStep(verb) : step)),
    })
  }

  function addStep() {
    setDraft(current => current && { ...current, steps: [...current.steps, blankStep('tap')] })
  }

  function removeStep(index) {
    setDraft(current => current && { ...current, steps: current.steps.filter((_, at) => at !== index) })
  }

  async function loadPerfHistory() {
    try {
      const value = await latest.current('perfHistory', { key, sid })
      if (live.current && Array.isArray(value?.history)) setPerfHistory(value.history)
    } catch { /* 忽略 */ }
  }

  function saveReport() {
    const at = new Date()
    const mb = value => value ? `${(value / 1024).toFixed(1)} MB` : '未知'
    const rows = [
      '# DSH 安卓真机助手 · 诊断报告', '',
      `- 生成时间：${at.toLocaleString()}`,
      `- 会话：${sid.slice(0, 8)} · 授权范围 ${a.scope} · 设备 ${a.model || '未知'}`,
      `- 剩余授权：${a.remaining == null ? '不限时' : `${a.remaining} 秒`}`,
      health
        ? `- 设备：Android ${health.release ?? '—'}（API ${health.sdk ?? '—'}）· 电量 ${health.battery ?? '—'}% · 剩余存储 ${health.freeMb == null ? '—' : `${(health.freeMb / 1024).toFixed(1)} GB`}`
        : '- 设备：未读取',
      logInfo
        ? `- 日志：${logInfo.name}（${logInfo.lines} 行，${(logInfo.size / 1024).toFixed(1)} KB，级别 ≥ ${logInfo.level || 'V'}）`
        : '- 日志：未抓取',
      logInfo
        ? `- 异常统计：崩溃 ${logInfo.kinds.crash} · ANR ${logInfo.kinds.anr} · 权限 ${logInfo.kinds.denied} · 网络 ${logInfo.kinds.network}`
        : '',
      perf
        ? `- 性能：${perf.pkg} · PSS ${mb(perf.pssKb)} · CPU ${perf.cpuPct == null ? '—' : `${perf.cpuPct}%`}${perf.frames ? ` · 渲染 ${perf.frames.rendered} 帧，卡顿 ${perf.frames.janky}，P95 ${perf.frames.p95 ?? '—'} ms` : ''}${perf.frameMs ? ` · 帧耗时 P50 ${perf.frameMs.p50 ?? '—'} / P90 ${perf.frameMs.p90 ?? '—'} / P99 ${perf.frameMs.p99 ?? '—'} ms` : ''}${perf.battery ? ` · 整机电量 ${perf.battery.level == null ? '—' : `${perf.battery.level}%`}${perf.battery.temperatureC == null ? '' : ` / ${perf.battery.temperatureC.toFixed(1)} °C`}` : ''}${netRate ? ` · 整机流量 ↓${rate(netRate.rx)} ↑${rate(netRate.tx)}` : ''}`
        : '- 性能：未读取',
      startup ? `- 启动耗时：${startup.totalMs} ms（等待 ${startup.waitMs ?? '—'} ms）` : '',
      trend ? `- 内存趋势：${trend.kb.map(kb => (kb == null ? '—' : (kb / 1024).toFixed(1))).join(' → ')} MB` : '',
      caseInfo
        ? `- 回归用例：${caseInfo.report.conclusion}，${caseInfo.report.passed}/${caseInfo.report.total} 步${caseInfo.report.failure ? `，${caseInfo.report.failure}` : ''}`
        : '- 回归用例：未运行',
      '',
      '> 本报告由插件在电脑本地生成，不含画面、PIN、配对码或授权凭证。',
    ]
    const blob = new Blob([rows.filter(Boolean).join('\n')], { type: 'text/markdown;charset=utf-8' })
    const name = `dsh-diagnose-${at.toISOString().replace(/[:.]/g, '-').slice(0, 19)}.md`
    const link = document.createElement('a')
    link.href = URL.createObjectURL(blob)
    link.download = name
    link.click()
    URL.revokeObjectURL(link.href)
  }

  useEffect(() => {
    live.current = true
    setShot(null)
    setNote('')
    setRecorded(null)
    setRecordError('')
    setHealth(null)
    setStartup(null)
    setTrend(null)
    setVersions(null)
    setPerfHistory([])
    setHistory([])
    setDiff(null)
    setLib(null)
    setDraft(null)
    again.current()
    // 设备信息属于只读快照，连上就顺手取一次，失败不打扰用户。
    if (canRead) {
      // 打开面板就顺带取的一次只读快照，同样不该点亮「正在处理」。
      ;(poll ?? latest.current)('health', { key, sid })
        .then(value => { if (live.current && value?.health) setHealth(value.health) })
        .catch(() => {})
    }
    return () => { live.current = false; popup.current?.close() }
  }, [sid])

  useEffect(() => {
    // 录制期间暂停自动取帧：避免与录制争用设备，也避免刷新请求打断阻塞式录制。
    if (!auto || recording) return undefined
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible' || popup.current?.visible()) again.current()
    }, REFRESH_MS)
    return () => clearInterval(timer)
  }, [auto, sid, recording])

  async function send(op, params, child = false) {
    if (!live.current || !allowed || remote.current !== child) return
    setNote('')
    try {
      // Never queue input across an ownership change.
      const occupied = Symbol('busy')
      const value = await latest.current(op, { key, sid, ...params }, occupied)
      if (value === occupied) {
        if (live.current) setNote(t('设备忙，本次操作未发送。', 'Device busy. Input not sent.'))
        return
      }
      if (!value) {
        if (live.current) setNote(t('未确认操作结果，请先检查手机。', 'Action unconfirmed. Check the phone first.'))
        return
      }
      if (live.current && op === 'text') setText(current => current.trim() === params.text ? '' : current)
      setTimeout(() => { if (live.current) again.current() }, 500)
    } catch (error) {
      if (live.current) setNote(error.message)
    }
  }

  function down(event, frame = shot, child = false) {
    if (!allowed || child !== remote.current || !frame || frame !== shot) return
    drag.current = null
    const image = event.currentTarget
    if (!event.isPrimary || event.button !== 0 || running.current || (!child && !image.naturalWidth)) return
    const box = image.getBoundingClientRect()
    const pos = point(box, shot, event.clientX, event.clientY)
    if (!pos) return
    drag.current = { ...pos, id: event.pointerId, box, frame: shot, at: performance.now() }
    event.currentTarget.setPointerCapture?.(event.pointerId)
  }

  function up(event, frame = shot, child = false) {
    if (child !== remote.current || frame !== shot) return
    const from = drag.current
    drag.current = null
    if (!from || !shot) return
    const to = finish(from, event.pointerId, event.currentTarget.getBoundingClientRect(), shot, event.clientX, event.clientY)
    if (!to) return
    const moved = Math.hypot((to.nx - from.nx) * shot.width, (to.ny - from.ny) * shot.height)
    if (moved < TAP_SLOP) {
      // Holding still past the threshold is a long press; `input` can only
      // express that as a same-point swipe with a duration.
      if (performance.now() - from.at >= HOLD_MS) {
        send('swipe', { nx: round(from.nx), ny: round(from.ny), tx: round(from.nx), ty: round(from.ny), duration: '900' }, child)
        return
      }
      send('tap', { nx: round(from.nx), ny: round(from.ny) }, child)
      return
    }
    send('swipe', {
      nx: round(from.nx), ny: round(from.ny), tx: round(to.nx), ty: round(to.ny), duration: '280',
    }, child)
  }

  const front = shot?.focus?.startsWith('dev.dsh.androidassistant')
  const dark = shot && !front && shot.bytes < 60000
  // 曲线只画当前包名：混进别的应用就分不清是谁在涨。
  const chartPkg = perfPkg.trim() || perf?.pkg || ''
  const shownHistory = history.filter(row => (histOnly === 'all'
    ? true
    : histOnly === 'fail'
      ? row.conclusion !== 'passed'
      : row.file === caseWanted))
  const memoryPoints = perfHistory
    .filter(row => row.pkg === chartPkg && row.pssKb != null)
    .map(row => ({ at: row.at, value: row.pssKb / 1024 }))
  const cpuPoints = perfHistory
    .filter(row => row.pkg === chartPkg && row.cpuPct != null)
    .map(row => ({ at: row.at, value: row.cpuPct }))
  // 流量是整机累计字节：两次采样的差值除以间隔才是速率，单次读数只说明「用了多少」。
  const netRows = perfHistory.filter(row => row.pkg === chartPkg && row.rxBytes != null && row.txBytes != null)
  const netRate = (() => {
    if (netRows.length < 2) return null
    const prev = netRows[netRows.length - 2]
    const last = netRows[netRows.length - 1]
    const seconds = (last.at - prev.at) / 1000
    if (!(seconds > 0)) return null
    return {
      rx: Math.max(0, (last.rxBytes - prev.rxBytes) / seconds),
      tx: Math.max(0, (last.txBytes - prev.txBytes) / seconds),
    }
  })()

  return (
    <div ref={panel} className="dsa-block dsa-preview">
      <div className="dsa-row">
        <h3><Icon name="display" />{t('低频预览 · 仅本机', 'Low-rate preview · local only')}</h3>
        <div className="dsa-actions">
          <label className="dsa-mono" title={t('画质越高越清晰、越吃链路；无线调试卡顿时先降一档', 'Higher quality is sharper but needs more bandwidth.')}>
            {t('画质', 'Quality')}
            <select value={quality} onChange={(event) => grade(event.target.value)}
              disabled={recording || a.recording} style={{ marginLeft: 4 }}>
              <option value="smooth">{t('流畅 4 Mbps', 'Smooth 4 Mbps')}</option>
              <option value="standard">{t('标准 8 Mbps', 'Standard 8 Mbps')}</option>
              <option value="high">{t('高清 30 Mbps', 'HD 30 Mbps')}</option>
            </select>
          </label>
          <button className="dsa-primary" disabled={busy || recording || a.recording} onClick={start}>{allowed ? t('实时投屏 · 可操作', 'Live · interactive') : t('实时投屏 · 只读', 'Live · view only')}</button>
          {taken && <button onClick={() => transfer(false)}>{t('收回操作权', 'Take back control')}</button>}
          <button onClick={detach}>{detached ? t('关闭独立窗口', 'Close window') : t('独立窗口', 'Open window')}</button>
          {full && <button className="dsa-danger" onClick={() => run('stop', { key, sid })}>{t('立即停止', 'Stop now')}</button>}
          {document.fullscreenEnabled && <button onClick={async () => {
            try {
              if (full) await document.exitFullscreen()
              else await panel.current.requestFullscreen()
            } catch { setNote(t('浏览器未允许切换全屏。', 'Fullscreen unavailable.')) }
          }}>{full ? t('退出全屏', 'Exit fullscreen') : t('全屏预览', 'Fullscreen')}</button>}
        </div>
      </div>
      {health && (
        <p className="dsa-mono" role="status">
          {`Android ${health.release ?? '—'}（API ${health.sdk ?? '—'}）`}
          {` · ${t('电量', 'Battery')} ${health.battery ?? '—'}%`}
          {` · ${t('剩余存储', 'Free storage')} ${health.freeMb == null ? '—' : `${(health.freeMb / 1024).toFixed(1)} GB`}`}
        </p>
      )}
      {!shot ? (
        <>
          <p>{canInput
            ? t('自动刷新每 2 秒尝试取一帧。点击、长按或拖动可操作手机。', 'Auto refresh attempts a frame every 2 seconds. Tap, hold or drag to operate the phone.')
            : t('自动刷新每 2 秒尝试取一帧。本次授权仅可查看，不能点击或输入。', 'Auto refresh attempts a frame every 2 seconds. This grant is view only: no taps, no input.')}</p>
          <button className="dsa-primary" disabled={busy} onClick={open}>
            {busy ? t('正在取画面…', 'Taking a frame…') : t('打开画面', 'Open preview')}
          </button>
        </>
      ) : (
        <>
          <div className={canInput ? 'dsa-screen dsa-interactive' : 'dsa-screen'} style={{ aspectRatio: `${shot.width} / ${shot.height}` }}>
            <img
              ref={imageRef}
              onLoad={e => popup.current?.draw(e.currentTarget, shot)}
              key={shot.url}
              src={shot.url}
              alt={t('手机当前画面', 'Phone screen')}
              draggable={false}
              onPointerDown={canInput ? down : undefined}
              onPointerUp={canInput ? up : undefined}
              onPointerCancel={() => { drag.current = null }}
              onLostPointerCapture={() => { drag.current = null }}
              onError={() => {
                setShot(null)
                setNote(t('画面已中断，请重新打开。', 'Preview stopped. Open it again.'))
              }}
            />
          </div>
          {front && (
            <p className="dsa-warn" role="status">
              {canInput
                ? t('手机前台是助手自己，它禁止截屏，所以这一帧必然全黑。点「主页」后再刷新即可。', 'The assistant is in front and its window forbids screenshots, so this frame is black. Tap Home, then refresh.')
                : t('手机前台是助手自己，它禁止截屏，所以这一帧必然全黑。请在手机上切到前台应用后再刷新。', 'The assistant is in front and its window forbids screenshots, so this frame is black. Switch away from the assistant on the phone, then refresh.')}
            </p>
          )}
          {dark && (
            <p className="dsa-warn" role="status">
              {t('画面几乎全黑：手机可能已锁屏、息屏，或前台应用禁止截屏。', 'The frame is almost black: the phone may be locked or asleep, or the app in front forbids screenshots.')}
            </p>
          )}
          <div className="dsa-actions">
            {canInput && KEYS.map(([name, icon, zh, en]) => (
              <button key={name} onClick={() => send('key', { name })}><Icon name={icon} />{t(zh, en)}</button>
            ))}
            {canInput && (
              <button onClick={() => send('key', { name: 'ENTER' })}>{t('回车', 'Enter')}</button>
            )}
            <label className="dsa-label">
              <input type="checkbox" checked={auto} onChange={(event) => setAuto(event.target.checked)} />
              {t('自动刷新', 'Auto refresh')}
            </label>
            <button disabled={busy || recording} onClick={open}>{t('刷新画面', 'Refresh')}</button>
            <button onClick={() => {
              if (savePng(imageRef.current)) setNote(t('已保存到浏览器下载目录。', 'Saved to your downloads.'))
            }}>{t('保存截图', 'Save snapshot')}</button>
            <button
              type="button"
              title={t('打开手机上的应用详情页，把助手的省电策略改成「无限制」，否则切到别的应用后助手会被系统冻结、会话随之中断。', 'Opens the app details page on the phone. Set the assistant to unrestricted battery use, or the system freezes it when another app comes forward and the session drops.')}
              onClick={() => run('powerSettings', { key, sid })}
            >{t('省电设置', 'Battery settings')}</button>
            {canInput && (
              <button
                type="button"
                data-on={Boolean(a.game?.on)}
                title={t('开着的时候，每一次注入都会记录在案并计入预算：300 次操作或 30 分钟，关掉再开会重置。适合让助手替你玩一段时间。', 'While on, every injection is audited and counts against the budget: 300 actions or 30 minutes. Turn off and on again to reset.')
                }
                onClick={() => run('gameSet', { key, sid, on: a.game?.on ? 'false' : 'true' })}
              >{a.game?.on ? t('游戏模式：开', 'Game mode: on') : t('游戏模式', 'Game mode')}</button>
            )}
            <button type="button" disabled={busy || recording || a.recording} onClick={record}>
              {recording || a.recording ? recordBusyLabel(t) : t(`录制 ${RECORD_SECONDS} 秒`, `Record ${RECORD_SECONDS}s`)}
            </button>
          </div>
          <p className="dsa-record-hint">{recordHint(t)}</p>
          {a.game?.on && (
            <p className="dsa-record-hint" role="status">
              {t(`游戏模式已开：已注入 ${a.game.actions} 次操作。预算 300 次 / 30 分钟，关掉再开会重置。`,
                `Game mode on: ${a.game.actions} injections so far. Budget: 300 actions or 30 minutes; toggle off and on to reset.`)}
            </p>
          )}
          {canInput && games.length > 0 && (
            <div className="dsa-actions">
              <select
                aria-label={t('游戏配置', 'Game config')}
                value={gameFile}
                onChange={(event) => { setGameFile(event.target.value); setGameMacro('') }}
              >
                <option value="">{t('选择游戏…', 'Choose a game…')}</option>
                {games.filter(game => !game.error).map(game => (
                  <option key={game.file} value={game.file}>{game.name}</option>
                ))}
              </select>
              <select
                aria-label={t('宏', 'Macro')}
                value={gameMacro}
                disabled={!gameFile}
                onChange={(event) => setGameMacro(event.target.value)}
              >
                <option value="">{t('选择宏…', 'Choose a macro…')}</option>
                {(games.find(game => game.file === gameFile)?.macros ?? []).map(name => (
                  <option key={name} value={name}>{name}</option>
                ))}
              </select>
              <button type="button" disabled={caseBusy || !gameFile || !gameMacro} onClick={runGame}>
                {t('跑宏', 'Run macro')}
              </button>
            </div>
          )}
          {recorded && (
            <p className="dsa-record-result" role="status">
              {recordSaved(t, recorded)}
              {' '}
              <a href={recordUrl(key, recorded.file)} download={recorded.file}>{t('下载', 'Download')}</a>
            </p>
          )}
          {recordError && <p className="dsa-warn" role="alert">{recordError}</p>}
          {canInput && (
            <form
              className="dsa-fields"
              onSubmit={(event) => {
                event.preventDefault()
                const value = text.trim()
                if (!value) return
                send('text', { text: value })
              }}
            >
              <label>
                {t('发送文字', 'Send text')}
                <input
                  value={text}
                  maxLength={200}
                  autoComplete="off"
                  spellCheck="false"
                  disabled={!shot}
                  pattern="[A-Za-z0-9 ._:@\/+\-]+"
                  title={t('仅英文、数字、空格与 . _ : @ / + -', 'Letters, digits, spaces and . _ : @ / + - only')}
                  placeholder={t('仅英文、数字、空格与 . _ : @ / + -', 'Letters, digits, spaces and . _ : @ / + - only')}
                  onChange={(event) => setText(event.target.value)}
                />
              </label>
              <button disabled={!text.trim()}>{t('发送', 'Send')}</button>
            </form>
          )}
          <small>
            {shot.width}×{shot.height} · {shot.width > shot.height ? t('横屏', 'Landscape') : t('竖屏', 'Portrait')}
            {shot.focus && ` · ${shot.focus.split(' ').pop()}`}
            {' · '}{canInput ? t('坐标 10 秒内有效', 'Coordinates stay valid for 10 s') : t('仅查看，不可点击或输入', 'View only: no taps, no input')}
          </small>
        </>
      )}
      {note && <p className="dsa-warn" role="status">{note}</p>}
      {/* 应用与文件：列表展开时才拉取（懒加载并缓存），修改类操作要求 control。 */}
      <details className="dsa-block" onToggle={(event) => {
        if (event.currentTarget.open && apps === null && !appBusy) loadApps()
      }}>
        <summary style={{ cursor: 'pointer' }}>{t('应用与文件', 'Apps & files')}</summary>
        {!allowed && <p>{t('当前授权范围不允许修改手机。', 'The current grant does not allow changing the phone.')}</p>}
        <div className="dsa-actions" style={{ marginTop: 8 }}>
          <button disabled={appBusy || !canList} onClick={loadApps}>{t('刷新列表', 'Refresh list')}</button>
          <button disabled={appBusy || !canList || !apps?.length} onClick={loadVersions}>
            {t('读取版本号', 'Read versions')}
          </button>
        </div>
        {appsError && <p className="dsa-warn" role="alert">{appsError}</p>}
        {Array.isArray(apps) && !apps.length && <p>{t('手机上没有第三方应用。', 'No third-party apps on the phone.')}</p>}
        {Array.isArray(apps) && apps.length > 0 && (
          <div style={{ maxHeight: 240, overflowY: 'auto', margin: '8px 0' }}>
            {apps.map(pkg => (
              <div className="dsa-row" key={pkg} style={{ padding: '3px 0' }}>
                <span className="dsa-app" style={{ minWidth: 0 }}>
                  <i className="dsa-app-icon" aria-hidden="true" style={{ background: tint(pkg) }}>{monogram(pkg)}</i>
                  <span className="dsa-mono dsa-app-name" title={pkg}>{pkg}</span>
                  {versions?.[pkg] && <small className="dsa-app-version">{`v${versions[pkg]}`}</small>}
                </span>
                <span className="dsa-actions">
                  <button disabled={appBusy || !allowed} onClick={() => launchApp(pkg)}>{t('启动', 'Launch')}</button>
                  <button disabled={appBusy || !allowed} onClick={() => stopApp(pkg)}>{t('停止', 'Stop')}</button>
                  <button className="dsa-danger" disabled={appBusy || !allowed} onClick={() => uninstallApp(pkg)}>{t('卸载', 'Uninstall')}</button>
                </span>
              </div>
            ))}
          </div>
        )}
        {apks.length > 0 ? (
          <div className="dsa-fields">
            <label>
              {t('安装插件目录中的 APK', 'Install an APK from the plugin folder')}
              <select
                value={apkName}
                disabled={appBusy || !allowed}
                onChange={(event) => setApkName(event.target.value)}
                style={{ font: 'inherit', fontSize: 13, width: '100%', padding: '6px 8px', borderRadius: 8, border: '1px solid var(--edge)', background: 'var(--panel)', color: 'var(--ink)' }}
              >
                <option value="">{t('选择 APK', 'Choose an APK')}</option>
                {apks.map(name => <option key={name} value={name}>{name}</option>)}
              </select>
            </label>
            <button disabled={appBusy || !allowed || !apkName} onClick={installApk}>{t('安装选中 APK', 'Install selected APK')}</button>
          </div>
        ) : (
          <p>{t('插件 apk/ 目录为空。', 'The plugin apk/ folder is empty.')}</p>
        )}
        <div className="dsa-fields">
          <label>
            {t('从手机导出文件', 'Export a file from the phone')}
            <input
              value={pullPath}
              placeholder="/sdcard/Download/report.pdf"
              autoComplete="off"
              spellCheck="false"
              disabled={appBusy || !allowed}
              onChange={(event) => setPullPath(event.target.value)}
            />
          </label>
          <button disabled={appBusy || !allowed || !pullPath.trim()} onClick={pullFile}>{t('导出到本机', 'Export to this PC')}</button>
        </div>
        {pulled && (
          <p className="dsa-record-result" role="status">
            {recordSaved(t, pulled)}
            {' '}
            <a href={`/api/android-studio/file?file=${encodeURIComponent(pulled.file)}&key=${encodeURIComponent(key)}`} download={pulled.file}>{t('下载', 'Download')}</a>
          </p>
        )}
      </details>
      {/* V0.5 排查：日志、性能与诊断报告，只在授权允许读取时可用。 */}
      <details
        className="dsa-block"
        onToggle={(event) => {
          // 展开时才回读性能历史：没打开排查区就不占用一次请求。
          if (event.currentTarget.open && allowed) loadPerfHistory()
        }}
      >
        <summary style={{ cursor: 'pointer' }}>{t('排查与报告', 'Diagnose & report')}</summary>
        {!allowed && <p>{t('当前授权范围不允许读取日志或性能。', 'The current grant does not allow reading logs or performance.')}</p>}
        <div className="dsa-fields" style={{ marginTop: 8 }}>
          <label>
            {t('日志行数（100–5000）', 'Log lines (100–5000)')}
            <input
              value={logLines}
              inputMode="numeric"
              autoComplete="off"
              spellCheck="false"
              disabled={!allowed || Boolean(diagnoseBusy)}
              onChange={(event) => setLogLines(event.target.value.replace(/[^\d]/g, ''))}
            />
          </label>
          <label>
            {t('过滤词（可选）', 'Filter (optional)')}
            <input
              value={logFilter}
              placeholder="ActivityManager"
              autoComplete="off"
              spellCheck="false"
              disabled={!allowed || Boolean(diagnoseBusy)}
              onChange={(event) => setLogFilter(event.target.value)}
            />
          </label>
          <label>
            {t('最低级别', 'Minimum level')}
            <select
              value={logLevel}
              disabled={!allowed || Boolean(diagnoseBusy)}
              onChange={(event) => setLogLevel(event.target.value)}
            >
              <option value="">{t('全部', 'All')}</option>
              <option value="D">D</option>
              <option value="I">I</option>
              <option value="W">W</option>
              <option value="E">E</option>
              <option value="F">F</option>
            </select>
          </label>
          <button disabled={!allowed || Boolean(diagnoseBusy)} onClick={() => captureLog(0)}>
            {diagnoseBusy === 'logcat' ? t('读取中…', 'Reading…') : t('抓取日志', 'Capture log')}
          </button>
          {logPage > 0 && (
            <button disabled={!allowed || Boolean(diagnoseBusy)} onClick={() => captureLog(Math.max(0, logPage - Number(logLines)))}>
              {t('更新一页', 'Newer page')}
            </button>
          )}
          {logInfo?.more && (
            <button disabled={!allowed || Boolean(diagnoseBusy)} onClick={() => captureLog(logPage + Number(logLines))}>
              {t('更早一页', 'Older page')}
            </button>
          )}
        </div>
        {logInfo && (
          <p className="dsa-record-result" role="status">
            {logInfo.name}
            {` · ${logInfo.lines} `}{t('行', 'lines')}
            {logPage > 0 ? ` · ${t('往前', 'back')} ${logPage} ${t('行', 'lines')}` : ''}
            {` · ${(logInfo.size / 1024).toFixed(1)} KB · `}
            {t('崩溃', 'Crash')} {logInfo.kinds.crash} / ANR {logInfo.kinds.anr} / {t('权限', 'Denied')} {logInfo.kinds.denied} / {t('网络', 'Network')} {logInfo.kinds.network}
            {' '}
            <a href={`/api/android-studio/file?file=${encodeURIComponent(logInfo.name)}&key=${encodeURIComponent(key)}`} download={logInfo.name}>{t('下载', 'Download')}</a>
          </p>
        )}
        <div className="dsa-fields">
          <label>
            {t('性能：应用包名', 'Performance: package')}
            <input
              value={perfPkg}
              placeholder="com.example.app"
              autoComplete="off"
              spellCheck="false"
              disabled={!allowed || Boolean(diagnoseBusy)}
              onChange={(event) => setPerfPkg(event.target.value)}
            />
          </label>
          <button disabled={!allowed || Boolean(diagnoseBusy) || !perfPkg.trim()} onClick={readPerf}>
            {diagnoseBusy === 'perf' ? t('读取中…', 'Reading…') : t('读取性能', 'Read performance')}
          </button>
          <button disabled={!allowed || Boolean(diagnoseBusy) || !perfPkg.trim()} onClick={readStartup}>
            {diagnoseBusy === 'startup' ? t('测量中…', 'Measuring…') : t('测启动耗时', 'Measure startup')}
          </button>
          <button disabled={!allowed || Boolean(diagnoseBusy) || !perfPkg.trim()} onClick={readTrend}>
            {diagnoseBusy === 'perfTrend' ? t('采样中…', 'Sampling…') : t('内存趋势', 'Memory trend')}
          </button>
        </div>
        {perf && (
          <p className="dsa-mono" role="status">
            {perf.pkg}
            {` · PSS ${perf.pssKb ? (perf.pssKb / 1024).toFixed(1) : '—'} MB`}
            {` · CPU ${perf.cpuPct == null ? '—' : `${perf.cpuPct}%`}`}
            {perf.frames && ` · ${t('渲染', 'Frames')} ${perf.frames.rendered} / ${t('卡顿', 'Janky')} ${perf.frames.janky} / P95 ${perf.frames.p95 ?? '—'} ms`}
            {perf.frameMs && ` · P50 ${perf.frameMs.p50 ?? '—'} / P90 ${perf.frameMs.p90 ?? '—'} / P99 ${perf.frameMs.p99 ?? '—'} ms`}
            {perf.battery && ` · ${t('整机电量', 'Device battery')} ${perf.battery.level == null ? '—' : `${perf.battery.level}%`}${perf.battery.temperatureC == null ? '' : ` / ${perf.battery.temperatureC.toFixed(1)} °C`}`}
            {netRate && ` · ${t('整机流量', 'Device traffic')} ↓${rate(netRate.rx)} ↑${rate(netRate.tx)}`}
          </p>
        )}
        {startup && (
          <p className="dsa-mono" role="status">
            {t('启动耗时', 'Startup')}
            {` ${startup.totalMs} ms · `}
            {t('等待', 'Wait')}
            {` ${startup.waitMs ?? '—'} ms`}
          </p>
        )}
        {trend && (
          <p className="dsa-mono" role="status">
            {t('内存趋势', 'Memory trend')}
            {` ${trend.kb.map(kb => (kb == null ? '—' : `${(kb / 1024).toFixed(1)}`)).join(' → ')} MB`}
          </p>
        )}
        {/* V0.6 性能历史曲线：同一包名的历次采样连成线，单点读数看不出涨势。 */}
        {memoryPoints.length > 1 && (
          <Trend label={`${t('内存 PSS', 'PSS memory')} · ${chartPkg}`} points={memoryPoints} unit="MB" format={value => value.toFixed(0)} />
        )}
        {cpuPoints.length > 1 && (
          <Trend label={`${t('CPU 占用', 'CPU use')} · ${chartPkg}`} points={cpuPoints} unit="%" format={value => value.toFixed(1)} />
        )}
        {diagnoseError && <p className="dsa-warn" role="alert">{diagnoseError}</p>}
        <div className="dsa-actions" style={{ marginTop: 8 }}>
          <button disabled={!allowed} onClick={saveReport}>{t('生成诊断报告', 'Build report')}</button>
          <button disabled={!allowed || Boolean(diagnoseBusy)} onClick={packBundle}>
            {diagnoseBusy === 'bundle' ? t('打包中…', 'Packing…') : t('打包诊断证据', 'Bundle evidence')}
          </button>
        </div>
        {bundle && (
          <p className="dsa-record-result" role="status">
            {bundle.name}
            {` · ${bundle.files} `}{t('个文件', 'files')}
            {` · ${(bundle.size / 1024).toFixed(0)} KB `}
            <a href={`/api/android-studio/file?file=${encodeURIComponent(bundle.name)}&key=${encodeURIComponent(key)}`} download={bundle.name}>{t('下载', 'Download')}</a>
          </p>
        )}
        <p className="dsa-hint">{t('打包的是本会话目录里已有的证据（截图、日志、报告、差异图），另加一份现场日志与 state.json；会话结束后这些文件会被清理，要留存请先打包下载。', 'Bundles this session’s existing evidence plus a fresh log and state.json; the folder is wiped when the session ends, so download it first.')}</p>
      </details>
      {/* V0.6 用例库：在面板里新建/编辑 cases/*.json，跑过的用例可以一键回放。 */}
      <details
        className="dsa-block"
        onToggle={(event) => {
          if (event.currentTarget.open && allowed && lib === null && !libBusy) loadLib()
        }}
      >
        <summary style={{ cursor: 'pointer' }}>{t('用例库与回放', 'Case library & replay')}</summary>
        {!allowed && <p>{t('当前授权范围不允许运行或编辑用例。', 'The current grant does not allow running or editing cases.')}</p>}
        <div className="dsa-fields" style={{ marginTop: 8 }}>
          <label>
            {t('要运行的用例', 'Case to run')}
            <select
              value={caseWanted}
              disabled={!allowed || caseBusy || !lib?.length}
              onChange={(event) => pickCase(event.target.value)}
            >
              {(lib ?? []).map(name => <option key={name} value={name}>{name}</option>)}
            </select>
          </label>
            <button disabled={!allowed || caseBusy || !caseWanted} onClick={() => runCase()}>
              {caseBusy ? t('执行中…', 'Running…') : t('运行用例', 'Run case')}
            </button>
            <button
              disabled={!allowed || caseBusy || !caseWanted}
              title={t('遇到支付、删除、权限、会话这类界面就停下，交还人工', 'Stops at payment, delete, permission or sign-out screens and hands control back')}
              onClick={() => runExplore()}
            >
              {t('探索运行', 'Explore')}
            </button>
          {caseBusy && <button className="dsa-danger" onClick={cancelCase}>{t('取消', 'Cancel')}</button>}
          <button disabled={!allowed || caseBusy || libBusy} onClick={loadLib}>{t('刷新清单', 'Reload list')}</button>
          <button disabled={!allowed || caseBusy || !lib?.length} onClick={runQueue}>
            {caseBusy ? t('执行中…', 'Running…') : t('顺序跑全部', 'Run all in order')}
          </button>
          <button disabled={!allowed || caseBusy} onClick={pullReport}>{t('查看上次报告', 'Last report')}</button>
        </div>
        {Object.keys(caseArgs).length > 0 && (
          <div className="dsa-fields" style={{ marginTop: 8 }}>
            {Object.entries(caseArgs).map(([name, value]) => (
              <label key={name}>
                {name}
                <input
                  value={value}
                  disabled={!allowed || caseBusy}
                  onChange={(event) => setCaseArgs(current => ({ ...current, [name]: event.target.value }))}
                />
              </label>
            ))}
          </div>
        )}
        {caseInfo && (
          <>
            <p className="dsa-record-result" role="status">
              {t(...(CONCLUSION[caseInfo.report.conclusion] ?? ['用例结束', 'Case finished']))}
              {` · ${caseInfo.report.passed}/${caseInfo.report.total} `}{t('步', 'steps')}
              {caseInfo.report.params
                ? ` · ${Object.entries(caseInfo.report.params).map(([name, value]) => `${name}=${value}`).join(' ')}`
                : ''}
              {caseInfo.report.failure ? ` · ${caseInfo.report.failure}` : ''}
              {' '}
              <a href={`/api/android-studio/file?file=${encodeURIComponent(caseInfo.file.name)}&key=${encodeURIComponent(key)}`} download={caseInfo.file.name}>{t('下载报告', 'Download report')}</a>
              {(caseInfo.report.evidence ?? []).map(item => (
                <span key={item.file}>
                  {' · '}
                  <a
                    href={`/api/android-studio/file?file=${encodeURIComponent(item.file)}&key=${encodeURIComponent(key)}`}
                    download={item.file}
                  >{item.file}</a>
                </span>
              ))}
            </p>
            <AssertionSummary t={t} list={caseInfo.report.assertions} />
          </>
        )}
        {caseError && <p className="dsa-warn" role="alert">{caseError}</p>}
        {caseExplore && (
          <p className="dsa-warn" role="status">
            {caseExplore.halted
              ? `${t('探索已停下', 'Exploration stopped')} · ${t('第', 'step')} ${caseExplore.halted.index + 1} ${t('步命中「', 'hit "')}${caseExplore.halted.kind}${t('」，已把控制权交还人工', '" — control handed back')}${caseExplore.halted.text ? `：${caseExplore.halted.text}` : ''}`
              : `${t('探索走完全部', 'Explored all')} ${caseExplore.reached}/${caseExplore.total} ${t('步，没有遇到高风险界面。', 'steps without hitting a risky screen.')}`}
          </p>
        )}
        {caseQueue && (
          <div role="status" style={{ fontSize: 13, marginTop: 8 }}>
            <p style={{ margin: '0 0 4px' }}>
              {t('队列', 'Queue')}
              {caseQueue.summary.conclusion === 'passed' ? t('：全部通过', ': all passed') : t('：中途停下', ': stopped early')}
              {` · ${caseQueue.summary.ran}/${caseQueue.summary.total} `}{t('份', 'cases')}
              {(caseQueue.summary.skipped ?? []).length > 0 && ` · ${t('未跑', 'skipped')}: ${caseQueue.summary.skipped.join('、')}`}
              {' · '}
              <a href={`/api/android-studio/file?file=${encodeURIComponent(caseQueue.file.name)}&key=${encodeURIComponent(key)}`} download={caseQueue.file.name}>{t('下载汇总', 'Download summary')}</a>
            </p>
            <ol style={{ margin: 0, paddingLeft: 20, color: 'var(--muted)' }}>
              {caseQueue.summary.results.map(row => (
                <li key={row.file}>{row.file} · {row.conclusion} {row.passed}/{row.total}</li>
              ))}
            </ol>
          </div>
        )}
        {lib && !lib.length && <p>{t('cases/ 目录里还没有用例，下面可以直接新建一份。', 'No case in cases/ yet. Create one below.')}</p>}

        <h4 style={{ margin: '12px 0 0' }}>{t('编辑用例', 'Edit case')}</h4>
        {draft ? (
          <>
            <div className="dsa-fields">
              <label>
                {t('文件名（cases/ 下）', 'File name (in cases/)')}
                <input
                  value={draft.file}
                  maxLength={60}
                  autoComplete="off"
                  spellCheck="false"
                  disabled={!allowed || libBusy}
                  onChange={(event) => setDraft({ ...draft, file: event.target.value })}
                />
              </label>
              <label>
                {t('用例名', 'Case name')}
                <input
                  value={draft.name}
                  maxLength={60}
                  autoComplete="off"
                  spellCheck="false"
                  disabled={!allowed || libBusy}
                  onChange={(event) => setDraft({ ...draft, name: event.target.value })}
                />
              </label>
            </div>
            {draft.params && Object.keys(draft.params).length > 0 && (
              <p>
                {t('本用例声明的参数：', 'Parameters declared by this case: ')}
                {Object.entries(draft.params).map(([name, value]) => `${name}=${value}`).join('、')}
                {' '}
                {t('（步骤里用 {{名字}} 引用，运行前在顶部改值。）', '(reference them as {{name}} in steps; change values above before running.)')}
              </p>
            )}
            <ol className="dsa-case-steps">
              {draft.steps.map((step, index) => (
                <li className="dsa-case-step" key={index}>
                  <select
                    value={step.do}
                    disabled={!allowed || libBusy}
                    aria-label={t('动作', 'Action')}
                    onChange={(event) => changeVerb(index, event.target.value)}
                  >
                    {VERBS.map(([verb, zh, en]) => <option key={verb} value={verb}>{t(zh, en)}</option>)}
                  </select>
                  {STEP_FIELDS[step.do].map(field => (
                    <label className="dsa-case-field" key={field}>
                      <span>{t(...FIELD_LABELS[field])}</span>
                      {step.do === 'key' && field === 'name' ? (
                        <select
                          value={step.name}
                          disabled={!allowed || libBusy}
                          onChange={(event) => editStep(index, { name: event.target.value })}
                        >
                          {STEP_KEYS.map(key => <option key={key} value={key}>{key}</option>)}
                        </select>
                      ) : step.do === 'expect' && field === 'kind' ? (
                        <select
                          value={step.kind}
                          disabled={!allowed || libBusy}
                          onChange={(event) => editStep(index, { kind: event.target.value })}
                        >
                          {EXPECT_KINDS.map(([kind, zh, en]) => <option key={kind} value={kind}>{t(zh, en)}</option>)}
                        </select>
                      ) : (
                        <input
                          value={step[field]}
                          inputMode={NUMBERS.has(field) ? 'numeric' : 'text'}
                          autoComplete="off"
                          spellCheck="false"
                          disabled={!allowed || libBusy}
                          onChange={(event) => editStep(index, {
                            [field]: NUMBERS.has(field) ? Number(event.target.value.replace(/[^\d]/g, '')) : event.target.value,
                          })}
                        />
                      )}
                    </label>
                  ))}
                  <button
                    className="dsa-danger"
                    disabled={!allowed || libBusy || draft.steps.length === 1}
                    aria-label={t('删除这一步', 'Remove this step')}
                    onClick={() => removeStep(index)}
                  >×</button>
                </li>
              ))}
            </ol>
            <div className="dsa-actions" style={{ marginTop: 8 }}>
              <button disabled={!allowed || libBusy || draft.steps.length >= 40} onClick={addStep}>{t('添加一步', 'Add step')}</button>
              <button className="dsa-primary" disabled={!allowed || libBusy} onClick={saveCase}>
                {libBusy ? t('保存中…', 'Saving…') : t('保存用例', 'Save case')}
              </button>
              <button className="dsa-danger" disabled={!allowed || libBusy} onClick={deleteCase}>{t('删除用例', 'Delete case')}</button>
            </div>
            <p className="dsa-record-hint">{t('保存前服务端会再校验一遍：1–40 步，坐标 0–20000，文字最长 200 字，断言等待上限 200–15000 ms。',
              'The bridge re-validates before writing: 1–40 steps, coordinates 0–20000, text up to 200 characters, assertion timeout 200–15000 ms.')}</p>
          </>
        ) : (
          <p>{t('展开本区块会读一次 case 清单，选中的用例可以直接改。',
            'Opening this block loads the case list and opens the selected case.')}</p>
        )}
        {libError && <p className="dsa-warn" role="alert">{libError}</p>}

        <h4 style={{ margin: '12px 0 0' }}>{t('运行历史 · 回放', 'Run history · replay')}</h4>
        <div className="dsa-row" style={{ marginBottom: 4 }}>
          <button
            disabled={!allowed || caseBusy || !caseWanted}
            onClick={runDiff}
          >
            {t('对比最近两次', 'Diff last two runs')}
          </button>
          <span className="dsa-hint">{t('按截图顺序逐张比，尺寸变了算整体不一致。', 'Pairs shots by step order; a size change counts as a mismatch.')}</span>
        </div>
        {diff && (
          <div style={{ padding: '2px 0 6px' }}>
            <p style={{ margin: 0 }}>
              {`${t('视觉回归', 'Visual diff')} · ${diff.base} → ${diff.next} · `}
              {diff.overall == null
                ? t('这一对没法比', 'Not comparable')
                : t(`整体差异 ${(diff.overall * 100).toFixed(1)}%`, `Overall diff ${(diff.overall * 100).toFixed(1)}%`)}
            </p>
            {diff.pairs.map(row => (
              <div className="dsa-row" key={row.index} style={{ padding: '2px 0' }}>
                <span className="dsa-mono">
                  {`${t('第', 'No.')} ${row.index + 1} ${t('张', 'shot')} · `}
                  {row.reason || `${((row.ratio ?? 0) * 100).toFixed(2)}%`}
                </span>
                {row.name && (
                  <a href={`/api/android-studio/file?file=${encodeURIComponent(row.name)}&key=${encodeURIComponent(key)}`} download={row.name}>
                    {t('差异图', 'Diff image')}
                  </a>
                )}
              </div>
            ))}
          </div>
        )}
        <div className="dsa-row" style={{ marginBottom: 4 }}>
          <select
            aria-label={t('筛选运行历史', 'Filter run history')}
            value={histOnly}
            onChange={event => setHistOnly(event.target.value)}
          >
            <option value="all">{t('全部运行', 'All runs')}</option>
            <option value="fail">{t('只看失败', 'Failures only')}</option>
            {caseWanted && <option value="file">{t('只看当前用例', 'Current case only')}</option>}
          </select>
          <select
            aria-label={t('对比基准', 'Compare against')}
            value={cmpFrom}
            disabled={history.length < 2}
            onChange={event => setCmpFrom(Number(event.target.value))}
          >
            {history.slice(1).map((row, index) => (
              <option key={`${row.at}-${index}`} value={index + 1}>
                {`${new Date(row.at).toLocaleTimeString()} · ${row.file} · ${row.passed}/${row.total}`}
              </option>
            ))}
          </select>
          <button disabled={!allowed || caseBusy || history.length < 2} onClick={compareRun}>
            {t('与最近一次对比', 'Compare with latest')}
          </button>
        </div>
        {compare && (
          <div role="status" style={{ padding: '2px 0 6px' }}>
            <p style={{ margin: 0 }}>
              {`${t('两次对比', 'Step compare')} · ${compare.before?.passed ?? 0}/${compare.before?.total ?? 0} → ${compare.after?.passed ?? 0}/${compare.after?.total ?? 0} · ${compare.before?.ms ?? 0} → ${compare.after?.ms ?? 0} ms`}
            </p>
            {compare.params?.changed && (
              <p className="dsa-warn" style={{ margin: '2px 0' }}>{t('两次的参数不一样，结果不同可能先出在参数上。', 'The two runs used different params.')}</p>
            )}
            {compare.same && (
              <p style={{ margin: '2px 0' }}>{t('结论、参数与每一步都对得上。', 'Conclusion, params and every step match.')}</p>
            )}
            {compare.changed.map(row => (
              <div className="dsa-row" key={row.index} style={{ padding: '2px 0' }}>
                <span className="dsa-mono">
                  {`${t('第', 'No.')} ${row.index + 1} ${row.do} · ${CHANGED[row.state] ? t(...CHANGED[row.state]) : row.state} · ${row.left ?? '—'} → ${row.right ?? '—'} ms`}
                  {row.delta == null ? '' : ` (${row.delta > 0 ? '+' : ''}${row.delta})`}
                </span>
              </div>
            ))}
          </div>
        )}
        {!history.length && <p>{t('本次会话还没有跑过用例。', 'No case has run in this session yet.')}</p>}
        {history.length > 0 && !shownHistory.length && (
          <p>{t('没有符合筛选条件的运行。', 'No run matches the filter.')}</p>
        )}
        {shownHistory.map(row => (
          <div className="dsa-row" key={`${row.at}-${row.report?.name ?? row.file}`} style={{ padding: '3px 0' }}>
            <span className="dsa-mono" style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
              {row.via === 'queue' ? t('队列 · ', 'Queue · ') : ''}
              {`${new Date(row.at).toLocaleTimeString()} · ${row.file} · `}
              {t(...(CONCLUSION[row.conclusion] ?? ['用例结束', 'Case finished']))}
              {` ${row.passed}/${row.total}`}
            </span>
            <span className="dsa-actions">
              {row.report?.name && (
                <a href={`/api/android-studio/file?file=${encodeURIComponent(row.report.name)}&key=${encodeURIComponent(key)}`} download={row.report.name}>{t('报告', 'Report')}</a>
              )}
              <button disabled={!allowed || caseBusy} onClick={() => replayCase(row.file)}>{t('回放', 'Replay')}</button>
            </span>
          </div>
        ))}
      </details>
    </div>
  )
}
