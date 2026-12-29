import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { compareReports, filename, LIMIT, plan, run } from '../lib/cases.js'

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

test('V0.6 断言：三种 kind 被规范化，timeout 缺省为 3000ms', () => {
  const built = plan({ name: '断言', steps: [
    { do: 'expect', kind: 'text', text: '保存成功' },
    { do: 'expect', kind: 'node', text: '登录', timeout: 800 },
    { do: 'expect', kind: 'absent', text: '加载中' },
    { do: 'expect', text: '默认文本断言' },
  ] })
  assert.deepEqual(built.steps, [
    { do: 'expect', kind: 'text', text: '保存成功', ms: 3000 },
    { do: 'expect', kind: 'node', text: '登录', ms: 800 },
    { do: 'expect', kind: 'absent', text: '加载中', ms: 3000 },
    { do: 'expect', kind: 'text', text: '默认文本断言', ms: 3000 },
  ])
})

test('V0.6 断言：坏输入一律给可读原因', () => {
  assert.throws(() => plan({ name: 'x', steps: [{ do: 'expect', kind: 'color', text: 'a' }] }), /kind 只支持 text、node、absent/)
  assert.throws(() => plan({ name: 'x', steps: [{ do: 'expect', text: '   ' }] }), /1–60 个字符/)
  assert.throws(() => plan({ name: 'x', steps: [{ do: 'expect', text: 'a'.repeat(61) }] }), /1–60 个字符/)
  // 断言轮询太短会误报，太长的 timeout 又会拖住整份用例。
  assert.throws(() => plan({ name: 'x', steps: [{ do: 'expect', text: 'a', timeout: 100 }] }), /200–15000/)
  assert.throws(() => plan({ name: 'x', steps: [{ do: 'expect', text: 'a', timeout: 20000 }] }), /15000/)
  assert.throws(() => plan({ name: 'x', steps: [{ do: 'expect', text: 'a', timeout: 3000.5 }] }), /整数/)
  assert.throws(() => plan({ name: 'x', steps: [{ do: 'expect', text: 'a', x: 1 }] }), /不支持字段 x/)
})

test('V0.6 断言：结果单列进 report.assertions', async () => {
  let clock = 0
  const report = await run(plan({ name: '断言通过', steps: [{ do: 'expect', kind: 'text', text: '保存成功' }] }), {
    now: () => (clock += 10),
    act: async () => ({ note: '文本出现了', expect: { kind: 'text', text: '保存成功' } }),
  })
  assert.equal(report.ok, true)
  assert.equal(report.assertions.length, 1)
  assert.equal(report.assertions[0].index, 0)
  assert.equal(report.assertions[0].kind, 'text')
  assert.equal(report.assertions[0].text, '保存成功')
  assert.equal(report.assertions[0].ok, true)
  assert.equal(typeof report.assertions[0].ms, 'number')
  assert.equal(report.assertions[0].error, undefined)
  assert.deepEqual(report.steps[0].expect, { kind: 'text', text: '保存成功' })
})

test('V0.6 断言：断言不成立时 ok 为 false 且带 error', async () => {
  const report = await run(plan({ name: '断言失败', steps: [{ do: 'expect', kind: 'node', text: '登录' }] }), {
    act: async () => { throw new Error('等待 3000ms 仍未出现文本「登录」。') },
  })
  assert.equal(report.ok, false)
  assert.equal(report.assertions.length, 1)
  assert.equal(report.assertions[0].ok, false)
  assert.equal(report.assertions[0].kind, 'node')
  assert.equal(report.assertions[0].text, '登录')
  assert.match(report.assertions[0].error, /登录/)
})

test('V0.6 断言：没有断言时 assertions 为空数组', async () => {
  const report = await run(plan(base()), { act: async () => 'ok' })
  assert.deepEqual(report.assertions, [])
})

test('V0.6 断言：meta.device 存在才写进报告', async () => {
  const withDevice = await run(plan(base()), { act: async () => 'ok', meta: { device: 'Pixel 8' } })
  assert.equal(withDevice.device, 'Pixel 8')

  const withoutDevice = await run(plan(base()), { act: async () => 'ok' })
  assert.equal('device' in withoutDevice, false)
})

test('V0.6 参数：默认值替换进文本与资源键，报告带上实际用的参数', async () => {
  const built = plan({
    name: '参数用例',
    params: { who: '张三', count: 2, flag: true },
    steps: [
      { do: 'text', text: '你好 {{who}}' },
      { do: 'expect', kind: 'text', text: '共 {{ count }} 条' },
    ],
  })
  assert.deepEqual(built.steps, [
    { do: 'text', text: '你好 张三' },
    { do: 'expect', kind: 'text', text: '共 2 条', ms: 3000 },
  ])
  // 数字与布尔按字符串替换，落到设备上的永远是文字。
  assert.deepEqual(built.params, { who: '张三', count: '2', flag: 'true' })

  const report = await run(built, { act: async () => 'ok' })
  assert.deepEqual(report.params, { who: '张三', count: '2', flag: 'true' })
})

