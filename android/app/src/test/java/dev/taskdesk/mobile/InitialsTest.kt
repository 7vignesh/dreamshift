package dev.taskdesk.mobile

import org.junit.Assert.assertEquals
import org.junit.Test

class InitialsTest {
    @Test
    fun firstCharKeepsAnEmojiWhole() {
        assertEquals("\uD83C\uDF89", firstChar("  \uD83C\uDF89 Alex "))
        assertEquals("\uD801\uDC00", firstChar("\uD801\uDC00lex"))
        assertEquals("A", firstChar("Alex"))
        assertEquals("", firstChar("  "))
        assertEquals("", firstChar(null))
    }
}
