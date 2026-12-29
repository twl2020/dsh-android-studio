# DSH 真机助手 · Android 端 0.3.0

独立 Android 应用，包名 `dev.dsh.androidassistant`。协议保持 v1。`request.scope` 三选一：`selfcheck` 仅链路自检，回执只含 Android 版本与授权结果；`preview` 仅全屏画面预览，含前台持续标识，无输入；`control` 全屏预览＋电脑端由人工逐次触发的点击、滑动、按键与文字输入。`granted.scope` 原样回传申请中的范围；`preview` 与 `control` 不响应 `check` 帧。画面截取与输入注入由电脑端经已建立的系统调试（ADB）通道执行，助手负责逐次核准、15 分钟时限、前台标识与随时停止。未实现 AI 自动操作、应用管理或日志采集。

0.3.0 起 `control` 范围支持 `gesture` 帧直接注入手势：电脑端一次发送至多 6 指、每指至多 16 个设备像素坐标点、时长至多 5000ms（单点即点击），手机经系统无障碍服务的 `dispatchGesture` 注入并回 `gestureAck`（含 `ref`、`ok`、失败 `reason`）。用户须在系统设置中开启「DSH 真机助手」无障碍服务；未开启、会话非 control 范围或已暂停时，手机回 `gestureAck` 失败而不结束会话，电脑端可回退 ADB 输入通道。

## 构建

使用 JDK 17、Gradle 8.11.1、Android SDK Platform 35 与 Build Tools 34.0.0，在此目录执行：

```text
gradle :app:testReleaseUnitTest :app:assembleRelease
```

输出 `app/build/outputs/apk/release/app-release-unsigned.apk`，不含任何发布签名或私钥。由发行方单独签名并将对应签名证书指纹提供给电脑端。调试包与正式包使用相同包名，不应在正式设备混装。**不要把 Android 工程目录、构建缓存、测试结果或未签名 APK 当成已签名发行包。**

本机离线复现（当前工作区根目录，使用已整理的项目内临时 Maven 缓存；新检出工程用上面的正常命令）：

```powershell
$env:JAVA_HOME = (Resolve-Path '.tools/jdk17').Path
$env:ANDROID_HOME = (Resolve-Path '.tools/android-sdk').Path
$repo = (Resolve-Path 'dsh-android-studio/android/.gradle/offline').Path
& '.tools/gradle-8.11.1/bin/gradle.bat' -p dsh-android-studio/android --offline --no-daemon "-PassistantOfflineRepo=$repo" :app:testReleaseUnitTest :app:assembleRelease -x lintVitalRelease
```

离线环境缺少 `lint-gradle`，上面的离线命令不等于发布前完成 Lint。缓存中的 AGP 8.5.2 仅正式验证至 compileSdk 34；面向 SDK 35 的正式分发前应切换到已验证版本并执行完整构建、Lint 和真机检查。`assistantOfflineRepo` 只用于可信的本机 Maven 缓存，未指定时不启用本地仓库。

## 人工检查清单（尚需真机）

1. 安装已签名的助手；禁用通知时不应有监听端口。允许通知后还需主动点击开启。确认状态栏持续显示会话与“立即停止”。
2. 电脑端先核验应用签名。在本机可见会话中只向系统 shell 提供一次监听所需的端口和服务端证书指纹。仅监听 `127.0.0.1`，限时两分钟；接受一次连接后不再公布端口。不得使用普通 TCP 端口探针，否则需要重新开启。
3. 对比两端显示的手机型号、电脑名称和八位校验值。先拒绝，确认未建立新绑定；再重新连接、批准绑定。只有主动核准一次申请后才获得所选范围（不限时，直到点「立即停止」）（自检/预览/控制三选一）；界面与通知须清楚显示当前范围、跨应用风险、剩余时间与「立即停止」。再次连接即使已互相绑定，也须重新授权。
4. 依次检验暂停、手机停止、通知停止、电脑停止、撤销通知权限、从最近任务移除助手、断网和两端解绑。暂停不允许恢复；停止应消除通知、关闭通道、不自动重启。失去心跳 6 秒后会话失效。不可把应用解绑视为撤销系统调试信任。
5. 试用错误证书、过时绑定、第二台电脑及两台手机隔离场景。检查错误提示、拒绝后无自检、重连不重放旧请求。专用前台服务 `specialUse` 只用于用户明确发起的可撤销会话；上架前需根据发行渠道要求复核用途声明。
6. 用 `preview` 与 `control` 各申请一次：确认 `granted.scope` 与申请一致、`check` 帧被手机拒绝并结束会话、预览期间前台标识持续可见、`control` 下输入仅在电脑端人工触发时发生。
7. 在系统设置 → 无障碍中开启「DSH 真机助手」后，于 control 授权下分别注入单指点击与多指滑动，确认画面响应；关闭该服务后重试，确认手机回 `gestureAck` 失败、会话不中断、电脑端回退 ADB 输入。

JVM 测试针对消息与授权状态机，不替代 AndroidKeyStore、Android TLS 实现、系统权限、通知、ADB 转发及界面实测。
