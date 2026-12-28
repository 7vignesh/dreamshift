package dev.taskdesk.mobile

import dev.taskdesk.mobile.api.Api
import dev.taskdesk.mobile.api.ConnectionRules
import dev.taskdesk.mobile.api.SendKeys
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.Collections
import java.util.concurrent.CountDownLatch
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

/**
 * Layer 4 Android phone connection tests (#1058): pairing, new task with idempotent retry across a network switch
 * (#891, #973, #1024), reopening/pool reset while requests are in flight (#1003), and notification tap routing (#1002).
 */
class PhoneConnectionTest {
    private var server: LocalHttpStub? = null

    @Before fun setUp() = SendKeys.resetForTest()

    @After
    fun tearDown() {
        server?.stop()
        server = null
        SendKeys.resetForTest()
    }

    private fun startServer(handler: (LocalHttpStub.Request) -> LocalHttpStub.Action): Int {
        val s = LocalHttpStub(handler)
        server = s
        return s.port
    }

    @Test
    fun pairingAndTasksLoadWithBearerTokenAndEtag() = runBlocking {
        val token = "a".repeat(32)
        assertNull(Pairing.parseJoin("taskdesk://pair?host=100.64.0.10&port=5272&token=$token"))
        assertTrue(Pairing.isOldCode("taskdesk://pair?host=100.64.0.10&port=5272&token=$token"))

        val seenAuth = AtomicReference<String?>(null)
        val port = startServer { req ->
            seenAuth.set(req.headers["authorization"])
            if (req.headers["if-none-match"] == "\"v1\"") {
                return@startServer LocalHttpStub.Action.Reply(
                    status = 304,
                    headers = mapOf("ETag" to "\"v1\""),
                    body = "",
                )
            }
            val body = """[{"id":"t1","title":"Check","cwd":"/tmp","status":"input","busy":false,"updatedAt":1700000000000}]"""
            LocalHttpStub.Action.Reply(
                status = 200,
                headers = mapOf("Content-Type" to "application/json", "ETag" to "\"v1\""),
                body = body,
            )
        }

        val api = Api(Pairing("127.0.0.1", port, token))
        val (tasks, etag) = api.tasks()
        assertEquals("Bearer $token", seenAuth.get())
        assertEquals(listOf("t1"), tasks?.map { it.id })
        assertEquals("\"v1\"", etag)

        val (unchanged, etag2) = api.tasks(etag = etag)
        assertNull(unchanged)
        assertEquals("\"v1\"", etag2)
    }

    /** The open chat's poll (Store.refreshNow, like the iPhone's ChatModel): an unchanged chat is a 304 that is neither
     *  downloaded nor decoded; a changed one decodes once. */
    @Test
    fun chatPollWithEtagDecodesOnlyAChangedChat() = runBlocking {
        val token = "c".repeat(32)
        val version = AtomicInteger(1)
        val asked = Collections.synchronizedList(mutableListOf<String>())
        val port = startServer { req ->
            asked.add(req.path + " " + (req.headers["if-none-match"] ?: "-"))
            val tag = "\"ev.${version.get()}\""
            if (req.headers["if-none-match"] == tag) return@startServer LocalHttpStub.Action.Reply(304, mapOf("ETag" to tag), "")
            val events = (1..version.get()).joinToString(",") { """{"id":"e$it","at":$it,"kind":"assistant","text":"Step $it"}""" }
            LocalHttpStub.Action.Reply(200, mapOf("Content-Type" to "application/json", "ETag" to tag), "[$events]")
        }
        val api = Api(Pairing("127.0.0.1", port, token))
        ChatPerf.reset()

        val (first, etag) = api.events("a", folded = true, etag = null)
        assertEquals(listOf("e1"), first?.map { it.id })
        assertEquals("\"ev.1\"", etag)
        assertEquals(1, ChatPerf.decodes.get())

        // Nothing new: three polls, three 304s, no decode.
        repeat(3) {
            val (same, tag) = api.events("a", folded = true, etag = etag)
            assertNull(same)
            assertEquals(etag, tag)
        }
        assertEquals(1, ChatPerf.decodes.get())

        // A live event: one decode, and the new ETag.
        version.set(2)
        val (changed, etag2) = api.events("a", folded = true, etag = etag)
        assertEquals(listOf("e1", "e2"), changed?.map { it.id })
        assertEquals("\"ev.2\"", etag2)
        assertEquals(2, ChatPerf.decodes.get())
        assertEquals("/api/tasks/a/events?folded=1&item=1 \"ev.1\"", asked[1])
    }

    @Test
    fun newTaskRetriesWithSameIdempotencyKeyAfterNetworkSwitch() = runBlocking {
        val token = "b".repeat(32)
        val attempts = AtomicInteger(0)
        val seenKeys = Collections.synchronizedList(mutableListOf<String>())

        val port = startServer { req ->
            val n = attempts.incrementAndGet()
            req.headers["idempotency-key"]?.let { seenKeys.add(it) }
            if (n == 1) {
                // Drop the socket without answering (simulates a Wi-Fi <-> cellular switch mid-flight, #891/#973/#1024).
                return@startServer LocalHttpStub.Action.Drop
            }
            val body = """{"id":"task-android-1","title":"Retry","cwd":"/tmp","status":"working","busy":true,"updatedAt":1700000000000}"""
            LocalHttpStub.Action.Reply(
                status = 200,
                headers = mapOf("Content-Type" to "application/json", Api.IDEMPOTENT_HEADER to "1"),
                body = body,
            )
        }

        val api = Api(Pairing("127.0.0.1", port, token))
        val created = api.newTask(prompt = "Retry", cwd = "/tmp", place = null, id = "task-android-1")
        assertEquals("task-android-1", created.id)
        assertEquals(2, attempts.get())
        assertEquals(listOf("new-task:task-android-1", "new-task:task-android-1"), seenKeys)
    }

