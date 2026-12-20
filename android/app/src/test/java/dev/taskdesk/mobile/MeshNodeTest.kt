package dev.taskdesk.mobile

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test
import java.io.File
import java.io.IOException
import java.nio.file.Files

class MeshNodeTest {
    /** Stands in for the Go node: writes its "keys" on a start with a key, like tsnet's state file. */
    private class Fake : MeshNode.Engine {
        val starts = mutableListOf<Triple<String, String, String>>() // control, key, target
        var stops = 0
        var port = 40000
        /** A start that takes this long (ms), like tsnet's Up. */
        @Volatile var slow = 0L
        /** A start that fails with this text. */
        @Volatile var failWith: String? = null
        override fun start(control: String, key: String, stateDir: String, hostname: String, target: String): String {
            synchronized(starts) { starts += Triple(control, key, target) }
            if (slow > 0) Thread.sleep(slow)
            failWith?.let { throw Exception(it) }
            if (key.isNotEmpty()) File(stateDir, "tailscaled.state").writeText("{}")
            port++
            return """{"listen":"127.0.0.1:$port","secret":"${"s".repeat(32)}","ip":"100.64.0.9"}"""
        }
        override fun stop() { stops++ }
        val told = mutableListOf<Pair<String, String>>()
        /** Telling Go of a lost network ("") takes this long (ms). */
        @Volatile var slowLost = 0L
        override fun networkChanged(ifName: String, gateway: String) {
            if (ifName.isEmpty() && slowLost > 0) Thread.sleep(slowLost)
            synchronized(told) { told += ifName to gateway }
        }
    }

    private lateinit var dir: File
    private val fake = Fake()
    private val a = MeshLink("https://mesh.example.com", "taskdesk:5272")
    private val b = MeshLink("https://other.example.com", "taskdesk:5272")

    @Before
    fun setUp() {
        dir = Files.createTempDirectory("mesh").toFile()
        MeshNode.initForTest(dir)
        MeshNode.engine = fake
        runBlocking { MeshNode.stop() }
        MeshNode.resetWatchForTest()
        fake.stops = 0
    }

    @After
    fun tearDown() {
        MeshNode.current = { null }
        dir.deleteRecursively()
    }

    @Test
    fun startsOnceAndKeepsTheKeyOutOfLaterStarts() = runBlocking {
        val r = MeshNode.ensure(a, "join-key")
        assertEquals("127.0.0.1:40001", r.listen)
        assertEquals("http://127.0.0.1:40001", MeshNode.base(a))
        assertEquals(1, fake.starts.size)
        assertEquals("s".repeat(32), MeshNode.secretFor(a))
        assertNull(MeshNode.secretFor(b))
        // Stopped (background) and started again: the saved keys, no join key.
        MeshNode.stop()
        assertNull(MeshNode.secretFor(a))
        MeshNode.ensure(a, null)
        assertEquals(Triple(a.control, "", a.target), fake.starts.last())
    }

    @Test
    fun anotherServerStopsTheFirst() = runBlocking {
        MeshNode.ensure(a, "k1")
        MeshNode.ensure(b, "k2")
        assertEquals(1, fake.stops)
        assertEquals(2, fake.starts.size)
        assertTrue(MeshNode.stateDir(dir, a) != MeshNode.stateDir(dir, b))
    }

    @Test
    fun onlyTheCurrentServerStartsWhileInFront() {
        // The rule (the same as iOS's MeshNet.mayStart).
        assertTrue(MeshNode.mayStart(a, current = a, inFront = true, takeOver = false))
        assertFalse(MeshNode.mayStart(b, current = a, inFront = true, takeOver = false))
        assertTrue(MeshNode.mayStart(b, current = a, inFront = true, takeOver = true))
        assertTrue(MeshNode.mayStart(b, current = a, inFront = false, takeOver = false))
        assertTrue(MeshNode.mayStart(b, current = null, inFront = true, takeOver = false))
    }

