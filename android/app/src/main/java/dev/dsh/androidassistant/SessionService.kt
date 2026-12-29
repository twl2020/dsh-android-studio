package dev.dsh.androidassistant

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Handler
import android.os.Looper
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue

private const val NOTICE = 40
private const val CATEGORY = "assistant-consent"
private const val STOP = "dev.dsh.androidassistant.STOP"
private const val START = "dev.dsh.androidassistant.START"
private const val HOST = "host-pin"

private val Context.notices get() = getSystemService(NotificationManager::class.java)
private val Context.prefs get() = getSharedPreferences("binding", Context.MODE_PRIVATE)

internal fun Context.canNotify(): Boolean {
    if (notices.getNotificationChannel(CATEGORY) == null) {
        val channel = NotificationChannel(CATEGORY, "真机会话与停止入口", NotificationManager.IMPORTANCE_LOW)
        channel.setShowBadge(false)
        notices.createNotificationChannel(channel)
    }
    return notices.areNotificationsEnabled() &&
        (notices.getNotificationChannel(CATEGORY)?.importance ?: 0) >= NotificationManager.IMPORTANCE_LOW
}

class SessionService : Service() {
    companion object {
        @Volatile internal var endpoint: Endpoint? = null
            private set
        private var active: SessionService? = null
        internal var view by mutableStateOf(ViewState())
            private set
        internal var boundId by mutableStateOf("")
            private set

        internal fun refresh(context: Context) {
            boundId = context.prefs.getString(HOST, null)?.take(12)?.uppercase().orEmpty()
        }

        internal fun start(context: Context) {
            if (active != null || view.phase != Phase.OFF || !context.canNotify()) return
            view = ViewState(Phase.STARTING)
            try {
                context.startForegroundService(Intent(context, SessionService::class.java).setAction(START))
            } catch (_: Exception) {
                view = ViewState(note = "无法启动，请保持助手在前台并允许通知。")
            }
        }

        internal fun choose(context: Context, action: Choice, revision: String) {
            val service = active
            if (action != Choice.STOP && revision != view.revision) return
            if (service != null) {
                if (action == Choice.STOP && !service.started) {
                    service.finish("会话启动已取消。")
                    return
                }
                if (action == Choice.STOP || action == Choice.FORGET) {
                    endpoint = null
                    view = ViewState(Phase.CLOSING)
                }
                service.channel?.choose(action, revision)
            } else if (action == Choice.STOP && view.phase == Phase.STARTING) {
                view = ViewState(note = "会话启动已取消。")
            } else if (action == Choice.FORGET && view.phase == Phase.OFF && revision == view.revision) {
                val ok = context.prefs.edit().remove(HOST).commit()
                refresh(context)
                view = ViewState(note = if (ok) "已解除绑定。请另行在无线调试中忘记电脑。" else "无法保存，请检查存储空间。")
            }
        }
    }

    private var channel: Channel? = null
    private val main = Handler(Looper.getMainLooper())
    private var started = false
    private var probes = 0
    private val watchNotification = object : Runnable {
        override fun run() {
            if (active !== this@SessionService) return
            if (view.phase == Phase.CLOSING) return
            val visible = runCatching { canNotify() && notices.activeNotifications.any { it.id == NOTICE } }
                .getOrDefault(false)
            if (!visible && !started && ++probes <= 10) {
                main.postDelayed(this, 100)
            } else if (!visible) {
                finish("会话通知不可见，已停止。请开启通知。")
            } else {
                if (!started) {
                    started = true
                    channel?.start()
                }
                main.postDelayed(this, 750)
            }
        }
    }

    private fun notice(state: ViewState): Notification {
        val flags = PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        val open = PendingIntent.getActivity(this, 1, Intent(this, MainActivity::class.java), flags)
        val stop = PendingIntent.getService(this, 2, Intent(this, SessionService::class.java).setAction(STOP), flags)
        val builder = Notification.Builder(this, CATEGORY)
            .setSmallIcon(R.drawable.status)
            .setContentTitle("DSH 真机助手 · ${state.phase.title}")
            .setContentText(if (state.phase == Phase.ACTIVE)
                "当前授权（不限时）：${scopeTitle(state.scope)} · 点击停止" else "点击查看详情或立即停止")
            .setVisibility(Notification.VISIBILITY_PRIVATE)
            .setOnlyAlertOnce(true).setOngoing(true).setContentIntent(open).setDeleteIntent(stop)
            .addAction(Notification.Action.Builder(null, "立即停止", stop).build())
        if (Build.VERSION.SDK_INT >= 31) builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
        return builder.build()
    }

    override fun onBind(intent: Intent?) = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == STOP) {
            endpoint = null
            if (started) channel?.choose(Choice.STOP, "") else finish("会话启动已取消。")
        } else if (intent?.action == START && active == null && view.phase == Phase.STARTING) {
            active = this
            try {
                check(canNotify())
                startForeground(NOTICE, notice(view))
                channel = Channel(
                    pin = { prefs.getString(HOST, null) },
                    save = { value ->
                        check(prefs.edit().putString(HOST, value).commit())
                        main.post { refresh(this) }
                    },
                    publish = { address -> main.post {
                        if (active === this && view.phase != Phase.CLOSING) endpoint = address
                    } },
                    update = { state -> main.post {
                        if (active === this && view.phase != Phase.CLOSING) {
                            view = state
                            if (state.phase == Phase.CLOSING) endpoint = null else {
                                runCatching { notices.notify(NOTICE, notice(state)) }
                                    .onFailure { finish("会话通知不可用，已停止。") }
                            }
                        }
                    } },
                    complete = { note -> main.post { if (active === this) finish(note) } },
                    gesture = { strokes, done -> GestureService.inject(strokes, done) }
                )
                main.post(watchNotification)
            } catch (_: Exception) {
                finish("无法维持可见通知，启动已取消。请检查系统通知设置。")
            }
        } else if (active == null) stopSelf()
        return START_NOT_STICKY
    }

    private fun finish(message: String) {
        endpoint = null
        active = null
        channel?.cancel()
        channel = null
        main.removeCallbacks(watchNotification)
        refresh(this)
        view = ViewState(note = message)
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    override fun onDestroy() {
        if (active === this) finish("服务已停止。")
        super.onDestroy()
    }
}
