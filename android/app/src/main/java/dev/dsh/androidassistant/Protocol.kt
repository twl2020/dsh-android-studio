package dev.dsh.androidassistant

import com.google.gson.JsonObject
import com.google.gson.stream.JsonReader
import com.google.gson.stream.JsonToken
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.nio.ByteBuffer
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.atomic.AtomicLong

internal const val LIMIT = 4096
internal const val HEARTBEAT = 2_000L
// 手机在后台会被系统冻结：实测一次 65–71 秒，进程整体不调度，心跳自然断。
// 6 秒、30 秒都必然误判；容差要盖住整段冻结，所以放到 5 分钟，与电脑端一致。
internal const val TIMEOUT = 300_000L
internal const val APPROVAL = 60_000L
// 授权不限时：TTL 0 表示「没有期限」，授权只由「立即停止」「电脑端停止」「心跳
// 断掉」三条路结束。要恢复限时，把它改回 900（电脑端 SCOPE.ttl 也必须一致）。
internal const val TTL = 0L
private const val NO_DEADLINE = Long.MAX_VALUE

internal fun digest(value: ByteArray): String = MessageDigest.getInstance("SHA-256")
    .digest(value).joinToString("") { (it.toInt() and 255).toString(16).padStart(2, '0') }

// No unbounded readLine(), character replacement, nested data or duplicate fields.
internal fun readFrame(input: InputStream): String {
    val bytes = ByteArrayOutputStream()
    while (true) {
        val b = input.read()
        require(b >= 0)
        if (b == 10) break
        require(bytes.size() < LIMIT)
        bytes.write(b)
    }
    return Charsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(bytes.toByteArray())).toString()
}

// 允许 0：ttl=0 表示授权不限时。seq/ref 之类仍由相等性校验兜住，不会被 0 混过去。
private val number = Regex("(?:0|[1-9][0-9]{0,18})")
private val packageName = Regex("[A-Za-z][A-Za-z0-9_]*(?:\\.[A-Za-z][A-Za-z0-9_]*)+")

private fun parse(line: String): Map<String, Any> = JsonReader(line.reader()).use { r ->
    val result = mutableMapOf<String, Any>()
    r.beginObject()
    while (r.hasNext()) {
        val name = r.nextName()
        require(name !in result && result.size < 8)
        result[name] = when (r.peek()) {
            JsonToken.BOOLEAN -> r.nextBoolean()
            JsonToken.STRING -> r.nextString().also { text ->
                require(text.codePoints().noneMatch {
                    Character.isISOControl(it) || Character.getType(it) == Character.FORMAT.toInt() ||
                        it in 0xd800..0xdfff || it == 0x2028 || it == 0x2029
                })
            }
            JsonToken.NUMBER -> r.nextString().also { require(it.matches(number)) }.toLong()
            else -> error("Invalid value")
        }
    }
    r.endObject()
    require(r.peek() == JsonToken.END_DOCUMENT)
    result
}

internal enum class Phase(val title: String) {
    OFF("未开启"), STARTING("正在准备安全连接"), LISTENING("等待电脑连接"),
    HELLO("正在验证电脑"), PAIR("请核对绑定码"), BOUND("已绑定，等待申请"),
    REQUEST("请审核本次申请"), ACTIVE("授权生效中"), PAUSED("已暂停"), CLOSING("正在结束")
}

/** Display name for a wire scope. Only "selfcheck"/"preview"/"control" ever reach here. */
internal fun scopeTitle(scope: String): String = when (scope) {
    "preview" -> "屏幕预览"
    "control" -> "预览与人工输入"
    else -> "链路自检"
}

internal enum class Choice { PAIR, ALLOW, DENY, PAUSE, STOP, FORGET }

internal data class ViewState(
    val phase: Phase = Phase.OFF,
    val host: String = "",
    val code: String = "",
    val target: String = "",
    val scope: String = "selfcheck",
    val until: Long = 0,
    val note: String = "",
    val revision: String = UUID.randomUUID().toString()
)

