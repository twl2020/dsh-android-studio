// Local export only. The user presses a button, the pixels already on screen go
// straight to the browser's download folder: no server write, no extra ticket,
// no round trip through the model, and nothing is kept after the blob is freed.
export function stamp(at = new Date()) {
  const pad = (value) => String(value).padStart(2, '0')
  return `${at.getFullYear()}${pad(at.getMonth() + 1)}${pad(at.getDate())}-` +
    `${pad(at.getHours())}${pad(at.getMinutes())}${pad(at.getSeconds())}`
}

/** Re-encodes the current frame as PNG and hands it to the browser. */
export function savePng(source, at = new Date()) {
  const width = source?.naturalWidth || source?.width || 0
  const height = source?.naturalHeight || source?.height || 0
  if (!width || !height) return false
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const context = canvas.getContext('2d', { alpha: false })
  if (!context) return false
  context.drawImage(source, 0, 0, width, height)
  canvas.toBlob(blob => {
    if (!blob) return
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = `dsh-phone-${stamp(at)}-${width}x${height}.png`
    link.rel = 'noopener'
    link.click()
    // The browser has copied the blob once click() returns; free it right after.
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }, 'image/png')
  return true
}
