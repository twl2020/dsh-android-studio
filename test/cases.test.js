import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { filename, LIMIT, plan, run } from '../lib/cases.js'

const base = () => ({ name: '登录冒烟', steps: [{ do: 'key', name: 'HOME' }, { do: 'wait', ms: 100 }] })

test('V0.5 用例：合法用例被规范化', () => {
  const built = plan(base())
  assert.equal(built.name, '登录冒烟')
  assert.deepEqual(built.steps, [{ do: 'key', name: 'HOME' }, { do: 'wait', ms: 100 }])
  const full = plan({ name: '全动作', steps: [
    { do: 'launch', pkg: 'com.example.app' },
    { do: 'stop', pkg: 'com.example.app' },
    { do: 'tap', x: 1, y: 2 },
    { do: 'long', x: 1, y: 2 },
    { do: 'swipe', x: 1, y: 2, toX: 3, toY: 4 },
    { do: 'text', text: '你好' },
    { do: 'node', text: '登录' },
    { do: 'screenshot' },
  ] })
  assert.equal(full.steps[4].ms, 300)
  assert.equal(full.steps[7].as, 'step-8')
})

test('V0.5 用例：坏输入一律给可读原因', () => {
  assert.throws(() => plan(null), /JSON 对象/)
  assert.throws(() => plan({ name: '', steps: [] }), /用例名/)
  assert.throws(() => plan({ name: 'x', steps: [] }), /至少需要一步/)
  assert.throws(() => plan({ name: 'x', steps: Array.from({ length: LIMIT + 1 }, () => ({ do: 'wait' })) }), /最多 40 步/)
  assert.throws(() => plan({ name: 'x', steps: [{ do: 'hack' }] }), /do 只支持/)
  assert.throws(() => plan({ name: 'x', steps: [{ do: 'key', name: 'META' }] }), /HOME、BACK/)
  assert.throws(() => plan({ name: 'x', steps: [{ do: 'launch', pkg: '../x' }] }), /包名无效/)
  assert.throws(() => plan({ name: 'x', steps: [{ do: 'tap', x: 1.5, y: 2 }] }), /整数/)
  assert.throws(() => plan({ name: 'x', steps: [{ do: 'tap', x: 1, y: 2, toX: 3 }] }), /不支持字段 toX/)
  assert.throws(() => plan({ name: 'x', steps: [{ do: 'text', text: 'a'.repeat(201) }] }), /200/)
  assert.throws(() => plan({ name: 'x', steps: [{ do: 'wait', ms: 999999 }] }), /30000/)
  assert.throws(() => filename('../etc/passwd.json'), /文件名无效/)
  assert.throws(() => filename('a.txt'), /文件名无效/)
  assert.equal(filename('smoke.json'), 'smoke.json')
})

test('V0.5 用例：按顺序执行并产出报告', async () => {
  let clock = 1000
  const seen = []
  const report = await run(plan(base()), {
    now: () => (clock += 25),
    act: async step => { seen.push(step.do); return `${step.do} 完成` },
  })
  assert.deepEqual(seen, ['key', 'wait'])
  assert.equal(report.ok, true)
  assert.equal(report.passed, 2)
  assert.equal(report.total, 2)
  assert.equal(report.failure, undefined)
  assert.equal(report.steps[0].note, 'key 完成')
  assert.ok(report.steps[1].ms >= 0)
  assert.match(report.startedAt, /^\d{4}-\d{2}-\d{2}T/)
})

test('V0.5 用例：一步失败就停下，其余标记 skipped', async () => {
  const plan3 = plan({ name: '中途失败', steps: [
    { do: 'key', name: 'HOME' }, { do: 'tap', x: 1, y: 1 }, { do: 'key', name: 'BACK' },
  ] })
  const report = await run(plan3, {
    act: async step => {
      if (step.do === 'tap') throw new Error('控件不在屏幕上。')
      return 'ok'
    },
  })
  assert.equal(report.ok, false)
  assert.match(report.failure, /tap: 控件不在屏幕上。/)
  assert.deepEqual(report.steps.map(row => row.ok), [true, false, false])
  assert.equal(report.steps[2].skipped, true)
  assert.equal(report.passed, 1)
})

test('V0.5 用例：异常信息过长会被截断，报告不泄漏命令细节', async () => {
  const report = await run(plan(base()), {
    act: async () => { throw new Error('x'.repeat(400)) },
  })
  assert.equal(report.ok, false)
  assert.equal(report.steps[0].error, '这一步没有完成。')
  assert.ok(report.steps[0].length === undefined)
})

test('V0.5 用例：结论区分通过、失败、阻塞与取消', async () => {
  const passed = await run(plan(base()), { act: async () => 'ok' })
  assert.equal(passed.conclusion, 'passed')

  const failed = await run(plan(base()), {
    act: async step => {
      if (step.do === 'wait') throw new Error('界面没有出现在预期位置。')
      return 'ok'
    },
  })
  assert.equal(failed.conclusion, 'failed')

  // 环境丢失（没连上、会话结束、授权失效、超时）不算用例本身失败。
  const blocked = await run(plan(base()), {
    act: async step => {
      if (step.do === 'wait') throw new Error('会话已结束，请重新连接。')
      return 'ok'
    },
  })
  assert.equal(blocked.conclusion, 'blocked')

  const stop = new AbortController()
  const cancelled = await run(plan(base()), {
    act: async step => {
      if (step.do === 'key') stop.abort()
      return 'ok'
    },
    signal: stop.signal,
  })
  assert.equal(cancelled.conclusion, 'cancelled')
  assert.equal(cancelled.ok, false)
})

test('V0.5 用例：截图证据进报告，取消时剩余步骤 skipped', async () => {
  const report = await run(plan({ name: '证据', steps: [{ do: 'screenshot', as: 'home' }, { do: 'wait', ms: 10 }] }), {
    act: async step => (step.do === 'screenshot'
      ? { note: '截图 home.png', file: 'home.png' }
      : 'ok'),
  })
  assert.deepEqual(report.evidence, [{ index: 0, file: 'home.png' }])
  assert.deepEqual(report.steps.map(row => row.file), ['home.png', undefined])

  const early = new AbortController()
  early.abort()
  const aborted = await run(plan(base()), { act: async () => 'ok', signal: early.signal })
  assert.equal(aborted.conclusion, 'cancelled')
  assert.deepEqual(aborted.steps.map(row => row.skipped), [true, true])
})
