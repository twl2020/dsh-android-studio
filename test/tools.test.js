import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { androidTools } from '../tools.js'

const studio = { active: null, snapshot: () => ({ apks: [] }), adb: {}, tool: () => { throw new Error('无授权') } }
const tools = androidTools(studio)
const byName = Object.fromEntries(tools.map(tool => [tool.name, tool]))

test('V0.5 工具：十二个工具、名字唯一、都以 android_ 开头', () => {
  assert.deepEqual(tools.map(tool => tool.name).sort(), [
    'android_app', 'android_case', 'android_evidence', 'android_file', 'android_game', 'android_input', 'android_log',
    'android_observe', 'android_perf', 'android_report', 'android_screen', 'android_status', 'android_ui',
  ])
  assert.equal(new Set(tools.map(tool => tool.name)).size, tools.length)
  for (const tool of tools) assert.match(tool.name, /^android_[a-z]+$/)
})

test('V0.4 工具：parameters 是 JSON Schema 而不是参数名映射', () => {
  for (const tool of tools) {
    const { parameters } = tool
    assert.equal(parameters.type, 'object', `${tool.name} 缺少 type: object`)
    assert.equal(typeof parameters.properties, 'object', `${tool.name} 缺少 properties`)
    assert.ok(Array.isArray(parameters.required), `${tool.name} 的 required 必须是数组`)
    // 旧写法把 required 塞在单个属性里，JSON Schema 不认这种字段。
    for (const [key, property] of Object.entries(parameters.properties)) {
      assert.equal(property.required, undefined, `${tool.name}.${key} 仍带着 required 字段`)
      // 标量直接写类型；对象参数（android_case 的 params）必须声明 additionalProperties。
      const kind = ['string', 'number', 'boolean'].includes(property.type) ||
        (property.type === 'object' && typeof property.additionalProperties === 'object')
      assert.ok(kind, `${tool.name}.${key} 类型不合法`)
      assert.equal(typeof property.description, 'string')
    }
    for (const key of parameters.required) assert.ok(key in parameters.properties, `${tool.name} 的 required 与 properties 不一致`)
  }
  assert.deepEqual(byName.android_status.parameters.properties, {})
  assert.deepEqual(byName.android_input.parameters.required, ['action'])
  assert.deepEqual(byName.android_app.parameters.required, ['action'])
  assert.deepEqual(byName.android_file.parameters.required, ['path'])
  assert.deepEqual(byName.android_perf.parameters.required, ['pkg'])
  assert.deepEqual(byName.android_log.parameters.required, [])
  assert.deepEqual(byName.android_ui.parameters.required, [])
})

test('V0.4 工具：每个工具都有 output.schema 与可渲染的文本', () => {
  for (const tool of tools) {
    assert.equal(typeof tool.execute, 'function', `${tool.name} 缺少 execute`)
    assert.equal(tool.output?.schema?.type, 'object')
    assert.equal(typeof tool.output.render, 'function')
    const blocks = tool.output.render({}, {
      path: '/tmp/a.png', width: 1, height: 2, rotation: 0, focus: 'x', note: 'y',
      nodes: [], text: '', lines: 0, perf: null, size: 0, cases: [], report: null,
    })
    assert.ok(blocks.length > 0)
    assert.equal(blocks[0].type, 'text')
    assert.equal(typeof blocks[0].text, 'string')
  }
})

test('V0.4 工具：没有会话时拒绝，不触碰设备', async () => {
  await assert.rejects(() => byName.android_input.execute({ action: 'tap', x: 1, y: 2 }), /无授权/)
  await assert.rejects(() => byName.android_file.execute({ path: '/sdcard/Download/a.txt' }), /无授权/)
  await assert.rejects(() => byName.android_ui.execute({}), /无授权/)
  await assert.rejects(() => byName.android_app.execute({ action: 'list' }), /无授权/)
  // android_status 是唯一允许在没有会话时回答的工具：它只报告“未连接”。
  const status = await byName.android_status.execute()
  assert.equal(status.connected, false)
  assert.equal(status.phase, 'idle')
  assert.match(status.hint, /安卓真机助手/)
})

