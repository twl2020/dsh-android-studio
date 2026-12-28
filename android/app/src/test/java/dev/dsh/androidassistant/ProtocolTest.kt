package dev.dsh.androidassistant

import com.google.gson.JsonObject
import com.google.gson.JsonParser
import org.junit.Assert.*
import org.junit.Test

class ProtocolTest {
    private val host = "a".repeat(64)
    private val phone = "b".repeat(64)
    private val id = "11111111-2222-4333-8444-555555555555"
    private val request = """"target":"dev.dsh.lanchat","scope":"selfcheck","actor":"human","ttl":0"""
    private var pin: String? = null
    private val replies = mutableListOf<JsonObject>()
    private val type: String get() = replies.last()["type"].asString
    private val engine = Protocol(phone, host, "test", { pin }, { pin = it }, {
        replies += JsonParser.parseString(it).asJsonObject
        assertEquals(replies.size, replies.last()["seq"].asInt)
        assertEquals(id, replies.last()["sid"].asString)
    }, {}, 0, "15")

    private fun frame(n: Int, kind: String, fields: String = "") =
        """{"v":1,"sid":"$id","seq":$n,"type":"$kind"${if (fields.isEmpty()) "" else ",$fields"}}"""
    private fun hello(known: Boolean = true) = engine.receive(frame(1, "hello", """"host":"PC","known":$known"""), 10)
    private fun choose(choice: Choice, time: Long = 20) = engine.choose(choice, engine.state.revision, time)
    private fun authorize(scope: String = "selfcheck"): String {
        pin = host
        hello()
        assertEquals("bound", type)
        engine.receive(frame(2, "request", request.replace("selfcheck", scope)), 15)
        assertEquals(Phase.REQUEST, engine.state.phase)
        assertEquals(1, replies.size)
        choose(Choice.ALLOW)
        assertEquals("granted", type)
        assertEquals(scope, replies.last()["scope"].asString)
        assertEquals(0, replies.last()["ttl"].asInt)
        return replies.last()["grant"].asString
    }

    @Test fun firstConnectionRequiresTwoIndependentActions() {
        hello()
        assertEquals("pairing", type)
        assertEquals("6E7181EC", engine.state.code)
        val old = engine.state.revision
        choose(Choice.ALLOW)
        assertNull(pin)
        choose(Choice.PAIR)
        assertEquals("bound", type)
        assertEquals(host, pin)
        engine.receive(frame(2, "request", request), 25)
        engine.choose(Choice.ALLOW, old, 30)
        assertEquals("bound", type)
        choose(Choice.DENY, 31)
        assertEquals("denied", type)
        assertTrue(engine.ended)
    }

    @Test fun losingDesktopRecordRequiresRepairing() {
        pin = host
        hello(false)
        assertEquals("pairing", type)
    }

    @Test fun wrongCertificateCannotRebind() {
        pin = phone
        assertThrows(Exception::class.java) { hello() }
        assertEquals(phone, pin)
        assertTrue(replies.isEmpty())
    }

