import { useCallback, useEffect, useRef, useState } from 'react'

async function post(view, op, params, signal) {
  // 主控端只收字符串字段：坐标、毫秒、时长这些在面板里是数字，直接发出去
  // 会被 validate 判成「请求格式不正确」。在这里统一转成字符串，别让每个
  // 调用点各自记得 String()。对象（caseRun 的 params）原样透传。
  const body = { view, op }
  for (const [name, value] of Object.entries(params ?? {})) {
    if (value === undefined || value === null) continue
    body[name] = typeof value === 'object' ? value : String(value)
  }
  const response = await fetch('/api/android-studio', {
    method: 'POST', mode: 'same-origin', credentials: 'same-origin', cache: 'no-store',
    headers: { 'Content-Type': 'application/json', 'X-DSH-Android': '1' },
    body: JSON.stringify(body), signal, keepalive: op === 'leave',
  })
  if (response.status === 401 || response.status === 403) throw new Error('local')
  const result = await response.json()
  if (!response.ok || !result.value) throw new Error(result.error || 'network')
  return result.value
}

// 每个面板挂载有自己的 view id，但会话寿命不再跟着面板走：Host 侧离开面板
// 只记时刻，手机心跳在就继续算活着。只有开启者发 owner 脉冲（status），
// 迟到的快照不得覆盖更新的改动或一次停止。
export function useStudio() {
  const [view] = useState(() => crypto.randomUUID())
  const [data, setData] = useState(null)
  const [pending, setPending] = useState(null)
  const [error, setError] = useState('')
  const [offline, setOffline] = useState('')
  const state = useRef({ version: 0, mounted: false })

  const refresh = useCallback(async () => {
    const s = state.current
    if (s.reading || !s.mounted) return
    const version = s.version
    const reading = s.reading = new AbortController()
    try {
      const value = await post(view, 'status', {}, AbortSignal.any([reading.signal, AbortSignal.timeout(5000)]))
      if (s.mounted && version === s.version) { setData(value); setOffline('') }
    } catch (e) {
      if (s.mounted && !reading.signal.aborted) setOffline(e.message === 'local' ? 'local' : 'network')
    } finally {
      if (s.reading === reading) s.reading = null
    }
  }, [view])

  useEffect(() => {
    const s = state.current
    s.mounted = true
    const leave = () => {
      s.version++
      s.reading?.abort()
      s.reading = null
      s.writing?.abort()
      post(view, 'leave', {}).catch(() => {})
    }
    refresh()
    window.addEventListener('focus', refresh)
    window.addEventListener('pagehide', leave)
    return () => {
      window.removeEventListener('focus', refresh)
      window.removeEventListener('pagehide', leave)
      s.mounted = false
      leave()
    }
  }, [view, refresh])

  const fast = Boolean(data?.active || data?.busy || data?.cleaning || pending || offline)
  useEffect(() => {
    const interval = setInterval(refresh, fast ? 850 : 8000)
    return () => clearInterval(interval)
  }, [fast, refresh])

  async function run(op, params = {}, busyResult) {
    const s = state.current
    if (!s.mounted) return
    if (s.writing && op !== 'stop') return busyResult
    s.writing?.abort()
    const writing = s.writing = new AbortController()
    s.version++
    setPending(op)
    setError('')
    try {
      // Recording is a single blocking request: the phone writes for the full
      // length before the file is pulled, so it needs its own budget.
      const wait = op === 'install' ? 180000 : op === 'record' ? Number(params.seconds) * 1000 + 30000 : 65000
      const value = await post(view, op, params, AbortSignal.any([writing.signal, AbortSignal.timeout(wait)]))
      if (!s.mounted || s.writing !== writing) return
      s.version++
      const { ticket, ...snapshot } = value
      // 只认「完整状态」：有的动作只回一个空对象（例如 endVideo），拿它覆盖
      // 面板状态会直接把 devices 抹掉，界面当场崩在 devices.find 上。
      if (snapshot?.devices) setData(snapshot)
      setOffline('')
      return value
    } catch (e) {
      if (!s.mounted || s.writing !== writing) return
      setError(writing.signal.aborted ? 'cancel' : e.message)
      s.version++
      await refresh()
    } finally {
      if (s.writing === writing) {
        s.writing = null
        if (s.mounted) setPending(null)
      }
    }
  }

  // 后台轮询（预览取帧等）不能走 pending：一帧 4.5 秒一次，进度条会一直闪。
  // 它也不抢写锁——用户正在装的包不该被一次取帧打断——所以忙时直接跳过，
  // 返回值区分「跳过」和「失败」，让调用方决定要不要说话。
  async function poll(op, params = {}) {
    const s = state.current
    if (!s.mounted) return { skipped: true }
    if (s.writing) return { skipped: true }
    const version = s.version
    try {
      const value = await post(view, op, params, AbortSignal.timeout(15000))
      if (!s.mounted || version !== s.version || s.writing) return { skipped: true }
      s.version++
      const { ticket, ...snapshot } = value
      if (snapshot?.devices) setData(snapshot)
      setOffline('')
      return value
    } catch (e) {
      return { error: s.mounted ? e.message : '' }
    }
  }

  run.video = (params, signal, stream = crypto.randomUUID(), why = () => '') => {
    // 段结束时把「为什么放弃」一起报回去；服务端只把它写进日志。注意这里是
    // 直接 post，不走 run——endVideo 只回一个空状态，走 run 会把面板内容覆盖掉。
    signal.addEventListener('abort', () => {
      const reason = why()
      post(view, 'endVideo', reason ? { ...params, stream, reason } : { ...params, stream }).catch(() => {})
    }, { once: true })
    return fetch('/api/android-studio', {
      method: 'POST', mode: 'same-origin', credentials: 'same-origin', cache: 'no-store', signal,
      headers: { 'Content-Type': 'application/json', 'X-DSH-Android': '1' },
      body: JSON.stringify({ view, op: 'video', ...params, stream }),
    })
  }

  function cancel() {
    state.current.writing?.abort()
    post(view, 'cancel', {}).catch(() => {})
  }
  return { data, run, poll, refresh, cancel, pending, offline, error, clear: () => setError('') }
}
