// V0.5 用例执行：把一次人工回归写成 cases/*.json，按顺序跑一遍并把每一步的
// 结果写进 report.json。这里只做纯逻辑（校验 + 顺序执行 + 报告），真正碰设备的
// 动作由 studio 注入，方便在没有手机的环境里跑测试。

export const LIMIT = 40
const NAME = /^[\w.\- ]{1,60}\.json$/
const KEYS = ['HOME', 'BACK', 'RECENTS', 'ENTER']
const VERBS = new Set(['launch', 'stop', 'wait', 'tap', 'long', 'swipe', 'text', 'key', 'node', 'screenshot', 'expect'])
// 断言的目标类型：文本出现、控件出现、控件不存在。
const KINDS = ['text', 'node', 'absent']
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

/** 校验一份用例文件，返回可执行的最小描述。 */
export function plan(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('用例必须是 JSON 对象。')
  const name = text(input.name, '用例名', 60).trim()
  const steps = input.steps
  if (!Array.isArray(steps) || steps.length === 0) fail('用例至少需要一步。')
  if (steps.length > LIMIT) fail(`用例最多 ${LIMIT} 步。`)
  return { name, steps: steps.map(step) }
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
