import test from 'node:test'
import assert from 'node:assert/strict'
import { popout } from '../ui/popout.js'

test('blocked popup falls back; detached canvas reuses decoded image and clears on close', () => {
  const host = globalThis.window = new EventTarget()
  try {
    host.open = () => null
    const t = (zh, en) => en
    assert.equal(popout(t, {}), null)
    const win = new EventTarget()
    let closed = 0, draws = 0
    function node() {
      return { style: {}, children: [], setAttribute() {}, appendChild(el) { this.children.push(el); return el },
        getContext: () => ({ drawImage() { draws++ } }) }
    }
    globalThis.document = win.document = { body: node(), documentElement: {}, createElement: node, visibilityState: 'visible' }
    host.open = url => { assert.equal(url, 'about:blank'); return win }
    win.close = () => { win.closed = true }
    const child = popout(t, { closed: () => closed++ })
    const [bar, status, canvas] = win.document.body.children
    assert.deepEqual(bar.children.map(b => b.textContent), ['Take control', 'Stop now'])
    child.update(false, false, '')
    assert.equal(bar.children[0].hidden, true)
    child.update(true, false, '')
    assert.equal(bar.children[0].hidden, false)
    child.update(true, true, '')
    assert.match(status.textContent, /In control/)
    const frame = { width: 800, height: 400 }
    child.draw({ naturalWidth: 800 }, frame)
    child.draw({ naturalWidth: 800 }, frame)
    assert.equal(draws, 1)
    assert.equal(canvas.width, 800)
    host.dispatchEvent(new Event('pagehide'))
    child.close()
    assert.equal(closed, 1)
    assert.equal(canvas.width, 0)
    assert.equal(child.visible(), false)
  } finally { delete globalThis.window; delete globalThis.document }
})