    @Test
    fun aRequestOfAnotherServerDoesNotEndTheCurrentNode() = runBlocking {
        MeshNode.ensure(b, "kb") // b has its keys from an earlier pairing
        MeshNode.ensure(a, "ka")
        val stops = fake.stops
        MeshNode.current = { a }
        MeshNode.setForeground(true, null)
        // A view or loop that still holds b (the server the app was on before): it fails, a keeps running.
        try {
            MeshNode.ensure(b, null)
            fail("another server's request ended the current server's node")
        } catch (e: IOException) {
            assertTrue(e.message!!.contains("another server is open"))
        }
        assertEquals(stops, fake.stops)
        assertNotNull(MeshNode.secretFor(a))
        // A join (takeOver) still takes over.
        MeshNode.ensure(b, null, takeOver = true)
        assertNotNull(MeshNode.secretFor(b))
    }

    @Test
    fun noKeyAndNoSavedKeysFailsAtOnce() = runBlocking {
        try {
            MeshNode.ensure(a, null)
            fail("started without keys")
        } catch (e: IOException) {
            assertTrue(e.message!!.contains("Connect it again"))
        }
        assertTrue(fake.starts.isEmpty())
    }

    @Test
    fun forgetStopsAndDeletesTheKeys() = runBlocking {
        MeshNode.ensure(a, "k")
        assertTrue(MeshNode.stateDir(dir, a).exists())
        MeshNode.forget(a)
        assertFalse(MeshNode.stateDir(dir, a).exists())
        assertEquals(1, fake.stops)
    }

    @Test
    fun onlyALoopbackAnswer() {
        val ok = MeshNode.parseAnswer("""{"listen":"127.0.0.1:5000","secret":"${"a".repeat(32)}","ip":"100.64.0.2","x":1}""")
        assertEquals("127.0.0.1:5000", ok.listen)
        for (bad in listOf(
            """{"listen":"192.0.2.1:5000","secret":"${"a".repeat(32)}"}""",
            """{"listen":"127.0.0.1:0","secret":"${"a".repeat(32)}"}""",
            """{"listen":"127.0.0.1:5000","secret":"short"}""",
        )) {
            try { MeshNode.parseAnswer(bad); fail(bad) } catch (_: IOException) {}
        }
    }

    @Test
    fun hostnames() {
        assertEquals("android-pixel-8-pro", MeshNode.hostname("Pixel 8 Pro"))
        assertEquals("android-sm-s918b", MeshNode.hostname("SM-S918B"))
        assertEquals("android", MeshNode.hostname(""))
        assertTrue(MeshNode.hostname("x".repeat(100)).length <= 48)
    }
    /** A request without an answer starts the node again, not more often than every RETRY_GAP_MS; another server's
     *  node is left alone. In the background (tests) it is not started at once: the next call starts it. */
    @Test
    fun failedRequestStartsTheNodeAgainOnce() = runBlocking {
        MeshNode.ensure(a, "k")
        assertFalse(MeshNode.restart(b, "test", now = 100_000))
        assertTrue(MeshNode.restart(a, "test", now = 100_000))
        assertNull(MeshNode.secretFor(a))
        assertEquals(1, fake.stops)
        MeshNode.ensure(a, null)
        assertFalse("too soon", MeshNode.restart(a, "test", now = 100_000 + MeshNode.RETRY_GAP_MS - 1))
        assertTrue(MeshNode.restart(a, "test", force = true, now = 100_000 + 1))
        MeshNode.ensure(a, null)
        assertTrue(MeshNode.restart(a, "test", now = 100_000 + 1 + MeshNode.RETRY_GAP_MS))
    }

