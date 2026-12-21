package dev.taskdesk.mobile

import dev.taskdesk.mobile.api.ApiException
import dev.taskdesk.mobile.api.ChatEvent
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** The text outbox's pure parts (TextOutbox.kt); the rule itself is OutboxRulesTest. */
class TextOutboxTest {
    private fun item(id: String, text: String, task: String = "t", after: Double = 10.0, state: String = "failed") =
        TextOutbox.Item(id = id, taskId = task, text = text, key = "k-$id", at = 0, after = after, state = state)

    @Test
    fun aTryThatWasOnItsWayWhenTheAppClosedIsNotSentAfterTheRestart() {
        val back = TextOutbox.restored(listOf(item("a", "hi", state = "sending"), item("b", "yo")), now = 60_000)
        assertEquals(listOf("failed", "failed"), back.map { it.state })
        assertEquals("k-a", back[0].key)
    }

    @Test
    fun aMessageKeptLongerThanAWeekGoes() {
        val week = TextOutbox.KEEP_DAYS * 86_400_000L
        assertEquals(1, TextOutbox.restored(listOf(item("a", "hi")), now = week).size)
        assertEquals(0, TextOutbox.restored(listOf(item("a", "hi")), now = week + 1).size)
    }

    @Test
    fun theChatsCopySettlesOnlyThatTasksMessage() {
        val list = listOf(item("a", "ok"), item("b", "ok", task = "u"), item("c", "ok"))
        val ev = listOf(ChatEvent(id = "e1", at = 20.0, kind = "user", text = "ok", by = "person"))
        assertEquals(listOf("b", "c"), TextOutbox.settled(list, "t", ev).map { it.id })
        assertEquals(list, TextOutbox.settled(list, "t", emptyList()))
    }

    @Test
    fun aSendThatFailedWhileTheReadThatBroughtTheConnectionBackStillWaitedGoesAgain() {
        // Seen live: the list read started at 0 and retried through the outage; the voice message gave up at 5 s; the
        // read got its answer at 12 s. The connection came back at 12 s, so the failure at 5 s was not on it.
        val readStarted = 0L; val failed = 5_000L; val answered = 12_000L
        assertFalse(TextOutbox.triedSince(triedAt = 0, failedAt = failed, backAt = answered))
        assertTrue(TextOutbox.triedSince(triedAt = 0, failedAt = failed, backAt = readStarted)) // the old rule: it waited
        // A try on the connection that is back still counts: no loop.
        assertTrue(TextOutbox.triedSince(triedAt = 13_000, failedAt = failed, backAt = answered))
        assertTrue(TextOutbox.triedSince(triedAt = 0, failedAt = 13_000, backAt = answered))
    }

    @Test
    fun onlyA404OfTheChatMeansTheTaskIsGone() {
        assertTrue(TextOutbox.chatGone(ApiException(404, "Not found")))
        assertFalse(TextOutbox.chatGone(ApiException(0, "no answer")))
        assertFalse(TextOutbox.chatGone(ApiException(403, "Not yours")))
        assertFalse(TextOutbox.chatGone(ApiException(500, "boom")))
        assertFalse(TextOutbox.chatGone(ApiException(404, "removed", removed = true)))
        assertFalse(TextOutbox.chatGone(java.io.IOException("reset")))
    }
}
