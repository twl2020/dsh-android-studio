// Local display only: no second connection, ticket, storage or URL parameters.
export function popout(t, actions) {
  const win = window.open('about:blank', '_blank', 'popup,width=480,height=840,resizable=yes')
  if (!win) return null
  const doc = win.document
  win.opener = null
  doc.title = t('安卓真机助手 · 独立窗口', 'Android · Detached preview')
  doc.documentElement.lang = document.documentElement.lang
  doc.body.style.cssText = 'color-scheme:light dark;background:Canvas;color:CanvasText;margin:0;padding:10px;box-sizing:border-box;height:100dvh;display:flex;flex-direction:column;gap:10px;font:14px system-ui'
  const add = (tag, parent = doc.body) => parent.appendChild(doc.createElement(tag))
  const bar = add('div')
  bar.style.cssText = 'display:flex;gap:6px;flex-wrap:wrap'
  const button = (label, fn) => {
    const b = add('button', bar)
    b.style.cssText = 'padding:7px 10px;border-radius:7px;border:1px solid GrayText;font:inherit'
    b.textContent = label
    b.onclick = fn
    return b
  }
  const take = button(t('接管操作', 'Take control'), actions.take)
  if (actions.refresh) button(t('刷新', 'Refresh'), actions.refresh)
  button(t('立即停止', 'Stop now'), actions.stop).style.borderColor = '#e45c56'
  const status = add('div')
  status.setAttribute('role', 'status')
  const canvas = add('canvas')
  canvas.style.cssText = 'background:black;display:block;object-fit:contain;width:100%;height:0;flex:1;min-height:0;touch-action:none'
  canvas.setAttribute('aria-label', doc.title)
  let disposed = false, shown = null
  const cancel = () => actions.cancel()
  const close = () => {
    if (disposed) return
    disposed = true
    canvas.width = 0
    window.removeEventListener('pagehide', close)
    actions.closed()
    if (!win.closed) win.close()
  }
  win.addEventListener('pagehide', close, { once: true })
  window.addEventListener('pagehide', close)
  win.onblur = win.onresize = canvas.onpointercancel = canvas.onlostpointercapture = cancel
  canvas.onpointerdown = e => actions.down(e, shown)
  canvas.onpointerup = e => actions.up(e, shown)
  canvas.onwheel = e => actions.roll?.(e, shown)
  return {
    close,
    visible: () => !disposed && !win.closed && doc.visibilityState === 'visible',
    mirror(source) {
      if (disposed || !source.width) return
      if (canvas.width !== source.width || canvas.height !== source.height) {
        canvas.width = source.width
        canvas.height = source.height
      }
      canvas.getContext('2d').drawImage(source, 0, 0)
    },
    draw(img, frame) {
      if (disposed || shown === frame) return
      shown = null
      canvas.width = 0
      if (!frame || !img?.naturalWidth) return
      canvas.width = frame.width
      canvas.height = frame.height
      canvas.getContext('2d').drawImage(img, 0, 0)
      shown = frame
    },
    update(allowed, owns, message) {
      take.hidden = !allowed || owns
      canvas.style.cursor = owns ? 'crosshair' : 'default'
      status.textContent = [owns ? t('本窗口操作 · 点击或拖动', 'In control · tap or drag') : t('仅查看', 'View only'), message].filter(Boolean).join(' · ')
    },
  }
}
