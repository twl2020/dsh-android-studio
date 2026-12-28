// The three authorization scopes the phone can grant. The wording in each note
// is the risk contract shown before the request, so the cross-app exposure of
// preview and control is stated in plain terms on the PC side as well.
export const SCOPE_OPTIONS = [
  {
    id: 'selfcheck',
    label: ['仅链路自检', 'Link check only'],
    note: [
      '只读取助手回执和 Android 版本。不启动或检查目标应用，不投屏，不把数据交给 AI。',
      'Reads only the assistant receipt and Android version. No app launch, no inspection, no screen capture, nothing sent to the AI.',
    ],
  },
  {
    id: 'preview',
    label: ['仅全屏预览', 'Preview only'],
    note: [
      '默认每 4.5 秒尝试截取全屏，显示方向和前台应用标识。通知和聊天内容也可能可见。仅查看，不能点击或输入。',
      'Attempts a full-screen snapshot every 4.5 s by default, including orientation and foreground app ID. Notifications and chats may be visible. No taps or typing.',
    ],
  },
  {
    id: 'control',
    label: ['预览 + 人工输入', 'Preview + manual input'],
    note: [
      '允许全屏预览、读取方向和前台应用标识，以及点击、滑动、按键和文字输入。操作会影响当前前台应用，不限于填写的包名。请先关闭敏感页面。',
      'Allows full-screen snapshots, orientation and foreground app ID, plus taps, swipes, keys and typing in any foreground app. Close sensitive screens first.',
    ],
  },
]

export function scopeName(t, scope) {
  const found = SCOPE_OPTIONS.find((option) => option.id === scope)
  return found ? t(...found.label) : t('未指定范围', 'No scope reported')
}

export function scopeNote(t, scope) {
  const found = SCOPE_OPTIONS.find((option) => option.id === scope)
  return found ? t(...found.note) : null
}

export function phaseLabel(t, phase, scope) {
  const active = {
    selfcheck: ['已授权自检', 'Link check allowed'],
    preview: ['已授权预览', 'Preview allowed'],
    control: ['已授权人工控制', 'Manual control allowed'],
  }
  const labels = {
    hello: ['验证身份', 'Checking identity'], pairing: ['核对绑定码', 'Compare codes'], saving: ['正在保存绑定', 'Saving pairing'],
    bound: ['已绑定，尚未授权', 'Paired, not authorized'], requesting: ['等待手机确认', 'Waiting for approval'],
    active: active[scope] || ['已授权', 'Authorized'], paused: ['已暂停', 'Paused'], stopping: ['正在停止', 'Stopping'],
    forgetting: ['正在解除绑定', 'Removing pairing'],
  }
  return t(...(labels[phase] || ['尚未连接', 'Not connected']))
}

export function outcome(t, reason) {
  const messages = {
    stopped: ['会话已停止，本次授权已清除。', 'Session stopped. This grant was cleared.'],
    'peer-stopped': ['手机已停止本次会话，授权已清除。', 'The phone stopped this session. The grant was cleared.'],
    'panel-left': ['电脑端已离开，会话已结束，授权已清除。', 'This computer left the panel, so the session ended and the grant was cleared.'],
    'panel-left-timeout': ['电脑端离开超过 30 秒，会话已停止，授权已清除。', 'This computer stayed away for over 30 s; the session stopped and the grant was cleared.'],
    unloaded: ['插件已停止，会话随之结束。', 'The plugin stopped; the session ended with it.'],
    'stop-unconfirmed': ['本机已停止，未收到手机回执。请查看助手通知。', 'Stopped here. Check the phone; no receipt was received.'],
    denied: ['手机已拒绝，未获得本次许可。', 'The phone declined. No access was granted.'],
    forgotten: ['手机已解除绑定。请另行在系统无线调试中忘记电脑。', 'Phone pairing removed. Forget this computer separately in wireless debugging.'],
    lost: ['助手失联，授权已撤销：电脑端 5 分钟没有收到手机心跳。手机被系统冻结或休眠也会这样——点面板上的「省电设置」，把助手的省电策略改成「无限制」并允许自启动，再在手机上重新开启会话。', 'Assistant disconnected, access revoked: no heartbeat from the phone for 5 minutes. A frozen or sleeping phone looks the same. Tap Battery settings in the panel, set the assistant to unrestricted and allow autostart, then start a new session on the phone.'],
    expired: ['等待或授权已到期，请在手机上重新开启会话。', 'Request or grant expired. Start a new session on the phone.'],
    storage: ['保存绑定失败，请检查 DSH 凭据服务。', 'Could not save the pairing. Check DSH credentials.'],
    protocol: ['安全校验未通过，连接已关闭。请检查两端版本。', 'Protocol check failed. Check both versions and reconnect.'],
    'check-timeout': ['自检没有收到有效回执，会话已停止。', 'No valid receipt arrived. The session was stopped.'],
  }
  return t(...(messages[reason] || ['会话已结束。', 'Session ended.']))
}

