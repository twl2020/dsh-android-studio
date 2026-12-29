// V0.5 用例执行：把一次人工回归写成 cases/*.json，按顺序跑一遍并把每一步的
// 结果写进 report.json。这里只做纯逻辑（校验 + 顺序执行 + 报告），真正碰设备的
// 动作由 studio 注入，方便在没有手机的环境里跑测试。

export const LIMIT = 40
const NAME = /^[\w.\- ]{1,60}\.json$/
const KEYS = ['HOME', 'BACK', 'RECENTS', 'ENTER']
const VERBS = new Set(['launch', 'stop', 'wait', 'tap', 'long', 'swipe', 'text', 'key', 'node', 'screenshot', 'expect'])
// 游戏宏专用（GAME.md §3.4）：tapRegion 按 games/ 配置里的区域中心点击；
// waitStable 等画面稳定；tapIf 等某个像素变到目标颜色再点。
const REGION = /^[a-z][a-z0-9_-]{0,39}$/
for (const verb of ['tapRegion', 'waitStable', 'tapIf']) VERBS.add(verb)
// 断言的目标类型：文本出现、控件出现、控件不存在。
const KINDS = ['text', 'node', 'absent']
// 场景参数：用例可以用 {{名字}} 引用，跑的时候换成默认值或面板给的覆盖值。
// 名字只收小写，避免和 JSON 字段、输入法的全角字符混在一起。
const MAX_PARAMS = 20
const PARAM = /^[a-z][a-z0-9_]{0,23}$/
const SLOT = /\{\{\s*([a-z][a-z0-9_]*)\s*\}\}/g
// 每个动作允许的字段：写错的键（比如给 tap 写了 toX）必须报错，
// 否则用例会静默地少做一步。
const FIELDS = {
  launch: ['do', 'pkg'],
  stop: ['do', 'pkg'],
  wait: ['do', 'ms'],
  tap: ['do', 'x', 'y'],
  long: ['do', 'x', 'y'],
  swipe: ['do', 'x', 'y', 'toX', 'toY', 'ms'],
  text: ['do', 'text'],
  key: ['do', 'name'],
  node: ['do', 'text'],
  screenshot: ['do', 'as'],
  expect: ['do', 'kind', 'text', 'timeout'],
  tapRegion: ['do', 'region'],
  waitStable: ['do', 'ms'],
  tapIf: ['do', 'x', 'y', 'color', 'tolerance', 'timeout'],
}

function fail(message) { throw new Error(message) }

function integer(value, label, max = 20000) {
  if (!Number.isInteger(value) || value < 0 || value > max) fail(`${label} 必须是 0–${max} 的整数。`)
  return value
}

function text(value, label, max = 200) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) fail(`${label} 必须是 1–${max} 个字符的文字。`)
  return value
}

function pkg(value) {
  if (typeof value !== 'string' || !/^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)+$/.test(value)) fail('应用包名无效。')
  return value
}

// 参数的默认值只能是标量：字符串（≤120 字）、数字、布尔。
function paramValue(value) {
  if (typeof value === 'string') return value.length <= 120
  return typeof value === 'number' || typeof value === 'boolean'
}

/** 读取用例声明的参数默认值，返回「名字 → 字符串」；越界、重名以外的形状问题一律报错。 */
function declared(raw) {
  const out = {}
  if (raw == null) return out
  if (typeof raw !== 'object' || Array.isArray(raw)) fail('用例的 params 必须是「参数名 → 默认值」的对象。')
  const entries = Object.entries(raw)
  if (entries.length > MAX_PARAMS) fail(`一个用例最多 ${MAX_PARAMS} 个参数。`)
  for (const [name, value] of entries) {
    if (!PARAM.test(name)) fail(`参数名「${name}」不合法：小写字母开头，只含小写字母、数字和下划线，最多 24 个字符。`)
    if (!paramValue(value)) fail(`参数「${name}」的默认值必须是长度不超过 120 的字符串、数字或布尔值。`)
    out[name] = String(value)
  }
  return out
}

