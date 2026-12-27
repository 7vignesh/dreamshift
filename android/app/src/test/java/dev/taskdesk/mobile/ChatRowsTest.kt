package dev.taskdesk.mobile

import dev.taskdesk.mobile.api.ChatEvent
import dev.taskdesk.mobile.ui.chatRows
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** The chat's rows in order (ui/ChatScreen.kt chatRows): every case of web/chatrows.cases.json, the same cases
 *  web/chatitems.test.ts (toItems) and the iPhone's ChatRowsTests (ChatModel.compute) run. An answered card shows right
 *  above the message that answered it. */
class ChatRowsTest {
    @Test fun sharedCases() {
        val cases = Json.parseToJsonElement(javaClass.classLoader!!.getResource("chatrows.cases.json")!!.readText()).jsonObject["cases"]!!.jsonArray
        assertTrue(cases.size >= 8)
        for (c in cases) {
            val o = c.jsonObject
            val events = o["events"]!!.jsonArray.map { dev.taskdesk.mobile.api.json.decodeFromJsonElement(ChatEvent.serializer(), it) }
            val want = o["rows"]!!.jsonArray.map { it.jsonPrimitive.content }
            assertEquals(o["name"]!!.jsonPrimitive.content, want, chatRows(events).map { it.id })
        }
    }

    /** A pick (a message that only picked an option) is no row of its own, but its card still shows where it was. */
    @Test fun aHeldCardComesBeforeAPickThatIsNoRow() {
        val q = ChatEvent("q", kind = "ask", question = "Region?", answered = true)
        val said = ChatEvent("a", kind = "assistant", text = "Pick one.")
        val pick = ChatEvent("p", kind = "user", text = "EU", by = "person", mode = "continue")
        val next = ChatEvent("n", kind = "assistant", text = "EU it is.")
        assertEquals(listOf("a", "q", "n"), chatRows(listOf(q, said, pick, next), picks = setOf("p")).map { it.id })
    }
}
