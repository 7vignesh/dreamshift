package dev.taskdesk.mobile

import java.time.LocalDateTime
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** Every case of web/todos.cases.json: the due label and heading, the cases the web (todos.test.ts) and the iPhone run too. */
class TodoRulesTest {
    @Test
    fun cases() {
        val file = Json.parseToJsonElement(javaClass.classLoader!!.getResource("todos.cases.json")!!.readText()).jsonObject
        val cases = file["cases"]!!.jsonArray.map { it.jsonObject }
        assertTrue(cases.size > 10)
        for (c in cases) {
            val name = c["name"]!!.jsonPrimitive.content
            val now = LocalDateTime.parse(c["now"]!!.jsonPrimitive.content)
            val due = c["due"]?.jsonPrimitive?.contentOrNull
            assertEquals(name, c["bucket"]!!.jsonPrimitive.content, TodoRules.bucket(due, now))
            if (due != null) {
                val want = c["text"]!!.jsonPrimitive.content to TodoRules.Tone.valueOf(c["tone"]!!.jsonPrimitive.content.uppercase())
                assertEquals(name, want, TodoRules.label(due, now))
            }
        }
    }
}
