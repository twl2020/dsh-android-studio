package dev.dsh.androidassistant

import android.Manifest
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.os.SystemClock.elapsedRealtime
import android.provider.Settings
import android.view.MotionEvent
import android.view.WindowManager
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay

class MainActivity : ComponentActivity() {
    private var visibleNotice by mutableStateOf(false)
    private var requested by mutableStateOf(false)
    private val permission = registerForActivityResult(ActivityResultContracts.RequestPermission()) {
        requested = true
        visibleNotice = canNotify()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        setContent {
            val scheme = if (isSystemInDarkTheme()) darkColorScheme(
                primary = Color(0xFF88E2C5), onPrimary = Color(0xFF00382E),
                primaryContainer = Color(0xFF16483D), onPrimaryContainer = Color(0xFFBEF5E1),
                background = Color(0xFF0F1817), surface = Color(0xFF192522), onSurface = Color(0xFFE1EBE6),
                onSurfaceVariant = Color(0xFFB3C7C1)
            ) else lightColorScheme(
                primary = Color(0xFF086955), onPrimary = Color.White,
                primaryContainer = Color(0xFFD1F6E8), onPrimaryContainer = Color(0xFF034D3C),
                background = Color(0xFFF1F6F4), surface = Color.White, onSurface = Color(0xFF162822),
                onSurfaceVariant = Color(0xFF485D55)
            )
            MaterialTheme(colorScheme = scheme) {
                Workbench(SessionService.view, SessionService.boundId, visibleNotice,
                    enable = {
                        if (Build.VERSION.SDK_INT >= 33 && !requested) {
                            permission.launch(Manifest.permission.POST_NOTIFICATIONS)
                        } else {
                            startActivity(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                                .putExtra(Settings.EXTRA_APP_PACKAGE, packageName))
                        }
                    },
                    start = { SessionService.start(this) },
                    act = { choice, revision -> SessionService.choose(this, choice, revision) })
            }
        }
    }

    override fun dispatchTouchEvent(event: MotionEvent): Boolean {
        val unsafe = MotionEvent.FLAG_WINDOW_IS_OBSCURED or MotionEvent.FLAG_WINDOW_IS_PARTIALLY_OBSCURED
        if ((event.flags and unsafe) != 0) return true
        return super.dispatchTouchEvent(event)
    }

    override fun onResume() {
        super.onResume()
        visibleNotice = canNotify()
        SessionService.refresh(this)
    }
}

