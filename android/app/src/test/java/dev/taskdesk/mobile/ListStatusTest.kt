package dev.taskdesk.mobile

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.double
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** The list's status while it updates (ListStatus.kt): every case of web/liststatus.cases.json, the same cases the
 *  iPhone's ListStatusTests run. */
class ListStatusTest {
    private val spec = Json.parseToJsonElement(javaClass.classLoader!!.getResource("liststatus.cases.json")!!.readText()).jsonObject

    @Test
    fun constants() {
        assertEquals(spec["syncAfterMs"]!!.jsonPrimitive.double, ListStatus.SYNC_AFTER_MS, 0.0)
        assertEquals(spec["staleAfterMs"]!!.jsonPrimitive.double, ListStatus.STALE_AFTER_MS, 0.0)
    }

    @Test
    fun everyCase() {
        val cases = spec["cases"]!!.jsonArray
        assertTrue(cases.size >= 10)
        for (c in cases) {
            val o = c.jsonObject
            val name = o["name"]!!.jsonPrimitive.content
            val s = o["state"]!!.jsonObject
            val age = s["listAgeMs"]!!.let { if (it is JsonNull) null else it.jsonPrimitive.double }
            val got = ListStatus.show(
                updating = s["updating"]!!.jsonPrimitive.boolean,
                updatingForMs = s["updatingForMs"]!!.jsonPrimitive.double,
                listAgeMs = age,
                offline = s["offline"]!!.jsonPrimitive.boolean,
                error = s["error"]!!.jsonPrimitive.boolean,
            )
            assertEquals(name, o["show"]!!.jsonPrimitive.content, got.name.lowercase())
        }
    }
}
