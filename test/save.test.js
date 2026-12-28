import test from 'node:test'
import assert from 'node:assert/strict'
import { savePng, stamp } from '../ui/save.js'

test('snapshot export writes one PNG download and refuses empty frames', async () => {
  const created = []
  const blobs = []
  globalThis.URL = { createObjectURL: () => 'blob:frame', revokeObjectURL: () => { blobs.push('revoked') } }
  // Release each blob synchronously so the test leaves no timers behind.
  const timer = globalThis.setTimeout
  globalThis.setTimeout = (fn, ms) => (ms === 1000 ? (fn(), 0) : timer(fn, ms))
  globalThis.document = {
    createElement(tag) {
      const node = { tag }
      created.push(node)
      if (tag === 'a') node.click = () => { node.clicked = true }
      if (tag === 'canvas') {
        node.getContext = () => ({ drawImage: (...args) => { node.drawn = args } })
        node.toBlob = (cb, type) => { node.type = type; cb({ size: 12 }) }
      }
      return node
    },
  }
  try {
    assert.equal(savePng(null), false)
    assert.equal(savePng({ naturalWidth: 0, nationalHeight: 0 }), false)
    const source = { naturalWidth: 1280, naturalHeight: 2772 }
    assert.equal(savePng(source, new Date(2026, 11, 28, 1, 2, 3)), true)
    const [canvas, link] = created
    assert.equal(canvas.width, 1280)
    assert.equal(canvas.height, 2772)
    assert.deepEqual(canvas.drawn, [source, 0, 0, 1280, 2772])
    assert.equal(canvas.type, 'image/png')
    assert.equal(link.download, 'dsh-phone-20261228-010203-1280x2772.png')
    assert.equal(link.rel, 'noopener')
    assert.equal(link.href, 'blob:frame')
    // A live canvas has no natural size; width/height stand in.
    assert.equal(savePng({ width: 720, height: 1280 }), true)
    assert.equal(created.at(-2).width, 720)
    assert.equal(stamp(new Date(2026, 0, 5, 9, 8, 7)), '20260105-090807')
    assert.deepEqual(blobs, ['revoked', 'revoked'])
  } finally { delete globalThis.document; delete globalThis.URL; globalThis.setTimeout = timer }
})
