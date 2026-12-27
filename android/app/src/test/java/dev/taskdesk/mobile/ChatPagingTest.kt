package dev.taskdesk.mobile

import dev.taskdesk.mobile.api.ChatEvent
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** The open chat in pages: every case of web/chatpaging.cases.json (the test resources include web/), the cases the
 *  iPhone's ChatPaging runs too. Events there are written "id/text". */
class ChatPagingTest {
    private val json = Json { ignoreUnknownKeys = true }
    private val file = json.parseToJsonElement(javaClass.classLoader!!.getResource("chatpaging.cases.json")!!.readText()).jsonObject

    private fun events(e: JsonElement?): List<ChatEvent> =
        if (e == null || e is JsonNull) emptyList()
        else e.jsonArray.mapIndexed { i, v ->
            val (id, text) = v.jsonPrimitive.content.split("/", limit = 2)
            ChatEvent(id = id, at = i.toDouble(), kind = "assistant", text = text)
        }
    private fun str(e: JsonElement?): String? = if (e == null || e is JsonNull) null else e.jsonPrimitive.content
    private fun written(l: List<ChatEvent>?): List<String>? = l?.map { "${it.id}/${it.text}" }

    @Test
    fun everyCase() {
        val cases = file["cases"]!!.jsonArray
        assertTrue(cases.size >= 13)
        for (c in cases) {
            val o = c.jsonObject
            val name = o["name"]!!.jsonPrimitive.content
            val page = events(o["page"])
            val from = str(o["from"])
            val got: List<ChatEvent>? = when (val fn = o["fn"]!!.jsonPrimitive.content) {
                "carried" -> ChatPaging.carried(page, from)
                "join" -> ChatPaging.join(events(o["shown"]), page, from, o["carried"]!!.jsonArray.map { it.jsonPrimitive.content }.toSet())
                "prepend" -> ChatPaging.prepend(events(o["shown"]), from, page)
                else -> error("unknown fn $fn in $name")
            }
            val want = o["want"]?.takeIf { it !is JsonNull }?.jsonArray?.map { it.jsonPrimitive.content }
            assertEquals(name, want, written(got))
        }
    }
}