// 录屏导出：一次阻塞式请求，固定 15 秒；服务端契约 op `record`，
// 成功返回 { file, size, seconds }，file 是 basename（形如 abcd1234-9f3c2a11.mp4）。
export const RECORD_SECONDS = 15

/** 下载地址按契约拼接：同源 GET，key 用当前会话 key。 */
export function recordUrl(key, file) {
  return `/api/android-studio/record?file=${encodeURIComponent(file)}&key=${encodeURIComponent(key)}`
}

export function recordBusyLabel(t) {
  return t(`录制中…（${RECORD_SECONDS} 秒）`, `Recording… (${RECORD_SECONDS}s)`)
}

export function recordHint(t) {
  return t('录制期间不能投屏，投屏中不能录制。', 'No live stream while recording, and no recording while streaming.')
}

export function liveRecordHint(t) {
  return t('如需录制，请先停止投屏。', 'To record, stop the live stream first.')
}

/** 结果行：「已保存 <file>（<NN> KB）」；size 为字节数。 */
export function recordSaved(t, { file, size }) {
  const kb = Math.max(1, Math.round((Number(size) || 0) / 1024))
  return t(`已保存 ${file}（${kb} KB）`, `Saved ${file} (${kb} KB)`)
}

export function problem(t, error) {
  if (error === 'local') return t('请登录本机 DSH，从 localhost 或 127.0.0.1 打开本页。', 'Sign in to DSH on this PC using localhost or 127.0.0.1.')
  if (error === 'cancel') return t('已取消等待。若安装已经提交，请在手机上核实结果后再检查。', 'Waiting cancelled. Verify any installation on the phone before retrying.')
  if (error === 'network' || !/^[\u4e00-\u9fff]|^ADB /.test(error)) return t('暂时无法联系插件。请检查 DSH 连接，必要时从手机通知停止。', 'Plugin unreachable. Check DSH or use the notification to stop on your phone.')
  const translations = [
    [/局域网/, 'Enter a private IPv4 address and port, for example 192.168.1.10:37123.'],
    [/配对码必须/, 'Use all six digits of the pairing code.'], [/配对失败/, 'Check the pairing port and get a new code from the phone.'],
    [/连接失败/, 'Use the connection port on the wireless debugging page, not the pairing port.'],
    [/安装确认/, 'Approval expired or invalidated. Check the phone again.'], [/安装未确认|未完成/, 'Outcome unknown. Check the phone before retrying.'],
    [/不允许覆盖/, 'Installation would replace an app. No change was made.'], [/包名/, 'Use a complete package name like dev.dsh.lanchat.'],
    [/身份不可用|凭据服务/, 'Check Windows user credentials, PowerShell and DSH credentials.'],
    [/开启助手|开启连接|助手身份/, 'Open this version of the phone assistant and start a session. Check any existing binding.'],
    [/主用户/, 'Switch to the primary Android user (user 0).'], [/安装包|测试包|安装并核验/, 'Verify and install the exact assistant APK supplied with this plugin.'],
    [/释放/, 'End the current session and wait for cleanup.'], [/授权|目标不一致|已失效/, 'The session or request is invalid. Check the phone and authorize again.'],
    [/取消/, 'Cancelled. Check the phone for any action already submitted.'], [/ADB/, 'ADB failed. Check Platform-Tools, the device connection and debugging trust.'],
    // 录屏导出的服务端错误（中文原文由 run() 抛出，这里补英文对照）。
    [/投屏进行中/, 'Live streaming is active. Stop it before recording.'],
    [/录制进行中/, 'Recording in progress. Wait for it to finish before streaming.'],
    [/录制时长无效/, 'Invalid recording duration.'],
    [/会话已结束/, 'The session has ended.'],
  ]
  return t(error, translations.find(([expression]) => expression.test(error))?.[1] || 'Device state changed. Refresh the list and select your phone again.')
}