    /** A change of the phone's network is told to the running node, which keeps running with the same port and
     *  secret; the first report is only remembered, the same network twice changes nothing, a lost network is told
     *  as "" (the node waits), and the app is asked to load at once once there is a network again. */
    @Test
    fun networkChangeIsToldToTheRunningNode() = runBlocking {
        val node = MeshNode.ensure(a, "k")
        val reloads = mutableListOf<Unit>()
        val watch = launch(kotlinx.coroutines.Dispatchers.Default) { MeshNode.changed.collect { synchronized(reloads) { reloads += it } } }
        kotlinx.coroutines.delay(100)
        MeshNode.networkChanged("100|wlan0|192.168.1.20", true, "wlan0", "192.168.1.1", now = 1_000_000)
        MeshNode.networkChanged("100|wlan0|192.168.1.20", true, "wlan0", "192.168.1.1", now = 1_000_000)
        kotlinx.coroutines.delay(200)
        assertTrue(fake.told.isEmpty())
        MeshNode.networkChanged("none", false, now = 1_000_000)
        MeshNode.networkChanged("101|rmnet_data0|10.20.30.40", true, "rmnet_data0", "10.20.30.1", now = 1_000_000)
        var waited = 0
        while ((fake.told.size < 2 || reloads.isEmpty()) && waited < 2000) { kotlinx.coroutines.delay(20); waited += 20 }
        assertEquals(listOf("" to "", "rmnet_data0" to "10.20.30.1"), synchronized(fake.told) { fake.told.toList() })
        assertEquals(1, synchronized(reloads) { reloads.size })
        assertEquals(0, fake.stops)
        assertEquals(node.secret, MeshNode.secretFor(a))
        watch.cancel()
    }

    /** Go hears the phone's networks in the order the phone reported them, also when telling it of one takes a
     *  while: a lost network that is told after the next one would leave the node waiting for a network it has. */
    @Test
    fun networkChangesReachTheNodeInOrder() = runBlocking {
        MeshNode.ensure(a, "k")
        fake.slowLost = 300
        MeshNode.networkChanged("100|wlan0|192.168.1.20", true, "wlan0", "192.168.1.1", now = 1_000_000)
        MeshNode.networkChanged("none", false, now = 1_000_000)
        MeshNode.networkChanged("101|rmnet_data0|10.20.30.40", true, "rmnet_data0", "10.20.30.1", now = 1_000_000)
        var waited = 0
        while (synchronized(fake.told) { fake.told.size } < 2 && waited < 3000) { kotlinx.coroutines.delay(20); waited += 20 }
        assertEquals(listOf("" to "", "rmnet_data0" to "10.20.30.1"), synchronized(fake.told) { fake.told.toList() })
    }

    /** A change while no node runs (the app was in the background) is still told to Go, and the next start names
     *  the current network first, so the new node binds to it; it does not count as a change of a running node. */
    @Test
    fun networkChangeWithoutANodeIsToldBeforeTheNextStart() = runBlocking {
        MeshNode.networkChanged("100|wlan0|192.168.1.20", true, "wlan0", "192.168.1.1", now = 1_000_000)
        MeshNode.networkChanged("101|rmnet_data0|10.20.30.40", true, "rmnet_data0", "10.20.30.1", now = 1_000_000)
        var waited = 0
        while (synchronized(fake.told) { fake.told.isEmpty() } && waited < 2000) { kotlinx.coroutines.delay(20); waited += 20 }
        assertFalse(MeshNode.settling(now = 1_000_000))
        MeshNode.ensure(a, "k")
        assertEquals(listOf("rmnet_data0" to "10.20.30.1", "rmnet_data0" to "10.20.30.1"), synchronized(fake.told) { fake.told.toList() })
    }

    /** Right after a network change a request without an answer does not start the node again: it is finding its
     *  new path. A forced start, or one after SETTLE_MS, still goes. */
    @Test
    fun noStartAgainWhileTheNodeSettles() = runBlocking {
        MeshNode.ensure(a, "k")
        MeshNode.networkChanged("100|wlan0|192.168.1.20", true, "wlan0", now = 1_000_000)
        MeshNode.networkChanged("101|rmnet_data0|10.20.30.40", true, "rmnet_data0", now = 1_000_000)
        assertTrue(MeshNode.settling(1_000_000 + 1))
        assertFalse(MeshNode.restart(a, "test", now = 1_000_000 + MeshNode.SETTLE_MS - 1))
        assertTrue(MeshNode.restart(a, "test", now = 1_000_000 + MeshNode.SETTLE_MS))
    }