@Composable
private fun Workbench(
    state: ViewState, boundId: String, visibleNotice: Boolean,
    enable: () -> Unit, start: () -> Unit, act: (Choice, String) -> Unit
) {
    val c = MaterialTheme.colorScheme
    val phase = state.phase
    val bound = boundId.isNotEmpty()
    val running = phase != Phase.OFF
    var forget by remember(state.revision) { mutableStateOf(false) }
    val scroll = rememberScrollState()
    LaunchedEffect(state.revision) { scroll.scrollTo(0) }

    Column(Modifier.fillMaxSize().background(c.background).safeDrawingPadding()) {
        Row(Modifier.fillMaxWidth().padding(horizontal = 22.dp, vertical = 16.dp),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            Icon(painterResource(R.drawable.assistant), null, tint = Color.Unspecified, modifier = Modifier.size(36.dp))
            Text("DSH 真机助手", fontSize = 19.sp, fontWeight = FontWeight.Bold, color = c.onSurface,
                modifier = Modifier.weight(1f))
            Text(if (bound) "已绑定" else "未绑定", color = c.primary, fontSize = 13.sp)
        }
        Column(Modifier.weight(1f).verticalScroll(scroll).padding(horizontal = 20.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp)) {
            Surface(shape = RoundedCornerShape(24.dp), color = c.primaryContainer, modifier = Modifier.fillMaxWidth()) {
                Column(Modifier.padding(20.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text(phase.title, style = MaterialTheme.typography.headlineSmall, fontWeight = FontWeight.Bold)
                    Text("手机  •  ${Build.MODEL}")
                    if (state.host.isNotEmpty()) Text("电脑  •  ${state.host}")
                    if (bound) Text("已绑定电脑指纹前缀  •  $boundId", fontSize = 13.sp)
                    if (state.code.isNotEmpty()) {
                        Text(state.code, fontSize = 30.sp, letterSpacing = 3.sp, fontWeight = FontWeight.Bold,
                            fontFamily = FontFamily.Monospace)
                    }
                    if (phase == Phase.STARTING || phase == Phase.CLOSING) LinearProgressIndicator(Modifier.fillMaxWidth())
                    if (state.until in 1 until Long.MAX_VALUE) Timer(state.until)
                    else if (state.until == Long.MAX_VALUE) Text("授权不限时，直到你点「立即停止」", fontWeight = FontWeight.Medium)
                    Text(when (phase) {
                        Phase.OFF -> state.note.ifEmpty { "本机尚未开放连接。只在使用电脑工作台时开启会话。" }
                        Phase.STARTING -> "正在准备本机身份与通知。"
                        Phase.LISTENING -> "在电脑的安卓真机助手里连接本机。只接受一次连接，超时自动关闭。"
                        Phase.HELLO -> "正通过本机加密通道核验连接。"
                        Phase.PAIR -> "请与电脑上的 8 位校验值逐字比对。名称由电脑提供，不能用于验证身份。"
                        Phase.BOUND -> "绑定不等于授权。请在电脑发起申请，并在手机逐次核准。"
                        Phase.REQUEST -> "请核对下方申请范围与风险。未同意前不会开放任何能力。"
                        Phase.ACTIVE -> when (state.scope) {
                            "preview" -> "电脑可以查看整机画面，不能操作手机。随时可从通知栏停止。"
                            "control" -> "电脑正在查看屏幕预览，并可转发您在电脑端逐次触发的输入。随时可从通知栏停止。"
                            else -> "电脑仅可检查本次授权链路。随时可从通知栏停止。"
                        }
                        Phase.PAUSED -> "本次授权已停用，仅保留心跳。电脑端点「继续会话」会再次申请，在本机点「允许」即可恢复。"
                        Phase.CLOSING -> "正在关闭通道并清除本次授权。"
                    }, lineHeight = 22.sp)
                }
            }
            if (state.target.isNotEmpty()) {
                Panel("本次范围 · ${scopeTitle(state.scope)}") {
                    Text(state.target, fontFamily = FontFamily.Monospace, fontWeight = FontWeight.Bold)
                    Text(when (state.scope) {
                        "preview" -> "电脑可以定期截取全屏画面，读取屏幕方向和前台应用标识。不能点击或输入。"
                        "control" -> "电脑可以定期截取全屏画面，读取屏幕方向和前台应用标识，还能发送点击、滑动、按键与文字。"
                        else -> "电脑仅可检查本次授权链路，只回传 Android 版本与授权结果；不截屏、不操作手机。"
                    })
                    if (state.scope != "selfcheck") Text(
                        if (state.scope == "preview") "预览不限于上述应用。通知、聊天等可见内容也可能出现在电脑上。"
                        else "预览和控制不限于上述应用。电脑可看到通知和聊天内容，操作可能影响当前打开的任何应用。",
                        color = c.error)
                    Text("包名仅作任务标识，不会发送给模型。授权一直有效，直到你点「立即停止」；暂停后电脑端可再申请一次，仍需你在这里点「允许」。")
                }
            } else if (phase == Phase.PAIR) {
                Panel("只与自己的电脑绑定") {
                    Text("绑定会在本机保存电脑证书指纹。校验值不一致、不是本人发起或不确定时，请拒绝。")
                }
            } else if (phase == Phase.OFF) {
                Panel("连接准备") {
                    Text("1   在电脑打开 DSH 安卓真机助手。")
                    Text("2   使用同一可信 Wi-Fi 下的无线调试，或通过 USB 完成系统授权。")
                    Text("3   开启本次会话，按提示完成绑定，再逐次核准电脑发起的自检、预览或控制申请。")
                    if (!visibleNotice) Text("必须允许会话通知，才能在其他应用中随时停止。", color = c.error)
                }
            }
            if (phase == Phase.PAIR || phase == Phase.REQUEST) {
                var ready by remember(state.revision) { mutableStateOf(false) }
                LaunchedEffect(state.revision) { delay(900); ready = true }
                Button(onClick = { act(if (phase == Phase.PAIR) Choice.PAIR else Choice.ALLOW, state.revision) },
                    modifier = Modifier.fillMaxWidth().heightIn(min = 52.dp), enabled = ready) {
                    Text(if (phase == Phase.PAIR) "校验值一致，确认绑定"
                        else "仅允许本次${scopeTitle(state.scope)}")
                }
                OutlinedButton(onClick = { act(Choice.DENY, state.revision) }, modifier = Modifier.fillMaxWidth()) {
                    Text("拒绝并结束")
                }
            }
            if (bound && phase != Phase.CLOSING && phase != Phase.STARTING) {
                TextButton(onClick = { forget = true }) { Text("解除电脑绑定", color = c.error) }
            }
            Text("停止或解绑只影响本助手。若要取消系统调试信任，请在开发者选项中另行撤销。",
                color = c.onSurfaceVariant, fontSize = 13.sp, lineHeight = 20.sp)
            Spacer(Modifier.height(4.dp))
        }
        Row(Modifier.fillMaxWidth().padding(20.dp), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            if (!running) {
                Button(onClick = if (visibleNotice) start else enable,
                    modifier = Modifier.fillMaxWidth().heightIn(min = 54.dp)) {
                    Text(if (visibleNotice) "开启本次会话" else "允许会话通知")
                }
            } else {
                if (phase == Phase.ACTIVE) {
                    OutlinedButton(onClick = { act(Choice.PAUSE, state.revision) }, modifier = Modifier.heightIn(min = 52.dp)) { Text("暂停") }
                }
                Button(onClick = { act(Choice.STOP, state.revision) },
                    colors = ButtonDefaults.buttonColors(containerColor = c.error, contentColor = c.onError),
                    enabled = phase != Phase.CLOSING, modifier = Modifier.weight(1f).heightIn(min = 52.dp)) { Text("立即停止") }
            }
        }
    }
    if (forget) AlertDialog(onDismissRequest = { forget = false }, title = { Text("解除电脑绑定？") },
        text = { Text("将清除已保存的电脑身份并结束当前会话。下次连接需要重新核对校验值。") },
        dismissButton = { TextButton(onClick = { forget = false }) { Text("取消") } },
        confirmButton = { TextButton(onClick = { forget = false; act(Choice.FORGET, state.revision) }) { Text("解除绑定", color = c.error) } })
}

@Composable
private fun Timer(until: Long) {
    var now by remember(until) { mutableLongStateOf(elapsedRealtime()) }
    LaunchedEffect(until) { while (now < until) { delay(250); now = elapsedRealtime() } }
    val seconds = (until - now + 999).coerceAtLeast(0) / 1000
    Text("剩余 ${seconds / 60}:${(seconds % 60).toString().padStart(2, '0')}", fontWeight = FontWeight.Medium)
}

@Composable
private fun Panel(title: String, body: @Composable ColumnScope.() -> Unit) {
    Surface(shape = RoundedCornerShape(20.dp), modifier = Modifier.fillMaxWidth()) {
        Column(Modifier.padding(18.dp), verticalArrangement = Arrangement.spacedBy(11.dp)) {
            Text(title, fontWeight = FontWeight.Bold, fontSize = 17.sp)
            body()
        }
    }
}
