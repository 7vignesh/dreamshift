package dev.taskdesk.mobile

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** A dictation whose text could not be written down keeps its recording for Try again (FailedDictations, #3122). */
class FailedDictationsTest {
    private val first = byteArrayOf(1, 2, 3)
    private val second = byteArrayOf(4, 5)

    @Test fun tryAgainGivesTheRecordingsBackInOrder() {
        val f = FailedDictations()
        f.fail("t1", "Server error", first)
        f.fail("t1", "Took too long", second)
        assertEquals("the latest error shows", "Took too long", f.error("t1"))
        assertNull("another box has none", f.error("t2"))

        val again = f.retry("t1")
        assertEquals(2, again.size)
        assertArrayEquals(first, again[0])
        assertArrayEquals(second, again[1])
        assertNull("the error goes with Try again", f.error("t1"))
        assertTrue("taken once", f.retry("t1").isEmpty())
    }

    @Test fun closingTheErrorDropsTheRecording() {
        val f = FailedDictations()
        f.fail(RecordOwner.NEW_TASK, "Offline", first)
        f.fail("t1", "Offline", second)
        f.clear(RecordOwner.NEW_TASK)
        assertNull(f.error(RecordOwner.NEW_TASK))
        assertTrue(f.retry(RecordOwner.NEW_TASK).isEmpty())
        // The other box keeps its own.
        assertEquals("Offline", f.error("t1"))
        assertArrayEquals(second, f.retry("t1").single())
    }
}