    /** A node that still gets no answer STUCK_MS after its first failure starts again, also while the phone keeps
     *  reporting network changes (each would otherwise hold it for SETTLE_MS more); an answer ends that. */
    @Test
    fun stuckNodeStartsAgainWhileTheNetworkKeepsChanging() = runBlocking {
        MeshNode.ensure(a, "k")
        MeshNode.networkChanged("100|wlan0|192.168.1.20", true, "wlan0", now = 1_000_000)
        MeshNode.networkChanged("101|rmnet_data0|10.20.30.40", true, "rmnet_data0", now = 1_000_000)
        MeshNode.noAnswer(now = 1_000_000)
        assertTrue(MeshNode.settling(1_000_000 + 1))
        MeshNode.answered()
        MeshNode.noAnswer(now = 1_000_000)
        MeshNode.networkChanged("100|wlan0|192.168.1.20", true, "wlan0", now = 1_000_000 + MeshNode.STUCK_MS)
        assertFalse("stuck: no more waiting for a quiet network", MeshNode.settling(1_000_000 + MeshNode.STUCK_MS + 1))
        assertTrue(MeshNode.restart(a, "test", now = 1_000_000 + MeshNode.STUCK_MS + 1))
    }

    /** Every request that waits for the node waits for one start (docs/mesh.md "Requests and the connection"). */
    @Test
    fun requestsWaitForOneSharedStart() = runBlocking {
        MeshNode.ensure(a, "k")
        MeshNode.stop()
        fake.starts.clear()
        fake.slow = 300
        val all = (1..5).map { async(Dispatchers.IO) { MeshNode.ensure(a, null) } }.awaitAll()
        assertEquals(1, fake.starts.size)
        assertTrue(all.all { it == all[0] })
        assertEquals(MeshNode.State.READY, MeshNode.state())
    }

    /** A start that fails fails every request waiting for it once: they do not each run it again in turn. */
    @Test
    fun aFailedStartIsNotRunAgainByEachWaiter() = runBlocking {
        MeshNode.ensure(a, "k")
        MeshNode.stop()
        fake.starts.clear()
        fake.slow = 200
        fake.failWith = "tsnet.Up: context deadline exceeded"
        val got = (1..3).map { async(Dispatchers.IO) { runCatching { MeshNode.ensure(a, null) } } }.awaitAll()
        assertEquals(1, fake.starts.size)
        assertTrue(got.all { (it.exceptionOrNull() as? MeshNode.StartException)?.left == false })
        fake.failWith = null
        fake.slow = 0
        MeshNode.ensure(a, null)
        assertEquals("the next request starts it again", 2, fake.starts.size)
    }

    /** A request waits for the start at most `within`; the start goes on, and the next request joins it. */
    @Test
    fun theWaitForAStartIsBounded() = runBlocking {
        MeshNode.ensure(a, "k")
        MeshNode.stop()
        fake.starts.clear()
        fake.slow = 600
        try {
            MeshNode.ensure(a, null, within = 100)
            fail("waited for the whole start")
        } catch (e: MeshNode.StartException) {
            assertFalse(e.left)
        }
        assertEquals(MeshNode.State.STARTING, MeshNode.state())
        MeshNode.ensure(a, null)
        assertEquals(1, fake.starts.size)
    }

    /** The app goes to the background while a send is on its way: the node ends only once that send is done. */
    @Test
    fun backgroundStopWaitsForRequestsOnTheirWay() = runBlocking {
        MeshNode.ensure(a, "k")
        MeshNode.began()
        MeshNode.setForeground(false, null)
        delay(150)
        assertNotNull("a send is on its way", MeshNode.secretFor(a))
        MeshNode.ended()
        withTimeout(2_000) { while (MeshNode.secretFor(a) != null) delay(10) }
        assertEquals(1, fake.stops)
    }

