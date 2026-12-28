package dev.taskdesk.mobile

import dev.taskdesk.mobile.api.ChatEvent
import dev.taskdesk.mobile.api.ChatPage
import dev.taskdesk.mobile.api.ItemFields
import dev.taskdesk.mobile.api.json
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The chat rows read from the item: every case of shared/items/itemonly.cases.json (written by
 *  server/phoneitems.test.ts; the same cases as the iPhone's ItemFieldsTests). Each case is one row in both shapes of
 *  the events page: `old` (a server, or a request, without `item=1`) and `wire` (with it: each field once, in the
 *  item). Filled from its item (ItemFields), each shape reads as `filled`, so the screens draw the same row. */
class ItemFieldsTest {
    private val cases by lazy {
        val text = javaClass.classLoader!!.getResource("itemonly.cases.json")!!.readText()
        Json.parseToJsonElement(text).jsonObject["cases"]!!.jsonArray.map { it.jsonObject }
    }
    private fun read(c: JsonObject, k: String) = json.decodeFromJsonElement(ChatEvent.serializer(), c[k]!!)
    private fun name(c: JsonObject) = c["name"]!!.jsonPrimitive.content
    /** The fields the screens read: all but the item and a step list's input (loaded on demand now). */
    private fun shown(e: ChatEvent) = e.copy(item = null, args = null)

    @Test fun bothShapesReadAsTheSameRow() {
        assertTrue(cases.size >= 20)
        for (c in cases) {
            val wire = read(c, "wire")
            assertNotNull(name(c), wire.item)
            assertEquals("${name(c)}: item-only", shown(read(c, "filled")), shown(ItemFields.fill(wire)))
            assertEquals("${name(c)}: older shape", shown(read(c, "filled")), shown(ItemFields.fill(read(c, "old"))))
        }
    }

    @Test fun aToolStepGoesAsItsItem() {
        val byName = cases.associateBy(::name)
        val bash = read(byName["a shell command with its output and exit code"]!!, "wire")
        assertNull(bash.label)
        assertNull(bash.cmd)
        val e = ItemFields.fill(bash)
        assertEquals("pnpm test", e.cmd)
        assertEquals("Ran a command", e.labelKey)
        assertTrue(e.result.orEmpty().startsWith("Exit code 1"))
        val edit = ItemFields.fill(read(byName["an edit with its lines"]!!, "wire"))
        assertEquals(listOf(2, 1), listOf(edit.added, edit.removed))
        val user = read(byName["a message of the person"]!!, "wire")
        assertNull(user.text)
        assertEquals("Please fix the login", ItemFields.fill(user).text)
    }

    @Test fun thePageIsFilledWhenItIsDecoded() {
        val c = cases.first { name(it) == "a message of the person" }
        val page = ChatPage.decode("""{"events":[${c["wire"]}],"older":0}""")
        assertEquals("Please fix the login", page.events.single().text)
        // An event without an item (a fold stub) stays as it is.
        val stub = json.decodeFromString(ChatEvent.serializer(), """{"id":"f","at":1,"kind":"fold","foldId":"a","count":3}""")
        assertEquals(stub, ItemFields.fill(stub))
    }
}
