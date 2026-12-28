# DSH 安卓真机助手 · V0.6.0（真机工具测试版）
- [Android 调试桥（ADB）](https://developer.android.com/tools/adb?hl=zh-cn)
- 手机助手构建与人工检查：[android/README.md](./android/README.md)

DSH 左侧栏插件：把一台安卓真机安全地接入本机 DSH，完成**双端绑定、手机授权、可撤销自检**。
每次会话只申请一种权限，手机确认后生效，**不限时**，直到你在手机上点「立即停止」（或电脑端停止、连接断开）。更换范围必须停止、重连并重新确认。

| 手机授权 | 链路自检 | 屏幕快照、方向和前台窗口标识 | 点击、滑动、按键、文字 |
|---|---|---|---|
| 仅自检（默认） | 允许 | 禁止 | 禁止 |
| 仅预览 | 禁止 | 允许 | 禁止 |
| 预览并控制 | 禁止 | 允许 | 允许 |

预览和控制作用于整台设备，不局限于任务标签里的包名。确认前请关闭敏感内容。这里的限制由插件执行，不会收回 Android 已授予其他 ADB 工具的系统调试权限。

## 1. 当前状态

| 部分 | 状态 |
|---|---|
| 插件骨架 + 左侧栏入口（`安卓真机助手`） | 已实现，已在本机 DSH 渲染验证 |
| Host ADB 适配器（无线配对/连接、USB、设备注册表） | 已实现，离线单测覆盖 |
| 双端绑定 + 手机授权 + 可撤销自检（互信 TLS 会话） | 已实现，协议互操作测试覆盖 |
| 手机助手签名 APK（同意/停止/隔离） | 已构建并测试签名，**待真机安装验证** |
| 低频预览 / 人工输入 | 已实现分级授权，待新版真机验收；应用管理、文件导出与日志自 V0.3/V0.5 起可用 |
| 实时投屏 + 接管（V0.2a） | 已实现点按/长按/拖动/滚轮/导航键/文字与截图导出，离线单测覆盖（§8.4），**真机待复核** |
| 录屏导出（V0.3 第一步） | 已实现 15 秒 `screenrecord` → 拉回本机 → 删除手机副本，含 1–180 秒参数与下载鉴权，离线单测覆盖（§8.5） |
| 应用与文件（V0.3） | 已实现应用列表 / 启动 / 停止 / 卸载、安装插件 apk/、从 Download·DCIM·Documents 导出文件（§8.6），离线单测覆盖 |
| 模型工具（V0.4/V0.5） | 已实现 android_status / screen / ui / input / app / file / log / perf / case / report / evidence 十一个工具，共用面板会话与授权校验（§8.7），离线单测覆盖 |
| 排查与报告（V0.5） | 已实现日志抓取与异常归类、内存/帧统计、诊断报告 Markdown、`cases/` 回归用例执行与报告下载（§8.8），离线单测覆盖 |
| 用例库与曲线（V0.6） | 已实现面板内新建/编辑/删除 `cases/*.json`、运行历史一键回放与筛选、两次运行逐步对比 `caseCompare`、断言步骤 `expect`、场景参数 `params`、顺序队列 `caseQueue`、视觉回归 `caseDiff`、限定范围探索 `caseExplore`、应用标识块与版本号、内存/CPU 曲线（§8.9–§8.14），离线单测覆盖 |
| 真机验收（T01/T02/T03/T11/T12 等） | **待真机**，见第 8 节 |

## 2. 目录结构

```text
dsh-android-studio/
├─ index.js              Host 入口：仅本机回环的 POST /api/android-studio
├─ cordis.patch.yml      DSH bundle 补丁（左侧栏视图 + 服务端注入）
├─ client.js             构建产物（React 面板，esbuild 打包）
├─ lib/
│  ├─ adb.js             ADB 命令适配（配对/连接/转发/设备列表，超时与错误归一）
│  ├─ studio.js          控制器：设备注册表、绑定、会话生命周期、撤销、自检
│  ├─ session.js         互信 TLS 1.3 会话（证书指纹固定、心跳、TTL、停止回执）
│  ├─ identity.js        双端身份/校验值/绑定记录
│  ├─ apk.js             助手 APK 校验（包名/签名指纹/版本）
│  └─ cases.js           回归用例的校验与顺序执行（V0.5）
├─ tools.js            模型工具注册（V0.4–V0.6）：android_* 十一个工具
├─ ui/                   React 面板源码（main.jsx / use-studio.js / messages.js / studio.css）
├─ cases/                回归用例（smoke.json 等，`android_case` 直接跑）
├─ locale/{zh,en}.json   文案
├─ apk/                  已签名测试 APK + release.json（校验信息）
├─ android/              手机助手 Android 工程（见 android/README.md）
├─ scripts/              build-client.mjs / sign-test.mjs
└─ test/                 adb.test.js / studio.test.js / tools.test.js / cases.test.js / interop.mjs / ProtocolPeer.java
```

## 3. 架构与安全模型

- **仅本机**：`index.js` 把 API 限制为同源回环页面（`Host` 为 `127.0.0.1/localhost/[::1]`、`Origin` 同源、`Sec-Fetch-Site: same-origin`、自定义头 `X-DSH-Android: 1`），拒绝局域网共享 UI 直接调用。请求体 ≤ 2048 B、无查询串、JSON。错误响应**不回传**子进程输出、路径或堆栈。
- **ADB 适配**：所有 ADB 调用经 `lib/adb.js` 归一超时与错误；设备以稳定序列号注册，避免把另一台手机当成原设备。
- **互信会话**：手机助手与 Host 建立 **双向 TLS 1.3 + 证书指纹固定**；心跳 2 s（**静默 5 min 失效**），授权不限时（`ttl` 0，结束只由停止/断开触发），授权确认窗口 60 s，停止回执 ≤ 900 ms。助手仅监听 `127.0.0.1`、限时 2 min、接受一次连接后不再公布端口。
- **手机可感知、可撤销**：助手前台服务持续显示会话与「立即停止」；暂停不可恢复，停止消除通知、关闭通道、不自动重启。解绑 ≠ 撤销 Android 系统调试信任（需在开发者选项「忘记电脑」）。
- **隐私默认**：不默认录屏；截图/控件文字/日志/剪贴板/模型可见范围分别授权；密码、令牌、验证码、配对码不进入报告。V0.1 自检仅回传 Android 版本与授权检查结果，输入的目标包名只是用户可见标签，**不访问目标应用**。
- **模型工具**：`android_*` 工具与面板共用同一条会话与授权校验；截图、日志、文件写到本机临时目录，只有工具结果文本进入模型，报告与日志不含 PIN、配对码或授权凭证。

## 4. 安装与启用

要求：DSH `^0.3.0-rc.2`、Node `>=22.12`。本插件已作为 bundle 安装到当前 profile（插件 id `include:android-studio`），左侧栏出现「安卓真机助手」。

修改源码后需重新构建并让 Host 重新加载：

```powershell
# 在 dsh-android-studio 目录
npm test          # Node 状态机/协议单测
npm run build     # 重新打包 client.js
```

然后在 DSH 中对该插件 **停用→启用**（recompose）以重载 Host 与客户端 bundle；浏览器刷新后打开左侧栏「安卓真机助手」。
手机助手 APK 的构建/签名见 [android/README.md](./android/README.md)（`npm run sign:test` 为测试签名脚本）。

## 5. 首次连接指南

面板顶部「环境检查」应全绿：Windows / ADB / APK / 绑定记录。随后按向导三步：**接入设备 → 助手绑定 → 选择范围并在手机确认**。

**无线调试（Android 11+）**
1. 手机与电脑连同一可信 Wi-Fi；手机打开「开发者选项 → 无线调试」。
2. 首次配对：点「使用配对码配对设备」，在面板 A 区填弹窗里的**配对地址和端口**与 6 位**配对码**，点「配对」。已配对可跳过。
3. 连接：在面板 B 区填无线调试**主页**的「IP 地址和端口」（**不是**弹窗里的配对端口），点「连接并查找」。
4. 在手机上安装并打开助手，核对两端显示的型号/电脑名/八位校验值，**批准绑定**；再单独核准所选范围。已有 0.1.0 时，请在手机上用同签名新版 APK 更新，不必卸载。插件不会自动覆盖旧包，旧版无法通过新版 Host 的整包校验。

**USB**
1. 手机开启 USB 调试，数据线连接，在手机上允许该电脑调试。
2. 面板切到「USB」标签，点刷新查找设备，按提示完成绑定与授权。

> 拒绝安装/拒绝授权后只能停留在向导；即使已互相绑定，再次连接仍须重新授权。

## 6. 助手 APK 身份与校验

| 项 | 值 |
|---|---|
| 文件 | `apk/DSH-Android-Assistant-0.2.2-test.apk` |
| 包名 | `dev.dsh.androidassistant` |
| 版本 | 0.2.2（versionCode 4） |
| 大小 | 16848714 B |
| SHA-256 | `98cdaf7d64bde83c44599f3c173f65211cdb727e5314e27ef422088c31c9d945` |
| 签名证书指纹 | `61e364e7ebcc57bfb0a15ce0bda57aed7aee39eb42c1caad997001a55adf40d8` |
| 签名方案 | v3；minSdk 30 / targetSdk 35；**非** debuggable |

**这是测试签名包，不是正式发布签名。** 正式签名密钥不得放进源码库、文档或对话；发布前须用正式身份重签并更新 `apk/release.json` 与 Host 校验。

## 7. 已知限制与回退

- 低频预览不是实时投屏。助手自身及其他受保护窗口可能显示黑屏，详见 §8.2。
- 测试签名包；离线构建所用 AGP 8.5.2 仅正式验证至 compileSdk 34，面向 SDK 35 的正式分发前应切换已验证 AGP 并执行完整构建 + Lint + 真机检查（离线命令不含 Lint）。
- 回退/卸载插件**不会**自动卸载被测应用或删除用户数据；停止/解绑不撤销 Android 系统调试信任。

- 安装/卸载在 MIUI 上可能弹出系统确认，工具与面板都会等待系统结果；被系统取消时返回明确错误，不重试。
- 模型工具要求面板中存在已授权会话；面板关闭或授权过期后工具会明确报错，不会自行重连。
- 打开别的应用后助手进程可能被系统整体冻结（MIUI/HyperOS 尤其激进）。实测一次冻结 65–71 秒：`/proc/<pid>/stat` 的 utime/stime 整段不涨，logcat 里是 `transport stalled 65367ms`，电脑端是 `heartbeat gap 6010ms → session end reason=lost`。0.2.2 起两端静默容差都放到 5 分钟，覆盖「手机停在别的应用里」的整段时间；授权生效时仍会自动加白名单、提 active 桶、允许后台运行，但这三项都盖不住 MIUI 的受控名单——真正的开关是系统设置里的省电策略，面板上新增的「省电设置」按钮会直接把用户送到那一页。没有设成「无限制」时，冻结再久也不会误判断线，切回前台后心跳与投屏自动恢复。
## 8. 真机验收清单（V0.1 · 实测进行中）

用一台指定测试机（记录品牌/型号/Android 版本/厂商系统/无线调试可用性），固定电脑配置、浏览器、网络。逐项执行并把结果记入「实测」列；**任何一次越权/串设备/重复确认生效都阻止发布**。对应规格第 8.1 节。

测试机基线（2026-12-27）：Xiaomi `23046RP50C`（代号 liuqin），Android **15** / SDK **35**，HyperOS `V816`（显示版本 `AQ3A.250226.002`，安全补丁 2026-05-01）；无线调试；ADB 1.0.41（37.0.3）。下文的调试地址、配对码与绑定标识已脱敏，复测时请以设备当前显示为准。

| 编号 | 准备与动作 | 必须观察到的结果 | 实测 |
|---|---|---|---|
| T01 首次接入 | 无助手的已配对测试机，先拒绝安装，再完成安装和绑定 | 拒绝后只能停留在向导；安装后仍需手机授权 | 拒绝安装 ✅；安装缺陷修复后真机验证 ✅（8.1）；绑定+手机授权+授权自检+链路自检 ✅（8.1） |
| T02 连接异常 | 错误配对码、关闭自动发现、变更端口、切换 USB | 有明确修复建议；不新建重复身份、不把另一台手机当原设备 | 待真机 |
| T03 停止与失联 | 分别按手机停止、电脑停止、结束助手进程 | 立即或失联窗口（≤6 s）内停止派发并清空队列；重连不重放 | 电脑停止 ✅、手机停止 ✅（横幅+授权清除+回向导，绑定保留，8.1）；结束进程 ✅ 不自动重启；≤6 s 未逐帧计时 |
| T11 设备隔离 | 两台设备（或真机+模拟目标）并存，依次切换、断开原设备 | 日志/帧/确认/队列/证据不串设备；无隐式转移；模拟结果须标明 | 待真机 |
| T12 数据与退出（部分） | 拒绝模型查看、导出报告、卸载插件 | 无本插件遗留转发/录制/后台任务；其他 ADB 用户不受影响 | 待真机 |
| 助手存活 | 助手进后台/被系统回收/撤销通知权限/从最近任务移除 | 活动状态可感知；失效路径正确；停止不自动重启 | 结束进程/强制停止 ✅ 不自动重启（8.1）；后台/回收/撤销通知 待真机 |
| 错误身份 | 错误证书、过时绑定、第二台电脑 | 拒绝接入；拒绝后无自检；重连不重放旧请求 | 待真机 |

### 8.1 实测记录

**T01 · 拒绝安装（通过）**：安装确认弹窗完整展示来源、仅主用户 0 首次安装不覆盖、不会启动/绑定/授权、包名 `dev.dsh.androidassistant`、版本 0.1.0(1)·16.1 MiB、APK 与签名证书 SHA-256（与 `release.json` 一致）。点「取消」后弹窗关闭、停留向导、`pm list packages` 确认未安装、无任何控制能力。

**T01 · 安装缺陷与修复（真机暴露，已修复并验证）**：原实现用一次性 `adb shell -T cmd package install -R --user 0 --pkg … -S <size> -` 流式安装，在 Android 15 上失败，真机暴露两层问题：
1. `cmd package install … -` 的尾部 `-` 被 `PackageManagerShellCommand.makeInstallParams` 当作选项，抛 `java.lang.IllegalArgumentException: Unknown option -`（一次性 install 不接受 `-` 表示 stdin）。
2. 改用安装会话后，若 `install-write` 仍走 `adb shell -T` 传二进制，APK 字节流被损坏，`install-commit` 报 `INSTALL_PARSE_FAILED_NOT_APK: Failed to load asset path …/base`。

修复（`lib/adb.js` `install()`）：改为 sized 安装会话三步——`cmd package install-create -R --user 0 --pkg … -S <size>` 取会话号 → **`adb exec-in cmd package install-write -S <size> <session> base -`**（`exec-in` 原始二进制 stdin，不用 `shell -T`）→ `cmd package install-commit <session>`；任一步失败 `install-abandon` 回收会话（含取消/dispose，critical 清理）。`exec-in` 无 stdout，成功判据为退出码 + commit 返回 `Success` + 安装后 `sha256sum` 复核等于固定摘要。

验证：`npm test` 16 通过（含安装会话成功路径、create 不可解析/失败不流式、write 退出码错误与 commit 假成功均 abandon、commit 成功但复核缺失仍拒绝）；以生产 `Adb.install` 对真机完整跑通「卸载→missing→create/exec-in write/commit→`inspect=verified`」，安装后 base.apk SHA-256 `d572f565…02d1` 与 `release.json` 一致，`cmd package list staged-sessions` 无残留。注：运行中的 DSH Host 需重启后才加载该修复（面板安装入口）；本次真机安装已用修复后的生产代码路径完成。

离线已覆盖（**不替代**上表真机项）：`npm test` 20 通过（ADB 适配 13 + 控制器回归 4 + 会话归因 3，含 P1 结束原因按序列号留存、P2 隧道释放异常告警、T03 停止归因）；`npm run test:interop` 协议互操作（Node ↔ JVM `ProtocolPeer`）。

**T01 · 绑定 / 手机授权 / 授权自检 / 链路自检（通过）**：重启加载修复后，面板「选择设备 → 核验手机助手（助手与签名测试包完全一致）→ 连接助手 → 向手机申请自检」；手机端开启本次会话并确认后进入第 3 步「授权自检」：显示 `已授权自检`、操作者/范围/时限 `人工 · 仅链路自检 · 15 分钟`（倒计时 14:29→13:54）、设备标识 `<设备标识>`、范围说明「只读取助手回执和 Android 版本，不启动或检查目标应用，不投屏，不把数据交给 AI」。点「运行链路自检」回绿色回执 `手机已确认本次授权 / Android 15 · 往返 14 ms · 18:50:40`；绑定记录 `23046RP50C · <设备标识>` 留存于「已绑定」。

**T03 · 电脑停止（通过）**：授权态点「立即停止」后会话控件（暂停/立即停止）消失、顶部回到「仅本机 · 人工自检」；弹出可关闭横幅 `会话已停止，本次授权已清除。`（P1 结束原因留存）；向导回第 2 步（需重新连接+重新授权），「已绑定」记录保留（停止≠解绑）；重连重跑「验证身份」、不重放旧自检请求。

**UX 发现（设计如此，待评估是否调整）**：会话生命周期为面板级（`ui/use-studio.js:15-16` 注释「Lifecycle is panel-scoped, not chat-scoped」）。面板卸载发 `leave` → `lib/studio.js:93-97 abandon()` 先 `pause()`；看门狗 `lib/studio.js:90` 在缺席 ≥30 s 后 `stop()`。故切走标签先「已暂停」、约 30 s 后「会话已停止」；重新挂载为新 view，向导回第 1 步需重选设备+重跑验证身份。影响后台任务与验收连续性（验收时须保持面板挂载、只用手机操作）。是否解耦或加「保持会话」开关由产品决策。**→ 已决（2026-12-28）：按用户要求解耦，见 §8.16。**

**助手存活 · 结束进程 / 强制停止（通过）**：电脑停止后 `pidof dev.dsh.androidassistant` 仍为 9789（进程保留）但 `dumpsys activity services` 无 ServiceRecord（前台服务已随停止关闭）；通知渠道 `assistant-consent`（真机会话与停止入口）存在、`userSet=false`（未被用户关闭）。`am force-stop dev.dsh.androidassistant` 后 4 s / 8 s `pidof` 均为空、ServiceRecord=0，**不自动重启**。

**T11 · 错误身份拒绝（通过）**：协议层用 JVM 直接加载真实 Kotlin 类做四路负向测试（`test/HostilePeer.java` + `test/hostile.mjs`，`node --test test/hostile.mjs` 通过）——① 换一张证书冒充已绑定电脑：TLS 1.3 握手期被 `HostVerifier` 拒（`alert certificate_unknown`），收不到任何应用数据；② 未授权直接发 `check`（伪造 grant）：`REJECT:check`；③ 伪造他家 `sid` 的 `ping`：`REJECT:sid`；④ 超过 4096 B 的帧：`REJECT:limit`。真机复核（20:31）：临时 `keytool` 签发 `CN=Stranger` 证书，经 `adb forward` 直连手机端口发 `hello`，客户端只收到 `ERR_SSL_SSL/TLS_ALERT_CERTIFICATE_UNKNOWN` 即被关闭、**未回任何帧**；手机 UI 同时转为「电脑身份验证失败，请确认电脑绑定和两端时间。」，`identity` 恢复 `Bundle[{}]`，而绑定记录（以指纹前缀核对）保持不变——陌生身份既不建立会话也清不掉既有绑定。代包路径另有 Android 自身约束：同包名不同签名无法覆盖安装，面板 `核验手机助手` 再以签名指纹比对（T01 已实测一致）；`adb.test.js` 的 identity 用例覆盖 Bundle 顺序颠倒与非法端口。
**T12 · 撤销无线调试信任（通过 · 真机 20:34）**：在手机「开发者选项 → 无线调试 → 已配对设备」忘记本机后，`adb devices -l` 立刻为空、`adb -s <IP>:<连接端口> shell` 报 `device not found`；面板点「刷新设备」后 `可用连接 0`、设备列表不再给可点条目（不残留假装可连的旧行）、无崩溃与错误弹窗；`已绑定` 记录（`23046RP50C · <设备标识>`）仍保留——撤销系统调试信任 ≠ 解绑助手，恢复使用必须回到开发者选项用配对码重新配对。
**T02 · 暂停（通过 · 真机 20:16–20:19）**：授权态点「暂停」后，面板控件只剩「立即停止」，状态行显示 `已暂停`；`adb shell uiautomator dump` 读手机 UI 树（`FLAG_SECURE` 只挡 `screencap`、不挡无障碍树）证实手机同步显示 `已暂停`、剩余 12:07、说明「自检已停用，仅保留心跳。继续使用需停止、重连并重新授权。」，可操作项只有「立即停止」，暂停期间手机端无任何新操作入口。截图取证为全黑符合预期：`MainActivity.kt:42` 常开 `FLAG_SECURE`（真机 `dumpsys window` 见 `fl=… SECURE …`，`screencap` 只留状态栏）。恢复路径按设计「暂停不可恢复」（README 前文「暂停不可恢复，停止消除通知」）：点「立即停止」后会话关闭，重连直接报「未获得有效助手身份，请在手机上打开助手并开启连接」，必须由手机重新「开启本次会话」并再次批准——授权不可被暂停续用。真机复核（20:21）：重开后连上，面板停在「已绑定，尚未授权」、无「运行链路自检」，即确实需要重新批准。
**T12 · 换配对码（通过 · 真机 20:37–20:41）**：撤销信任后开启无线调试会给出新配对码与新配对端口，旧码与旧端口失效。面板里先填错误码 `000000` 点「配对」→ 横幅 `配对失败，请重新检查配对端口与手机显示的配对码`（可读、不崩、不误报成功）；使用正确码后同一配对握手经 `adb pair <IP>:<配对端口>` 返回 `Successfully paired`（面板端第二次点按因输入框未清空而拼接了两次输入，属自动化输入时序问题，非产品缺陷，面板正向配对路径已在 T01 实测通过）。连接地址一栏也做了反向用例：填已失效的连接地址（mDNS 残留记录）点「连接并查找」→ 横幅 `连接失败，请检查无线调试是否开启并使用连接端口而非配对端口`；填当前连接地址后 `adb connect` 成功、面板「刷新设备」回到 `可用连接 1`，设备行可点。要点：配对端口 ≠ 连接端口，面板把二者分成 A/B 两段填写正是为了让这条错误可解释。
**T12 · 重启手机（通过 · 真机 20:44–20:55）**：冷重启后 `adb devices` 只剩一条 `<IP>:<连接端口> offline` 的残留、`adb mdns services` 清空（无线调试默认关闭，无端口被广播）；面板「刷新设备」把残留行渲染成置灰不可点并写明「离线，请重连」（`d.available=false` 分支），不假装可连。首次刷新时标题却显示 `可用连接 1`——计数用的是 `data.devices.length`（含离线行），已修：`ui/main.jsx:32` 改为 `data.devices.filter(d => d.available).length`，重建后离线行不再计入。随后 `adb kill-server`/`start-server` 让残留行消失，面板变为 `可用连接 0` + 「未发现设备。检查数据线或无线调试，再刷新。」——重启后的「什么都没做」状态有明确可读原因，无静默空列表。助手侧：重启后开启无线调试（新连接端口 `<IP>:<新连接端口>`，配对记录存活、无需重新配对）连上，`content call … --method identity` 返回 `Result: Bundle[{}]`——会话随进程消失，旧授权没有跨重启留存，必须重新「开启本次会话」并再次批准。补充两项沿线发现并在真机确认的修复：① 设备列表对同一台手机去重——重启后 ADB 会同时列出 mDNS 传输名 `adb-…._adb-tls-connect._tcp` 与自动连上的 `<IP>:<新连接端口>`，面板曾显示两行 `可用连接 2`；现 `lib/adb.js` `parseDevices()` 在存在同型号（`model` 非空且相同）的 IP:port 传输时丢掉 mDNS 别名行，真机复核回到单行 `可用连接 1`，新增单测（`test/adb.test.js`）固定该行为，`npm test` 22 通过。② 授权未跨重启：重启后重新开启会话、面板选设备 → 核验助手 → 「连接助手」，面板停在 `已绑定，尚未授权`（3 授权自检，15 分钟倒计时，需「向手机申请自检」由手机批准），证明确实没有旧授权残留；点「立即停止」后横幅 `会话已停止，本次授权已清除。`。
**T03 · 手机停止（通过，观察窗法）**：保持电脑面板挂载不动、仅手机操作（开启本次会话→连接→点停止），60 s 观察窗后读面板：会话控件消失、横幅 `会话已停止，本次授权已清除。`、向导回第 1 步、设备取消选中、「已绑定」保留。因面板全程未卸载，该停止归因于手机端。局限：结束横幅文案对手机/电脑/卸载三种原因相同（P1 结束原因已按序列号留存但未在横幅区分），≤6 s 失联窗口未逐帧计时；建议横幅显示具体结束原因以便验收归因。

**改进 · 结束原因区分（已实现 + 单测 + 重新构建）**：针对上条局限，把三种停止在协议/控制器层分开并落到横幅文案——`lib/session.js accept()`：收到对端 `stopped` 时若本端不在 `stopping` 相则记 `peer-stopped`（手机主动停止），否则仍为 `stopped`（本机停止获手机确认）；`lib/studio.js` 看门狗缺席 ≥30 s 自动停止前置 `autoStop`，`end()` 按 `autoStop` 映射为 `panel-left-timeout`（已授权会话离开超 30 s）/ `panel-left`（未授权会话离开即结束）；`ui/messages.js outcome()` 新增 `peer-stopped`／`panel-left`／`panel-left-timeout`／`unloaded` 四条中英文案。新增 `test/session.test.js`（fake transport 驱动 `accept`）与 `test/studio.test.js` 的 panel-left／manual-stop 对照用例，`npm test` 20 通过；`npm run build` 重新产出 client.js；Host 侧 lib 改动需重启 DSH 生效。

**缺陷修复 · 面板离开被误判为用户停止（真机取证 → 修复 → 真机复核通过）**：真机复跑「切到其他面板 35 s」时横幅仍是笼统的「会话已停止」，与单测结论不符。加装本地结束账本（`%TEMP%\dsh-android-studio-end.log`，每次结束记 `reason / autoStop / 结束时所处阶段 / stop 调用来源 / 面板缺席时长`，不含任何凭据）后取证：`{"reason":"stopped","autoStop":false,"from":"stopping","stopVia":"absent","absentMs":90}`。根因是 `studio.js abandon()` 只对 `active` 相调用 `pause()`，会话尚未进入可暂停阶段（实测为 `bound`）时走另一支直接 `stop()`，而该路径**未置 `autoStop`**，于是 `end()` 把它归为普通 `stopped`——看门狗 30 s 分支本身正确，但真机上通常轮不到它。修复：`abandon()` 在该分支同样置 `active.autoStop = true`；`session.stop()` 增加 `via` 参数（`ui`／`absent`／`auto`）并记入 `session.stopVia`，`session.finish()` 保留 `endFrom` 供账本追溯。新增 `test/studio.test.js`「离开发生在可暂停之前仍算 panel-left」，`npm test` 21 通过。

- ③ 手机端主动停止（20:14）：连接后由手机按「停止」→ 横幅「手机已停止本次会话，授权已清除。」，账本 `reason:"peer-stopped", from:"bound", stopVia:null` ✅。至此 `stopped`／`peer-stopped`／`panel-left`／`panel-left-timeout` 四条结束路径均已在真机复核。真机复核（20:01）：切走 40 s 后横幅为「面板离开超时，会话已停止，授权已清除。」，账本 `autoStop:true, stopVia:"absent"` ✅。另确认「未获得有效助手身份」非缺陷：会话停止后 `adb shell content call --uri content://dev.dsh.androidassistant.identity --method identity` 返回空 `Bundle[{}]`，手机端不再公布端口/指纹，必须重新「开启本次会话」（点后约数秒注册延迟，过早连接会失败一次）。
**细化 · 面板离开的两档语义（真机 20:09–20:10 复核通过）**：手机端在授权前看到的「电脑端已结束会话」是本端立即发 `stop` 的结果（助手 `Protocol.kt:216` `"stop" -> finish("stopped","电脑端已结束会话。")`），不是手机自行判断。能否换 30 s 宽限取决于阶段，故横幅按真实路径分两档：未授权（`bound`／`requesting`）离开即结束 → `panel-left`「电脑端已离开，会话已结束，授权已清除。」；已授权（`active`）离开先发 `paused`，30 s 后才停止 → `panel-left-timeout`「电脑端离开超过 30 秒，会话已停止，授权已清除。」。实现：`abandon()` 记 `autoStop: 'gone'`，看门狗记 `autoStop=''timeout''`，`end()` 据此映射，`ui/messages.js` 两档文案。真机两步复核：① 未授权切走 3 s →「电脑端已离开…」，账本 `stopVia:"absent", absentMs:68`；② 授权 `active` 后切走 8 s 回来仍在暂停态（无结束横幅），再切走 40 s →「电脑端离开超过 30 秒…」，账本 `stopVia:"auto", absentMs:30326`。`npm test` 21 通过。

### 8.2 V0.2a 低频预览（2026-12-27，25060RK16C）

**旧版问题**：手机只提示返回 Android 版本与自检结果，电脑却能自动取图并发送输入。0.2.0 改为按手机确认的范围限制主机操作。以下是旧版记录，不代表新版已经通过真机验证。

在明确同意预览和控制的测试设备上，保持面板可见。自动刷新每 4.5 秒尝试取一帧，传输另需时间，也可手动刷新。点击或拖动预览用于点按或滑动；发送文字前先聚焦手机输入框。坐标有效期为 10 秒。

实测助手在前台时因 `FLAG_SECURE` 只见状态栏。通过面板点「主页」后，手机前台切换到桌面，预览恢复为 1280×2772 竖屏，时钟随后自动更新。其他黑帧原因未确认。面板点按图标未观察到应用打开；滑动、返回和文字输入尚未验证通过。会话随后显示助手失联、授权撤销。

### 8.3 0.2.0 分级授权验收

离线测试：56 项 Node 测试、2 项 Node ↔ JVM 测试和 18 项 Android JVM 测试通过。互通测试使用发布构建的 Kotlin 协议类及模拟按钮，不代表真机界面验收。

使用同签名新版 APK 并重载 Host、刷新浏览器后，按以下顺序分别建立新会话。由手机持有人核对范围并亲自批准或拒绝。请使用不含敏感信息的测试设备。

1. 默认仅自检：只出现自检，不出现画面或输入；拒绝后不进入授权态。
2. 仅预览：手机切回桌面后可见快照，不能通过画面、按键或文字操作。暂停后画面消失，旧凭证不可用。
3. 预览并控制：在离线测试页面确认点击、拖动、主页、返回和文字；手机通知应显示范围，停止后不得继续取帧或派发输入。
4. 切换范围、重连或到期后不得沿用上次同意。旧 APK 应被新版主机拒绝，不能自动降级或覆盖安装。

### 8.4 V0.2a 实时投屏与接管（实现 + 离线验证，真机待复核）

低频快照每帧约 2 秒，无法用来操作界面。实时投屏改用 `adb shell screenrecord --output-format=h264 --bit-rate 30000000 --size <W>x<H> --time-limit 170 -` 直出 H.264 基本流，浏览器用 `WebCodecs` 的 `VideoDecoder`（`optimizeForLatency`）解码到 `<canvas>`；服务端不转码、不落盘、残留缓冲不超过一个背压窗口（`highWaterMark` 256 KiB）。一段流最长约 170 秒，到点由客户端续接下一段，续接时画面中部短暂显示「正在续播…」。

**帧率（V0.6 调整）**：原生分辨率（如 2880×1800）编码加解码要吃掉大半时间，实测只有十几帧。现在每段开流前读一次主屏几何（会话里已经读过就直接复用，省掉一次 dumpsys 往返），把长边等比压到 1280（720p 档，宽高对齐 8），码率提到 **30 Mbps**：720p 档在 8 Mbps 下一翻页就发虚，30 Mbps 基本看不出压缩痕迹；链路撑不住时 `screenrecord` 自己会阻塞在写上，表现为帧率下降而不是花屏。方向变了页面会重开一段，尺寸随之换成新的长宽比，不会拉扁。

解码侧以前有两条会把整块投屏打掉的路径，现在都改成了「不丢流」：一是访问单元队列超过 10 就直接抛错（`screenrecord` 一次 flush 常常就是几十个访问单元，开流那一两秒必然触发，表现为「点了投屏一两秒后画面消失」），改成背压——解码器落后就 `await` 等它，等待期间停读，TCP 自然把压力回给 `screenrecord`；二是 120 ms 静默就 `flush` 把缓冲里那截可能就是半帧的数据当一帧交给解码器，截断的关键帧会让 `VideoDecoder` 直接进入 error 状态，现在只发射「看到下一个 NAL 起始码、确定完整」的访问单元。取流本身仍有兜底：中断时原地重连最多三次（显示「画面中断，正在重连…」），三次都失败才降级回截图模式，并把具体原因写在那行提示里。截图模式的自动刷新从 4.5 秒收紧到 2 秒——它仍只是诊断通道，要流畅操作请用实时投屏。

**2026-12-28 修掉的真凶（浏览器一直报 `Decoding error.`）**：取流用的是 `adb shell -T screenrecord …`，而 Windows 上的 `adb shell` 以文本模式输出，会把码流里每个 `0x0a` 翻成 `0x0d 0x0a`——一帧 100 KB 就被插进 400 多个 `0x0d`，SPS 从 `… 6d 0a 13 50` 变成 `… 6d 0d 0a 13 50`，`VideoDecoder` 连第一个关键帧都吃不进去。`-T` 只关掉 PTY，不做换行转换；换成 **`adb exec-out`** 才是原始字节（截图一直是 `exec-out screencap`，所以只有投屏中招）。定位方法值得记住：把服务端真正发出去的字节落盘成文件，再用同一个 `ui/avc.js` 在普通页面离线回放，能复现同一个错误就说明与页面环境无关；把两份文件逐 NAL 一比，多出来的 `0x0d` 一目了然。现在 `test/adb.test.js` 的命令断言里直接钉住了 `exec-out` 和含 `0d 0a` 的原始字节。

**输入**：投屏画布上的点按（位移 < 24 px）、长按（原地按住 ≥ 600 ms，发送同点 900 ms 滑动）、拖动（280 ms 滑动）、滚轮（垂直四分之一屏、160 ms、250 ms 节流）分别走 `videoGesture` / `videoHold` / `videoWheel`，并校验流 ID、画面年龄 ≤ 10 s、坐标 4 位小数。坐标不再按开流时的尺寸换算，而是在派发前重读 `dumpsys window displays` 的 `cur=` 与 `mRotation=`，按**当前**几何映射：手机在取帧后转过方向时，这一次操作被拒绝并记下新几何，页面收到「屏幕方向已变化」即重新开一段流，下一帧到位后同一位置的点按就能命中——旋转不再需要用户手动退出投屏。返回 / 主页 / 最近 / 回车与文字输入在投屏态仍可用，但与手势互斥（正在执行触控时拒绝），避免把一次手势劈成两半。

**截图导出**：`保存截图` / `保存当前画面` 只在用户点击时把已在浏览器内的画面重编码为 PNG 并触发下载（`dsh-phone-<时间戳>-<宽>x<高>.png`），服务端不写文件、不新增凭证，`blob:` URL 在 1 秒后释放。

**离线验证**：`npm test` 119 项通过，投屏相关用例覆盖 SPS 解析与 access unit 切分、8 MiB 帧上限、解码积压拒绝、续流间隔与「仅按请求续流」（`a requested restart reopens one segment and keeps a single owner`）、取流命令必须是 `exec-out` 且原始字节含 `0d 0a` 时不被改写、三类实时手势的坐标换算与拒绝分支（`live hold presses in place and the wheel scrolls a quarter screen`）、旋转后几何重同步（`a rotated phone re-syncs live geometry instead of ending the stream`）、投屏态禁止快照式输入但放行按键、撤销租约即断流、截图导出的文件名与空帧拒绝。

**尚未真机确认**：首帧延迟与操作手感、横竖屏切换后的一次性失败与自动续播、长按与滚轮的命中效果、导航键在投屏态的实际回弹、`保存截图` 的落盘位置。这些需按 §8.3 的授权流程在测试设备上逐项记录，未记录前不得对外声称已通过。

### 8.5 V0.3 录屏导出（实现 + 离线验证，真机待复核）

快照面板的 `录制 15 秒` 调用 `record` 操作：手机端执行 `screenrecord --bit-rate 4000000 --time-limit 15 /sdcard/dsh-<8 位>.mp4`，结束后 `stat` 取字节数、`adb pull` 拉回本机临时目录 `dsh-android-studio-records/<会话前 8 位>-<8 位>.mp4`，**无论成功与否**都 `rm -f` 删除手机上的副本。录制与投屏互斥（同一时刻只允许其一），录制期间界面只显示一个阻塞中的按钮，不提供取消——服务端会等片段写完。

下载走 `GET /api/android-studio/record?file=<名字>&key=<设备 key>`：文件名必须是 `basename`、必须在本会话录过的清单里、必须以 `${sid.slice(0, 8)}-` 开头，否则得到「录制文件已清理，请重新录制。」；会话结束（停止、暂停、面板离开）时清单与本地文件一起清理。会话超时可录制 1–180 秒，面板固定 15 秒。

**离线验证**：`record` 的写/拉/删三步与 `stat` 尺寸、1–180 秒边界、非法路径、空文件落盘（「录制文件为空，请确认手机屏幕已点亮」）、与投屏的双向互斥、拉取失败时清理手机副本并清空 `recording` 标志、下载的文件名/会话前缀/错误 key 与路径穿越拒绝，均有单测（`V0.3 录屏：手机写文件、拉回本地并删除手机副本` 等三例）。实机需确认 `screenrecord` 在目标机型上的编码可用性与 15 秒产物大小。

### 8.6 V0.3 应用与文件（实现 + 离线验证，真机待复核）

面板的「应用与文件」折叠区：应用列表需要「画面预览」或更高的范围，启动、停止、卸载、安装与文件导出需要「操作控制」。列表来自 `pm list packages -3`；启动走 `monkey -p <包名> -c android.intent.category.LAUNCHER 1`，停止走 `am force-stop`，卸载走 `pm uninstall --user 0`（`Success` 之外一律报「卸载未成功」）。安装只接受插件 `apk/` 目录内、≤ 64 MB、文件名无路径的 `.apk`，安装后刷新清单。文件导出只允许 `/sdcard/Download`、`/sdcard/DCIM`、`/sdcard/Documents` 下的文件，≤ 20 MB，落到临时目录 `<会话前 8 位>/`，随会话结束清理；下载走 `GET /api/android-studio/file?file=<名字>&key=<设备 key>`，与会话和文件名白名单绑定。

**离线验证**：包名与路径注入拒绝、64 MB 与 20 MB 上限、空文件、卸载后本地列表同步、下载路由的文件名/会话校验，均有单测（`test/adb.test.js`、`test/studio.test.js`）。真机需确认 MIUI 的安装确认框、卸载确认框与 `/sdcard` 路径兼容性。

### 8.7 V0.4 模型工具（实现 + 离线验证，真机待复核）

插件注册九个 Host 侧工具，与面板共用 `Studio` 的会话、授权与手机确认，没有独立后门：

| 工具 | 作用 | 需要的范围 |
|---|---|---|
| `android_status` | 是否已连接、阶段、范围、旋转与前台应用、插件内安装包 | 无（未连接时返回提示而不抛错） |
| `android_screen` | 截一张 PNG 写入 `<tmp>/dsh-android-studio-files/` 并返回路径、分辨率、旋转、前台 | 画面预览 |
| `android_ui` | `uiautomator dump` 后解析文字/描述/id/位置/可点击性，支持按文字过滤，节点上限 500 | 画面预览 |
| `android_input` | tap / swipe / long / wheel / text / key / node（按文字命中控件中心） | 操作控制 |
| `android_app` | list / launch / stop / uninstall / install（只认 `apk/` 目录） | list 需预览，其余需控制 |
| `android_file` | 从共享目录取回文件到临时目录 | 操作控制 |
| `android_log` | 抓 logcat 写文件，统计崩溃 / ANR / 权限 / 网络行数 | 操作控制 |
| `android_perf` | 指定包名的性能：`mode=snapshot` 读 PSS、CPU、渲染帧与帧耗时分布；`mode=startup` 实测冷启动；`mode=trend` 连采四次内存 | 操作控制 |
| `android_case` | 跑 `cases/` 里的回归用例，返回逐步结果与报告路径；不传 `file` 则列出可用用例 | 操作控制 |
| `android_evidence` | 把本次会话的证据（截图、日志、报告、差异图 + 现场日志 + state.json）打成一个 ZIP，返回文件名与下载路径 | 操作控制 |
| `android_report` | 取回本次会话最近一次用例报告（结论、逐步结果与截图证据），不重复执行 | 操作控制 |

工具在 Host 进程内直接调用 `Adb`，不经过浏览器；`android_screen` 的 PNG 与 `android_log` 的文本只落在本机临时目录，随会话结束清理。UI dump 写到 `/sdcard/dsh-ui.xml` 读取后立即删除。

**离线验证**：`test/tools.test.js` 5 组用例覆盖工具表完整性（十个名字与 JSON Schema 形状）、未连接提示、截图渲染、节点过滤、五种输入、参数拒绝、应用管理、文件与日志、性能与用例、只授权预览时的拒绝。真机需确认 uiautomator 在 MIUI 上的可取性、节点命中准确性、`monkey` 启动与 `pm uninstall` 的确认框行为。

### 8.8 V0.5 排查与报告（实现 + 离线验证，真机待复核）

面板的「排查与报告」折叠区：抓取 100–5000 行 `logcat -d -v threadtime`（可带过滤词，`^[\w.:/-]{1,64}`，可限定最低级别 V/D/I/W/E/F），服务端一次遍历归类为崩溃（`FATAL EXCEPTION` / `AndroidRuntime`）、ANR（`ANR in`）、权限（`Permission Denial` / `SecurityException` / `EACCES`）与网络（`ECONNREFUSED` / `ECONNRESET` / `ETIMEDOUT` / `NetworkOnMainThread`），日志写到 `<会话前 8 位>/logcat-<时间>.txt` 并可下载。性能读取指定包名的 `meminfo`（TOTAL PSS）、`gfxinfo`（rendered / janky / p95）、`gfxinfo framestats`（帧耗时 P50/P90/P99，至少 5 帧才报）与 `dumpsys cpuinfo`（进程 CPU 占比）；另有「测启动耗时」（`am start -W` 的 TotalTime/WaitTime，只按需实测一次）与「内存趋势」（连采四次 PSS）两个按钮。会话建立时还会顺手读一次设备信息（Android 版本、API、电量、剩余存储，缺项显示 —）。「生成诊断报告」把会话、设备、日志统计、性能与用例结论在页面内拼成 Markdown（`dsh-diagnose-<时间>.md`）由浏览器直接下载，不发额外请求。

同一折叠区还能直接跑一份写在插件 `cases/` 目录里的回归用例（`android_case` 工具，或面板里的用例下拉框）：用例是 `{ "name": "...", "params": {...}, "steps": [...] }`，支持 `launch / stop / wait / tap / long / swipe / text / key / node / screenshot / expect` 十一种动作；字段写错（比如给 `tap` 写 `toX`）会直接报错而不是静默少做一步。用例最多 40 步，任何一步失败立即停下、其余步骤标记 `skipped`，逐步结果写成 `report-<时间>.json` 落到会话文件目录，可下载、随会话结束清理。

报告结论固定四种：`passed`（全部执行且断言成立）、`failed`（断言不过）、`blocked`（没连上、会话结束、授权失效或超时——重连后可接着跑）、`cancelled`（面板上按「取消」，已跑完的步骤保留）。`screenshot` 步骤的图落在会话文件目录，文件名列进报告的 `evidence` 并在面板上直接可点；报告可以用 `android_report` 工具或面板「查看上次报告」回取，不必重跑。仓库自带 `cases/smoke.json` 作为样例。

**离线验证**：日志（落盘、行数与过滤词与级别拒绝）、性能（PSS/CPU/帧耗时）、设备信息、启动耗时、内存趋势、用例（清单、执行报告、截图证据、路径穿越拒绝、报告回取）在 `test/studio.test.js`，工具表完整性、`android_log` / `android_perf` / `android_case` / `android_report` 渲染在 `test/tools.test.js`，用例校验、四种结论与取消在 `test/cases.test.js`，截止 V0.5 合计 97 例。真机需确认长日志在慢链路上的耗时、`gfxinfo` 与 `framestats` 在目标机型的字段、`df -k /data` 的挂载点写法，以及用例执行时的实际手感。

### 8.9 V0.6 用例库、版本号与性能曲线（实现 + 离线验证，真机待复核）

「用例库与回放」折叠区把 `cases/` 从只读变成可维护：面板里可以选一份现有用例、改名字、增删步骤、换动作（十种动作各有固定的字段表单，坐标与时长只收数字），保存时先由面板的 `caseSave` 把整份 JSON 交给 Host，Host 再用与执行同一条 `plan()` 校验并**规范化后写盘**——写错的字段、超过 16 KB 的正文、跳出 `cases/` 的文件名都会被拒绝，磁盘上不会留下半份文件。读回（`caseRead`）走同一条校验，编辑器看到的是规范形态；删除（`caseDelete`）只删 `cases/` 下一层的 `.json`。面板与工具的授权门是同一套：这三件事都要控制权。

运行历史（`caseHistory`）在会话内留最近 20 次结论——时间、用例文件、四种结论之一与 `passed/total`，每条都带报告文件名，面板上可以直接下载对应报告，或「回放」把同一个用例再跑一遍（新的报告、新的历史条目，不相对于旧报告做断言）。历史挂在会话上，会话结束随文件一起清除，不落盘。

历史列表上方多两个控件。左边是筛选：**全部运行 / 只看失败 / 只看当前用例**（第三个选项只在用例下拉框选了一份时才出现），只影响列表显示，不动数据。右边是两次运行的对比（`caseCompare`）：选一次更早的运行当基准，「与最近一次对比」把两份报告按文件名读回来逐条对账——每一步落在四种状态之一：`same-pass`、`same-fail`、`fixed`（由失败转通过）、`broke`（由通过转失败），步数变多/变少记 `added`/`removed`，每步给出两次耗时与差值。参数不同会单列一行提醒：同一份用例换了参数，结果不一样往往是参数先变了。结论、参数与每一步都对得上时直接写「两次一致」。对比只读历史，不产生新的运行。

应用列表每行加了标识块（包名散列出的固定色块 + 末段两个字母）与版本号：`读取版本号` 按钮触发一次 `dumpsys package`，Host 按 `Package [...]` 分块解析 `versionName`，只保留第三方包名（最多 400 个），`npm` 侧不做逐包 `dumpsys`（几十次往返在无线调试上会卡住面板）。没有 `versionName` 的包不显示版本，不编造。

「排查与报告」里的性能读数现在会累积成曲线：每次「读取性能」记一个 PSS/CPU/帧 p95 点，每次「内存趋势」把四个采样点一起记入（CPU 记 null，不冒充实测），同包名的采样连成折线，面板显示首末区间与净变化。每个会话最多留 60 个点，超出丢弃最旧的；曲线只画当前包名，混入别的应用就看不出趋势。另外 `uiautomator dump` 失败会重试一次（MIUI/HyperOS 在界面切换时常第一次超时），取消信号仍然立刻生效、不会被重试吞掉。

**离线验证**：用例库的保存/读回/删除/坏内容与路径穿越拒绝、应用版本一次往返解析、性能历史的累积与 60 点上限、用例历史、断言的三种 kind 与「不出现即失败」在 `test/studio.test.js` 与 `test/cases.test.js`；`dumpsys package` 的块解析与 dump 重试在 `test/adb.test.js`。全库合计 119 例，`node --test test/*.test.js` 全绿。真机需确认：保存后的用例在目标机型上真的能跑（尤其 `node` 与 `expect` 在真机 dump 速度下的轮询手感），`dumpsys package` 在装有数百个应用的机器上的耗时，以及曲线在多次采样之间的刷新节奏。

### 8.10 V0.6 断言步骤（实现 + 离线验证，真机待复核）

用例的「通过」以前只等于「每一步都没报错」——点了、滑了就算过，点没点对地方、界面有没有变，报告里看不出来。现在加了一种断言步骤：

```json
{ "do": "expect", "kind": "text", "text": "保存成功", "timeout": 3000 }
```

`kind` 有三档：`text` 与 `node` 同义（等含该文字的控件出现），`absent` 等它消失（确认 loading 遮罩、错误提示确实退场）。文字匹配与 `node` 步骤同一条规则——节点文字、可访问性描述或资源 id 包含该串即可。`timeout` 缺省 3000 ms，允许 200–15000。执行时按 250 ms 左右重试 `uiautomator dump`（一次 dump 本身要几百毫秒到一秒，实际节奏由 dump 决定），成立就记下耗时，到点不成立就让用例失败。

报告多两个键：顶层 `assertions` 是逐条明细（`{ index, kind, text, ok, ms, error? }`），`device` 是这次的机位（`serial`，会话握手有型号时带 `model`，不编造）。面板结论行下面多一句「断言 2/3」，失败的断言最多列三条原因；`android_case` 的返回摘要也带同样的计数。

两个刻意的设计：断言失败必须落成 `failed` 而不是 `blocked`，所以失败文案不写「超时」「取消」这类词（`lib/cases.js` 用这些词判断环境中断）；被跳过、没执行到的断言不进 `assertions`——没检查过的事不该在报告里显示成通过。

**离线验证**：`plan()` 对三种 kind、`timeout` 边界（100、20000、缺省 3000）与多余字段的拒绝，`run()` 的成功/失败/`absent` 断言明细与 `meta.device` 的有无，执行端在「首次 dump 即见到」「一直见不到」「先出现后消失」三种时序下的结论与轮询次数，都在 `test/cases.test.js` 与 `test/studio.test.js`。真机需确认：目标机型上一次 dump 的实际耗时决定断言能写多细，`absent` 在动画、键盘弹出时是否会误判。

### 8.11 V0.6 场景参数（实现 + 离线验证，真机待复核）

同一份用例经常要在不同场景下跑：同一个登录流程，换账号、换搜索词。以前只能复制一份文件改文字，改完就分叉。现在用例可以在文件里声明参数：

```json
{
  "name": "登录并搜索",
  "params": { "account": "qa01", "keyword": "耳机" },
  "steps": [
    { "do": "node", "text": "账号" },
    { "do": "text", "text": "{{account}}" },
    { "do": "expect", "kind": "text", "text": "欢迎 {{account}}" },
    { "do": "text", "text": "{{keyword}}" }
  ]
}
```

规则只有三条，但每条都为了让错误在保存时就暴露：

- 参数名 `^[a-z][a-z0-9_]{0,23}$`，默认值只能是字符串（≤120 字）、数字或布尔，最多 20 个。运行时数字与布尔按字符串替换——落到设备上的永远是文字。
- 步骤里的 `{{名字}}` 在 `plan()` 阶段就被替换掉。引用了没声明的参数直接报错，而不是把 `{{名字}}` 原样发到设备上。
- 覆盖值只能覆盖声明过的名字（`caseRun` 的 `params`、`android_case` 的 `params`、面板上参数输入框），多写一个就拒绝。

报告多一个 `params` 键，记下这次实际用的值（默认值 + 覆盖值合并后的结果）——同一份用例跑两组场景，看报告就知道是哪一组；没有声明参数的报告不出现这个键。面板的用例下拉框换成哪份文件，上方的参数输入框就换成它的默认值；编辑器只读地显示「本用例声明的参数」，保存时原样写回。

一个刻意的边界：参数只替换**字符串字段**（文字、断言文字、包名、动作名），数值字段（坐标、等待毫秒）不参与替换——`"wait": "{{ms}}"` 会被 `integer()` 拒绝，报错比一个「看起来能用、其实没换」的静默失败更好查。

**离线验证**：默认值与覆盖值的替换、数字/布尔转字符串、未声明引用与多余覆盖的拒绝、参数名与默认值的形状、`run()` 报告里 `params` 的有无，都在 `test/cases.test.js`；`caseRun` 端到端把覆盖值送进设备并写进报告在 `test/studio.test.js`。真机需确认：参数化的文字在输入法联想下是否仍按预期输入，以及 `dumpsys`/`uiautomator` 对同一段文字的表示是否稳定（决定 `absent` 断言能不能配上参数）。

### 8.12 V0.6 队列（实现 + 离线验证，真机待复核）

面板「用例库与回放」里的 **顺序跑全部**（`caseQueue`）把 `cases/` 里的用例按文件名顺序一份份跑：

```json
{ "total": 3, "ran": 2, "skipped": ["c-after.json"],
  "conclusion": "failed",
  "results": [
    { "file": "a-pass.json", "conclusion": "passed", "passed": 1, "total": 1, "report": "report-….json" },
    { "file": "b-fail.json", "conclusion": "failed", "passed": 0, "total": 1, "report": "report-….json" }
  ] }
```

规则三条：第一份不是 `passed` 就停下，后面的**不跑也不许编**（`skipped` 原样列出）；停下的结论沿用那一份的结论（`failed`/`blocked`/`cancelled`）；全部跑完才是 `passed`。汇总写一份 `queue-<时间戳>.json` 进会话目录，面板可下载，每份用例的报告照旧各自留着。队列中途点「取消」只停当前这一份，已跑完的结果留在汇总里。
每份跑过的用例也都会进会话的「运行历史」（与单份运行共用同一份记录，只留最近 20 次），点一下就能下载那一份的报告。
历史条目带 `via: "queue"` 标记，面板上显示成「队列 · 时间 · 文件」，一眼分得清是队列跑的还是一次单跑；队列跑完「查看上次报告」指向队列最后那一份（`report` 字段），不会停在上一次单跑。

**离线验证**：顺序执行、失败即停、未跑清单、汇总落盘与 `caseDelete` 之后的重跑，在 `test/studio.test.js`。真机需确认：连续跑多份时 `uiautomator dump` 的耗时波动会不会让某份的断言在超时边界上抖动。

### 8.13 V0.6 视觉回归（实现 + 离线验证，真机待复核）

面板「用例库与回放」里点 **对比最近两次**（`caseDiff`），把同一个用例最近两次**带截图**的运行按证据顺序逐张对比，输出每张的差异比例与一张差异图：

```json
{ "base": "report-2026….json", "next": "report-2026….json", "at": 1798000000000,
  "overall": 0.034,
  "pairs": [ { "index": 0, "ratio": 0.034, "changed": 5520, "total": 162000,
               "mismatch": false, "reason": "", "name": "diff-1-2026….png" } ] }
```

规则五条：

1. 只取最近两次带截图的运行；不足两次直接报「要跑过两次（都带截图）才能对比」，不拿别的运行凑。
2. 逐张按**步骤顺序**配对；两次张数不同以少的一组为准，多出来的那张不参与对比（报告里能看出张数差）。
3. 比较前把长边采样到 900 px：2880×1800 全量比较又慢又没意义，差异比例用采样网格算。单通道差 ≤ 8 视为噪点（合成器抗锯齿、轻微色差），不算回归。
4. 两次尺寸不同算**整体不一致**（`ratio: 1`、`mismatch: true`、`diff: null`），不硬凑像素；截图不是合法 PNG 也给出 `reason`。
5. 差异图 `diff-<序号>-<毫秒时间戳>.png` 落在会话目录里，未变化像素压暗、变化像素涂红，面板可下载。

文件名的时间戳从秒改成毫秒（`screen-`、`report-`、`queue-`、`diff-` 都用同一个 `stampName()`）：以前同一秒内连跑两次会覆盖同一份报告/截图，视觉回归立刻就能撞上。

**离线验证**：`test/png.test.js`（编码解码往返、坏 PNG 报错、同图 0 差异、单像素差异、尺寸不同）与 `test/studio.test.js` 的端到端（跑两次后对比、只跑一次报错、差异图可下载）。

**真机需确认**：状态栏时钟、电池、动画会让「0 差异」不可得，实机上先看稳定后的基线比例；要不要忽略状态栏区域（或按区域给不同阈值），等真机数据再定。

### 8.14 V0.6 限定范围探索（实现 + 离线验证，真机待复核）

面板「用例库与回放」里点 **探索运行**（`caseExplore`），把同一个 `cases/*.json` 当探索路径走：每落地一步**之前**先用 `uiautomator dump` 扫一遍当前界面，命中下面四类高风险特征就立刻停下、截图留证、把控制权交还人工：

| 类别 | 触发词（示例） | 为什么停 |
| --- | --- | --- |
| 支付 | 支付、付款、立即购买、确认订单 | 扣款不可逆，必须人来点 |
| 删除 | 删除、清空数据、卸载、格式化 | 数据不可恢复 |
| 权限 | 权限、允许、授权、始终允许 | 系统弹窗只能由人确认 |
| 会话 | 注销、退出登录、解除绑定 | 断开会话就得重新配对 |

规则四条：

1. **每一步都重新扫界面**，不复用「上次已授权」或上一次扫描的结论；`wait` 步骤不扫（它不产生动作）。
2. 扫描只看控件的 `text`/`desc`，不看资源 id——`btn_pay` 这种名字不能当成「到了支付页」。
3. 命中时把当前画面截成 `explore-stop-<时间戳>.png` 写进会话目录，报告 `explore.halted` 记下 `index/do/kind/text/file`，面板显示「第 N 步命中「支付」，已把控制权交还人工」。
4. 动作本身复用 `caseRun` 的同一套实现（`actStep`），所以点击/输入/断言的行为与普通运行完全一致；报告落 `explore-<时间戳>.json`，进同一条运行历史（`via: 'explore'`）。

**离线验证**：`test/risk.test.js`（四类命中、普通界面与纯资源 id 不误伤）与 `test/studio.test.js` 的端到端（走到「确认支付」停下并截图、低风险路径跑完 `passed`、历史记 `via: 'explore'`）。

**真机需确认**：风险词表是否够用（不同 App 的支付/删除文案差异大）、命中后交还人工的手感、探索路径本身是否需要更聪明的策略（现在只是按用例步骤走）。

### 8.15 V0.2a 会话保活（0.2.2，2026-12-28 真机定位）

**现象**：建立会话后打开别的应用（实测「红果短剧」`com.phoenix.read`），几十秒内会话中止，两端同时停。

**取证**：会话日志 `heartbeat gap 6010ms` → `session end reason=lost beat-gap=6012ms`；逐秒采样 `/proc/<pid>/stat` 显示切到重应用后 utime/stime 整段不涨（20 秒、30 秒两轮都是），手机 logcat 侧实测一次冻结 **65 秒、71 秒**（`DshAssistant: transport stalled 65367ms / 71462ms`）——进程被系统整体挂起，心跳线程跟着停摆。0.2.1 把容差放到 30 秒后仍然断，因为 30 秒盖不住 65 秒的冻结。

**为什么白名单没用**：`dumpsys deviceidle whitelist` 里有助手、`am get-standby-bucket` 已是 10（ACTIVE）、`appops RUN_IN_BACKGROUND` 也已 allow，进程照样被冻；系统日志给出了原因——`MiSensorServiceImpl: PowerKeeperSensor stop iUid:10289 but app has Controlled`，即助手在 MIUI 自己的「受控应用」名单里，AOSP 那套白名单对它无效。唯一的开关是系统设置里该应用的**省电策略 = 无限制**。

**改动（0.2.2）**：

1. 两端静默容差 30 秒 → 5 分钟：`lib/session.js` 的 `SILENCE = 300000`，手机侧 `Protocol.kt` 的 `TIMEOUT = 300_000L`。冻结多久都不再误判断线，切回前台自动恢复。
2. Host 侧只观测不误杀：静默超过一个心跳周期记 `[dsa] heartbeat stalled <ms>`，恢复记 `heartbeat resumed after <ms>`；日志行统一带 ISO 时间戳，方便和 logcat 对齐。
3. 授权生效时自动降干扰：`Adb.power()` 依次执行 `dumpsys deviceidle whitelist +<包名>`、`am set-standby-bucket <包名> active`、`appops set <包名> RUN_IN_BACKGROUND allow`，失败只记 `[dsa] power guard partial`。
4. 新增 `powerSettings` 操作（控制权下可用）：`Adb.powerSettings()` 用 `android.settings.APPLICATION_DETAILS_SETTINGS` 深链把手机推到应用详情页，用户在那里把省电策略改成「无限制」。面板截图按钮行多了「省电设置」，失效文案也改成「点面板上的『省电设置』」。
5. 手机侧保留 `Log.i("DshAssistant", "transport stalled <ms>")`，冻结时长在 logcat 里可直接读。
6. 用例 131 → 132：静默用例改用真实量级（70 秒存活、5 分钟才失联），新增「省电设置只跳转不下判断」。

**真机仍需确认**：把省电策略设成「无限制」后打开重应用停留 1 分钟，会话是否一直存活、切回后投屏与取帧是否自动恢复；以及不设「无限制」时冻结再久也不再误判断线。

### 8.16 面板离开不再暂停或结束会话（0.2.2，2026-12-28 按用户要求解耦）

**要求**：切走电脑端面板（换标签、看别的页面）不该让会话暂停或结束。

**旧行为**：面板卸载发 `leave` → `Studio.abandon()` 对 active 会话 `pause()`，未到 active 的直接 `stop('absent')`；看门狗在缺席 30 s 后 `stop('auto')`，账本记 `panel-left` / `panel-left-timeout`。会话寿命被绑在页面上。

**新行为（本轮）**：

1. `Studio.abandon()` 只记 `absent` 时间戳，不调 `pause()` 也不调 `stop()`；`watchdog()` 不再有 30 s 宽限后的自动停止。
2. 面板回来时 `status` 清掉缺席标记，会话照旧可用，向导不再退回第 1 步。
3. 租约改为**不限时**：`SCOPE.ttl` 从 900 改成 0，`Session.accept()` 与授权受理都把 `until` 设为 `Infinity`，所以只要手机还连着，会话不会因为时间自然到期（面板显示「不限时」）。真正结束只剩三条路：手机端停止、电脑端显式停止、插件卸载。
4. 面板重新挂载后**能把会话接回来**：`view` 是每次挂载新生成的 UUID，旧面板卸载后新面板的 status 会带着新 view 进来。新增 `Studio.adopt()`——当会话的 `absent` 已置位（旧面板明确离开或静默超过看门狗阈值）时，新视图直接接手；旧面板还在发 status 时 `absent` 为空，仍只给「仅可紧急停止」的并发表情。
5. 用例 132 → 135：`T03` 两例改写成「离开面板不暂停、不结束、只记时刻」，新增「心跳持续一小时也不到期」「面板重挂载能接回会话」「老面板还在时抢不走」。

**权衡**：授权不再随页面消失而失效。安全性由三处兜底——手机端常驻通知可随时停、电脑端「立即停止」、插件卸载即结束；手机端心跳一断（失联）也仍然会结束并清除授权。

### 8.17 投屏里点屏幕报「请求格式不正确」（V0.2，2026-12-28）

**现象**：实时投屏时单击画面，面板提示「请求格式不正确。」，手机没反应；按键、文字输入正常。

**根因**：主控端 `validate()` 要求每个字段都是字符串（`typeof body[key] !== 'string'` 就整条拒绝），而面板的点击/滑动把归一化坐标当数字发（`send('tap', { nx: round(pos.nx), ny: round(pos.ny) })`，`round()` 返回 number）。`duration` 在长按分支里恰好写成了 `'900'`，所以同类操作表现不一致，排查时容易被误导。

**修法**：在唯一出口处统一收敛——`ui/use-studio.js post()` 把 params 里的原始值转成字符串后再发（对象原样透传，`caseRun` 的 `params` 不受影响），调用点不必各自记得 `String()`。主控端保持严格字符串契约不变。

**可观测性**：`lib/studio.js validate()` 拒绝请求时打一行 `[dsa] rejected <op>: fields=… bad=…`，把出问题的字段名写进日志，下次不用靠猜。

**验证**：构建产物 `client.js` 145368 B；单测 135 例仍全过（该缺陷只在浏览器与服务端交界处，属打包后的行为，靠重建 + 真机复测覆盖）。

### 8.18 投屏手势：点击被拒 + 长按/滚轮误报方向变化（V0.2，2026-12-28）

**现象**：实时投屏时单击报「请求格式不正确。」；长按、滚轮滑动报「屏幕方向已变化，请等画面刷新后再操作。」。截图模式下点击、按键、输入均正常。

**两个独立缺陷**：

1. **点击缺字段**：`ui/live.jsx` 只在拖动时补 `tx/ty`，原地点击只发 `nx/ny`，而主控端 `videoGesture` 的字段表要求 `tx/ty` 齐全，整条请求被判格式错误。日志现在能看到根因：`[dsa] rejected videoGesture: fields=view,op,key,sid,stream,width,height,nx,ny bad=tx,ty`。修法：点击也发终点（终点=起点），`videoHold` 保持自己的字段表不多塞。
2. **尺寸拿错基准**：`dispatch()` 用「手势帧尺寸」和 `dumpsys display` 的真实分辨率做**全等**比较，但 `screenrecord --size` 会把画面缩小（这台平板真实 1800×2880，投屏 800×1280）。于是每一次长按/滚轮都被判成转向。修法：归一化坐标与像素无关，改为**比宽高比**（差值 > 0.02 才算转向），几何仍以 `current` 为准，坐标映射不变。

**验证**：新增用例「投屏画面被缩过时按宽高比判方向，手势仍落到真实屏幕坐标」（1800×2880 屏 + 800×1280 画面 → 中心点映射到 900,1440；真转向才拒绝），136 例全过；`client.js` 重建为 145383 B。

### 8.19 手机授权去掉时限（V0.2，2026-12-29）

**需求**：手机上「已授权人工控制 · 预览 + 人工输入 · 15 分钟」的倒计时不要了——只要还连着，授权就一直有效。

**改动**：协议字段 `ttl` 语义扩成「0 = 不限时」。

- 电脑端 `lib/session.js`：`SCOPE.ttl` 900 → 0；新增 `deadline(at)`（0 时返回 `Infinity`），授权受理与心跳续期都走它；`snapshot().remaining` 在不限时返回 `null`。
- 面板：`clock()` 收到 `null` 显示「不限时」，会话标题去掉「 · 15 分钟」，说明文案改为「一直有效到你停止」；投屏「复制给 AI」的摘要同步显示「不限时」。
- 手机端 `Protocol.kt`：`TTL = 0L`，`NO_DEADLINE = Long.MAX_VALUE`，`valid()` 跳过截止判断；数字解析允许 0（`seq`/`ref` 仍由相等性校验兜住）。界面去掉倒计时文案，`state.until == Long.MAX_VALUE` 时显示「授权不限时，直到你点『立即停止』」；通知文案改为「当前授权（不限时）」。
- 手机 APK 0.2.3（versionCode 5，sha256 `ca6ce060…`）。

**仍然保留的时限**（与授权无关，别误删）：配对/绑定同意窗口 60 s、手机端核准申请窗口 60 s（`APPROVAL`）、请求与停止回执上限 900 ms、心跳静默 5 min。换句话说：**能点「立即停止」就随时能停，但不点就一直有效。**

**验证**：电脑端 136 → 137 例（新增「授权不限时：面板拿不到剩余秒数，只有停止或失联能结束会话」）；Android 单测改写两例（`onlyPingsKeepTheConnectionAlive`、`authorizationNoLongerExpiresWithTime`）全过；`client.js` 重建为 145398 B。

### 8.20 整机电量与流量进性能读数（V0.7 前置，2026-12-29）

**需求**：只报应用自身的 PSS/CPU 看不出「是不是在烤机」，补上整机电量与温度、整机流量。

**改动**：

- `lib/adb.js perf()` 多发两条命令：`dumpsys battery`（`level`、`temperature`，后者是十分之一摄氏度）与 `cat /proc/net/dev`（逐接口累计字节，`lo` 不计，其余求和）。二者缺失时字段为 `null`，不编造。
- 返回对象新增 `battery: { level, temperatureC } | null` 与 `net: { rxBytes, txBytes } | null`；应用自身指标与整机指标在面板上分别标注，避免读成「这个应用耗了 87% 电」。
- `lib/studio.js` 的 `recordPerf()` 把电量、温度与累计流量一并记进会话曲线（仍上限 60 点）。
- 面板：性能读数行追加「整机电量 87% / 32.4 °C」与「整机流量 ↓x ↑y」；速率由**最近两次采样**的累计字节差除以时间差得出（`ui/preview.jsx` 的 `rate()` 只做单位换算），单次读不出速率就不显示。诊断报告的性能行同步带上这两项。
- 流量是整机口径：同一台机器上别的应用也在收发，读数只能看量级，不能归因到目标应用。

**验证**：电脑端 137 例不变（性能用例扩成同时断言电量/温度/流量与「回环不计入」，并保留「缺失即 null」）；`client.js` 重建为 146678 B。

### 8.21 投屏画质档位（V0.2，2026-12-29）

**需求**：30 Mbps 在无线调试链路上不一定撑得住，掉帧时应该能降档，而不是只能忍着。

**改动**：

- `lib/adb.js` 新增 `VIDEO_QUALITIES`：`smooth`（长边 640 / 4 Mbps）、`standard`（960 / 8 Mbps）、`high`（1280 / 30 Mbps）。`videoSize()` 多接一个长边参数，宽高仍按 8 对齐。
- `adb.video(…, quality = 'high')` 用档位同时决定 `--bit-rate` 与 `--size`：码率和分辨率一起降，手机上编码、浏览器解码都轻。
- `lib/studio.js`：`quality` 走**可选字段**（与 `endVideo` 的 `reason` 同一种做法），老面板不传就按高清；传了非三档的值报「画质档位无效」，且不会占住投屏位。
- 面板：投屏按钮左边一个「画质」下拉（流畅 4 Mbps / 标准 8 Mbps / 高清 30 Mbps），选择存 `localStorage`（`dsa-video-quality`），下段流生效；录制中禁用。
- `[dsa] video opened` 日志多一个 `quality=` 字段，排查时能对上。

**边界**：档位只在开流时生效，投屏中切换要退出重进；`endVideo` 与手势帧不受影响。

**验证**：电脑端 137 例（新增「画质档位同时改码率与长边」（1080×2400 → 432×960 / 8 Mbps）与「档位无效被拒且不占位、缺省按高清」）；`client.js` 重建。

### 8.22 证据打包：一个 ZIP 带走整轮现场（V0.6 收尾，2026-12-29）

**需求**：截图、日志、报告、差异图散在会话目录里的多个文件里，交给别人复盘要一个个下载。

**改动**：

- 新增 `lib/zip.js`：store（不压缩）ZIP 写入器，`crc32()` 与 `zip(files, now)`，只依赖 `Buffer`；PNG 已经压缩过，deflate 只换来更慢和更难测。
- `lib/studio.js` 新增 `bundle` 操作（`key` + `sid`，需要控制授权）：读会话目录里已有的文件（单个 ≤ 5 MB、合计 ≤ 30 MB、跳过旧 ZIP 不嵌套），另抓一份 500 行现场日志（失败只少一个文件），再写 `state.json`（只活在内存里的会话状态：性能采样 `perfHistory`、用例历史 `caseHistory`、上次报告 `lastReport`）与 `summary.md`（时间、设备、授权范围、阶段、清单），合成 `bundle-<毫秒>.zip` 落会话目录并进 `active.files`，因此走现有的下载路由。
- 面板「打包诊断证据」按钮挨着「生成诊断报告」，完成后给出文件名、文件数、大小与下载链接；下面一行提示「会话结束会清理这些文件，要留存先打包下载」。

**边界**：只打包本会话目录里已存在的东西——不重新读手机状态、不复制大文件；手机掉线仍可打包（日志那一份省略）。ZIP 名是 ASCII（`downloadFile` 的文件名白名单不放行中文）。文件名 32 位大小限制在 4 GiB，远高于 30 MB 预算。

**验证**：电脑端 140 例（新增「ZIP 头/目录/结束记录自洽」与「会话目录 + 现场日志合成 ZIP，可下载且不嵌套旧包」，后者按中央目录解出 `state.json` 断言设备/授权范围/采样是数组）；另外用 Windows 自带 `Expand-Archive` 解过真实产物，子目录与中文内容都对；`client.js` 重建（149379 B）。

## V1.0 多设备并发（设计）

现在是单 `active` 会话：一次绑一台设备、一条助手连接、一份授权。要同时看两台，缺口不在协议而在**路由**——每个操作体里已经带了 `sid`（面板从会话拿到原样发回，`validate()` 也要求它是 UUID），只是 `execute()` 忽略它、一律用 `this.active`。所以分两步，每步都能单独验收。

**切片一：会话注册表 + 标签切换（已实现：`this.sessions` 登记、`switch` 只换聚焦、快照带 `tabs`；面板顶部出现设备标签，点一下切聚焦，状态点标出 active/waiting）**

1. `this.sessions = new Map()`：会话建立时 `set(entry.session.sid, entry)`，`end()` 时 `delete`；`this.active` 保留为「当前聚焦」，`watchdog()` 从只看 `active` 改成遍历表。
2. `execute()` 里的 `const active = this.active` 换成按 `body.sid` 解析：给了 `sid` 查表（查不到或不属于本 `key` 报「没有这个设备会话」），没给退回 `active`。改完所有既有操作（截图、按键、日志、用例）天然可以指定设备。
3. 新操作 `switch`（`key`、`sid`）把 `this.active` 指向表里的会话；快照加 `tabs: [{ sid, serial, label, phase, scope, remaining, focused }]`，面板顶部一排设备标签，点一下切过去。
4. 投屏与录制仍是**全局唯一**：切换标签先 `endVideo`（单解码器、单编码器），显式处理，不留给用户猜。

**切片二：真正的并发执行**

1. `job`/`approval` 从 Studio 级下移到会话级，每会话一条串行队列，不同会话可并行；`adb` 本来就支持 `-s <serial>`，端口转发各自独立（`forward()` 已返回 `tunnel.port`）。
2. 用例运行、日志、截图互不阻塞；`caseHistory` 已挂在会话上，天然隔离。（已完成：`execute()` 按 `body.sid` 路由到对应会话，`pick()` 命中就用、对不上退回聚焦；`snapshot()` 接受目标会话，返回的快照描述被点名的那台。仍未做：`job`/`approval` 仍是 Studio 级单例，所以两台同时跑长任务还会互相挡。）
3. `bundle` 按会话目录分开，下载票据从全局 Set 改成按 `sid` 的 Map。
4. 全局单例只剩投屏解码器、录制编码器、`screenrecord` 进程，都按聚焦会话持有，切换即释放。

**验收**：两台设备同时连上，面板出现两个标签；A 跑用例时 B 仍能截图看日志；断掉一台只影响那一台，另一台的会话与历史都在。切片一是纯增量，可先用单设备回归确认不影响现有 142 例。

## 9. 依赖与许可

- 运行依赖：DSH 客户端注入 `dsh-client-connection / locale / ui-layout / ui-sidebar`；Host 注入 `connection / credentials / tools`。
- 构建：esbuild 0.25.12（devDependency）；Android 端 JDK 17 / Gradle 8.11.1 / SDK Platform 35 / Build Tools 34.0.0。
- 本插件作为本地包使用（`private: true`），未发布到 npm。

## 参考

- 规格与验收依据：[DEVELOPMENT.md](./DEVELOPMENT.md)
- 手机助手构建与人工检查：[android/README.md](./android/README.md)
- [Android 调试桥（ADB）](https://developer.android.com/tools/adb?hl=zh-cn)