test('V0.6 参数：运行覆盖值替换默认值，未声明的名字被拒绝', () => {
  const built = plan({ name: 'x', params: { who: '默认' }, steps: [{ do: 'text', text: '{{who}}' }] }, { params: { who: '李四' } })
  assert.deepEqual(built.steps, [{ do: 'text', text: '李四' }])

  assert.throws(
    () => plan({ name: 'x', params: { who: 'a' }, steps: [{ do: 'text', text: 'a' }] }, { params: { other: 'b' } }),
    /没有在用例里声明/,
  )
  // 引用没声明的参数直接报错，而不是把 {{name}} 原样发给设备。
  assert.throws(() => plan({ name: 'x', steps: [{ do: 'text', text: 'hi {{missing}}' }] }), /未声明的参数「missing」/)
})

test('V0.6 参数：形状不对一律给可读原因', () => {
  assert.throws(() => plan({ name: 'x', params: [], steps: [{ do: 'wait' }] }), /params 必须是/)
  assert.throws(() => plan({ name: 'x', params: { Bad: 1 }, steps: [{ do: 'wait' }] }), /参数名「Bad」不合法/)
  assert.throws(() => plan({ name: 'x', params: { a: null }, steps: [{ do: 'wait' }] }), /默认值必须是/)
  assert.throws(() => plan({ name: 'x', params: { a: 'x'.repeat(121) }, steps: [{ do: 'wait' }] }), /默认值必须是/)
  assert.throws(
    () => plan({ name: 'x', params: { a: 'x' }, steps: [{ do: 'wait' }] }, { params: { a: [] } }),
    /运行参数「a」必须是/,
  )
})

test('V0.6 参数：没有参数时报告不出现 params 键', async () => {
  const report = await run(plan(base()), { act: async () => 'ok' })
  assert.equal('params' in report, false)
})

test('V0.6 游戏宏：tapRegion / waitStable / tapIf 被规范化', () => {
  const built = plan({ name: '宏', steps: [
    { do: 'tapRegion', region: 'bag' },
    { do: 'waitStable' },
    { do: 'waitStable', ms: 2000 },
    { do: 'tapIf', x: 100, y: 200, color: [255, 200, 60] },
    { do: 'tapIf', x: 1, y: 2, color: [0, 0, 0], tolerance: 8, timeout: 1000 },
  ] })
  assert.deepEqual(built.steps, [
    { do: 'tapRegion', region: 'bag' },
    { do: 'waitStable', ms: 5000 },
    { do: 'waitStable', ms: 2000 },
    { do: 'tapIf', x: 100, y: 200, color: [255, 200, 60], tolerance: 24, timeout: 5000 },
    { do: 'tapIf', x: 1, y: 2, color: [0, 0, 0], tolerance: 8, timeout: 1000 },
  ])
})

test('V0.6 游戏宏：坏输入一律给可读原因', () => {
  // 区域名：小写开头、只含小写字母数字下划线连字符。
  assert.throws(() => plan({ name: 'x', steps: [{ do: 'tapRegion', region: 'Bag' }] }), /小写区域名/)
  assert.throws(() => plan({ name: 'x', steps: [{ do: 'tapRegion', region: 'a'.repeat(41) }] }), /小写区域名/)
  assert.throws(() => plan({ name: 'x', steps: [{ do: 'tapRegion' }] }), /小写区域名/)
  // waitStable：500–15000ms。
  assert.throws(() => plan({ name: 'x', steps: [{ do: 'waitStable', ms: 400 }] }), /500–15000/)
  assert.throws(() => plan({ name: 'x', steps: [{ do: 'waitStable', ms: 20000 }] }), /15000/)
  // tapIf：坐标整数、颜色三通道 0–255、容差与超时的边界。
  assert.throws(() => plan({ name: 'x', steps: [{ do: 'tapIf', x: 1.5, y: 2, color: [0, 0, 0] }] }), /整数/)
  assert.throws(() => plan({ name: 'x', steps: [{ do: 'tapIf', x: 1, y: 2, color: [0, 0] }] }), /0–255/)
  assert.throws(() => plan({ name: 'x', steps: [{ do: 'tapIf', x: 1, y: 2, color: [0, 0, 256] }] }), /0–255/)
  assert.throws(() => plan({ name: 'x', steps: [{ do: 'tapIf', x: 1, y: 2, color: [0, 0, 0], tolerance: 200 }] }), /128/)
  assert.throws(() => plan({ name: 'x', steps: [{ do: 'tapIf', x: 1, y: 2, color: [0, 0, 0], timeout: 400 }] }), /500–15000/)
  assert.throws(() => plan({ name: 'x', steps: [{ do: 'tapIf', x: 1, y: 2 }] }), /0–255/)
})