    @Test fun checksBindExactGrantAndRequestSequence() {
        val token = authorize()
        engine.receive(frame(3, "check", """"grant":"$token""""), 50)
        assertEquals("checked", type)
        assertEquals("15", replies.last()["android"].asString)
        assertEquals(3, replies.last()["ref"].asInt)
        assertThrows(Exception::class.java) { engine.receive(frame(4, "check", """"grant":"other""""), 60) }
    }

    @Test fun previewScopeEchoesGrantAndRefusesCheck() {
        val token = authorize("preview")
        assertThrows(Exception::class.java) { engine.receive(frame(3, "check", """"grant":"$token""""), 50) }
    }

    @Test fun controlScopeEchoesGrantAndRefusesCheck() {
        val token = authorize("control")
        assertThrows(Exception::class.java) { engine.receive(frame(3, "check", """"grant":"$token""""), 50) }
    }

    @Test fun pauseRevokesGrantAndCannotResume() {
        val token = authorize()
        choose(Choice.PAUSE)
        assertEquals("paused", type)
        assertThrows(Exception::class.java) { engine.receive(frame(3, "check", """"grant":"$token""""), 60) }
        assertEquals("paused", type)
    }

    @Test fun pausedSessionAcceptsANewRequestWhenDesktopResumes() {
        authorize()
        choose(Choice.PAUSE)
        assertEquals(Phase.PAUSED, engine.state.phase)
        // 电脑端点「继续会话」：同一绑定上再申请一次，状态回到待核准。
        engine.receive(frame(3, "request", request), 30)
        assertEquals(Phase.REQUEST, engine.state.phase)
        choose(Choice.ALLOW, 31)
        assertEquals("granted", type)
        assertEquals(Phase.ACTIVE, engine.state.phase)
    }

    @Test fun desktopMayPauseAndForgetOnlyItsOwnBinding() {
        authorize()
        engine.receive(frame(3, "paused"), 100)
        assertEquals(Phase.PAUSED, engine.state.phase)
        engine.receive(frame(4, "forget"), 110)
        assertEquals("forgotten", type)
        assertNull(pin)
    }

    @Test fun stopClosesOnlyThisSession() {
        authorize()
        engine.receive(frame(3, "stop"), 100)
        engine.tick(30_000)
        assertEquals("stopped", type)
        assertEquals(host, pin)
    }

    @Test fun onlyPingsKeepTheConnectionAlive() {
        val token = authorize()
        // 别的帧不刷新 lastPing：只有 ping 算「活着」，断链仍按 TIMEOUT 结束。
        engine.receive(frame(3, "check", """"grant":"$token""""), 100_000)
        assertEquals("checked", type)
        engine.tick(300_010)
        assertEquals("expired", type)
    }

    @Test fun authorizationNoLongerExpiresWithTime() {
        authorize()
        for (i in 1..900) engine.receive(frame(i + 2, "ping"), 20 + i * 2000L)
        engine.tick(1_800_000)
        assertEquals("ping", type)
        assertEquals(Phase.ACTIVE, engine.state.phase)
    }

    @Test fun latePairApprovalCannotPersistPin() {
        hello()
        for (i in 1..29) engine.receive(frame(i + 1, "ping"), 10 + i * 2000L)
        choose(Choice.PAIR, 60_010)
        assertEquals("expired", type)
        assertNull(pin)
    }

    @Test fun invalidMessagesNeverReachConsent() {
        val good = frame(1, "hello", """"host":"PC","known":false""")
        for (bad in listOf(good.replace("PC", "PC\\u202e"), good.replace("false", "\"false\""),
            good.replace("\"seq\":1", "\"seq\":2"), good.replace("\"v\":1", "\"v\":1,\"v\":1"),
            good.replace(id, "bad"), good + "{}", good.replace("false", "true,\"grant\":1"))) {
            val p = Protocol(phone, host, "m", { null }, {}, {}, {}, 0, "15")
            assertThrows(Exception::class.java) { p.receive(bad, 1) }
            assertEquals(Phase.HELLO, p.state.phase)
        }
    }

    @Test fun unauthorizedScopeAndPathRejected() {
        for (bad in listOf(request.replace("human", "AI"), request.replace("selfcheck", "shell"),
            request.replace("selfcheck", "check"), request.replace("\"scope\":\"selfcheck\"", "\"scope\":true"),
            request.replace("ttl\":0", "ttl\":1"), request.replace("dev.dsh.lanchat", "../file"))) {
            val p = Protocol(phone, host, "m", { host }, {}, {}, {}, 0, "15")
            p.receive(frame(1, "hello", """"host":"PC","known":true"""), 1)
            assertThrows(Exception::class.java) { p.receive(frame(2, "request", bad), 2) }
            assertEquals(Phase.BOUND, p.state.phase)
        }
    }

    @Test fun framingRejectsTruncationOversizeAndMalformedUtf8() {
        val line = "x".repeat(LIMIT)
        assertEquals(line, readFrame((line + "\n").byteInputStream()))
        assertThrows(Exception::class.java) { readFrame(line.byteInputStream()) }
        assertThrows(Exception::class.java) { readFrame((line + "x\n").byteInputStream()) }
        assertThrows(Exception::class.java) { readFrame(byteArrayOf(-1, 10).inputStream()) }
    }

    @Test fun duplicateSequenceOrCrossSessionPingCannotKeepAlive() {
        for (bad in listOf(frame(1, "ping"), frame(3, "ping"), frame(2, "ping").replace(id, id.reversed()))) {
            val p = Protocol(phone, host, "m", { host }, {}, {}, {}, 0, "15")
            p.receive(frame(1, "hello", """"host":"PC","known":true"""), 1)
            assertThrows(Exception::class.java) { p.receive(bad, 2) }
        }
    }

    @Test fun staleGrantConfirmationCannotCrossApprovalDeadline() {
        pin = host
        hello()
        engine.receive(frame(2, "request", request), 20)
        for (i in 1..29) engine.receive(frame(i + 2, "ping"), 20 + i * 2000L)
        choose(Choice.ALLOW, 60_020)
        assertEquals("expired", type)
        assertTrue(engine.ended)
    }

    @Test fun manualForgetAndStopClearAccessEvenDuringHandshake() {
        pin = host
        choose(Choice.FORGET)
        assertNull(pin)
        assertTrue(engine.ended)
        hello()
        assertTrue(replies.isEmpty())
    }
}
