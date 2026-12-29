import { strict as assert } from 'node:assert'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { gameFile, listGames, parseGame, readGame, resolveStep } from '../lib/games.js'

// 一份最小可用配置：测试里的合法基线，坏输入都在它上面改。
const good = () => ({
  name: '封神幻想世界',
  package: 'com.nomoga.fsandroid',
  screen: { width: 2880, height: 1800 },
  regions: { bag: { x: 0.93, y: 0.775, width: 0.068, height: 0.075 } },
  macros: [{ name: 'open-bag', steps: [{ do: 'tapRegion', region: 'bag' }], params: [] }],
  riskWords: ['充值'],
})

test('V0.6 游戏配置：文件名只允许 games/ 下一层的 .json', () => {
  assert.equal(gameFile('fsandroid.json'), 'fsandroid.json')
  assert.throws(() => gameFile('../secret.json'), /文件名无效/)
  assert.throws(() => gameFile('sub/other.json'), /文件名无效/)
  assert.throws(() => gameFile('notes.txt'), /文件名无效/)
  assert.throws(() => gameFile(42), /文件名无效/)
})

test('V0.6 游戏配置：合法配置被规范化', () => {
  const game = parseGame(good())
  assert.equal(game.name, '封神幻想世界')
  assert.equal(game.package, 'com.nomoga.fsandroid')
  assert.deepEqual(game.screen, { width: 2880, height: 1800 })
  assert.deepEqual(game.regions.bag, { x: 0.93, y: 0.775, width: 0.068, height: 0.075 })
  assert.equal(game.macros[0].name, 'open-bag')
  assert.deepEqual(game.riskWords, ['充值'])
  // screen 与 notes、riskWords 都可以省略。
  const bare = parseGame({ name: 'x', package: 'a.b', macros: [{ name: 'm', steps: [{ do: 'wait', ms: 10 }] }] })
  assert.equal(bare.screen, null)
  assert.equal(bare.notes, '')
  assert.deepEqual(bare.riskWords, [])
})

test('V0.6 游戏配置：坏输入一律给可读原因', () => {
  assert.throws(() => parseGame(null), /JSON 对象/)
  assert.throws(() => parseGame({ package: 'a.b' }), /缺少 name/)
  assert.throws(() => parseGame({ name: 'x', package: 'not a pkg' }), /package/)
  assert.throws(() => parseGame({ name: 'x', package: 'a.b', screen: { width: 0, height: 2 } }), /正整数宽高/)
  assert.throws(() => parseGame({ name: 'x', package: 'a.b', screen: { width: 1.5, height: 2 } }), /正整数宽高/)
  // 区域名、区域形状、越界。
  assert.throws(() => parseGame({ name: 'x', package: 'a.b', regions: { Bag: { x: 0, y: 0, width: 0.1, height: 0.1 } } }), /区域名/)
  assert.throws(() => parseGame({ name: 'x', package: 'a.b', regions: { bag: { x: 0, y: 0, width: 0.1 } } }), /bag 的 height 必须是 0\.\.1/)
  assert.throws(() => parseGame({ name: 'x', package: 'a.b', regions: { bag: { x: 0.9, y: 0, width: 0.2, height: 0.1 } } }), /超出画面/)
  // 宏：缺步骤、重名、params 形状。
  assert.throws(() => parseGame({ name: 'x', package: 'a.b', macros: [{ name: 'm', steps: [] }] }), /没有步骤/)
  assert.throws(() => parseGame({ name: 'x', package: 'a.b', macros: [
    { name: 'm', steps: [{ do: 'wait' }], params: [] },
    { name: 'm', steps: [{ do: 'wait' }], params: [] },
  ] }), /宏名字重复/)
  assert.throws(() => parseGame({ name: 'x', package: 'a.b', macros: [{ name: 'm', steps: [{ do: 'wait' }], params: [1] }] }), /params/)
  // 风险词：数量与形状。
  assert.throws(() => parseGame({ name: 'x', package: 'a.b', riskWords: Array.from({ length: 41 }, (_, i) => `w${i}`) }), /riskWords/)
  assert.throws(() => parseGame({ name: 'x', package: 'a.b', riskWords: [''] }), /riskWords/)
})

test('V0.6 游戏宏：tapRegion 按真实屏幕换算成区域中心坐标', () => {
  const regions = { bag: { x: 0.9, y: 0.8, width: 0.1, height: 0.1 } }
  // 中心 = (0.95, 0.85)；2880×1800 上就是 (2736, 1530)。
  assert.deepEqual(resolveStep({ do: 'tapRegion', region: 'bag' }, regions, { width: 2880, height: 1800 }),
    { do: 'tap', x: 2736, y: 1530 })
  // 其他设备尺寸下同一区域换算出不同坐标——区域与分辨率无关。
  assert.deepEqual(resolveStep({ do: 'tapRegion', region: 'bag' }, regions, { width: 1080, height: 2400 }),
    { do: 'tap', x: 1026, y: 2040 })
  // 非 tapRegion 步骤原样通过。
  const tap = { do: 'tap', x: 1, y: 2 }
  assert.equal(resolveStep(tap, regions, { width: 100, height: 100 }), tap)
  // 未定义区域、没有屏幕尺寸都是可读错误。
  assert.throws(() => resolveStep({ do: 'tapRegion', region: 'ghost' }, regions, { width: 100, height: 100 }), /未定义的区域「ghost」/)
  assert.throws(() => resolveStep({ do: 'tapRegion', region: 'bag' }, regions, null), /没有屏幕尺寸/)
})

test('V0.6 游戏配置：readGame 与 listGames 处理磁盘上的真实文件', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-games-'))
  await writeFile(join(dir, 'alpha.json'), JSON.stringify(good()), 'utf8')
  await writeFile(join(dir, 'broken.json'), '{ 不是 JSON', 'utf8')
  await writeFile(join(dir, 'notes.txt'), 'ignored', 'utf8')

  const game = await readGame(dir, 'alpha.json')
  assert.equal(game.file, 'alpha.json')
  assert.equal(game.name, '封神幻想世界')
  // 文件名带路径分隔符或坏 JSON 都给可读错误。
  await assert.rejects(() => readGame(dir, 'missing.json'), /没有找到这个游戏配置/)
  await assert.rejects(() => readGame(dir, 'broken.json'), /不是合法的 JSON/)

  const rows = await listGames(dir)
  assert.deepEqual(rows.map(row => row.file), ['alpha.json', 'broken.json'])
  assert.equal(rows[0].macros.length, 1)
  assert.equal(rows[0].regions, 1)
  assert.match(rows[1].error, /不是合法的 JSON/)
})