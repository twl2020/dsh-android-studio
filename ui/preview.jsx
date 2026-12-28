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

const REFRESH_MS = 4500
const TAP_SLOP = 24
const HOLD_MS = 600
// 用例的四种结论：阻塞是环境断了（重连可接着跑），取消是用户中途停下。
const CONCLUSION = {
  passed: ['用例通过', 'Case passed'],
  failed: ['用例失败', 'Case failed'],
  blocked: ['用例阻塞：环境中断', 'Case blocked'],
  cancelled: ['用例已取消', 'Case cancelled'],
}
const KEYS = [['BACK', 'back', '返回', 'Back'], ['HOME', 'home', '主页', 'Home'], ['RECENTS', 'recent', '最近', 'Recent']]

// The bridge validates every coordinate as a string; toFixed returns one.
const round = (value) => value.toFixed(4)

export function Preview({ t, a, run }) {
  const [video, setVideo] = useState(false)
  const [warning, setWarning] = useState(false)
  if (video) return <Live t={t} a={a} run={run} leave={failed => { setWarning(failed); setVideo(false) }} />
  return <>
    {warning && <p role="status" className="dsa-warn">{t('实时流已结束或解码不可用，已切回截图预览。', 'Stream ended or decoder unavailable. Back to snapshots.')}</p>}
    <Snapshots t={t} a={a} run={run} start={() => setVideo(true)} />
  </>
}

