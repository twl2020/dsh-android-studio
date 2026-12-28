// The PNG is already oriented. Match object-fit: contain, centered.
export function point(box, frame, x, y) {
  const scale = Math.min(box.width / frame.width, box.height / frame.height)
  const w = frame.width * scale, h = frame.height * scale
  const nx = (x - box.left - (box.width - w) / 2) / w
  const ny = (y - box.top - (box.height - h) / 2) / h
  return w > 0 && h > 0 && nx >= 0 && nx <= 1 && ny >= 0 && ny <= 1 ? { nx, ny } : null
}

export function finish(start, id, box, frame, x, y) {
  if (!start || start.id !== id || start.frame !== frame) return null
  if (['left', 'top', 'width', 'height'].some(k => start.box[k] !== box[k])) return null
  return point(box, frame, x, y)
}