/** 本次运行的覆盖值：只能覆盖用例声明过的参数，逐项对形状做同样的检查。 */
function overrides(raw, known) {
  const out = {}
  if (raw == null) return out
  if (typeof raw !== 'object' || Array.isArray(raw)) fail('运行参数必须是对象。')
  for (const [name, value] of Object.entries(raw)) {
    if (!(name in known)) fail(`运行参数「${name}」没有在用例里声明。`)
    if (!paramValue(value)) fail(`运行参数「${name}」必须是长度不超过 120 的字符串、数字或布尔值。`)
    out[name] = String(value)
  }
  return out
}

// 把一步里的字符串按 {{名字}} 替换掉；引用没声明的参数直接报错，
// 否则设备上执行的是一个带着花括号的字面量，很难看出哪里错了。
function fill(raw, values) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw
  const out = {}
  for (const [key, value] of Object.entries(raw)) {
    out[key] = typeof value === 'string'
      ? value.replace(SLOT, (all, name) => {
        if (!(name in values)) fail(`用例里引用了未声明的参数「${name}」。`)
        return values[name]
      })
      : value
  }
  return out
}

function step(raw, index) {
  const where = `第 ${index + 1} 步`
  if (!raw || typeof raw !== 'object') fail(`${where}必须是一个对象。`)
  const verb = raw.do
  if (!VERBS.has(verb)) fail(`${where}的 do 只支持 ${[...VERBS].join('、')}。`)
  const extra = Object.keys(raw).filter(key => !FIELDS[verb].includes(key))
  if (extra.length > 0) fail(`${where}不支持字段 ${extra.join('、')}。`)
  switch (verb) {
    case 'launch': case 'stop': return { do: verb, pkg: pkg(raw.pkg) }
    case 'wait': return { do: verb, ms: integer(raw.ms ?? 500, `${where}的 ms`, 30000) }
    case 'tap': case 'long': return { do: verb, x: integer(raw.x, `${where}的 x`), y: integer(raw.y, `${where}的 y`) }
    case 'swipe': return { do: verb, x: integer(raw.x, `${where}的 x`), y: integer(raw.y, `${where}的 y`),
      toX: integer(raw.toX, `${where}的 toX`), toY: integer(raw.toY, `${where}的 toY`), ms: integer(raw.ms ?? 300, `${where}的 ms`, 2000) }
    case 'text': return { do: verb, text: text(raw.text, `${where}的 text`) }
    case 'key': {
      if (!KEYS.includes(raw.name)) fail(`${where}的 name 只支持 ${KEYS.join('、')}。`)
      return { do: verb, name: raw.name }
    }
    case 'node': return { do: verb, text: text(raw.text, `${where}的 text`, 60) }
    case 'tapRegion': {
      if (typeof raw.region !== 'string' || !REGION.test(raw.region)) {
        fail(`${where}的 region 必须是 games 配置里的小写区域名。`)
      }
      return { do: verb, region: raw.region }
    }
    case 'waitStable': {
      const ms = integer(raw.ms ?? 5000, `${where}的 ms`, 15000)
      if (ms < 500) fail(`${where}的 ms 必须是 500–15000 的整数。`)
      return { do: verb, ms }
    }
    case 'tapIf': {
      const color = raw.color
      if (!Array.isArray(color) || color.length !== 3 ||
          color.some(channel => !Number.isInteger(channel) || channel < 0 || channel > 255)) {
        fail(`${where}的 color 必须是三个 0–255 的整数，如 [255, 200, 60]。`)
      }
      const tolerance = integer(raw.tolerance ?? 24, `${where}的 tolerance`, 128)
      const timeout = integer(raw.timeout ?? 5000, `${where}的 timeout`, 15000)
      if (timeout < 500) fail(`${where}的 timeout 必须是 500–15000 的整数。`)
      return { do: verb, x: integer(raw.x, `${where}的 x`), y: integer(raw.y, `${where}的 y`),
        color, tolerance, timeout }
    }
    case 'expect': {
      // kind 省略时按文本断言处理，用例写起来最短。
      const kind = raw.kind ?? 'text'
      if (!KINDS.includes(kind)) fail(`${where}的 kind 只支持 ${KINDS.join('、')}。`)
      const ms = integer(raw.timeout ?? 3000, `${where}的 timeout`, 15000)
      // integer() 只管上限和整数，断言轮询太短会误报，所以下限单独卡 200ms。
      if (ms < 200) fail(`${where}的 timeout 必须是 200–15000 的整数。`)
      return { do: verb, kind, text: text(raw.text, `${where}的 text`, 60), ms }
    }
    default: return { do: verb, as: typeof raw.as === 'string' && /^[\w\-]{1,40}$/.test(raw.as) ? raw.as : `step-${index + 1}` }
  }
}