function Snapshots({ t, a, run, start }) {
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
  // V0.5 回归用例：cases/ 目录里现成的清单，跑一份就拿到逐步结果与报告。
  const [cases, setCases] = useState(null)
  const [caseWanted, setCaseWanted] = useState('')
  const [caseBusy, setCaseBusy] = useState(false)
  const [caseInfo, setCaseInfo] = useState(null)
  const [caseError, setCaseError] = useState('')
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
      const value = await call('screen', { key, sid })
      if (!live.current) return
      const screen = value?.screen
      if (!screen) {
        setNote(t('没有取到画面，请再试一次。', 'No frame returned. Try again.'))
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
  }, [call, key, sid, t])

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
  function captureLog() {
    diagnose('logcat', { lines: logLines.trim(), filter: logFilter.trim(), level: logLevel }, value => {
      if (value.log) setLogInfo(value.log)
    })
  }
  function readPerf() {
    const pkg = perfPkg.trim()
    if (!pkg) return
    diagnose('perf', { pkg }, value => {
      if (value.perf) setPerf(value.perf)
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
    })
  }
  async function loadCases() {
    if (caseBusy) return
    setCaseBusy(true)
    setCaseError('')
    try {
      const value = await latest.current('caseList', { key, sid })
      if (!live.current) return
      const list = Array.isArray(value?.cases) ? value.cases : []
      setCases(list)
      setCaseWanted(current => (list.includes(current) ? current : (list[0] ?? '')))
    } catch (error) {
      if (live.current) setCaseError(error.message)
    } finally {
      if (live.current) setCaseBusy(false)
    }
  }
  async function runCase() {
    if (caseBusy || !caseWanted) return
    setCaseBusy(true)
    setCaseError('')
    try {
      const value = await latest.current('caseRun', { key, sid, file: caseWanted })
      if (!live.current || !value?.report) return
      setCaseInfo({ report: value.report, file: value.file })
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
  function saveReport() {
    const at = new Date()
    const mb = value => value ? `${(value / 1024).toFixed(1)} MB` : '未知'
    const rows = [
      '# DSH 安卓真机助手 · 诊断报告', '',
      `- 生成时间：${at.toLocaleString()}`,
      `- 会话：${sid.slice(0, 8)} · 授权范围 ${a.scope} · 设备 ${a.model || '未知'}`,
      `- 剩余授权：${Math.max(0, Math.floor((a.remaining ?? 0) / 1000))} 秒`,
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
        ? `- 性能：${perf.pkg} · PSS ${mb(perf.pssKb)} · CPU ${perf.cpuPct == null ? '—' : `${perf.cpuPct}%`}${perf.frames ? ` · 渲染 ${perf.frames.rendered} 帧，卡顿 ${perf.frames.janky}，P95 ${perf.frames.p95 ?? '—'} ms` : ''}${perf.frameMs ? ` · 帧耗时 P50 ${perf.frameMs.p50 ?? '—'} / P90 ${perf.frameMs.p90 ?? '—'} / P99 ${perf.frameMs.p99 ?? '—'} ms` : ''}`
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
    again.current()
    // 设备信息属于只读快照，连上就顺手取一次，失败不打扰用户。
    if (canRead) {
      latest.current('health', { key, sid })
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

  return (
    <div ref={panel} className="dsa-block dsa-preview">
      <div className="dsa-row">
        <h3><Icon name="display" />{t('低频预览 · 仅本机', 'Low-rate preview · local only')}</h3>
        <div className="dsa-actions">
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
            ? t('自动刷新每 4.5 秒尝试取一帧。点击、长按或拖动可操作手机。', 'Auto refresh attempts a frame every 4.5 seconds. Tap, hold or drag to operate the phone.')
            : t('自动刷新每 4.5 秒尝试取一帧。本次授权仅可查看，不能点击或输入。', 'Auto refresh attempts a frame every 4.5 seconds. This grant is view only: no taps, no input.')}</p>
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
            <button type="button" disabled={busy || recording || a.recording} onClick={record}>
              {recording || a.recording ? recordBusyLabel(t) : t(`录制 ${RECORD_SECONDS} 秒`, `Record ${RECORD_SECONDS}s`)}
            </button>
          </div>
          <p className="dsa-record-hint">{recordHint(t)}</p>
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
        </div>
        {appsError && <p className="dsa-warn" role="alert">{appsError}</p>}
        {Array.isArray(apps) && !apps.length && <p>{t('手机上没有第三方应用。', 'No third-party apps on the phone.')}</p>}
        {Array.isArray(apps) && apps.length > 0 && (
          <div style={{ maxHeight: 240, overflowY: 'auto', margin: '8px 0' }}>
            {apps.map(pkg => (
              <div className="dsa-row" key={pkg} style={{ padding: '3px 0' }}>
                <span className="dsa-mono" style={{ minWidth: 0 }}>{pkg}</span>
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
          // 展开时才读用例清单：没打开排查区就不占用一次请求。
          if (event.currentTarget.open && allowed && cases === null) loadCases()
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
          <button disabled={!allowed || Boolean(diagnoseBusy)} onClick={captureLog}>
            {diagnoseBusy === 'logcat' ? t('读取中…', 'Reading…') : t('抓取日志', 'Capture log')}
          </button>
        </div>
        {logInfo && (
          <p className="dsa-record-result" role="status">
            {logInfo.name}
            {` · ${logInfo.lines} `}{t('行', 'lines')}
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
        {diagnoseError && <p className="dsa-warn" role="alert">{diagnoseError}</p>}
        {/* V0.5 回归用例：列出现成用例、跑一份、给出逐步结果与报告下载。 */}
        <div className="dsa-fields" style={{ marginTop: 8 }}>
          <label>
            {t('回归用例', 'Regression case')}
            <select
              value={caseWanted}
              disabled={!allowed || caseBusy || !cases?.length}
              onChange={(event) => setCaseWanted(event.target.value)}
            >
              {(cases ?? []).map(name => <option key={name} value={name}>{name}</option>)}
            </select>
          </label>
          <button disabled={!allowed || caseBusy || !caseWanted} onClick={runCase}>
            {caseBusy ? t('执行中…', 'Running…') : t('运行用例', 'Run case')}
          </button>
          {caseBusy && <button className="dsa-danger" onClick={cancelCase}>{t('取消', 'Cancel')}</button>}
          <button disabled={!allowed || caseBusy} onClick={loadCases}>{t('刷新用例', 'Reload')}</button>
          <button disabled={!allowed || caseBusy} onClick={pullReport}>{t('查看上次报告', 'Last report')}</button>
        </div>
        {cases === null && <p>{t('展开本区块会读一次用例清单。', 'Opening this block loads the case list once.')}</p>}
        {caseInfo && (
          <p className="dsa-record-result" role="status">
            {t(...(CONCLUSION[caseInfo.report.conclusion] ?? ['用例结束', 'Case finished']))}
            {` · ${caseInfo.report.passed}/${caseInfo.report.total} `}{t('步', 'steps')}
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
        )}
        {caseError && <p className="dsa-warn" role="alert">{caseError}</p>}
        <div className="dsa-actions" style={{ marginTop: 8 }}>
          <button disabled={!allowed} onClick={saveReport}>{t('生成诊断报告', 'Build report')}</button>
        </div>
      </details>
    </div>
  )
}
