package dev.dsh.androidassistant

import android.os.Build
import android.util.Log
import android.os.SystemClock.elapsedRealtime
import java.net.InetAddress
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import javax.net.ssl.SSLServerSocket
import javax.net.ssl.SSLSocket
import kotlin.concurrent.thread

private const val TAG = "DshAssistant"

/** Single use. Socket I/O never blocks consent, revocation or heartbeat deadlines. */
internal class Channel(
    private val pin: () -> String?,
    private val save: (String?) -> Unit,
    private val publish: (Endpoint?) -> Unit,
    private val update: (ViewState) -> Unit,
    private val complete: (String) -> Unit,
    private val gesture: (List<GestureStroke>, (Boolean, String?) -> Unit) -> Unit
) {
    private sealed interface Event {
        data class Ready(val endpoint: Endpoint) : Event
        data class Accepted(val at: Long) : Event
        data class Hello(val pin: String, val at: Long) : Event
        data class Line(val frame: String) : Event
        data class Failure(val message: String) : Event
        data object Closed : Event
    }
    private val incoming = ArrayBlockingQueue<Event>(32)
    private val outgoing = ArrayBlockingQueue<String>(32)
    private val closing = AtomicBoolean()
    private val cancelled = AtomicBoolean()
    private val actions = ArrayBlockingQueue<Pair<Choice, String>>(8)
    @Volatile private var server: SSLServerSocket? = null
    @Volatile private var socket: SSLSocket? = null
    @Volatile private var urgent: Choice? = null

    fun start() {
        thread(name = "dsh-protocol") {
            var reason = "连接异常，已停止。请重新验证设备。"
            try { reason = runSession() } catch (_: Exception) {
                reason = "会话校验失败，已停止。请检查两端版本和连接。"
            } finally {
                closing.set(true)
                publish(null)
                complete(reason)
                closeSockets()
            }
        }
    }

    fun choose(choice: Choice, revision: String) {
        if (choice == Choice.STOP || choice == Choice.FORGET) {
            if (urgent != Choice.FORGET) urgent = choice
        } else actions.offer(choice to revision)
    }

    fun cancel() {
        cancelled.set(true)
        closing.set(true)
        thread(name = "dsh-shutdown") { closeSockets() }
    }

    private fun closeSockets() {
        runCatching { server?.close() }
        runCatching { socket?.close() }
    }

    private fun runSession(): String {
        var localPin = ""
        var protocol: Protocol? = null
        var deadline = elapsedRealtime() + 15_000
        thread(name = "dsh-transport") { transport() }
        var lastLoop = elapsedRealtime()
        while (!cancelled.get()) {
            val now = elapsedRealtime()
            // 这一轮比预期晚了很多，就说明进程刚刚被系统挂起过：记进 logcat，
            // 之后排查「为什么会话断了」时才有手机侧的时间线。
            val late = now - lastLoop
            if (late > 3_000) Log.i(TAG, "transport stalled ${late}ms")
            lastLoop = now
            val stop = urgent
            if (stop != null) {
                if (protocol == null) {
                    if (stop == Choice.FORGET) save(null)
                    return if (stop == Choice.FORGET) "已解除绑定。" else "会话已结束。"
                }
                protocol.choose(stop, "", now)
            }
            if (protocol == null && now >= deadline) return "等待连接超时，请重新开启。"
            actions.poll()?.let { (action, revision) -> protocol?.choose(action, revision, now) }
            protocol?.tick(now)
            if (protocol?.ended == true) {
                publish(null)
                // A slow TLS writer may not hold the state machine open indefinitely.
                outgoing.offer("")
                val end = elapsedRealtime() + 350
                while (elapsedRealtime() < end && !cancelled.get()) {
                    if (incoming.poll(20, TimeUnit.MILLISECONDS) == Event.Closed) break
                }
                return protocol.state.note
            }
            val event = incoming.poll(50, TimeUnit.MILLISECONDS) ?: continue
            if (urgent != null || cancelled.get()) continue
            when (event) {
                is Event.Ready -> {
                    localPin = event.endpoint.fingerprint
                    deadline = elapsedRealtime() + 120_000
                    publish(event.endpoint)
                    update(ViewState(Phase.LISTENING, until = deadline))
                }
                is Event.Accepted -> {
                    publish(null)
                    deadline = event.at + TIMEOUT
                    update(ViewState(Phase.HELLO, until = deadline))
                }
                is Event.Hello -> {
                    if (event.at >= deadline) return "握手超时，请重新连接。"
                    protocol = Protocol(localPin, event.pin, Build.MODEL.take(128), pin, save,
                        { check(outgoing.offer(it)) }, update, event.at, Build.VERSION.RELEASE, gesture)
                    update(protocol.state)
                }
                is Event.Line -> requireNotNull(protocol).receive(event.frame, elapsedRealtime())
                is Event.Failure -> return event.message
                Event.Closed -> return "连接已断开，请重新开启会话。"
            }
        }
        return "会话已结束。"
    }

    private fun transport() {
        var reason = "无法建立本机安全通道，请检查系统时间和密钥。"
        try {
            val device = DeviceIdentity()
            val local = device.context(pin()).serverSocketFactory
                .createServerSocket(0, 1, InetAddress.getByName("127.0.0.1")) as SSLServerSocket
            server = local
            if (closing.get()) return
            local.enabledProtocols = arrayOf("TLSv1.3")
            local.needClientAuth = true
            local.soTimeout = 120_000
            incoming.add(Event.Ready(Endpoint(device.fingerprint, local.localPort)))
            reason = "等待连接超时，请重新开启。"
            val peer = local.accept() as SSLSocket
            socket = peer
            incoming.add(Event.Accepted(elapsedRealtime()))
            local.close()
            if (closing.get()) return
            reason = "电脑身份验证失败，请确认电脑绑定和两端时间。"
            peer.soTimeout = TIMEOUT.toInt()
            peer.startHandshake()
            require(peer.session.protocol == "TLSv1.3")
            val peerPin = digest(peer.session.peerCertificates.single().encoded)
            if (closing.get()) return
            incoming.add(Event.Hello(peerPin, elapsedRealtime()))
            thread(name = "dsh-replies") { writeReplies(peer) }
            reason = "连接已断开或收到无效数据，请重新开启会话。"
            val input = peer.inputStream.buffered()
            while (!closing.get()) {
                val frame = Event.Line(readFrame(input))
                if (!incoming.offer(frame)) {
                    cancelled.set(true)
                    return
                }
            }
        } catch (_: Exception) {
            if (!incoming.offer(Event.Failure(reason))) cancelled.set(true)
        } finally {
            if (closing.get()) closeSockets()
        }
    }

    private fun writeReplies(peer: SSLSocket) {
        try {
            val output = peer.outputStream
            while (!closing.get()) {
                val line = outgoing.poll(200, TimeUnit.MILLISECONDS) ?: continue
                if (line.isEmpty()) break
                val bytes = line.toByteArray()
                require(bytes.size <= LIMIT)
                output.write(bytes + 10.toByte())
                output.flush()
            }
        } catch (_: Exception) {
            // The actor revokes the session on transport failure.
        } finally {
            if (!incoming.offer(Event.Closed)) cancelled.set(true)
        }
    }
}
