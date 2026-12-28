import { useCallback, useEffect, useRef, useState } from 'react'

async function post(view, op, params, signal) {
  const response = await fetch('/api/android-studio', {
    method: 'POST', mode: 'same-origin', credentials: 'same-origin', cache: 'no-store',
    headers: { 'Content-Type': 'application/json', 'X-DSH-Android': '1' },
    body: JSON.stringify({ view, op, ...params }), signal, keepalive: op === 'leave',
  })
  if (response.status === 401 || response.status === 403) throw new Error('local')
  const result = await response.json()
  if (!response.ok || !result.value) throw new Error(result.error || 'network')
  return result.value
}

// Lifecycle is panel-scoped, not chat-scoped. Only the opener sends owner
// pulses. A slower snapshot must never overwrite a later mutation or a stop.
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
      setData(snapshot)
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

  run.video = (params, signal, stream = crypto.randomUUID()) => {
    signal.addEventListener('abort', () => post(view, 'endVideo', { ...params, stream }).catch(() => {}), { once: true })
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
  return { data, run, refresh, cancel, pending, offline, error, clear: () => setError('') }
}
