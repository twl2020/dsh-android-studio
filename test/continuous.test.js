import test from 'node:test'
import assert from 'node:assert/strict'
import { continuous } from '../ui/continuous.js'

test('rotate only after long successful segments, release before opening next', async () => {
  let time = 0, transitions = 0, previous
  const owner = new AbortController()
  await continuous(owner.signal, async (part, ready) => {
    if (previous) assert.ok(previous.aborted)
    previous = part
    ready(); time += 170000
    if (transitions === 3) owner.abort()
  }, () => transitions++, () => time)
  assert.equal(transitions, 3)
  assert.ok(previous.aborted)
})

test('no automatic retry on early EOF, missing frames, decode failure or stopped owner', async () => {
  const owner = new AbortController()
  const unexpected = () => assert.fail('unexpected reconnect')
  let time = 0
  const run = play => continuous(owner.signal, play, unexpected, () => time)
  await run(async (_, ready) => { ready(); time += 2000 })
  await run(async () => { time += 170000 })
  await assert.rejects(run(async (_, ready) => { ready(); time += 170000; throw Error('decode') }), /decode/)
  owner.abort()
  await run(unexpected)
})

test('a requested restart reopens one segment and keeps a single owner', async () => {
  const owner = new AbortController()
  const handle = {}
  let segments = 0, transitions = 0, previous
  await continuous(owner.signal, async (part, ready) => {
    if (previous) assert.ok(previous.aborted)
    previous = part
    ready()
    if (++segments === 1) {
      // The page asks to re-sync (rotation); this part must end by itself.
      await new Promise(resolve => {
        part.addEventListener('abort', resolve, { once: true })
        handle.restart()
      })
      return
    }
    owner.abort()
  }, () => transitions++, undefined, handle)
  assert.equal(segments, 2)
  assert.equal(transitions, 1)
  assert.ok(previous.aborted)
})
