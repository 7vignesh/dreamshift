package dev.taskdesk.mobile

import dev.taskdesk.mobile.api.json
import dev.taskdesk.mobile.gen.ActionKey
import dev.taskdesk.mobile.gen.AssistantMessageItem
import dev.taskdesk.mobile.gen.ActivityItem
import dev.taskdesk.mobile.gen.ChatItem
import dev.taskdesk.mobile.gen.CommandItem
import dev.taskdesk.mobile.gen.ItemStatus
import dev.taskdesk.mobile.gen.NoticeItem
import dev.taskdesk.mobile.gen.Phase
import dev.taskdesk.mobile.gen.Tone
import dev.taskdesk.mobile.gen.UnknownItem
import dev.taskdesk.mobile.gen.UserMessageItem
import dev.taskdesk.mobile.api.ChatEvent
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The generated chat items (gen/ChatItem.kt) read every case of shared/contracts/chatitem.cases.json as the type it
 *  says, with the app's lenient json (the same cases shared/contracts/contracts.test.ts and the iPhone's
 *  ChatItemTests run). */
class ChatItemTest {
    private val cases by lazy {
        val text = javaClass.classLoader!!.getResource("chatitem.cases.json")!!.readText()
        Json.parseToJsonElement(text).jsonObject["cases"]!!.jsonArray.map { it.jsonObject }
    }

    @Test
    fun everyCaseReadsAsItsType() {
        assertTrue(cases.size >= 10)
        for (c in cases) {
            val item = json.decodeFromJsonElement(ChatItem.serializer(), c["item"]!!)
            val want = c["reads"]!!.jsonPrimitive.content
            val name = c["name"]!!.jsonPrimitive.content
            if (want == "unknown") assertTrue(name, item is UnknownItem) else assertEquals(name, want, item.type)
            if (want != "unknown") assertTrue(name, item !is UnknownItem)
        }
    }

    @Test
    fun fieldsAndUnknownValues() {
        val byName = cases.associateBy { it["name"]!!.jsonPrimitive.content }
        fun read(name: String) = json.decodeFromJsonElement(ChatItem.serializer(), byName[name]!!["item"]!!)
        val cmd = read("a failed command with its exit code") as CommandItem
        assertEquals(1L, cmd.exitCode)
        assertEquals(ItemStatus.FAILED, cmd.status)
        assertEquals("pnpm test", cmd.vars?.get("command"))
        assertNull((read("a command still running (exit code null)") as CommandItem).exitCode)
        val odd = read("a value of an enum this app does not know yet") as AssistantMessageItem
        assertEquals(ItemStatus.UNKNOWN, odd.status)
        assertNull("an optional field of an unknown value reads as missing", odd.phase)
        assertEquals(Phase.FINAL_ANSWER, (read("the final answer") as AssistantMessageItem).phase)
        assertEquals("usage limit", (read("a label with a nested part") as NoticeItem).subs?.get("reason")?.key)
        assertEquals("browser", (read("an activity with a field named like a keyword") as ActivityItem).where)
    }

    @Test
    fun anEventWithAnItemStillReads() {
        val ev = json.decodeFromString(dev.taskdesk.mobile.api.ChatEvent.serializer(), """{"id":"t1","at":5,"kind":"tool","name":"Bash","summary":"ls","item":{"id":"t1","type":"command","at":5,"status":"completed","command":"ls","ranBy":"agent","exitCode":0}}""")
        assertEquals("Bash", ev.name)
        assertEquals(0L, (ev.item as CommandItem).exitCode)
        val odd = json.decodeFromString(dev.taskdesk.mobile.api.ChatEvent.serializer(), """{"id":"a","at":1,"kind":"assistant","text":"hi","item":{"type":"hologram","id":"a"}}""")
        assertEquals("hi", odd.text)
        assertTrue(odd.item is UnknownItem)
        val broken = json.decodeFromString(dev.taskdesk.mobile.api.ChatEvent.serializer(), """{"id":"b","at":1,"kind":"assistant","text":"x","item":42}""")
        assertEquals("x", broken.text)
        val none = json.decodeFromString(dev.taskdesk.mobile.api.ChatEvent.serializer(), """{"id":"c","at":1,"kind":"assistant","text":"y"}""")
        assertNull(none.item)
    }

    @Test
    fun statusObjectActionAndOrchestratorStringActionBothDecode() {
        val status = json.decodeFromString(
            dev.taskdesk.mobile.api.ChatEvent.serializer(),
            """{"id":"s1","at":1,"kind":"status","text":"Out of credits.","action":{"key":"switchAccount"},"item":{"id":"s1","type":"notice","at":1,"status":"completed","tone":"warn","text":"Out of credits.","action":{"key":"switchAccount"}}}""",
        )
        assertNull(status.action)
        assertEquals(ActionKey.SWITCH_ACCOUNT, (status.item as NoticeItem).action?.key)

        val orch = json.decodeFromString(
            dev.taskdesk.mobile.api.ChatEvent.serializer(),
            """{"id":"o1","at":2,"kind":"orchestrator","action":"continue","text":"Go on."}""",
        )
        assertEquals("continue", orch.action)
    }

    /** The phone chat page sends a message's text once, in the event (server/mobile.ts slimEvents): an item without
     *  its text still reads, and the row's text is the event's. */
    @Test
    fun aPageWhoseItemsLeaveTheTextOut() {
        val page = """[{"id":"u1","at":1,"icon":"retry","tone":"info","kind":"user","text":"[Dreamshift: a scheduled run of the Bot OSS Manager]\nCheck the open pull requests.","by":"system","item":{"id":"u1","type":"user_message","at":1,"status":"completed","origin":{"kind":"automation"},"keep":true}},{"id":"a1","at":2,"kind":"assistant","text":"Done.","item":{"id":"a1","type":"assistant_message","at":2,"status":"completed","keep":true}},{"id":"s1","at":3,"labelKey":"Dreamshift is choosing the folder…","icon":"folder","tone":"info","kind":"status","text":"Dreamshift is choosing the folder…","item":{"id":"s1","type":"notice","at":3,"status":"completed","labelKey":"Dreamshift is choosing the folder…","icon":"folder","tone":"info","keep":true}}]"""
        val events = json.decodeFromString<List<ChatEvent>>(page)
        assertEquals(listOf("u1", "a1", "s1"), events.map { it.id })
        val u = events[0].item as UserMessageItem
        assertEquals("", u.text)
        assertNotNull(u.origin)
        assertEquals(true, u.keep)
        assertEquals("[Dreamshift: a scheduled run of the Bot OSS Manager]\nCheck the open pull requests.", events[0].text)
        assertTrue(events[1].item is AssistantMessageItem)
        assertEquals("Done.", events[1].text)
        assertEquals(Tone.INFO, (events[2].item as NoticeItem).tone)
        assertEquals("Dreamshift is choosing the folder…", events[2].text)
    }
}
