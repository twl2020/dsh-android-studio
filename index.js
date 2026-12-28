import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { Studio } from './lib/studio.js'
import { androidTools } from './tools.js'

export const name = 'android-studio'
export const inject = ['connection', 'credentials', 'tools']

const LOCAL = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::[0-9]{1,5})?$/
// 用例库把整份 JSON 放在请求体里传（控制器另有 16 KB 上限），其余操作远小于
// 这个数；上限本身仍是硬约束，不读流以外的任何状态。
const MAX_BODY = 32 * 1024

function reply(body, status = 200) {
  return Response.json(body, {
    status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
  })
}

// Never return child-process output, payloads, paths or stack traces.
function failure(error) {
  const message = error?.message
  const safe = typeof message === 'string' && /^[\u4e00-\u9fff]|^ADB /.test(message) && message.length <= 120 && !/[\r\n]/.test(message)
  return reply({ error: safe ? message : '操作未完成。请核对设备状态，不要直接重试安装。' }, 409)
}

/** DSH authenticates the owner first; this narrows the surface to a local page. */
function local(headers) {
  const host = headers.get('host') ?? ''
  return LOCAL.test(host) && headers.get('sec-fetch-site') === 'same-origin'
}

export function apply(ctx) {
  const studio = new Studio({ store: ctx.credentials })
  ctx.effect(() => () => studio.dispose(), 'android-studio: release device session')
  // Model-facing tools (V0.4): the same session, grants and phone consent the
  // panel uses, exposed one call at a time instead of one screenshot at a time.
  for (const tool of androidTools(studio)) ctx.tools.register(tool)

  ctx.connection.fetch.register({
    path: '/api/android-studio', methods: ['POST'], requestBody: 'buffered',
    async fetch(request) {
      const headers = request.headers
      const host = headers.get('host') ?? ''
      if (!local(headers) ||
          ![`http://${host}`, `https://${host}`].includes(headers.get('origin')) ||
          headers.get('x-dsh-android') !== '1') {
        return reply({ error: '请在本机浏览器中打开 DSH。' }, 403)
      }
      if (request.method !== 'POST' || headers.get('content-type') !== 'application/json' || new URL(request.url).search) {
        return reply({ error: '请求格式不正确。' }, 400)
      }
      let body
      try {
        const bytes = await request.arrayBuffer()
        if (bytes.byteLength > MAX_BODY) return reply({ error: '请求过大。' }, 413)
        body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
      } catch { return reply({ error: '请求格式不正确。' }, 400) }
      try {
        const value = await studio.execute(body, request.signal)
        if (body.op === 'video') return new Response(value, { headers: {
          'Content-Type': 'video/h264', 'Cache-Control': 'no-store, no-transform',
          'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin',
        } })
        return reply({ value })
      } catch (error) { return failure(error) }
    },
  })

  // V0.2a preview: one PNG per request. An image element cannot send the custom
  // header, so this route trades it for a single-use, serial-bound ticket issued
  // by the `screen` op; same-origin is still enforced by the browser metadata.
  ctx.connection.fetch.register({
    path: '/api/android-studio/screen', methods: ['GET'], requestBody: 'buffered',
    async fetch(request) {
      if (!local(request.headers)) return reply({ error: '请在本机浏览器中打开 DSH。' }, 403)
      const url = new URL(request.url)
      const ticket = url.searchParams.get('ticket') ?? ''
      if ([...url.searchParams.keys()].length !== 1 || !/^[0-9a-f-]{36}$/.test(ticket)) {
        return reply({ error: '请求格式不正确。' }, 400)
      }
      let png
      try { png = studio.shot(ticket) } catch (error) { return failure(error) }
      return new Response(png, {
        status: 200,
        headers: {
          'Content-Type': 'image/png', 'Content-Length': String(png.length),
          'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
        },
      })
    },
  })

  // V0.3 recording download. A download link cannot send the custom header, so
  // the file name is authorised against the live session and its own record list.
  ctx.connection.fetch.register({
    path: '/api/android-studio/record', methods: ['GET'], requestBody: 'buffered',
    async fetch(request) {
      if (!local(request.headers)) return reply({ error: '请在本机浏览器中打开 DSH。' }, 403)
      const url = new URL(request.url)
      const name = url.searchParams.get('file') ?? ''
      const key = url.searchParams.get('key') ?? ''
      if ([...url.searchParams.keys()].length !== 2 || !/^[\w-]{1,64}\.mp4$/.test(name) ||
          !/^[\w-]{1,64}$/.test(key)) {
        return reply({ error: '请求格式不正确。' }, 400)
      }
      let file
      try { file = studio.download(key, name) } catch (error) { return failure(error) }
      const stream = createReadStream(file)
      const failed = new Promise(resolve => stream.once('error', resolve).once('open', () => resolve(null)))
      const problem = await failed
      if (problem) { stream.destroy(); return reply({ error: '录制文件已清理，请重新录制。' }, 404) }
      const { size } = await stat(file).catch(() => ({}))
      if (!size) { stream.destroy(); return reply({ error: '录制文件已清理，请重新录制。' }, 404) }
      return new Response(Readable.toWeb(stream), { headers: {
        'Content-Type': 'video/mp4', 'Content-Length': String(size),
        'Content-Disposition': `attachment; filename="${name}"`,
        'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
      } })
    },
  })

  // V0.3 file export download: the same rule as a recording, but the file name
  // is whatever this session exported from Download/DCIM/Documents.
  ctx.connection.fetch.register({
    path: '/api/android-studio/file', methods: ['GET'], requestBody: 'buffered',
    async fetch(request) {
      if (!local(request.headers)) return reply({ error: '请在本机浏览器中打开 DSH。' }, 403)
      const url = new URL(request.url)
      const name = url.searchParams.get('file') ?? ''
      const key = url.searchParams.get('key') ?? ''
      if ([...url.searchParams.keys()].length !== 2 || !/^[\w .\-()+]{1,120}$/.test(name) ||
          !/^[\w-]{1,64}$/.test(key)) {
        return reply({ error: '请求格式不正确。' }, 400)
      }
      let file
      try { file = studio.downloadFile(key, name) } catch (error) { return failure(error) }
      const stream = createReadStream(file)
      const failed = new Promise(resolve => stream.once('error', resolve).once('open', () => resolve(null)))
      const problem = await failed
      if (problem) { stream.destroy(); return reply({ error: '文件已清理，请重新导出。' }, 404) }
      const { size } = await stat(file).catch(() => ({}))
      if (!size) { stream.destroy(); return reply({ error: '文件已清理，请重新导出。' }, 404) }
      return new Response(Readable.toWeb(stream), { headers: {
        'Content-Type': TYPE(name), 'Content-Length': String(size),
        'Content-Disposition': `attachment; filename="${name}"`,
        'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
      } })
    },
  })
}

// Exported files are opened by the browser: claim an inert type unless the
// extension is one of the few an operator actually wants to preview inline.
const TYPES = new Map([
  ['png', 'image/png'], ['jpg', 'image/jpeg'], ['jpeg', 'image/jpeg'], ['webp', 'image/webp'],
  ['mp4', 'video/mp4'], ['txt', 'text/plain; charset=utf-8'], ['log', 'text/plain; charset=utf-8'],
  ['json', 'application/json'],
])

function TYPE(name) {
  const ext = name.slice(name.lastIndexOf('.') + 1).toLowerCase()
  return TYPES.get(ext) ?? 'application/octet-stream'
}
