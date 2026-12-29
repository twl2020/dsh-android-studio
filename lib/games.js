// games/ 目录：每个游戏一份 JSON（GAME.md §3.4）。纯逻辑：校验、区域解析、
// 宏查找；碰设备（读屏幕尺寸、执行步骤）归 studio。
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

const FILE = /^[\w-]{1,60}\.json$/
const REGION = /^[a-z][a-z0-9_-]{0,39}$/
const PKG = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)+$/

function fail(message) { throw new Error(message) }

/** 用例文件名同款约束：只允许 games/ 下一层的 .json。 */
export function gameFile(name) {
  if (typeof name !== 'string' || !FILE.test(name) || name.includes('..')) fail('游戏文件名无效。')
  return name
}

/** 校验一份游戏配置，返回规范形态；任何形状问题直接报错，不猜。 */
export function parseGame(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('游戏配置必须是 JSON 对象。')
  const name = typeof raw.name === 'string' && raw.name.trim() && raw.name.length <= 60
    ? raw.name.trim() : fail('游戏配置缺少 name。')
  const pkg = typeof raw.package === 'string' && PKG.test(raw.package)
    ? raw.package : fail('游戏配置缺少合法的 package。')
  let screen = null
  if (raw.screen != null) {
    const { width, height } = raw.screen ?? {}
    if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
      fail('screen 必须是正整数宽高，如 { "width": 2880, "height": 1800 }。')
    }
    screen = { width, height }
  }
  const regions = {}
  for (const [key, value] of Object.entries(raw.regions ?? {})) {
    if (!REGION.test(key)) fail(`区域名「${key}」不合法：小写字母开头，只含小写字母、数字、_ 和 -，最多 40 字符。`)
    if (!value || typeof value !== 'object') fail(`区域 ${key} 必须是 {x, y, width, height}。`)
    for (const field of ['x', 'y', 'width', 'height']) {
      if (typeof value[field] !== 'number' || !Number.isFinite(value[field]) || value[field] < 0) {
        fail(`区域 ${key} 的 ${field} 必须是 0..1 的小数。`)
      }
    }
    if (value.width <= 0 || value.height <= 0) fail(`区域 ${key} 的 width、height 必须大于 0。`)
    if (value.x + value.width > 1.0000001 || value.y + value.height > 1.0000001) fail(`区域 ${key} 超出画面。`)
    regions[key] = { x: value.x, y: value.y, width: value.width, height: value.height }
  }
  const macros = (raw.macros ?? []).map((macro, index) => {
    const macroName = macro && typeof macro.name === 'string' && macro.name.trim()
      ? macro.name.trim() : fail(`第 ${index + 1} 个宏没有名字。`)
    if (!Array.isArray(macro.steps) || macro.steps.length === 0) fail(`宏 ${macroName} 没有步骤。`)
    // params 可以省略：没有参数的宏是常态，省略与空数组等价。
    const macroParams = macro.params ?? []
    if (!Array.isArray(macroParams) || macroParams.some(param => typeof param !== 'string')) {
      fail(`宏 ${macroName} 的 params 必须是参数名字符串数组。`)
    }
    return { name: macroName, steps: macro.steps, params: macroParams }
  })
  if (new Set(macros.map(row => row.name)).size !== macros.length) fail('宏名字重复。')
  const riskWords = raw.riskWords ?? []
  if (!Array.isArray(riskWords) || riskWords.length > 40 ||
      riskWords.some(word => typeof word !== 'string' || !word.trim() || word.length > 24)) {
    fail('riskWords 必须是不超过 40 个、每个 1–24 字的字符串。')
  }
  return {
    name, package: pkg, screen, regions, macros,
    riskWords: riskWords.map(word => word.trim()),
    notes: typeof raw.notes === 'string' ? raw.notes.slice(0, 400) : '',
  }
}

/**
 * tapRegion 解析成具体坐标（区域中心），其余步骤原样返回。
 * size 是运行时的真实屏幕尺寸：配置里的归一化区域与设备分辨率无关。
 */
export function resolveStep(step, regions, size) {
  if (!step || step.do !== 'tapRegion') return step
  const region = regions?.[step.region]
  if (!region) fail(`宏引用了未定义的区域「${step.region}」。`)
  if (!size || !(size.width > 0) || !(size.height > 0)) fail('没有屏幕尺寸，无法解析区域坐标。')
  return { do: 'tap', x: Math.round((region.x + region.width / 2) * size.width),
    y: Math.round((region.y + region.height / 2) * size.height) }
}

/** 读一份游戏配置：文件名约束 + JSON + 校验，一步到位。 */
export async function readGame(dir, name) {
  const file = gameFile(name)
  const raw = await readFile(join(dir, file), 'utf8').catch(() => {
    throw new Error('没有找到这个游戏配置。')
  })
  if (Buffer.byteLength(raw) > 64 * 1024) throw new Error('游戏配置超过 64 KB。')
  let parsed
  try { parsed = JSON.parse(raw) } catch { throw new Error('游戏配置不是合法的 JSON。') }
  return { file, ...parseGame(parsed) }
}

/** 列目录里所有游戏配置；坏的不抛错，带 error 一起返回，面板能指出哪个坏了。 */
export async function listGames(dir) {
  const names = await readdir(dir).catch(() => [])
  const rows = []
  for (const name of names.filter(entry => FILE.test(entry)).sort()) {
    try {
      const game = await readGame(dir, name)
      rows.push({ file: name, name: game.name, package: game.package,
        macros: game.macros.map(row => row.name), regions: Object.keys(game.regions).length,
        riskWords: game.riskWords.length })
    } catch (error) {
      rows.push({ file: name, error: error instanceof Error ? error.message : String(error) })
    }
  }
  return rows
}