test('V0.4 工具：参数在发起操作前校验', async () => {
  const loose = Object.fromEntries(androidTools({
    active: null, snapshot: () => ({}), adb: {},
    tool: () => ({ device: {} }), toolPress: async () => {},
  }).map(tool => [tool.name, tool]))
  await assert.rejects(() => loose.android_input.execute({ action: 'key', key: 'META' }), /HOME、BACK、RECENTS、ENTER/)
  await assert.rejects(() => loose.android_input.execute({ action: 'text' }), /text 参数/)
  await assert.rejects(() => loose.android_input.execute({ action: 'nope' }), /action 只支持/)
  await assert.rejects(() => loose.android_input.execute({ action: 'tap' }), /需要 x、y 坐标/)
  await assert.rejects(() => loose.android_log.execute({ lines: 10 }), /100–5000/)
  await assert.rejects(() => loose.android_log.execute({ lines: 500, level: 'X' }), /level 只支持/)
  await assert.rejects(() => loose.android_app.execute({ action: 'install', name: '../x.apk' }), /文件名/)
  await assert.rejects(() => loose.android_report.execute({}), /还没有跑过用例/)
  await assert.rejects(() => loose.android_game.execute({ action: 'nope' }), /action 只支持/)
  await assert.rejects(() => loose.android_game.execute({ action: 'macro', name: 'fsandroid' }), /macro 需要宏名字/)
})

test('V0.6 观察工具：android_observe 参数校验，非法输入不进设备', async () => {
  const seen = []
  const fake = Object.fromEntries(androidTools({
    active: null, snapshot: () => ({}), adb: {},
    tool: () => ({ device: { serial: 's' } }),
    toolObserve: async (region, maxSide) => { seen.push([region, maxSide]); return { path: 'observe.png', width: 1, height: 1, source: { width: 2, height: 2 } } },
  }).map(tool => [tool.name, tool]))
  await assert.rejects(() => fake.android_observe.execute({ region: { x: 0, y: 0, width: 0, height: 0.5 } }), /region/)
  await assert.rejects(() => fake.android_observe.execute({ region: { x: 0, y: 0, width: 0.5 } }), /缺少 height/)
  await assert.rejects(() => fake.android_observe.execute({ region: { x: 0, y: 0, width: 0.5, height: 0.5 }, maxSide: 80 }), /maxSide/)
  await assert.rejects(() => fake.android_observe.execute({ region: { x: 0.8, y: 0, width: 0.5, height: 0.5 } }), /超出/)
  const out = await fake.android_observe.execute({})
  assert.equal(out.path, 'observe.png')
  assert.deepEqual(seen.at(-1), [undefined, 960])
  const region = { x: 0.25, y: 0.1, width: 0.5, height: 0.4 }
  await fake.android_observe.execute({ region, maxSide: 1200 })
  assert.deepEqual(seen.at(-1), [region, 1200])
})

test('V0.6 证据工具：拿控制授权打包，渲染出文件名与下载路径', async () => {
  const seen = []
  const fake = Object.fromEntries(androidTools({
    active: null, snapshot: () => ({}), adb: {},
    tool: (scope) => { seen.push(scope); return { device: { serial: 's' }, session: { sid: 'sid', scope: 'control', phase: 'active' } } },
    bundle: async (active, signal) => {
      seen.push(active.device.serial, signal instanceof AbortSignal)
      return { bundle: { name: 'bundle-1.zip', size: 2048, files: 4 } }
    },
  }).map(tool => [tool.name, tool]))
  const out = await fake.android_evidence.execute()
  assert.deepEqual(seen, ['control', 's', true])
  const blocks = fake.android_evidence.output.render({}, out)
  assert.match(blocks[0].text, /bundle-1\.zip（4 个文件，2 KB）/)
  assert.match(blocks[0].text, /\/api\/android-studio\/file\?file=bundle-1\.zip/)
})
