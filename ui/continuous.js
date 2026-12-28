// screenrecord exits normally at 170 s; roll over then. A segment that ends
// early is never retried on its own — only the page may ask for a restart, and
// only because its frame no longer matches the phone (rotation).
export async function continuous(signal, play, transition, now = () => performance.now(), handle = {}) {
  let current = null
  let wanted = false
  handle.restart = () => {
    if (signal.aborted) return
    wanted = true
    current?.abort()
  }
  while (!signal.aborted) {
    const segment = new AbortController()
    current = segment
    const stop = () => segment.abort()
    signal.addEventListener('abort', stop, { once: true })
    const start = now()
    let received = false
    const timer = setTimeout(stop, 10000)
    try {
      await play(segment.signal, () => {
        if (!received) { received = true; clearTimeout(timer) }
      })
      if (signal.aborted) return
      const asking = wanted
      wanted = false
      const rolled = !segment.signal.aborted && received && now() - start >= 165000
      if (!asking && !rolled) return
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', stop)
      stop()
    }
    if (!signal.aborted) transition()
  }
}
