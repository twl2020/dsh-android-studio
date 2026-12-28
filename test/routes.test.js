import { strict as assert } from 'node:assert'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'

// `ctx.connection.fetch.register` only accepts exact routes under /api: any
// other path makes the whole plugin fail to load (fiberPhase "failed") with a
// "connection: invalid exact Fetch route" diagnostic, which also kills the
// panel and every tool. Keep that promise checkable without booting DSH.
const source = await readFile(new URL('../index.js', import.meta.url), 'utf8')
const paths = [...source.matchAll(/path:\s*'([^']+)'/g)].map(match => match[1])

test('插件路由全部挂在 /api 下', () => {
  assert.ok(paths.length >= 4)
  for (const path of paths) {
    assert.ok(path.startsWith('/api/'), `${path} 不在 /api 下，会让插件整体加载失败`)
    assert.doesNotMatch(path, /[?#\s]/, `${path} 不能带查询串或空白`)
  }
  assert.equal(new Set(paths).size, paths.length, '路由不能重复')
})

test('下载路由与会话绑定，且仍是 GET', () => {
  const record = source.slice(source.indexOf("path: '/api/android-studio/record'"))
  const file = source.slice(source.indexOf("path: '/api/android-studio/file'"))
  for (const [name, block] of [['record', record], ['file', file]]) {
    assert.ok(block, `${name} 路由缺失`)
    assert.match(block.slice(0, 200), /methods: \['GET'\]/, `${name} 必须是 GET`)
    assert.match(block.slice(0, 2000), /studio\.download(File)?\(/, `${name} 必须校验会话`)
  }
})

test('插件声明了工具注入并注册模型工具', () => {
  assert.match(source, /export const inject = \[[^\]]*'tools'[^\]]*\]/)
  assert.match(source, /for \(const tool of androidTools\(studio\)\) ctx\.tools\.register\(tool\)/)
})