/**
 * 校验一份用例文件，返回可执行的最小描述。
 * opts.params 是本次运行的覆盖值：只覆盖声明过的参数，未声明的名字直接报错。
 */
export function plan(input, { params: given } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('用例必须是 JSON 对象。')
  const name = text(input.name, '用例名', 60).trim()
  const known = declared(input.params)
  const values = { ...known, ...overrides(given, known) }
  const has = Object.keys(values).length > 0
  const steps = input.steps
  if (!Array.isArray(steps) || steps.length === 0) fail('用例至少需要一步。')
  if (steps.length > LIMIT) fail(`用例最多 ${LIMIT} 步。`)
  return { name, steps: steps.map((raw, index) => step(fill(raw, values), index)), ...(has ? { params: values } : {}) }
}

// 环境丢失类的失败（没连上、会话结束、授权失效、超时、被取消）算「阻塞」，
// 与「用例本身断言不过」区分开：前者重连后可以接着跑，后者要改用例。
const BLOCKED = /(未连接|已结束|授权|超时|timed out|aborted|取消)/i

/**
 * 顺序执行：任何一步失败立刻停下并如实记录，后面的步骤标记为 skipped。
 * 结论固定为 passed / failed / blocked / cancelled 四种之一。
 * @param {{name: string, steps: object[]}} casePlan - plan() 的结果。
 * @param {{act: (step: object) => Promise<string|{note?: string, file?: string,
 *   expect?: {kind: string, text: string}}>, now?: () => number,
 *   signal?: AbortSignal, meta?: {device?: string}}} deps - 执行一步并返回说明；
 *   截图类步骤可以带上证据文件名，断言步骤带上断言的种类与目标。
 */
export async function run(casePlan, { act, now = Date.now, signal, meta } = {}) {
  const startedAt = new Date(now()).toISOString()
  const results = []
  let failure = null
  let blocked = false
  let cancelled = Boolean(signal?.aborted)
  if (cancelled) failure = '用例已取消。'
  for (const [index, item] of casePlan.steps.entries()) {
    if (failure || cancelled) { results.push({ index, do: item.do, ok: false, skipped: true }); continue }
    if (signal?.aborted) { cancelled = true; failure = '用例已取消。'; results.push({ index, do: item.do, ok: false, skipped: true }); continue }
    const began = now()
    // 断言步骤自己就知道断什么；act 抛错时（断言不成立）也要把它带进报告，
    // 否则失败报告里看不出这一条到底在断言什么。
    const claimed = item.do === 'expect' ? { kind: item.kind, text: item.text } : undefined
    try {
      const out = await act(item)
      const note = typeof out === 'string' ? out : out?.note
      const file = typeof out === 'string' ? undefined : out?.file
      const expect = (typeof out === 'string' ? undefined : out?.expect) ?? claimed
      results.push({ index, do: item.do, ok: true, ms: Math.max(0, now() - began), note: note || undefined,
        ...(file ? { file } : {}), ...(expect ? { expect } : {}) })
    } catch (error) {
      // 记录人类可读的原因，但绝不把命令、路径或堆栈带进报告。
      const message = typeof error?.message === 'string' && error.message.length <= 120 ? error.message : '这一步没有完成。'
      if (signal?.aborted) cancelled = true
      else blocked = BLOCKED.test(message)
      failure = `${item.do}: ${message}`
      results.push({ index, do: item.do, ok: false, ms: Math.max(0, now() - began), error: message,
        ...(claimed ? { expect: claimed } : {}) })
    }
  }
  const conclusion = cancelled ? 'cancelled' : failure === null ? 'passed' : blocked ? 'blocked' : 'failed'
  return {
    name: casePlan.name,
    // 报告里带上这次实际用的参数：同一份用例跑两个场景，看报告就知道是哪一组。
    ...(casePlan.params ? { params: casePlan.params } : {}),
    startedAt,
    finishedAt: new Date(now()).toISOString(),
    ok: failure === null,
    conclusion,
    failure: failure ?? undefined,
    passed: results.filter(row => row.ok).length,
    total: results.length,
    steps: results,
    evidence: results.filter(row => row.file).map(row => ({ index: row.index, file: row.file })),
    // 断言明细单列一份，调用方不用再从 steps 里筛；ok 由这一步是否成功决定。
    assertions: results.filter(row => row.expect).map(row => ({
      index: row.index, kind: row.expect.kind, text: row.expect.text, ok: row.ok, ms: row.ms,
      ...(row.error ? { error: row.error } : {}),
    })),
    // 有设备信息才写该键，避免报告里出现一堆 device: undefined。
    ...(meta?.device == null ? {} : { device: meta.device }),
  }
}