    @Test
    fun reopenWhileRequestsRunDoesNotCrash() = runBlocking {
        val token = "c".repeat(32)
        val holdRequests = AtomicBoolean(true)
        val inFlight = CountDownLatch(2)
        val release = CountDownLatch(1)

        val port = startServer { _ ->
            if (holdRequests.get()) {
                inFlight.countDown()
                release.await(5, TimeUnit.SECONDS)
            }
            val body = """[{"id":"t-open","title":"Open","cwd":"/tmp","status":"working","busy":true,"updatedAt":1700000000000}]"""
            LocalHttpStub.Action.Reply(
                status = 200,
                headers = mapOf("Content-Type" to "application/json"),
                body = body,
            )
        }

        val api = Api(Pairing("127.0.0.1", port, token))
        val jobs = (1..6).map { async(Dispatchers.IO) { runCatching { api.tasks() } } }
        try {
            assertTrue("expected in-flight requests to reach server", inFlight.await(5, TimeUnit.SECONDS))
            repeat(3) {
                Api.http.connectionPool.evictAll()
            }
        } finally {
            holdRequests.set(false)
            release.countDown()
        }
        jobs.awaitAll()

        val (after, _) = api.tasks()
        assertEquals(listOf("t-open"), after?.map { it.id })
    }

    @Test
    fun networkSwitchPlanRetriesReadsAndKeyedSendsWithinBudget() {
        val readPlan = ConnectionRules.plan("GET", keyed = false, failure = ConnectionRules.Failure.UNREACHABLE, attempt = 1, elapsed = 500, settling = true)
        assertTrue(readPlan.retry)

        val sendPlan = ConnectionRules.plan("POST", keyed = true, failure = ConnectionRules.Failure.NO_ANSWER, attempt = 1, elapsed = 500, settling = true)
        assertTrue(sendPlan.retry)
    }
}

/** Minimal loopback HTTP/1.1 server using only java.net.ServerSocket (available on Android unit-test classpath). */
internal class LocalHttpStub(private val handler: (Request) -> Action) {
    data class Request(val method: String, val path: String, val headers: Map<String, String>, val body: ByteArray)

    sealed class Action {
        data object Drop : Action()
        data class Reply(val status: Int, val headers: Map<String, String>, val body: String) : Action()
    }

    private val socket = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
    private val pool: ExecutorService = Executors.newCachedThreadPool()
    @Volatile private var running = true
    val port: Int get() = socket.localPort

    init {
        pool.execute {
            while (running) {
                val conn = try {
                    socket.accept()
                } catch (_: Exception) {
                    break
                }
                pool.execute { handle(conn) }
            }
        }
    }

    fun stop() {
        running = false
        runCatching { socket.close() }
        pool.shutdownNow()
    }

    private fun handle(conn: Socket) {
        conn.use { s ->
            s.soTimeout = 5000
            val req = readRequest(s.getInputStream()) ?: return
            when (val action = handler(req)) {
                is Action.Drop -> return
                is Action.Reply -> {
                    val bodyBytes = action.body.toByteArray(Charsets.UTF_8)
                    val reason = if (action.status == 304) "Not Modified" else "OK"
                    val sb = StringBuilder()
                    sb.append("HTTP/1.1 ${action.status} $reason\r\n")
                    if (action.status != 304) {
                        sb.append("Content-Length: ${bodyBytes.size}\r\n")
                    }
                    sb.append("Connection: close\r\n")
                    for ((k, v) in action.headers) sb.append("$k: $v\r\n")
                    sb.append("\r\n")
                    val out = s.getOutputStream()
                    out.write(sb.toString().toByteArray(Charsets.ISO_8859_1))
                    if (action.status != 304 && bodyBytes.isNotEmpty()) out.write(bodyBytes)
                    out.flush()
                }
            }
        }
    }

    private fun readRequest(input: InputStream): Request? {
        val headerBuf = ByteArrayOutputStream()
        var matched = 0
        while (matched < 4) {
            val b = input.read()
            if (b == -1) return null
            headerBuf.write(b)
            matched = when {
                (matched == 0 || matched == 2) && b == '\r'.code -> matched + 1
                (matched == 1 || matched == 3) && b == '\n'.code -> matched + 1
                b == '\r'.code -> 1
                else -> 0
            }
        }
        val head = headerBuf.toString(Charsets.ISO_8859_1.name()).removeSuffix("\r\n\r\n")
        val lines = head.split("\r\n")
        val parts = lines.firstOrNull()?.split(" ") ?: return null
        val headers = mutableMapOf<String, String>()
        for (line in lines.drop(1)) {
            val idx = line.indexOf(':')
            if (idx > 0) {
                headers[line.substring(0, idx).trim().lowercase()] = line.substring(idx + 1).trim()
            }
        }
        val contentLength = headers["content-length"]?.toIntOrNull() ?: 0
        val body = ByteArray(contentLength)
        var offset = 0
        while (offset < contentLength) {
            val n = input.read(body, offset, contentLength - offset)
            if (n <= 0) break
            offset += n
        }
        return Request(
            method = parts.getOrNull(0) ?: "GET",
            path = parts.getOrNull(1) ?: "/",
            headers = headers,
            body = body,
        )
    }
}
