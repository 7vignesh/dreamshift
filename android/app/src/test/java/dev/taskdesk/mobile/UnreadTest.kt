package dev.taskdesk.mobile

import dev.taskdesk.mobile.api.TaskItem
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.double
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** Unread rules: every case of web/unread.cases.json, the same cases web/unread.test.ts and the iPhone's UnreadTests run. */
class UnreadTest {
    private val later = Unread.FROM + 1000
    private fun t(seen: Map<String, Double>? = null, viewAt: Double = later, status: String = "input", busy: Boolean = false) =
        TaskItem("a", status = status, busy = busy, viewAt = viewAt, seen = seen)

    private fun task(o: JsonObject) = TaskItem(
        "a",
        status = o["status"]?.jsonPrimitive?.contentOrNull ?: "input",
        busy = o["busy"]?.jsonPrimitive?.booleanOrNull ?: false,
        updatedAt = o["updatedAt"]?.jsonPrimitive?.doubleOrNull ?: 0.0,
        viewAt = o["viewAt"]?.jsonPrimitive?.doubleOrNull,
        seen = o["seen"]?.jsonObject?.mapValues { it.value.jsonPrimitive.double },
        channel = o["channel"]?.jsonPrimitive?.contentOrNull,
    )

    @Test fun sharedCases() {
        val file = Json.parseToJsonElement(javaClass.classLoader!!.getResource("unread.cases.json")!!.readText()).jsonObject
        assertEquals(Unread.FROM, file["from"]!!.jsonPrimitive.double, 0.0)
        val cases = file["cases"]!!.jsonArray.map { it.jsonObject }
        assertTrue(cases.size >= 10)
        for (c in cases) {
            val name = c["name"]!!.jsonPrimitive.content
            assertEquals(name, c["unread"]!!.jsonPrimitive.boolean, Unread.isUnread(task(c["task"]!!.jsonObject), c["who"]!!.jsonPrimitive.content))
        }
    }

    /** The open chat's task is marked read with every list load while it has news (#1106): a task the phone started
     *  turned bold with its first answer although its chat stayed open. */
    @Test fun openChatIsSeen() {
        // Created on the phone: seen at the create, then the turn ended (news later) while the chat was open.
        val answered = t(seen = mapOf("" to later), viewAt = later + 10_000)
        assertEquals(true, Unread.seeOpen(answered, "", starting = false))
        // Not while the phone still starts it (the server does not know it yet).
        assertEquals(false, Unread.seeOpen(t(), "", starting = true))
        // Nothing new since it was seen: no call.
        assertEquals(false, Unread.seeOpen(t(seen = mapOf("" to later + 1)), "", starting = false))
        // Marked unread right there (row menu beside the chat): it stays unread.
        assertEquals(false, Unread.seeOpen(t(seen = mapOf("" to -1.0)), "", starting = false))
        // Each person's own seen.
        assertEquals(true, Unread.seeOpen(t(seen = mapOf("bob" to later + 1)), "alice", starting = false))
        assertEquals(false, Unread.seeOpen(null, "", starting = false))
    }
}
