// ui/main.jsx — rebuilt on 2026-12-27 from the generated client.js after the
// original source was accidentally truncated. Rendered markup is identical to the
// previous revision; components are being migrated back to JSX incrementally.
import React, { Fragment, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { Icon } from './icons.jsx'
import { Preview } from './preview.jsx'
import { SCOPE_OPTIONS, outcome, phaseLabel, problem, scopeName, scopeNote } from './messages.js'
import { Live } from './live.jsx'
import { useStudio } from './use-studio.js'
import css from './studio.css'

const h = React.createElement

/**
 * A render error anywhere in this component tree unmounts the whole panel and
 * leaves a white page, which is indistinguishable from a broken install. Keep
 * the blast radius at one block and show what actually failed.
 */
class Guard extends React.Component {
  constructor(props) {
    super(props)
    this.state = { error: null }
  }

  static getDerivedStateFromError(error) {
    return { error }
  }

  render() {
    const { error } = this.state
    if (!error) return this.props.children
    const { t, where } = this.props
    return h("div", { className: "dsa-banner dsa-error", role: "alert" },
      h("strong", null, t("组件出错 · ", "Component failed · ") + (where || "")),
      h("p", null, String((error && error.message) || error)))
  }
}

var id = "android-studio";
var assistant = "dev.dsh.androidassistant";
var clock = (seconds, t) => seconds == null
  ? t("不限时", "No limit")
  : `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
var linkName = (t, device) => device.kind === "wifi" ? t("无线", "Wi-Fi") : "USB";
var deviceName = (t, device) => device.model?.replaceAll("_", " ") || t("Android 设备", "Android device");
function Environment({ t, data, retry, busy }) {
  const checks = [
    [data.windows, "Windows", t("预览版依赖 Windows 用户密钥保护。", "Use a Windows PC with user key protection.")],
    [data.version, data.version ? `ADB ${data.version}` : "ADB", t("安装官方 Platform-Tools，设置 ANDROID_HOME 指向 SDK 目录后重新启动 DSH。", "Install Platform-Tools, point ANDROID_HOME at the SDK and restart DSH.")],
    [data.apk, data.apk ? `APK ${data.apk.version}` : "APK", t("配套 APK 缺失或校验不符，请重新安装可信插件。", "The APK is missing or changed. Reinstall the trusted bundle.")],
    [!data.registryError, t("绑定记录", "Pairings"), t("检查 DSH 凭据服务后重试。", "Check the DSH credentials service.")]
  ];
  const failed = checks.filter(([ok]) => !ok);
  return h("details", { className: "dsa-env", open: failed.length > 0 || void 0 }, h("summary", null, t("环境检查", "Environment"), h("span", { className: "dsa-pills" }, checks.map(([ok, title]) => h("span", { key: title, className: ok ? "" : "dsa-error" }, h("i", { className: ok ? "dsa-green" : "dsa-red" }), title)))), failed.map(([, title, msg]) => h("p", { key: title, className: "dsa-error" }, title, " · ", msg)), failed.length > 0 && h("button", { disabled: busy, onClick: retry }, t("重新检查", "Check again")), h("p", null, t("本机 SDK 提供 ADB，插件自带签名测试包。支持 Android 11 及以上、主用户 0。", "ADB comes from the local SDK. This bundle includes a signed test APK. Use Android 11+ with primary user 0.")), h("p", null, t("浏览器解码接口", "Browser decoder API"), " · ", typeof window.VideoDecoder === "function" ? t("可检测到", "Detected") : t("未检测到", "Not detected"), "　", t("本版预览是低频整屏截图，需在申请授权时选择范围才可用；链路自检不需要任何画面。", "This version previews as low-rate full-screen snapshots, available only under the preview or control scope; the link check needs no screen at all.")));
}
function Devices({ t, data, busy, ready, chosen, select, scan, add, confirm }) {
  return h("aside", { className: "dsa-side" }, h("div", { className: "dsa-row" }, h("h2", null, t("可用连接", "Connections"), " ", h("small", null, data.devices.filter((d) => d.available).length)), h("button", { "aria-label": t("刷新设备", "Refresh devices"), title: t("刷新设备", "Refresh devices"), disabled: busy || !ready, onClick: scan }, h(Icon, { name: "scan" }), t("刷新", "Refresh"))), !data.devices.length && h("div", { className: "dsa-empty" }, h(Icon, { size: 33 }), h("p", null, !ready ? t("请先完成上方环境检查，再刷新查找设备。", "Resolve the environment checks above, then refresh to find devices.") : data.scanned ? t("未发现设备。检查数据线或无线调试，再刷新。", "No device found. Check the cable or wireless debugging, then refresh.") : t("已连接数据线或配对过？点击刷新查看设备。", "Already paired or connected by USB? Refresh to find devices."))), data.devices.map((d) => h("button", { className: "dsa-device", key: d.key, disabled: busy || !d.available, "aria-pressed": d.key === chosen, onClick: () => select(d.key) }, h(Icon, { name: d.kind, size: 20 }), h("span", null, h("strong", null, deviceName(t, d)), h("small", null, linkName(t, d), " · ", d.hint), !d.available && h("small", { className: "dsa-error" }, d.state === "unauthorized" ? t("请在手机允许调试", "Allow debugging on the phone") : d.state === "offline" ? t("离线，请重连", "Offline, reconnect") : t("不可用，请检查 ADB", "Unavailable, check ADB"))))), chosen && h("button", { className: "dsa-add", disabled: busy, onClick: add }, h(Icon, { name: "plus" }), t("添加设备", "Add device")), data.phones.length > 0 && h("div", { className: "dsa-saved" }, h("h2", null, t("已绑定", "Paired phones")), data.phones.map((phone) => h("div", { className: "dsa-row", key: phone.id }, h("span", null, phone.model, " ", h("small", null, "· ", phone.id.slice(0, 8))), h("button", { disabled: busy, onClick: () => confirm({ type: "remove", phone }) }, t("移除", "Remove"))))));
}
function Connect({ t, busy, run, scan, hasRows }) {
  const [tab, setTab] = useState("wifi");
  const [paired, setPaired] = useState(false);
  const [pairedAddress, setPairedAddress] = useState("");
  const [address, setAddress] = useState("");
  const [digits, setDigits] = useState("");
  const connection = useRef(null);
  async function pair(e) {
    e.preventDefault();
    setDigits("");
    const result = await run("pair", { endpoint: pairedAddress.trim(), code: digits });
    if (result) {
      setPaired(true);
      if (!address) setAddress(pairedAddress.trim().split(":")[0] + ":");
    }
  }
  useEffect(() => {
    if (paired) connection.current?.focus();
  }, [paired]);
  return h(Fragment, null, h("div", { className: "dsa-row" }, h("h2", null, t("添加设备", "Add device")), h("div", { className: "dsa-switch", role: "group", "aria-label": t("接入方式", "Connection type") }, ["wifi", "usb"].map((kind) => h("button", { key: kind, "aria-pressed": tab === kind, disabled: busy, onClick: () => {
    setTab(kind);
    setDigits("");
  } }, h(Icon, { name: kind }), kind === "wifi" ? t("无线调试", "Wireless") : "USB")))), hasRows && h("p", { className: "dsa-good", role: "status" }, t("请从「可用连接」中选择对应设备。", "Choose your device under Connections.")), tab === "usb" ? h("div", { className: "dsa-block" }, h("h3", null, t("使用 USB 数据线", "Connect a USB data cable")), h("ol", null, h("li", null, t("在开发者选项中开启 USB 调试，连接电脑。", "Turn on USB debugging in Developer options and connect the phone.")), h("li", null, t("解锁手机，核对电脑的 RSA 指纹后允许调试。", "Unlock the phone and verify the RSA fingerprint before allowing debugging.")), h("li", null, t("刷新列表，按设备标识选择这台手机。", "Refresh and select the matching device identifier."))), h("button", { className: "dsa-primary", disabled: busy, onClick: scan }, h(Icon, { name: "scan" }), t("刷新 USB 设备", "Refresh USB devices"))) : h(Fragment, null, h("p", null, t("让手机和电脑连接同一可信 Wi-Fi。在手机上打开「开发者选项 → 无线调试」。", "Connect both devices to the same trusted Wi-Fi. Open Developer options → Wireless debugging on the phone.")), h("form", { onSubmit: pair, autoComplete: "off", className: "dsa-block" }, h("h3", null, h("span", null, "A"), t("首次配对", "Pair for the first time")), h("p", null, t("点「使用配对码配对设备」，填写弹窗中的地址与 6 位配对码。已配对可跳过。", "Select Pair device with pairing code. Use the address and six digits from the pop-up. Skip if already paired.")), h("div", { className: "dsa-fields" }, h("label", null, t("配对地址和端口", "Pairing IP and port"), h("input", { required: true, disabled: busy, spellCheck: "false", maxLength: 21, placeholder: "192.168.1.20:37123", value: pairedAddress, onChange: (e) => {
    setPairedAddress(e.target.value);
    setPaired(false);
  } })), h("label", { className: "dsa-digits" }, t("配对码", "Pairing code"), h("input", { required: true, inputMode: "numeric", type: "password", autoComplete: "new-password", disabled: busy, value: digits, maxLength: 6, placeholder: "••••••", pattern: "[0-9]{6}", onChange: (e) => setDigits(e.target.value.replace(/\D/g, "")) })), h("button", { disabled: busy || digits.length !== 6 || !pairedAddress.trim() }, t("配对", "Pair"))), paired && h("p", { className: "dsa-good", role: "status" }, t("系统配对成功。返回无线调试主页，查看连接端口。", "Paired. Return to the wireless debugging page for the connection port."))), h("form", { className: "dsa-block", onSubmit: (e) => {
    e.preventDefault();
    run("connect", { endpoint: address.trim() });
  } }, h("h3", null, h("span", null, "B"), t("连接手机", "Connect the phone")), h("p", null, t("使用无线调试主页中的「IP 地址和端口」，不是弹窗里的配对端口。", "Use IP address & port on the main wireless debugging page, not the pairing port.")), h("div", { className: "dsa-fields" }, h("label", null, t("连接地址和端口", "Connection IP and port"), h("input", { required: true, ref: connection, value: address, spellCheck: "false", autoComplete: "off", maxLength: 21, disabled: busy, placeholder: "192.168.1.20:40859", onChange: (e) => setAddress(e.target.value) })), h("button", { className: "dsa-primary", disabled: busy || !address.trim() }, t("连接并查找", "Connect and find"), h(Icon, { name: "arrow" }))))));
}
function Helper({ t, row, apk, busy, run, confirm }) {
  const { key, helper } = row;
  const verified = helper === "verified";
  return h(Fragment, null, h("h2", null, deviceName(t, row)), h("p", null, linkName(t, row), " · ", row.hint), h("div", { className: "dsa-block" }, h("h3", null, h(Icon, { name: "shield", size: 19 }), t("核验手机助手", "Verify the assistant")), h("p", null, t("仅接受本插件配套的签名测试包。检查不会安装或替换应用。", "Only this signed test APK is accepted. Checking never installs or replaces an app.")), h("p", { className: "dsa-mono" }, apk.packageName, " · ", apk.version), verified && h("p", { className: "dsa-good", role: "status" }, t("助手与签名测试包完全一致。", "The installed assistant matches the signed APK.")), helper === "mismatch" && h("p", { role: "alert", className: "dsa-error" }, t("包内容、签名、版本或安装路径不符。请人工核对来源；不会覆盖安装或卸载。", "Unexpected build, signature, version or location. Verify the source manually. No replacement or uninstall will run.")), helper === "missing" && h("p", { role: "status" }, t("尚未安装。可自行安装配套 APK 后重新检查，或在这里确认安装。", "Not installed. Install the matching APK yourself and check again, or review the installation here.")), h("div", { className: "dsa-actions" }, h("button", { disabled: busy, className: !helper ? "dsa-primary" : "", onClick: () => run("inspect", { key }) }, helper ? t("重新检查", "Check again") : t("检查手机助手", "Check assistant")), helper === "missing" && h("button", { className: "dsa-primary", disabled: busy, onClick: async () => {
    const value = await run("prepare", { key });
    if (value?.ticket) confirm({ type: "install", ticket: value.ticket, row, apk: value.apk });
  } }, t("查看安装详情", "Review installation")))), verified && h("div", { className: "dsa-block" }, h("h3", null, t("在手机上开启本次会话", "Start a session on the phone")), h("p", null, t("打开「DSH 真机助手」，允许会话通知，点「开启本次会话」。然后回到这里选择授权范围并向手机申请。", "Open DSH 真机助手, allow notifications and tap 开启本次会话. Then come back here, choose an authorization scope and request it from the phone.")), h("button", { disabled: busy, className: "dsa-primary", onClick: () => run("open", { key }) }, t("连接助手", "Connect assistant"), h(Icon, { name: "arrow" }))));
}
function SessionPanel({ t, a, apks, games, row, run, poll, busy, confirm }) {
  const [target, setTarget] = useState(assistant);
  const [scope, setScope] = useState("selfcheck");
  const { phase, sid, key, result } = a;
  const shown = phase === "bound" ? scope : a.scope;
  return h(Fragment, null, h("div", { className: "dsa-row" }, h("h2", null, phaseLabel(t, phase, a.scope)), h("span", { className: "dsa-clock" }, clock(a.remaining, t))), h("p", null, a.host, " ↔ ", a.model || (row ? deviceName(t, row) : t("Android 设备", "Android device")), row && h(Fragment, null, " · ", linkName(t, row), " · ", row.hint)), a.deviceId && h("small", null, t("设备标识", "Device ID"), " · ", a.deviceId.slice(0, 8)), !a.owner ? h("p", { className: "dsa-block" }, t("会话属于另一个视图。这里仅可紧急停止，不可接管授权。", "Another view owns this session. You can only stop it here.")) : h(Fragment, null, phase === "pairing" && h("div", { className: "dsa-block", role: "status" }, h("p", null, t("请核对两端的电脑名、手机型号和以下 8 位校验值。", "Compare the computer, phone model and these eight characters on both screens.")), h("div", { className: "dsa-code" }, a.code), h("strong", null, t("完全一致才在手机上确认绑定。若不一致，请立即停止。", "Confirm pairing on the phone only if they match. Otherwise stop now."))), ["hello", "saving", "stopping", "forgetting"].includes(phase) && h("progress", { "aria-label": phaseLabel(t, phase) }), ["bound", "requesting", "active", "paused"].includes(phase) && h("div", { className: "dsa-block" }, h("h3", null, h(Icon, { name: "lock" }), (phase === 'bound' ? t('拟申请', 'Proposed') : phaseLabel(t, phase, a.scope)) + ' · ' + scopeName(t, shown)), phase === "bound" ? h("p", null, t("每次只申请一项，手机确认后生效，一直有效到你停止。更换范围需停止并重新连接。插件不会主动将画面发给 AI。", "Choose one mode. It stays granted until you stop. Stop and reconnect to change modes. The plugin does not send frames to AI.")) : shown ? h("p", null, scopeNote(t, shown)) : h("p", { className: "dsa-warn" }, t("旧版会话未上报授权范围，无法自检或预览。请停止，再在手机端重新开启会话并授权。", "This session reported no scope, so check and preview are unavailable. Stop it, then start a new session and authorize on the phone.")), phase === "bound" ? h("form", { className: "dsa-fields", onSubmit: (e) => {
    e.preventDefault();
    run("request", { key, sid, target: target.trim(), scope });
  } }, h("label", null, t("应用包名（仅作任务标识）", "Package name (task label only)"), h("input", { required: true, autoComplete: "off", disabled: busy, maxLength: 255, spellCheck: "false", value: target, onChange: (e) => setTarget(e.target.value) })), h("div", { className: "dsa-scopes", role: "radiogroup", "aria-label": t("授权范围", "Authorization scope") }, SCOPE_OPTIONS.map((option) => h("label", { key: option.id, className: option.id === scope ? "dsa-scope dsa-scope-on" : "dsa-scope" }, h("span", { className: "dsa-radio-line" }, h("input", { type: "radio", name: "dsa-scope", value: option.id, checked: option.id === scope, disabled: busy, onChange: () => setScope(option.id) }), h("strong", null, t(...option.label))), h("small", null, t(...option.note))))), h("button", { disabled: busy || !target.trim(), className: "dsa-primary" }, t("向手机申请授权", "Request approval"))) : h("p", { className: "dsa-mono" }, a.target), phase === "requesting" && h(Fragment, null, h("p", { role: "status" }, t("请在手机核对「" + scopeName((zh) => zh, a.scope) + "」范围，选择允许或拒绝。", "Review the " + scopeName((_, en) => en, a.scope) + " scope on the phone, then allow or decline.")), h("progress", { "aria-label": phaseLabel(t, phase) })), phase === "paused" && h(Fragment, null, h("p", { role: "status" }, t("已清除本次操作许可。继续会给手机发一次新的授权申请。", "Permission cleared. Continuing asks the phone for a new approval.")), h("button", { className: "dsa-primary", disabled: busy, onClick: () => run("resume", { key, sid }) }, h(Icon, { name: "check" }), t("继续会话", "Resume session"))), phase === "active" && h(Fragment, null, a.scope === "selfcheck" && h("button", { className: "dsa-primary", disabled: busy || a.checking, onClick: () => run("check", { key, sid, nonce: a.nonce }) }, a.checking ? t("等待回执…", "Waiting for receipt…") : t("运行链路自检", "Run link check")), a.scope === "selfcheck" && result && h("div", { className: "dsa-result", role: "status" }, h(Icon, { name: "check", size: 22 }), h("div", null, h("strong", null, t("链路自检通过", "Link check passed")), h("p", null, "Android ", result.android, " · ", t("往返", "Round trip"), " ", result.ms, " ms · ", new Date(result.at).toLocaleTimeString()))), (a.scope === "preview" || a.scope === "control") && h(Guard, { t, where: '画面预览' }, h(Preview, { t, a: { ...a, apks, games }, run, poll })))), ["active", "bound", "paused"].includes(phase) && h("button", { disabled: busy, onClick: () => confirm({ type: "forget", row, sid }) }, t("解除双端绑定", "Unpair both ends"))));
}
function Confirmation({ t, action, close, busy }) {
  const ref = useRef(null);
  const [time] = useState(() => Date.now() + 6e4);
  const [left, setLeft] = useState(60);
  const { type, apk, row, phone } = action;
  const install = type === "install";
  useEffect(() => {
    const dialog = ref.current;
    dialog.showModal();
    const timer = setInterval(() => setLeft(Math.max(0, Math.ceil((time - Date.now()) / 1e3))), 300);
    return () => {
      clearInterval(timer);
      dialog.close();
    };
  }, [time]);
  return h("dialog", { className: "dsa-dialog", ref, onCancel: (e) => {
    e.preventDefault();
    close(false);
  }, "aria-labelledby": "dsa-confirm-title" }, h("h2", { id: "dsa-confirm-title" }, install ? t("安装手机助手？", "Install the phone assistant?") : type === "remove" ? t("移除本机记录？", "Remove local pairing?") : t("解除双端绑定？", "Unpair both ends?")), h("p", null, row ? `${deviceName(t, row)} · ${linkName(t, row)} · ${row.hint}` : `${phone.model} · ${phone.id.slice(0, 8)}`), install ? h(Fragment, null, h("p", null, t("来源：当前 DSH 插件。仅向所选手机的主用户 0 首次安装以下测试包，不覆盖旧版。不会启动应用、绑定或授权。", "Source: this DSH bundle. First install for user 0 on the selected phone only. No replacement, launch, pairing or authorization.")), h("dl", null, [[t("包名", "Package"), apk.packageName], [t("版本", "Version"), `${apk.version} (${apk.versionCode}) · ${(apk.size / 1048576).toFixed(1)} MiB`], ["APK SHA-256", apk.sha256], [t("签名证书 SHA-256", "Signer SHA-256"), apk.signer]].map(([label, value]) => h("div", { key: label }, h("dt", null, label), h("dd", null, value))))) : h("p", null, type === "remove" ? t("只移除这台电脑上的记录。请另在手机助手中解除电脑绑定。", "This removes the local record only. Also unpair in the phone assistant.") : t("这会结束当前会话并请求清除两端绑定。若未收到回执，请分别核对。", "End the session and clear both pairings. Verify both devices if no receipt arrives.")), h("p", null, t("系统调试信任需要另行撤销。", "Revoke Android debugging trust separately.")), h("div", { className: "dsa-actions" }, h("button", { autoFocus: true, onClick: () => close(false) }, t("取消", "Cancel")), h("button", { disabled: !left || busy, className: install ? "dsa-primary" : "dsa-danger", onClick: () => close(true) }, left ? `${install ? t("确认安装", "Install") : t("确认移除", "Remove")} · ${left}s` : t("已过期", "Expired"))));
}
function Workbench({ t }) {
  const { data, run, poll, refresh, cancel, pending, error, clear, offline } = useStudio();
  const [choice, choose] = useState("");
  const [action, confirm] = useState(null);
  const [dismissed, dismiss] = useState(0);
  const [warnDismissed, dismissWarn] = useState(false);
  const [adding, setAdding] = useState(false)
  const [split, setSplit] = useState(false);
  const a = data?.active;
  // 连上新手机会换 sid：自动收起添加表单，别让面板一直敞着。
  const addingSid = a?.sid;
  useEffect(() => { setAdding(false); choose(""); }, [addingSid]);
  // 键盘操作：←/→ 切设备，Esc 收起弹层。焦点在输入框、下拉或可编辑区时一律放过，
  // 免得在填用例参数、发送文字时把键抢走。
  useEffect(() => {
    const tabs = data?.tabs || [];
    function onKey(e) {
      if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
      const tag = String(e.target?.tagName || "").toLowerCase();
      if (tag === "input" || tag === "textarea" || tag === "select" || e.target?.isContentEditable) return;
      if (e.key === "Escape") {
        if (action) { e.preventDefault(); settle(false); }
        else if (adding) { e.preventDefault(); setAdding(false); }
        return;
      }
      if (tabs.length < 2 || (e.key !== "ArrowLeft" && e.key !== "ArrowRight")) return;
      const at = tabs.findIndex((tab) => tab.focused);
      if (at < 0) return;
      const next = tabs[(at + (e.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length];
      if (!next || next.focused) return;
      e.preventDefault();
      run("switch", { key: next.key, sid: next.sid });
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [data, adding, action]);
  const chosen = choice || a?.key;
  // 防御：只要某次动作回了不含 devices 的状态，这里就会把整个面板炸掉。
  const row = data?.devices?.find((d) => d.key === chosen);
  const busy = Boolean(pending || data?.busy || data?.cleaning || offline);
  const ready = data?.windows && data.version && data.apk && !data.registryError;
  const scan = () => {
    choose("");
    run("scan");
  };
  const op = pending || data?.busy?.op;
  const step = a ? ["bound", "requesting", "active", "paused"].includes(a.phase) ? 2 : 1 : row ? 1 : 0;
  const last = data?.last;
  const showLast = !a && last && last.at !== dismissed && (!row || last.serial && row.serial === last.serial);
  useEffect(() => {
    if (!data?.warning) dismissWarn(false);
  }, [data?.warning]);
  function settle(yes) {
    const { type, row: row2, phone, ticket, sid } = action;
    confirm(null);
    if (type === "install") run(yes ? "install" : "decline", { key: row2.key, ticket });
    else if (yes && type === "remove") run("remove", { deviceId: phone.id });
    else if (yes) run("forget", { key: row2.key, sid });
  }
  const actions = { pair: t("正在配对", "Pairing"), connect: t("正在连接", "Connecting"), scan: t("正在查找设备", "Finding devices"), open: t("正在验证安全连接", "Checking secure link"), inspect: t("正在核对安装包", "Checking APK"), install: t("正在安装，请留意手机上的系统提示", "Installing. Check system prompts on the phone") };
  return h("div", { className: "dsa" }, h("style", null, css), h("header", null, h("div", { className: "dsa-wrap dsa-row" }, h("h1", null, h(Icon, { size: 23 }), t("安卓真机助手", "Android device assistant"), h("small", null, PANEL_VERSION)), a ? h("div", { className: "dsa-actions" }, a.phase === "active" && a.owner && h("button", { onClick: () => run("pause", { key: a.key, sid: a.sid }) }, h(Icon, { name: "pause" }), t("暂停", "Pause")), (data.tabs || []).length > 1 && h("button", {
    // 多台设备时给一个「停止全部」：逐台发 stop，不引入新的 Host 操作。
    disabled: Boolean(busy),
    onClick: () => (data.tabs || []).forEach(tab => run("stop", { key: tab.key, sid: tab.sid })),
  }, h(Icon, { name: "stop" }), t("停止全部", "Stop all")), h("button", { className: "dsa-danger", disabled: a.phase === "stopping", onClick: () => run("stop", { key: a.key, sid: a.sid }) }, h(Icon, { name: "stop" }), t("立即停止", "Stop now"))) : h("span", { className: "dsa-label" }, h(Icon, { name: "lock" }), t("仅本机 · 人工授权与操作", "Local · Human-approved and human-operated")))), h("div", { className: "dsa-scroll" }, h("div", { className: "dsa-wrap" }, offline && h("div", { className: "dsa-banner dsa-error", role: "alert" }, problem(t, offline), h("button", { onClick: refresh }, t("重试", "Retry"))), !data && !offline && h("progress", { "aria-label": t("加载环境", "Checking environment") }), data && h(Fragment, null, h(Environment, { t, data, busy: busy || !!a, retry: () => run("probe") }), h("div", { className: "dsa-grid" }, h(Devices, { t, data, ready, chosen, busy, scan, select: (key) => {
    clear();
    choose(key);
    // 已经有会话时，点另一台设备就是在「再加一台」，顺手把表单展开。
    if (a) setAdding(true);
  }, add: () => {
    clear();
    choose("");
  }, confirm }), h("section", { className: "dsa-content" }, h("div", { className: "dsa-steps" }, [t("接入设备", "Connect"), t("助手绑定", "Pair assistant"), t("人工授权", "Authorize")].map((name, i) => h("span", { key: i, "aria-current": i === step ? "step" : void 0, "data-done": i < step }, h("b", null, i < step ? h(Icon, { name: "check", size: 13 }) : i + 1), name))), error && h("div", { className: "dsa-banner dsa-error", role: "alert" }, problem(t, error), h("button", { "aria-label": t("关闭提示", "Dismiss"), onClick: clear }, h(Icon, { name: "close" }))), data?.warning === "tunnel" && !warnDismissed && h("div", { className: "dsa-banner dsa-error", role: "alert" }, t("连接释放异常：端口转发可能未完全关闭。重新插拔数据线或重启 DSH 可恢复。", "Connection release failed: a port forward may still be open. Replug the cable or restart DSH to recover."), h("button", { "aria-label": t("关闭提示", "Dismiss"), onClick: () => dismissWarn(true) }, h(Icon, { name: "close" }))), showLast && h("div", { className: "dsa-banner", role: "status" }, outcome(t, last.reason), h("button", { "aria-label": t("关闭提示", "Dismiss"), onClick: () => dismiss(last.at) }, h(Icon, { name: "close" }))), (data.cleaning || actions[op]) && h("div", { role: "status", className: "dsa-progress" }, h("div", { className: "dsa-row" }, data.cleaning ? t("正在释放连接", "Releasing connection") : actions[op], actions[op] && (!data.busy || data.busy.owner) && h("button", { onClick: cancel }, t("取消等待", "Cancel wait"))), h("progress", { "aria-label": t("进行中", "Working") })), a ? h(Fragment, null, (data.tabs || []).length > 1 && h("div", { className: "dsa-tabs", role: "tablist", "aria-label": t("设备会话", "Device sessions") },
    data.tabs.map(tab => h("button", { key: tab.sid, type: "button", role: "tab", className: "dsa-tab",
      "aria-selected": Boolean(tab.focused), "data-on": Boolean(tab.focused), title: tab.serial,
      onClick: () => { if (!tab.focused) run("switch", { key: tab.key, sid: tab.sid }); } },
    h("span", { className: "dsa-dot", "data-phase": tab.phase }), tab.serial8 || String(tab.serial || "").slice(-8),
    h("small", null, scopeName(t, tab.scope))))),
  (data.tabs || []).length > 1 && h("button", { type: "button", className: "dsa-tab", "data-on": split,
    title: t("两台设备各占一栏，只看画面", "Side-by-side preview"),
    onClick: () => setSplit((was) => !was) },
  split ? t("收起并排", "Single view") : t("并排看", "Side by side")),
  (data.tabs || []).length >= 1 && h("div", { className: "dsa-tabs dsa-tabs-add" },
    h("button", { type: "button", className: "dsa-tab", "data-on": adding,
      onClick: () => setAdding((was) => !was) },
    adding ? t("收起添加设备", "Close") : t("＋ 添加设备", "＋ Add device"))),
  adding && (row && row.key !== a.key
    ? h(Guard, { t, where: '添加设备' }, h(Helper, { key: row.key, t, row, apk: data.apk, busy, run, confirm }))
    : h(Guard, { t, where: '添加设备' }, h(Connect, { t, busy, run, scan, hasRows: data.devices.some((d) => d.available) }))),
  split && (data.tabs || []).length > 1
    ? h(Guard, { t, where: '会话面板' }, h("div", { className: "dsa-split" },
      data.tabs.slice(0, 2).map(tab => h(Live, {
        key: tab.sid, a: { key: tab.key, sid: tab.sid }, t, run, quality: 'smooth', compact: true,
      }))))
    : h(Guard, { t, where: '会话面板' }, h(SessionPanel, { key: a.sid, a, apks: data.apks, games: data.games, row, t, run, poll, busy, confirm }))) : !ready ? h("p", null, t("请先解决上面的环境检查问题。", "Resolve the environment issues above first.")) : row ? h(Helper, { t, row, apk: data.apk, busy, run, confirm }) : h(Connect, { t, busy, run, scan, hasRows: data.devices.some((d) => d.available) }))), h("footer", null, h(Icon, { name: "shield" }), h("span", null, t("系统配对、助手绑定与本次授权相互独立。停止或解绑不会撤销 Android 的调试信任；可在开发者选项中忘记电脑。", "System pairing, assistant pairing and session approval are separate. To revoke Android debugging trust, forget the computer in Developer options.")))))), action && h(Confirmation, { t, action, close: settle, busy }));
}
var PANEL_VERSION = "V1.0-rc1";
var inject = ["slots", "locale"];
function apply(ctx) {
  const t = (zh, en) => ctx.locale.resolveText({ zh, en });
  const subscribe = (fn) => ctx.locale.subscribe(fn);
  const locale = () => ctx.locale.getSnapshot();
  function Panel() {
    useSyncExternalStore(subscribe, locale);
    return h(Guard, { t, where: '插件页面' }, h(Workbench, { t }));
  }
  ctx.slots.inject("main", () => ctx.slots.register({ name: "main", key: id }, Panel));
  ctx.slots.inject("sidebar.panellist", () => ctx.slots.register({
    name: "sidebar.panellist",
    id,
    order: 32,
    locale: "@local/dsh-android-studio",
    label: () => t("安卓真机助手", "Android device assistant")
  }, () => h(Icon, { size: 21 })));
}
export { apply, inject }
