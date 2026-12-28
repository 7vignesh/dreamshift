package dev.taskdesk.mobile.ui

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The reply box and a card's form (ComposerLink, web/cardtarget.test.ts, iPhone DockTests): a value typed for a field
 *  goes with the form, the message that waited in the box before the form came in never does. */
class CardTargetTest {
    @Test
    fun formNeverTakesTheMessageThatWaitedInTheBox() {
        var box = "Also export March"
        var target: CardTarget? = null
        val link = ComposerLink(
            target = { target }, set = { target = it },
            takeDraft = { box.trim().also { box = "" } }, restoreDraft = {},
            point = { target = it }, peek = { box.trim() },
        )
        fun field(i: Int) = CardTarget("Field", "form:", field = i) { _, done -> done(true) }
        link.pointField(field(0), focus = false)
        assertNull(link.takeFieldDraft("form:"))
        // The next field keeps what the box held when the form came in.
        link.pointField(field(1), focus = true)
        assertTrue(link.holdsMessage())
        assertNull(link.takeFieldDraft("form:"))
        assertEquals("Also export March", box)
        // Typed for the field since: it is the field's value and leaves the box.
        box = " 553127 "
        assertEquals(1 to "553127", link.takeFieldDraft("form:"))
        assertEquals("", box)
    }
}
