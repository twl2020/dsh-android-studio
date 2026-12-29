import React, { useEffect, useRef, useState } from 'react'
import { decode } from './avc.js'
import { popout } from './popout.js'
import { continuous } from './continuous.js'
import { point, finish } from './gesture.js'
import { savePng } from './save.js'
import { liveRecordHint } from './messages.js'

const SLOP = 24
const HOLD_MS = 600
// 多设备切换时投屏必须重新握手；把各设备最后一帧留在内存里，
// 切回去的瞬间先铺这一帧，不至于整块黑屏让人以为设备掉了。
const frozen = new Map()

export function Live({ t, a, run, leave = () => {}, quality = 'high', compact = false }) {
  const canvas = useRef(null), popup = useRef(null), panel = useRef(null)
  const [stats, setStats] = useState('')
  const [note, setNote] = useState('')
  const [open, setOpen] = useState(false)
  const [text, setText] = useState('')
  const { key, sid } = a
  const [poster] = useState(() => frozen.get(sid) || '')
  const [ready, setReady] = useState(false)
  const control = a.scope === 'control'
  const [taken, setTaken] = useState(false)
  const input = useRef({ remote: false, busy: false }).current
  const stream = useRef(null)
  const label = control
    ? (taken ? t('实时投屏 · 独立窗口操作', 'Live · window in control') : t('实时投屏 · 点击 / 长按 / 滑动 / 滚轮', 'Live · tap, hold, swipe, wheel'))
    : t('实时投屏 · 只读', 'Live · view only')
  function cancel() { input.drag = null }
  function transfer(remote) {
    cancel()
    input.remote = remote
    setTaken(remote)
  }
  function down(e, remote) {
    if (!control || remote !== input.remote) return
    cancel()
    if (!input.frame || input.busy || !e.isPrimary || e.button !== 0) return
    const box = e.currentTarget.getBoundingClientRect()
    const pos = point(box, input.frame, e.clientX, e.clientY)
    if (!pos) return
    input.drag = { ...pos, frame: input.frame, box, id: e.pointerId, at: performance.now() }
    e.currentTarget.setPointerCapture?.(e.pointerId)
  }
  async function up(e, remote) {
    if (!control || remote !== input.remote) return
    const from = input.drag, frame = input.frame
    cancel()
    if (!from || !frame || input.busy || performance.now() - from.at > 3000) return
    const to = finish(from, e.pointerId, e.currentTarget.getBoundingClientRect(), frame, e.clientX, e.clientY)
    if (!to) return
    if (performance.now() - input.at > 10000) return setNote(t('画面未更新，操作未发送。', 'Stale frame. Gesture not sent.'))
    input.busy = true
    setNote('')
    const base = { key, sid, stream: frame.stream, width: String(frame.width), height: String(frame.height),
      nx: from.nx.toFixed(4), ny: from.ny.toFixed(4) }
    const still = Math.hypot((to.nx - from.nx) * frame.width, (to.ny - from.ny) * frame.height) < SLOP
    const held = still && performance.now() - from.at >= HOLD_MS
    try {
      // 主控端要求 videoGesture 带全 from→to；原地点击就是终点=起点。
      // videoHold 没有终点字段，别多塞。
      const result = await run(held ? 'videoHold' : 'videoGesture', held ? base
        : { ...base, tx: (still ? from.nx : to.nx).toFixed(4), ty: (still ? from.ny : to.ny).toFixed(4) })
      if (!result) setNote(t('未确认操作，请检查手机或切回截图模式。', 'Unconfirmed. Check phone or switch to snapshots.'))
    } catch (error) {
      // The phone turned after this frame was decoded: re-open the stream so
      // the next frame carries the new geometry instead of failing forever.
      setNote(error?.message ?? String(error))
      if (/方向|尺寸|刷新/.test(String(error?.message))) stream.current?.restart()
    } finally { input.busy = false }
  }
  /** Wheel events arrive far faster than a swipe each; one per 250 ms. */
  function roll(e, remote) {
    if (!control || remote !== input.remote || input.busy || !input.frame || Math.abs(e.deltaY) < 4) return
    const at = performance.now()
    if (at - (input.rollAt ?? 0) < 250) return
    const pos = point(e.currentTarget.getBoundingClientRect(), input.frame, e.clientX, e.clientY)
    if (!pos) return
    input.rollAt = at
    const frame = input.frame
    run('videoWheel', { key, sid, stream: frame.stream, width: String(frame.width), height: String(frame.height),
      nx: pos.nx.toFixed(4), ny: pos.ny.toFixed(4), dir: e.deltaY > 0 ? 'down' : 'up' })
      .catch(error => { if (/方向|尺寸|刷新/.test(String(error?.message))) stream.current?.restart() })
  }
  useEffect(() => { popup.current?.update(control, taken, note || label) }, [control, taken, note, label, open])
  useEffect(() => {
    window.addEventListener('blur', cancel)
    window.addEventListener('resize', cancel)
    document.addEventListener('fullscreenchange', cancel)
    const abort = new AbortController()
    const { signal } = abort
    const surface = canvas.current
    const ctx = surface.getContext('2d', { alpha: false })
    let count = 0, since = performance.now()
    let drawn = 0
    // 放弃这一段流的原因，交给 run.video 的 abort 监听一并报给服务端日志
    // （[dsa] client reported: …），不然只剩屏幕上那行小字可查。
    let why = ''
    // 失败原因要带回合调用方：切回截图预览时那行提示会把它一起显示出来，
    // 不然「闪退」只剩一句「流已断开」，没法判断是解码还是取流的问题。
    function fail(error) {
      if (signal.aborted) return
      const reason = error?.message ?? (typeof error === 'string' ? error : '')
      why = reason || 'unknown'
      abort.abort()
      // 并排格没有可回落的截图视图，就把原因写在小字上，别只剩「等待首帧」。
      setNote(reason)
      leave(true, reason)
    }
    function paint(frame, stream) {
      const w = frame.displayWidth, h = frame.displayHeight
      if (w * h > 16777216) return fail()
      if (surface.width !== w || surface.height !== h) {
        surface.width = w; surface.height = h
      }
      ctx.drawImage(frame, 0, 0, w, h)
      drawn++
      if (input.frame?.stream !== stream || input.frame.width !== w || input.frame.height !== h) {
        cancel()
        input.frame = { stream, width: w, height: h }
      }
      input.at = performance.now()
      popup.current?.mirror(surface)
      const elapsed = performance.now() - since
      if (++count === 1 && !surface.dataset.ready) {
        surface.dataset.ready = '1'
        setReady(true)
        setStats(`${w} × ${h}`)
      }
      if (elapsed >= 1000) {
        setStats(`${w} × ${h} · ${Math.round(count * 1000 / elapsed)} fps`)
        since = performance.now(); count = 0
      }
    }
    async function start() {
      const handle = {}
      stream.current = handle
      await continuous(signal, async (part, ready) => {
        const stream = crypto.randomUUID()
        part.addEventListener('abort', () => { cancel(); input.frame = null }, { once: true })
        try {
          // 收摊原因带回帧数：日志里一眼能看出到底是没出画面，还是画面好好的
          // 却被别的东西（刷新、父组件卸载）关掉了。
          const response = await run.video({ key, sid, quality }, part, stream,
            () => `${why || 'no-error'} · ${drawn} frames`)
          if (!part.aborted) await decode(response, part, frame => {
            ready()
            paint(frame, stream)
          }, fail)
        } catch (error) {
          fail(error)
          throw error
        }
      }, () => {
        count = 0; since = performance.now()
        delete surface.dataset.ready
        setReady(false)
        ctx.clearRect(0, 0, surface.width, surface.height)
        popup.current?.mirror(surface)
        setStats(t('正在续播…', 'Resuming stream…'))
      }, undefined, handle)
      // 一段流自然结束就当作失败交给 boot 重开：真正的正常结束只有 170 秒
      // 轮换（continuous 自己会续）和用户主动退出（signal 已 abort 时这里不抛）。
      if (!signal.aborted) throw new Error('视频流已结束')
    }
    // 一次瞬时解码或取流失败不该把整块投屏降级成低频快照：先原地重开一两次，
    // 仍然失败才交回调用方（会切回截图模式并写明原因）。
    async function boot() {
      if (!window.VideoDecoder || !window.EncodedVideoChunk || !ctx) return fail()
      let last
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await start()
          if (!signal.aborted) fail()
          return
        } catch (error) {
          last = error
          if (signal.aborted) return
          if (attempt === 2) return fail(last)
          setStats(t('画面中断，正在重连…', 'Stream interrupted, reconnecting…'))
          await new Promise(resolve => setTimeout(resolve, 600))
        }
      }
    }
    boot().catch(fail)
    return () => {
      window.removeEventListener('blur', cancel)
      window.removeEventListener('resize', cancel)
      document.removeEventListener('fullscreenchange', cancel)
      if (!why) why = 'page closed'
      // 收摊前留一帧：这一路最多 60vh 的画面，缩成 JPEG 也就几十 KB。
      try { if (surface.width && surface.height) frozen.set(sid, surface.toDataURL('image/jpeg', 0.6)) } catch {}
      abort.abort()
      popup.current?.close()
      surface.width = 0
    }
  }, [key, sid])

  function detach() {
    if (popup.current) return popup.current.close()
    const child = popout(t, {
      take: () => { if (control) transfer(true) }, cancel,
      down: e => down(e, true), up: e => up(e, true),
      roll: e => roll(e, true),
      stop: () => run('stop', { key, sid }),
      closed: () => { popup.current = null; transfer(false); setOpen(false) },
    })
    if (!child) return setNote(t('请允许此站点弹窗。', 'Allow pop-ups for this site.'))
    popup.current = child
    child.update(control, false, label)
    child.mirror(canvas.current)
    setOpen(true); setNote('')
  }
  const stage = <>
    <div className="dsa-screen" style={{ height: compact ? '32vh' : '60vh', position: 'relative' }}>
      {poster && !ready && <img className="dsa-poster" src={poster} alt="" aria-hidden="true" />}
      <canvas ref={canvas}
      onPointerDown={e => down(e, false)} onPointerUp={e => up(e, false)} onPointerCancel={cancel} onLostPointerCapture={cancel}
      onWheel={e => roll(e, false)} onContextMenu={e => control && e.preventDefault()}
      style={{ display: 'block', width: '100%', height: '100%', objectFit: 'contain', touchAction: control && !taken ? 'none' : 'auto', cursor: control && !taken ? 'crosshair' : 'default' }} /></div>
    <small>{stats || t('正在等待首帧…', 'Waiting for video…')} {note}</small>
  </>
  // 并排看只给画面，不重复渲染控制条：两台设备各占一栏，点页签切主视图。
  if (compact) return <div className="dsa-block dsa-preview dsa-compact">{stage}</div>
  return <div className="dsa-block dsa-preview" ref={panel}>
    <div className="dsa-row"><strong>{label}</strong>
      <button className="dsa-danger" onClick={() => run('stop', { key, sid })}>{t('立即停止', 'Stop now')}</button>
    </div>
    <div className="dsa-actions">
      {taken && <button onClick={() => transfer(false)}>{t('收回操作权', 'Take back control')}</button>}
      <button onClick={() => leave(false)}>{t('切回截图模式', 'Back to snapshots')}</button>
      <button onClick={() => { if (savePng(canvas.current)) setNote(t('已保存到浏览器下载目录。', 'Saved to your downloads.')) }}>{t('保存当前画面', 'Save frame')}</button>
      <button onClick={detach}>{open ? t('关闭独立窗口', 'Close window') : t('独立窗口', 'Open window')}</button>
      {document.fullscreenEnabled && <button onClick={() => (document.fullscreenElement === panel.current ? document.exitFullscreen() : panel.current.requestFullscreen()).catch(() => setNote(t('无法切换全屏', 'Fullscreen unavailable')))}>{t('切换全屏', 'Toggle fullscreen')}</button>}
    </div>
    <small>{stats || t('正在等待首帧…', 'Waiting for video…')} {note}</small>
    {/* 录制与投屏互斥：这里只提示，不提供录制入口（服务端会拒绝）。 */}
    <p className="dsa-record-hint">{liveRecordHint(t)}</p>
    {stage}
    {control && (
      <div className="dsa-actions">
        {[['BACK', '返回', 'Back'], ['HOME', '主页', 'Home'], ['RECENTS', '最近', 'Recent'], ['ENTER', '回车', 'Enter']].map(([name, zh, en]) => (
          <button key={name} disabled={input.busy} onClick={() => run('key', { key, sid, name }).catch(() => {})}>{t(zh, en)}</button>
        ))}
        <form className="dsa-fields" onSubmit={e => {
          e.preventDefault()
          const value = text.trim()
          if (!value) return
          run('text', { key, sid, text: value }).then(() => setText(''), () => {})
        }}>
          <input value={text} maxLength={200} autoComplete="off" spellCheck="false" placeholder={t('发送文字', 'Send text')}
            pattern="[A-Za-z0-9 ._:@\/+\-]+" title={t('仅英文、数字、空格与 . _ : @ / + -', 'Letters, digits, spaces and . _ : @ / + - only')}
            onChange={e => setText(e.target.value)} />
          <button disabled={!text.trim()}>{t('发送', 'Send')}</button>
        </form>
      </div>
    )}
    <small>{t('不保存录像。受保护窗口可能显示黑屏，旋转手机后如画面异常请重新开启。', 'No recording saved. Protected windows may be black. Restart the stream if rotation distorts the image.')}</small>
  </div>
}
