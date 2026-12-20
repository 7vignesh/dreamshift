package dev.taskdesk.mobile

import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** The calm offline line while the service restarts (RestartNotice.kt): the same rule as the iPhone and the web. */
class RestartNoticeTest {
    private val at = 1_000_000_000L
    private val update = RestartNotice.Notice(at, update = true)
    private val restart = RestartNotice.Notice(at, update = false)

    @After fun reset() {
        RestartNotice.outage(false)
        RestartNotice.demo = false
    }

    @Test fun calmOnlyForAnOutageThatStartsWithTheNoticeForThreeMinutesAtMost() {
        assertEquals(RestartNotice.Calm.UPDATE, RestartNotice.calm(update, at + 12_000, at + 30_000))
        assertEquals(RestartNotice.Calm.RESTART, RestartNotice.calm(restart, at + 12_000, at + 30_000))
        // Not known yet when it began: it begins now.
        assertEquals(RestartNotice.Calm.UPDATE, RestartNotice.calm(update, null, at + 20_000))
        // Down longer than three minutes: the plain line says what really is.
        assertNull(RestartNotice.calm(update, at + 12_000, at + 12_000 + RestartNotice.CALM_MS))
        // An outage long after the notice, or one from before it, is not this restart.
        assertNull(RestartNotice.calm(update, at + RestartNotice.NOTICE_MS + 1_000, at + RestartNotice.NOTICE_MS + 5_000))
        assertNull(RestartNotice.calm(update, at - 5_000, at + 10_000))
        assertNull(RestartNotice.calm(null, at, at + 5_000))
    }

    @Test fun theServersHeaderAndTheOutage() {
        RestartNotice.noteHeader("update", at)
        assertEquals(RestartNotice.Notice(at, update = true), RestartNotice.last)
        RestartNotice.noteHeader(null, at + 4_000)
        RestartNotice.noteHeader("something else", at + 4_000)
        assertEquals(at, RestartNotice.last?.at)
        RestartNotice.noteHeader("restart", at + 8_000)
        assertEquals(RestartNotice.Notice(at + 8_000, update = false), RestartNotice.last)
        RestartNotice.outage(true, at + 20_000)
        RestartNotice.outage(true, at + 24_000)
        assertEquals(at + 20_000, RestartNotice.outageSince)
        assertEquals(RestartNotice.Calm.RESTART, RestartNotice.now(at + 30_000))
        RestartNotice.outage(false)
        assertNull(RestartNotice.outageSince)
    }
}
