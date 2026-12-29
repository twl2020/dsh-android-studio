// Model-facing tools (V0.4). Every tool rides the same session the panel holds:
// the phone still shows a consent sheet, the scope still gates what a call may
// do, and nothing here can act without a live, human-approved session.
import { basename } from 'node:path'
import { escapeText } from './lib/screen.js'

const text = value => [{ type: 'text', text: value }]
const json = value => text(JSON.stringify(value, null, 2))

// DSH hands `parameters` straight to the model as JSON Schema, so the shape has
// to be the schema itself — not a map keyed by argument name.
const schema = (properties = {}, required = []) => ({ type: 'object', properties, required })
const EMPTY = schema()

// 用例的四类结论，面板与工具共用一份说法。
const LABEL = { passed: '用例通过', failed: '用例失败', blocked: '用例阻塞', cancelled: '用例已取消' }

const SCOPE = {
  action: { type: 'string', description: '操作类型：tap | swipe | long | wheel | text | key | node。' },
  x: { type: 'number', description: '横坐标（设备像素），tap/swipe/long/wheel 的起点。' },
  y: { type: 'number', description: '纵坐标（设备像素），tap/swipe/long/wheel 的起点。' },
  toX: { type: 'number', description: 'swipe 的终点横坐标。' },
  toY: { type: 'number', description: 'swipe 的终点纵坐标。' },
  text: { type: 'string', description: 'action=text 时要输入的文字；action=node 时按文字、描述或 id 匹配节点。' },
  key: { type: 'string', description: 'action=key：HOME | BACK | RECENTS | ENTER。' },
  direction: { type: 'string', description: 'action=wheel：up（向前/向上一屏）或 down（向后/向下一屏）。' },
  offsetX: { type: 'number', description: 'action=node 时相对节点中心的横向偏移。' },
  offsetY: { type: 'number', description: 'action=node 时相对节点中心的纵向偏移。' },
}