/** 用例文件名只允许存在插件 cases/ 目录里。 */
export function filename(name) {
  if (typeof name !== 'string' || !NAME.test(name) || name.includes('..')) fail('用例文件名无效。')
  return name
}

/**
 * 两次运行的对比：逐步对账「通过/失败/新增/消失」，并算耗时差。
 * 只陈列事实——两边各自的结论已经写在报告里了，这里不再复述判断。
 * 参数不同也点出来：同一份用例换了参数，结果不一样往往是参数先变了。
 */
export function compareReports(before, after) {
  const rowsOf = (report) => (Array.isArray(report?.steps) ? report.steps : [])
  const sum = (rows) => rows.reduce((total, row) => total + (Number.isFinite(row.ms) ? row.ms : 0), 0)
  const left = rowsOf(before)
  const right = rowsOf(after)
  const steps = []
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const a = left[index]
    const b = right[index]
    const ms = { left: a?.ms ?? null, right: b?.ms ?? null }
    const delta = a && b ? b.ms - a.ms : null
    // 同一位置两次都成功（或都失败）才算「没变」，失败的原因换了也算变：
    // 用例失败后改了一处再跑，最想知道的正是原因变了没有。
    const same = Boolean(a && b && a.ok === b.ok && (a.ok || a.error === b.error))
    steps.push({
      index,
      do: b?.do ?? a?.do ?? '?',
      state: !a ? 'added' : !b ? 'removed' : same ? (a.ok ? 'same-pass' : 'same-fail') : b.ok ? 'fixed' : 'broke',
      ...ms,
      delta,
    })
  }
  const params = { before: before?.params ?? null, after: after?.params ?? null }
  params.changed = JSON.stringify(sorted(params.before)) !== JSON.stringify(sorted(params.after))
  const changed = steps.filter(row => row.state !== 'same-pass' && row.state !== 'same-fail')
  return {
    before: { name: before?.name ?? null, at: before?.finishedAt ?? null, conclusion: before?.conclusion ?? null, passed: before?.passed ?? 0, total: before?.total ?? 0, ms: sum(left) },
    after: { name: after?.name ?? null, at: after?.finishedAt ?? null, conclusion: after?.conclusion ?? null, passed: after?.passed ?? 0, total: after?.total ?? 0, ms: sum(right) },
    params,
    steps,
    changed,
    // 结论、参数、每一步都没变才算「两次一致」。
    same: changed.length === 0 && !params.changed && before?.conclusion === after?.conclusion,
  }
}

function sorted(value) {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) return value ?? null
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
}