    /** A send that begins while the background stop waits for another keeps the node until it ends too. */
    @Test
    fun aSendThatBeginsLaterKeepsTheNodeToo() = runBlocking {
        MeshNode.ensure(a, "k")
        MeshNode.began()
        MeshNode.setForeground(false, null)
        MeshNode.began()
        MeshNode.ended()
        delay(150)
        assertNotNull("the second send is still on its way", MeshNode.secretFor(a))
        MeshNode.ended()
        withTimeout(2_000) { while (MeshNode.secretFor(a) != null) delay(10) }
        assertEquals(1, fake.stops)
    }

    /** When Headscale says this device was removed, StartException sets both left and removed so requests stop at once. */
    @Test
    fun removedNodeErrorMarksStartExceptionRemoved() = runBlocking {
        MeshNode.ensure(a, "k")
        MeshNode.stop()
        fake.failWith = "meshclient: device removed from the network"
        try {
            MeshNode.ensure(a, null)
            fail("expected removed StartException")
        } catch (e: MeshNode.StartException) {
            assertTrue(e.left)
            assertTrue(e.removed)
        }
    }

    /** `api.mesh()` appends `?self=<node IP>` and a 502 `X-Taskdesk-Net-Error: removed` fails once without retrying. */
    @Test
    fun apiMeshSendsSelfIPAndHandlesRemoved502() = runBlocking {
        val srv = java.net.ServerSocket(0, 0, java.net.InetAddress.getByName("127.0.0.1"))
        val p = srv.localPort
        val seenPaths = mutableListOf<String>()
        var mode = "mesh"
        val worker = Thread {
            try {
                while (!srv.isClosed) {
                    val s = srv.accept()
                    val first = s.getInputStream().bufferedReader().readLine().orEmpty()
                    val reqPath = first.split(" ").getOrNull(1).orEmpty()
                    synchronized(seenPaths) { seenPaths += reqPath }
                    val resp = if (mode == "mesh") {
                        val body = """{"on":true,"devices":[]}"""
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n$body"
                    } else {
                        "HTTP/1.1 502 Bad Gateway\r\nX-Taskdesk-Net-Error: removed\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    }
                    s.getOutputStream().write(resp.toByteArray())
                    s.close()
                }
            } catch (_: Exception) {}
        }.apply { isDaemon = true; start() }
        try {
            fake.port = p - 1
            MeshNode.ensure(a, "k")
            val api = dev.taskdesk.mobile.api.Api(Pairing("taskdesk", 5272, "t".repeat(48), a))
            api.mesh()
            assertEquals("/api/mesh?self=100.64.0.9", synchronized(seenPaths) { seenPaths.last() })

            val gotRemoved = kotlinx.coroutines.CompletableDeferred<MeshLink>()
            val collector = launch(Dispatchers.IO) {
                MeshNode.deviceRemoved.collect { if (!gotRemoved.isCompleted) gotRemoved.complete(it) }
            }
            mode = "removed"
            val before = synchronized(seenPaths) { seenPaths.size }
            try {
                api.mesh()
                fail("expected removed ApiException")
            } catch (e: dev.taskdesk.mobile.api.ApiException) {
                assertTrue(e.removed)
            }
            assertEquals("must not retry after removed", before + 1, synchronized(seenPaths) { seenPaths.size })
            assertEquals(a, withTimeout(2_000) { gotRemoved.await() })
            collector.cancel()
        } finally {
            srv.close()
            worker.join(500)
        }
    }

    /** An invite link that expired or was used already reads in plain words (as on the iPhone, MeshNetTests). */
    @Test
    fun joinProblemNamesAnExpiredOrUsedLink() {
        assertEquals("the invite link has expired. Make a new one on a device that is already connected",
            MeshNode.joinProblem("meshclient: joining the mesh: tsnet.Up: backend: authkey expired"))
        assertEquals("the invite link was used already. Make a new one on a device that is already connected",
            MeshNode.joinProblem("meshclient: joining the mesh: tsnet.Up: backend: AuthKey has already been used"))
        assertEquals("meshclient: joining the mesh: context deadline exceeded",
            MeshNode.joinProblem("meshclient: joining the mesh: context deadline exceeded"))
        assertNull(MeshNode.joinProblem(null))
    }
}
