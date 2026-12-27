package dev.taskdesk.mobile

import dev.taskdesk.mobile.api.TaskItem
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.double
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** The read mark: every case of web/readmark.cases.json, the same cases the iPhone's ReadMarkTests run. */
class ReadMarkTest {
    private fun task(o: JsonObject, id: String = "a") = TaskItem(
        id,
        status = o["status"]?.jsonPrimitive?.contentOrNull ?: "input",
        updatedAt = o["updatedAt"]?.jsonPrimitive?.doubleOrNull ?: 0.0,
        viewAt = o["viewAt"]?.jsonPrimitive?.doubleOrNull,
        seen = o["seen"]?.jsonObject?.mapValues { it.value.jsonPrimitive.double },
    )

    @Test fun cases() {
        val file = Json.parseToJsonElement(javaClass.classLoader!!.getResource("readmark.cases.json")!!.readText()).jsonObject
        assertEquals(ReadMark.KEEP_MS, file["keepMs"]!!.jsonPrimitive.long)
        val cases = file["cases"]!!.jsonArray.map { it.jsonObject }
        assertTrue(cases.size > 5)
        for (c in cases) {
            val name = c["name"]!!.jsonPrimitive.content
            val who = c["who"]!!.jsonPrimitive.content
            val mark = ReadMark.of(task(c["marked"]!!.jsonObject), who, c["mark"]!!.jsonPrimitive.content == "unread", now = 0)
            val server = c["server"]!!.takeIf { it != JsonNull }?.jsonObject?.let { task(it) }
            val now = c["ageMs"]!!.jsonPrimitive.long
            val kept = mark.kept(server, now)
            assertEquals("$name: kept", c["kept"]!!.jsonPrimitive.boolean, kept)
            // What Store publishes: the server's list with the marks still kept on top.
            val marks = mutableMapOf("a" to mark)
            val row = ReadMark.onTop(listOfNotNull(server), marks, now).firstOrNull()
            assertEquals("$name: still held", kept, marks.containsKey("a"))
            assertEquals("$name: row", c["rowUnread"]!!.jsonPrimitive.booleanOrNull, row?.let { Unread.isUnread(it, who) })
        }
    }

    @Test fun onTopTouchesOnlyMarkedTasksAndKeepsOtherPeoplesMarks() {
        val news = Unread.FROM + 5000
        val a = TaskItem("a", viewAt = news, seen = mapOf("bob" to -1.0))
        val b = TaskItem("b", viewAt = news)
        val marks = mutableMapOf("a" to ReadMark.of(a, "alice", unread = false, now = 0))
        val out = ReadMark.onTop(listOf(a, b), marks, now = 1000)
        assertEquals(false, Unread.isUnread(out[0], "alice"))
        assertEquals(-1.0, out[0].seen!!["bob"]!!, 0.0)
        assertEquals(b, out[1])
        // The server took the read: the mark goes and the server's copy shows as it is.
        val took = a.copy(seen = mapOf("bob" to -1.0, "alice" to news + 10))
        assertEquals(listOf(took, b), ReadMark.onTop(listOf(took, b), marks, now = 2000))
        assertTrue(marks.isEmpty())
    }
}