export function androidTools(studio) {
  return [
    {
      name: 'android_status',
      description: '查看安卓真机助手当前状态：是否已连接、会话阶段、授权范围、当前旋转与前台应用，以及插件目录里的安装包。',
      parameters: EMPTY,
      output: {
        schema: { type: 'object', properties: {} },
        render: (args, value) => json(value),
      },
      async execute() {
        const snapshot = studio.snapshot()
        const active = studio.active
        let display = null
        let focus = ''
        let health = null
        if (active?.session.live()) {
          const task = AbortSignal.timeout(8000)
          display = await studio.adb.display(active.device, task).catch(() => null)
          focus = await studio.adb.focus(active.device, task).catch(() => '')
          health = await studio.adb.health(active.device, task).catch(() => null)
        }
        return {
          connected: Boolean(active?.session.live()),
          phase: active?.session.phase ?? 'idle',
          scope: active?.session.scope ?? null,
          device: active ? { model: active.device.model, serial: active.device.serial } : null,
          screen: display,
          focus,
          health,
          apks: snapshot.apks ?? [],
          hint: active ? undefined : '请让用户在左侧栏打开「安卓真机助手」并完成手机授权。',
        }
      },
    },
    {
      name: 'android_screen',
      description: '截取手机当前画面，返回 PNG 文件路径（可用 read 工具查看）、分辨率、旋转与前台应用。需要「画面预览」或更高的授权范围。',
      parameters: EMPTY,
      output: {
        schema: { type: 'object', properties: {} },
        render: (args, value) => text(`截图：${value.path}（${value.width}×${value.height}，旋转 ${value.rotation}°）\n前台：${value.focus || '未知'}`),
      },
      execute: () => studio.toolScreen(),
    },
    {
      name: 'android_observe',
      description: '观察手机当前画面：截一帧，按 region 裁剪并缩到合适大小，写成本地 PNG 后返回路径与画面信息。region 是 0..1 归一化矩形（x/y 左上角，width/height 宽高），用于只看界面局部；maxSide 限制长边，默认 960。适合游戏这类无障碍树为空的画面。需要「画面预览」或更高的授权范围。',
      parameters: schema({
        region: {
          type: 'object',
          additionalProperties: { type: 'number' },
          description: '可选的归一化区域 {x, y, width, height}，全部为 0..1 的小数；四个字段必须同时给出。',
        },
        maxSide: { type: 'number', description: '输出图片长边上限，默认 960，范围 160–4096。' },
      }),
      output: {
        schema: { type: 'object', properties: {} },
        render: (args, value) => text(`观察图：${value.path}（${value.width}×${value.height}${value.source ? `，源图 ${value.source.width}×${value.source.height}` : ''}，旋转 ${value.rotation}°）\n前台：${value.focus || '未知'}`),
      },
      async execute({ region, maxSide } = {}) {
        if (region !== undefined) {
          if (typeof region !== 'object' || !region) throw new Error('region 需要 {x, y, width, height} 归一化矩形。')
          for (const key of ['x', 'y', 'width', 'height']) {
            if (!(key in region)) throw new Error(`region 缺少 ${key}。`)
            const value = Number(region[key])
            if (!Number.isFinite(value) || value < 0 || value > 1) throw new Error(`region.${key} 需要在 0..1 之间。`)
          }
          if (region.width <= 0 || region.height <= 0) throw new Error('region 的 width、height 必须大于 0。')
          if (region.x + region.width > 1.0000001 || region.y + region.height > 1.0000001) throw new Error('region 超出画面范围。')
        }
        const limit = maxSide === undefined ? 960 : Number(maxSide)
        if (!Number.isInteger(limit) || limit < 160 || limit > 4096) throw new Error('maxSide 需要在 160–4096 之间。')
        return studio.toolObserve(region ?? undefined, limit)
      },
    },
    {
      name: 'android_ui',
      description: '导出手机当前界面的无障碍节点（文字、描述、资源 id、位置、可点击性），用于按名称定位控件而不靠猜坐标。可传 filter 只保留匹配文字。需要「画面预览」或更高的授权范围。',
      parameters: schema({
        filter: { type: 'string', description: '可选的文字过滤，按包含匹配。' },
      }),
      output: {
        schema: { type: 'object', properties: {} },
        render: (args, value) => text(value.nodes.length ? value.nodes.map(node => `${node.clickable ? '[x]' : '[ ]'} ${node.text || node.desc || node.id} @(${node.center.x},${node.center.y}) ${node.cls}`).join('\n') : '当前界面没有可读节点。'),
      },
      async execute({ filter } = {}) {
        const active = studio.tool('preview')
        const nodes = await studio.adb.uiTree(active.device, AbortSignal.timeout(20000))
        const needle = filter?.trim().toLowerCase()
        const kept = needle ? nodes.filter(node => `${node.text} ${node.desc} ${node.id}`.toLowerCase().includes(needle)) : nodes
        return { nodes: kept.slice(0, 200) }
      },
    },
    {
      name: 'android_input',
      description: '在手机上执行一次操作：tap/swipe/long/wheel 用设备像素坐标；text 输入文字；key 发送 HOME/BACK/RECENTS/ENTER；node 按文字找到控件后点击。需要「操作控制」授权。',
      parameters: schema(SCOPE, ['action']),
      output: {
        schema: { type: 'object', properties: {} },
        render: (args, value) => text(value.note),
      },
      async execute(args = {}) {
        const action = String(args.action ?? '').toLowerCase()
        const active = studio.tool('control')
        const at = (x, y, fallback = '按坐标操作') => {
          if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error(`${fallback}需要 x、y 坐标（设备像素）。`)
          return [Math.round(x), Math.round(y)]
        }
        if (action === 'tap') {
          await studio.toolPress('tap', at(args.x, args.y).map(String))
          return { note: `已点击 (${Math.round(args.x)}, ${Math.round(args.y)})。` }
        }
        if (action === 'long') {
          await studio.toolPress('hold', at(args.x, args.y).map(String))
          return { note: `已长按 (${Math.round(args.x)}, ${Math.round(args.y)})。` }
        }
        if (action === 'swipe') {
          const [x, y] = at(args.x, args.y)
          const [toX, toY] = at(args.toX, args.toY, '滑动')
          const distance = Math.hypot(toX - x, toY - y)
          await studio.toolPress('swipe', [x, y, toX, toY, String(Math.min(1200, 150 + Math.round(distance * 0.6)))].map(String))
          return { note: `已从 (${x}, ${y}) 滑到 (${toX}, ${toY})。` }
        }
        if (action === 'wheel') {
          const height = (await studio.adb.display(active.device, AbortSignal.timeout(8000)))?.height
          if (!height) throw new Error('读取屏幕尺寸失败，无法计算滚动距离。')
          const step = Math.max(60, Math.round(height / 4))
          const [x, y] = at(args.x, args.y)
          const down = args.direction !== 'up'
          await studio.toolPress('swipe', [x, y, x, down ? Math.max(0, y - step) : Math.min(height - 1, y + step), '160'].map(String))
          return { note: `已向${down ? '上' : '下'}滚动一屏（${step}px）。` }
        }
        if (action === 'text') {
          const value = typeof args.text === 'string' ? args.text : ''
          if (!value) throw new Error('text 操作需要 text 参数。')
          await studio.toolPress('text', [escapeText(value)])
          return { note: `已输入 ${value.length} 个字符。` }
        }
        if (action === 'key') {
          const key = String(args.key ?? '').toUpperCase()
          if (!['HOME', 'BACK', 'RECENTS', 'ENTER'].includes(key)) throw new Error('key 只支持 HOME、BACK、RECENTS、ENTER。')
          await studio.toolPress('key', [key])
          return { note: `已发送 ${key}。` }
        }
        if (action === 'node') {
          const needle = String(args.text ?? '').trim()
          if (!needle) throw new Error('node 操作需要 text 参数（节点文字、描述或 id 的一部分）。')
          const nodes = await studio.adb.uiTree(active.device, AbortSignal.timeout(20000))
          const found = nodes.find(node => [node.text, node.desc, node.id].some(field => field && field.includes(needle)))
          if (!found) throw new Error(`没有找到包含「${needle}」的控件，请先用 android_ui 查看当前界面。`)
          const x = found.center.x + (Number(args.offsetX) || 0)
          const y = found.center.y + (Number(args.offsetY) || 0)
          await studio.toolPress('tap', [String(x), String(y)])
          return { note: `已点击「${found.text || found.desc || found.id}」(${x}, ${y})。` }
        }
        throw new Error('action 只支持 tap、swipe、long、wheel、text、key、node。')
      },
    },
    {
      name: 'android_app',
      description: '管理手机上的应用：list 列出第三方应用；launch 启动；stop 强制停止；uninstall 卸载；install 安装插件目录 apk/ 里的安装包。安装与卸载需要「操作控制」授权。',
      parameters: schema({
        action: { type: 'string', description: 'list | launch | stop | uninstall | install。' },
        pkg: { type: 'string', description: '应用包名（launch/stop/uninstall 需要）。' },
        name: { type: 'string', description: 'install 时 apk/ 目录下的文件名，如 DSH-Android-Assistant-0.3.0-test.apk。' },
      }, ['action']),
      output: {
        schema: { type: 'object', properties: {} },
        render: (args, value) => json(value),
      },
      async execute({ action, pkg, name } = {}) {
        const verb = String(action ?? '').toLowerCase()
        const active = verb === 'list' ? studio.tool('preview') : studio.tool('control')
        const task = () => AbortSignal.timeout(60000)
        if (verb === 'list') return { apps: await studio.adb.packages(active.device, task()) }
        if (verb === 'launch') {
          await studio.adb.launch(active.device, pkg, task())
          return { launched: pkg }
        }
        if (verb === 'stop') {
          await studio.adb.forceStop(active.device, pkg, task())
          return { stopped: pkg }
        }
        if (verb === 'uninstall') {
          await studio.adb.uninstall(active.device, pkg, task())
          return { uninstalled: pkg }
        }
        if (verb === 'install') {
          if (!name || basename(name) !== name) throw new Error('name 只能是 apk/ 目录下的文件名。')
          const path = await studio.apkPath(name)
          await studio.adb.installApk(active.device, path, task())
          await studio.listApks()
          return { installed: name, apks: studio.snapshot().apks }
        }
        throw new Error('action 只支持 list、launch、stop、uninstall、install。')
      },
    },
    {
      name: 'android_file',
      description: '从手机共享目录（Download、DCIM、Documents）取回一个文件，返回本地路径。需要「操作控制」授权。',
      parameters: schema({
        path: { type: 'string', description: '手机上的绝对路径，如 /sdcard/Download/report.txt。' },
      }, ['path']),
      output: {
        schema: { type: 'object', properties: {} },
        render: (args, value) => text(`已取回：${value.path}（${value.size} 字节）`),
      },
      async execute({ path } = {}) {
        const active = studio.tool('control')
        if (typeof path !== 'string' || !path) throw new Error('path 需要手机上的绝对路径。')
        const local = await studio.pullToTool(active, path)
        return local
      },
    },
    {
      name: 'android_log',
      description: '导出最近一段 logcat（threadtime 格式），写入本地文件并统计崩溃、ANR、权限拒绝与网络异常的行数。需要「操作控制」授权。',
      parameters: schema({
        lines: { type: 'number', description: '读取最近多少行，100–5000，默认 500。' },
        filter: { type: 'string', description: '可选的 tag/进程过滤（adb logcat -s 样式）。' },
        level: { type: 'string', description: '可选的最低级别：V | D | I | W | E | F。' },
      }),
      output: {
        schema: { type: 'object', properties: {} },
        render: (args, value) => json(value),
      },
      async execute({ lines = 500, filter = '', level = '' } = {}) {
        const count = Number(lines)
        if (!Number.isInteger(count) || count < 100 || count > 5000) throw new Error('lines 需要在 100–5000 之间。')
        const floor = String(level).toUpperCase()
        if (floor && !'VDIWEF'.includes(floor)) throw new Error('level 只支持 V、D、I、W、E、F。')
        const body = await studio.toolLog(count, filter, floor)
        const text = body.text
        const hits = kind => text.split('\n').filter(line => kind.test(line)).length
        return {
          path: body.path,
          lines: text.split('\n').length,
          crash: hits(/\b(FATAL EXCEPTION|AndroidRuntime)\b/),
          anr: hits(/\bANR in\b/),
          denied: hits(/\b(Permission Denial|SecurityException|EACCES)\b/),
          network: hits(/\b(NetworkOnMainThread|ECONNREFUSED|ETIMEDOUT|SocketTimeout)\b/),
          head: text.split('\n').slice(0, 12).join('\n'),
        }
      },
    },
    {
      name: 'android_perf',
      description: '读取一个应用的性能指标：mode=snapshot（默认）读内存、CPU 占比、渲染帧、帧耗时分布，并附整机电量/温度与累计流量（面板按两次采样的差值算速率）；mode=startup 实测一次冷启动耗时（会把应用拉到前台）；mode=trend 连采 4 次内存看趋势。需要「操作控制」授权。',
      parameters: schema({
        pkg: { type: 'string', description: '应用包名。' },
        mode: { type: 'string', description: 'snapshot（默认）| startup | trend。' },
      }, ['pkg']),
      output: {
        schema: { type: 'object', properties: {} },
        render: (args, value) => json(value),
      },
      async execute({ pkg, mode = 'snapshot' } = {}) {
        const active = studio.tool('control')
        if (mode === 'startup') {
          return { startup: await studio.adb.startup(active.device, AbortSignal.timeout(60000), pkg) }
        }
        if (mode === 'trend') {
          const kb = []
          for (let index = 0; index < 4; index++) {
            if (index > 0) await new Promise(resolve => setTimeout(resolve, 1200))
            kb.push(await studio.adb.memory(active.device, AbortSignal.timeout(30000), pkg))
          }
          return { trend: { pkg, kb } }
        }
        return { perf: await studio.adb.perf(active.device, AbortSignal.timeout(30000), pkg) }
      },
    },
    {
      name: 'android_case',
      description: '跑一份写在插件 cases/ 目录里的回归用例（JSON：name + params + steps，支持 launch/stop/wait/tap/long/swipe/text/key/node/screenshot/expect），逐步执行并把 report.json 与截图证据写进会话文件目录；任何一步失败即停止并如实记录，结论是 passed / failed / blocked / cancelled 之一。断言步骤写成 {"do":"expect","kind":"text|node|absent","text":"保存成功","timeout":3000}：等到含该文字的控件出现（text/node）或消失（absent）才算这一步通过，超时则用例失败并给出最后看到的界面片段。用例可以声明 params（名字→默认值），步骤里用 {{名字}} 引用文字，运行时传 params 覆盖；报告里记下这次实际用的值。不传 file 则列出可用用例。需要「操作控制」授权。',
      parameters: schema({
        file: { type: 'string', description: 'cases/ 目录下的文件名，如 smoke.json。' },
        params: {
          type: 'object',
          additionalProperties: { anyOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }] },
          description: '要覆盖的场景参数，键必须是用例里声明过的名字。',
        },
      }, ['file']),
      output: {
        schema: { type: 'object', properties: {} },
        render: (args, value) => text(value.report
          ? `${LABEL[value.report.conclusion] ?? '用例结束'}：${value.report.passed}/${value.report.total} 步`
            + (value.report.assertions?.length ? `，断言 ${value.report.assertions.filter(row => row.ok).length}/${value.report.assertions.length}` : '')
            + (value.report.params ? `，参数 ${Object.entries(value.report.params).map(([k, v]) => `${k}=${v}`).join(' ')}` : '')
            + `\n${value.report.failure ?? ''}\n报告：${value.path}`
          : `可用用例：${(value.cases ?? []).join('、') || '（没有用例文件）'}`),
      },
      async execute({ file, params } = {}) {
        if (file === undefined) return { cases: await studio.caseList() }
        const result = await studio.caseRun(file, params)
        return { report: result.report, path: result.path }
      },
    },
    {
      name: 'android_game',
      description: '游戏配置与固定套路（games/ 目录，一个游戏一份 JSON）：list 列出全部游戏配置；config 看一个游戏的区域、宏与风险词；macro 跑某个游戏的一条固定宏（与 android_case 同一套执行管线，报告写进会话文件目录）；mode 开/关游戏模式——开着时每一次注入都会审计并计入预算（300 次 / 30 分钟，关掉再开重置）。macro 与 mode 需要「操作控制」授权。',
      parameters: schema({
        action: { type: 'string', description: 'list | config | macro | mode。' },
        name: { type: 'string', description: '游戏配置文件名，带不带 .json 均可，如 fsandroid；config/macro 需要。' },
        macro: { type: 'string', description: '宏名字，如 open-bag；macro 需要。' },
        params: {
          type: 'object',
          additionalProperties: { anyOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }] },
          description: '本次运行要覆盖的宏参数，键必须是被宏声明过的名字。',
        },
        on: { type: 'boolean', description: 'mode 时需要：是否打开游戏模式。' },
      }, ['action']),
      output: {
        schema: { type: 'object', properties: {} },
        render: (args, value) => text(value.text ?? json(value)),
      },
      async execute({ action, name, macro, params, on } = {}) {
        const verb = String(action ?? '').toLowerCase()
        if (verb === 'list') {
          const games = await studio.gameList()
          return { text: games.length
            ? games.map(row => row.error
              ? `${row.file}：${row.error}`
              : `${row.file} — ${row.name}（${row.package}）宏：${row.macros.join('、') || '无'}；区域 ${row.regions} 个；风险词 ${row.riskWords} 个`).join('\n')
            : 'games/ 目录里还没有游戏配置。' }
        }
        if (verb === 'config') {
          const game = await studio.gameConfig(name)
          return { text: `游戏：${game.name}（${game.package}）\n屏幕基准：${game.screen ? `${game.screen.width}×${game.screen.height}` : '未声明'}\n区域：${Object.entries(game.regions).map(([key, r]) => `${key}(${r.x}, ${r.y}, ${r.width}, ${r.height})`).join('、') || '无'}\n宏：${game.macros.map(row => row.name).join('、') || '无'}\n风险词：${game.riskWords.join('、') || '无'}\n备注：${game.notes || '无'}` }
        }
        if (verb === 'macro') {
          if (!macro) throw new Error('macro 需要宏名字。')
          const result = await studio.gameRun(name, macro, params)
          return { report: result.report, path: result.path,
            text: `${LABEL[result.report.conclusion] ?? '宏结束'}：${result.report.passed}/${result.report.total} 步\n${result.report.failure ?? ''}\n报告：${result.path}` }
        }
        if (verb === 'mode') {
          const state = studio.gameMode(on === true)
          return { text: `游戏模式已${state.on ? '开' : '关'}（预算 300 次 / 30 分钟，关掉再开会重置）。` }
        }
        throw new Error('action 只支持 list、config、macro、mode。')
      },
    },
    {
      name: 'android_evidence',
      description: '把本次会话的证据打成一个 ZIP：会话目录里已有的截图、导出的日志、用例报告与视觉差异图，加一份现场日志（500 行）、state.json（性能采样、用例历史、上次报告）与 summary.md。返回文件名、文件数与大小；用户在面板「排查与证据 → 打包诊断证据」处下载，会话结束后目录会被清理。需要「操作控制」授权。',
      parameters: EMPTY,
      output: {
        schema: { type: 'object', properties: {} },
        render: (args, value) => text(value.bundle
          ? `${value.bundle.name}（${value.bundle.files} 个文件，${(value.bundle.size / 1024).toFixed(0)} KB）\n下载：面板「排查与证据」区块，或 /api/android-studio/file?file=${encodeURIComponent(value.bundle.name)}`
          : '刚才那一次打包没有产出文件。'),
      },
      async execute() {
        const active = studio.tool('control')
        return studio.bundle(active, AbortSignal.timeout(60000))
      },
    },
    {
      name: 'android_report',
      description: '取回本次会话最近一次回归用例的完整报告（结论、逐步结果与截图证据文件名），不重复执行用例。需要「操作控制」授权。',
      parameters: EMPTY,
      output: {
        schema: { type: 'object', properties: {} },
        render: (args, value) => text(`${LABEL[value.report?.conclusion] ?? '用例报告'}：${value.report?.passed ?? 0}/${value.report?.total ?? 0} 步\n${value.report?.failure ?? ''}\n证据：${(value.report?.evidence ?? []).map(item => item.file).join('、') || '无'}\n报告：${value.file?.name ?? '—'}`),
      },
      async execute() {
        const active = studio.tool('control')
        if (!active.lastReport) throw new Error('本次会话还没有跑过用例。')
        return active.lastReport
      },
    },
  ]
}