/** Single-owner state machine. The service serializes network and user events. */
internal class Protocol(
    private val phonePin: String,
    private val hostPin: String,
    private val model: String,
    private val pin: () -> String?,
    private val save: (String?) -> Unit,
    private val output: (String) -> Unit,
    private val changed: (ViewState) -> Unit,
    since: Long,
    private val androidVersion: String,
    /**
     * Injects one validated stroke list and reports back through [done], called
     * exactly once — possibly on another thread (the accessibility service
     * posts its result to the main looper). Result delivery is a dedicated
     * `gestureAck` frame: `{v, type, sid, seq, ref, ok, reason?}`, where `ref`
     * echoes the gesture frame's `seq` and `reason` is Chinese text shown on
     * the desktop. Refusals (wrong scope, paused session, service off) also
     * answer with `gestureAck`, so the host can fall back to adb input without
     * killing the session; only malformed strokes end it, like any invalid
     * frame.
     */
    private val gesture: (List<GestureStroke>, (Boolean, String?) -> Unit) -> Unit =
        { _, done -> done(false, "手势通道未接入。") }
) {
    @Volatile private var sid = ""
    private val sent = AtomicLong()
    private var received = 0L
    private var grant: String? = null
    private var lastPing = since
    private var nextPing = Long.MAX_VALUE
    var state = ViewState(Phase.HELLO, until = since + TIMEOUT)
        private set
    val ended get() = state.phase == Phase.CLOSING

    private fun send(type: String, vararg fields: Pair<String, Any>) {
        val data = JsonObject()
        data.addProperty("v", 1)
        data.addProperty("type", type)
        data.addProperty("sid", sid)
        data.addProperty("seq", sent.incrementAndGet())
        for ((key, value) in fields) when (value) {
            is String -> data.addProperty(key, value)
            is Long -> data.addProperty(key, value)
            is Boolean -> data.addProperty(key, value)
            else -> error("Invalid outbound value")
        }
        output(data.toString())
    }

    private fun move(phase: Phase, until: Long, host: String = state.host,
                     code: String = "", target: String = state.target, scope: String = state.scope,
                     note: String = "") {
        state = ViewState(phase, host, code, target, scope, until, note)
        changed(state)
    }

    private fun finish(type: String, note: String) {
        grant = null
        move(Phase.CLOSING, 0, note = note)
        if (sid.isNotEmpty()) send(type)
    }

    private fun bind(now: Long, host: String) {
        move(Phase.BOUND, now + APPROVAL, host)
        send("bound", "model" to model)
    }

    private fun valid(now: Long): Boolean {
        if (ended) return false
        if (now - lastPing >= TIMEOUT) {
            finish("expired", "连接超时，已停止。请检查电脑端连接。")
        } else if (state.until != NO_DEADLINE && now >= state.until) {
            finish("expired", "会话已到期，请重新连接。")
        }
        return !ended
    }

    fun tick(now: Long) {
        if (valid(now) && now >= nextPing) {
            send("ping")
            nextPing = now + HEARTBEAT
        }
    }

    private fun pause() {
        require(state.phase == Phase.ACTIVE || state.phase == Phase.PAUSED)
        grant = null
        move(Phase.PAUSED, state.until)
    }

    private fun forget() {
        save(null)
        finish("forgotten", "本机绑定已清除。请另行在无线调试中忘记电脑。")
    }

    fun choose(action: Choice, revision: String, now: Long) {
        if (ended) return
        if (action == Choice.STOP) return finish("stopped", "已停止，未保留本次授权。")
        if (action == Choice.FORGET) return forget()
        if (revision != state.revision || !valid(now)) return
        when (action) {
            Choice.PAIR -> if (state.phase == Phase.PAIR) {
                save(hostPin)
                bind(now, state.host)
            }
            Choice.ALLOW -> if (state.phase == Phase.REQUEST) {
                val token = UUID.randomUUID().toString()
                grant = token
                move(Phase.ACTIVE, if (TTL > 0) now + TTL * 1000 else NO_DEADLINE)
                send("granted", "target" to state.target, "scope" to state.scope,
                    "actor" to "human", "ttl" to TTL, "grant" to token)
            }
            Choice.DENY -> if (state.phase in setOf(Phase.REQUEST, Phase.PAIR)) {
                finish("denied", "已拒绝本次请求。")
            }
            Choice.PAUSE -> if (state.phase == Phase.ACTIVE) {
                pause()
                send("paused")
            }
            else -> Unit
        }
    }

    fun receive(line: String, now: Long) {
        if (!valid(now)) return
        val data = parse(line)
        fun fields(vararg extra: String) = require(data.keys == setOf("v", "type", "sid", "seq", *extra))
        require(data["v"] == 1L && data["seq"] == ++received)
        if (state.phase == Phase.HELLO) {
            fields("host", "known")
            require(data["type"] == "hello" && data["known"] is Boolean)
            val host = data["host"] as String
            require(host.isNotBlank() && host.length <= 128)
            val session = data["sid"] as String
            require(UUID.fromString(session).toString().equals(session, ignoreCase = true))
            val saved = pin()
            require(saved == null || saved == hostPin)
            sid = session
            lastPing = now
            nextPing = now + HEARTBEAT
            if (saved == hostPin && data["known"] == true) bind(now, host) else {
                val code = digest("dsh-v1|$sid|$hostPin|$phonePin".toByteArray()).take(8).uppercase()
                move(Phase.PAIR, now + APPROVAL, host, code)
                send("pairing", "model" to model)
            }
            return
        }
        require(data["sid"] == sid)
        when (data["type"]) {
            "ping" -> { fields(); lastPing = now }
            "stop" -> { fields(); finish("stopped", "电脑端已结束会话。") }
            "forget" -> { fields(); require(pin() == hostPin); forget() }
            "paused" -> { fields(); pause() }
            "request" -> {
                fields("target", "actor", "scope", "ttl")
                val scope = data["scope"]
                require(state.phase == Phase.BOUND || state.phase == Phase.PAUSED)
                require(data["actor"] == "human" && data["ttl"] == TTL &&
                    (scope == "selfcheck" || scope == "preview" || scope == "control"))
                val target = data["target"] as String
                require(target.length <= 255 && target.matches(packageName))
                move(Phase.REQUEST, now + APPROVAL, target = target, scope = scope as String)
            }
            "check" -> {
                fields("grant")
                val token = requireNotNull(grant)
                require(state.phase == Phase.ACTIVE && state.scope == "selfcheck" && data["grant"] == token)
                send("checked", "grant" to token, "ref" to received, "android" to androidVersion)
            }
            "gesture" -> {
                fields("grant", "strokes")
                val strokes = parseGestureStrokes(data["strokes"] as String)
                val ref = received
                when {
                    state.phase != Phase.ACTIVE -> refuseGesture(ref, "会话当前不接受手势注入。")
                    state.scope != "control" -> refuseGesture(ref, "本次授权不含控制范围，手势被拒绝。")
                    data["grant"] != grant -> refuseGesture(ref, "授权码与本次会话不符。")
                    else -> gesture(strokes) { ok, reason ->
                        if (reason == null) send("gestureAck", "ref" to ref, "ok" to ok)
                        else send("gestureAck", "ref" to ref, "ok" to ok, "reason" to reason)
                    }
                }
            }
            else -> error("Unknown frame")
        }
    }

    /** Acknowledges a `gesture` frame without dispatching it; the session survives. */
    private fun refuseGesture(ref: Long, reason: String) {
        send("gestureAck", "ref" to ref, "ok" to false, "reason" to reason)
    }
}
