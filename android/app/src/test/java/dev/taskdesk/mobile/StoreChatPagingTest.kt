package dev.taskdesk.mobile

import android.os.Looper
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.util.Collections
import java.util.concurrent.atomic.AtomicInteger

/**
 * The open chat in pages against a server (ChatPaging, Store.loadEarlierChat): once the person has scrolled up and an
 * older page is loaded, the poll still asks only for the chat's end (`limit=300`) and joins it onto the older page.
 * Every poll used to load the whole chat from then on (a Bot's 10k rows: 27 MB decoded at every change).
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class StoreChatPagingTest {
    private var server: LocalHttpStub? = null

    @After fun tearDown() { server?.stop(); server = null }

    /** Main looper frames until `done` (the loads run on the network's threads, their answers land on the main thread). */
    private fun waitFor(what: String, done: () -> Boolean) {
        repeat(400) {
            shadowOf(Looper.getMainLooper()).idle()
            if (done()) return
            Thread.sleep(10)
        }
        throw AssertionError("timed out: $what")
    }

    @Test
    fun anOlderPageStaysAndThePollAsksOnlyForTheEnd() {
        val count = AtomicInteger(700)
        val asked = Collections.synchronizedList(mutableListOf<String>())
        fun ev(n: Int) = """{"id":"e$n","at":$n,"kind":"assistant","text":"Step $n"}"""
        val s = LocalHttpStub { req ->
            val path = req.path
            when {
                path.startsWith("/api/tasks?archived=none") ->
                    LocalHttpStub.Action.Reply(200, mapOf("Content-Type" to "application/json"), """[{"id":"a","title":"A long chat","status":"working"}]""")
                path.startsWith("/api/tasks/a/events") -> {
                    asked.add(path)
                    val q = path.substringAfter('?', "").split('&').filter { it.contains('=') }.associate { it.substringBefore('=') to it.substringAfter('=') }
                    val n = count.get()
                    val limit = q["limit"]?.toInt() ?: n
                    // `before=eK`: the page before event K; else the chat's end.
                    val end = q["before"]?.removePrefix("e")?.toInt()?.minus(1) ?: n
                    val start = maxOf(1, end - limit + 1)
                    val events = (start..end).joinToString(",") { ev(it) }
                    val tag = "\"ev.$n\""
                    if (q["before"] == null && req.headers["if-none-match"] == tag) LocalHttpStub.Action.Reply(304, mapOf("ETag" to tag), "")
                    else LocalHttpStub.Action.Reply(200, mapOf("Content-Type" to "application/json", "ETag" to tag),
                        """{"events":[$events],"older":${start - 1},"from":"e$start","version":"x.1"}""")
                }
                else -> LocalHttpStub.Action.Reply(404, mapOf("Content-Type" to "application/json"), "{}")
            }
        }
        server = s
        val store = Store(RuntimeEnvironment.getApplication())
        store.pairing.value = Pairing("127.0.0.1", s.port, "b".repeat(32))

        store.open("a")
        waitFor("the chat's end") { store.chatLoaded.value && store.events.value.size == 300 }
        assertEquals("e401", store.events.value.first().id)
        assertEquals(400, store.chatOlder.value)

        // Scrolled up to the top: one older page goes in front.
        store.loadEarlierChat()
        waitFor("the older page") { store.events.value.size == 600 }
        assertEquals("e101", store.events.value.first().id)
        assertEquals(100, store.chatOlder.value)
        assertTrue(asked.any { it.endsWith("limit=300&before=e401") })

        // The agent writes on: the poll brings the new end page, which joins onto the older page.
        count.set(701)
        store.refresh()
        waitFor("the new event") { store.events.value.lastOrNull()?.id == "e701" }
        assertEquals(601, store.events.value.size)
        assertEquals("e101", store.events.value.first().id)
        assertEquals(100, store.chatOlder.value)

        // Never the whole chat: every read of it asked for one page.
        assertTrue(asked.toString(), asked.all { it.contains("limit=300") })

        // Back at the end: the older page goes again, the chat holds the last polled page.
        store.dropEarlierChat()
        assertEquals(300, store.events.value.size)
        assertEquals("e402", store.events.value.first().id)
        assertEquals(401, store.chatOlder.value)
    }
}
