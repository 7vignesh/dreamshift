package dev.taskdesk.mobile

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.double
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** Every case of web/textin.cases.json (web/textin.test.ts and the iPhone's TextInTests run them too). */
class TextInTest {
    private val file = Json.parseToJsonElement(javaClass.classLoader!!.getResource("textin.cases.json")!!.readText()).jsonObject
    private fun cases(k: String) = file[k]!!.jsonArray.map { it.jsonObject }

    @Test
    fun plain() {
        assertTrue(cases("plain").size > 10)
        for (c in cases("plain")) {
            val input = c["in"]!!.jsonPrimitive.content
            assertEquals("$input (${c["why"]?.jsonPrimitive?.content})", c["out"]!!.jsonPrimitive.content, TextIn.plain(input))
        }
    }

    @Test
    fun numbers() {
        for (c in cases("number")) {
            val o = c["out"]
            val want = if (o == null || o is JsonNull) null else o.jsonPrimitive.double
            assertEquals(c["in"].toString(), want, TextIn.parseNumber(c["in"]!!.jsonPrimitive.content))
        }
    }
}
