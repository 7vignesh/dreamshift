package dev.taskdesk.mobile

import dev.taskdesk.mobile.api.ChatEvent
import dev.taskdesk.mobile.api.StackCard
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.builtins.MapSerializer
import kotlinx.serialization.builtins.serializer
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** The decision stack: every case of web/stack.cases.json (the test resources include web/), the cases web/stack.test.ts
 *  and ios/DreamshiftTests/StackTests.swift run too. */
class StackRuleTest {
    private val json = Json { ignoreUnknownKeys = true }
    private val file = json.parseToJsonElement(javaClass.classLoader!!.getResource("stack.cases.json")!!.readText()).jsonObject
    private val shared = json.decodeFromJsonElement(ListSerializer(StackCard.serializer()), file["stack"]!!.jsonObject["cards"]!!)

    private fun text(s: String?): JsonElement = if (s == null) JsonNull else JsonPrimitive(s)
    private fun list(l: List<String>): JsonElement = JsonArray(l.map { JsonPrimitive(it) })
    private fun strs(e: JsonElement?): List<String> = if (e == null || e is JsonNull) emptyList() else e.jsonArray.map { it.jsonPrimitive.content }
    private fun str(e: JsonElement?): String? = if (e == null || e is JsonNull) null else e.jsonPrimitive.content

    @Test
    fun everyCase() {
        val cases = file["cases"]!!.jsonArray
        assertTrue(cases.size >= 20)
        for (c in cases) {
            val o = c.jsonObject
            val name = o["name"]!!.jsonPrimitive.content
            // A case may bring its own stack (questions on cards); else the file's shared one.
            val cards = o["stack"]?.let { json.decodeFromJsonElement(ListSerializer(StackCard.serializer()), it.jsonObject["cards"]!!) } ?: shared
            val card = str(o["card"])?.let { id -> cards.first { it.id == id } }
            val skipped = strs(o["skipped"])
            val got: JsonElement = when (val fn = o["fn"]!!.jsonPrimitive.content) {
                "queueOf" -> list(Stacks.queue(cards, skipped))
                "currentOf" -> text(Stacks.current(cards, skipped, str(o["at"]))?.id)
                "nextAfter" -> text(Stacks.next(cards, skipped, str(o["from"])))
                "nextAfterPending" -> {
                    val pending = o["pending"]?.let {
                        json.decodeFromJsonElement(MapSerializer(String.serializer(), Stacks.PendingPick.serializer()), it)
                    }.orEmpty()
                    val eff = Stacks.applyPendingPicks(cards, pending)
                    text(Stacks.next(eff, skipped, str(o["from"])))
                }
                "decisionPhase" -> text(Stacks.decisionPhase(card!!, strs(o["inFlight"]).toSet()))
                "resolvePickConflict" -> text(Stacks.resolvePickConflict(card!!, o["option"]?.jsonPrimitive?.content?.toIntOrNull() ?: 0, str(o["actor"])))
                "previousOf" -> text(Stacks.previous(cards, str(o["from"])))
                "waitsFor" -> list(Stacks.waitsFor(cards, card!!))
                "countsOf" -> Stacks.counts(cards).let { n ->
                    buildJsonObject { put("total", n.total); put("waiting", n.waiting); put("decided", n.decided); put("running", n.running); put("done", n.done); put("failed", n.failed); put("withdrawn", n.withdrawn) }
                }
                "positionOf" -> Stacks.position(cards, card!!.id).let { (n, of) -> buildJsonObject { put("n", n); put("of", of) } }
                "stackLine" -> text(Stacks.line(cards))
                "undoKind" -> text(Stacks.undoKind(card!!))
                "askingCard" -> JsonPrimitive(Stacks.asking(card!!))
                "openStackOf" -> text(Stacks.openStack(json.decodeFromJsonElement(ListSerializer(ChatEvent.serializer()), o["events"]!!))?.id)
                "monitorStackOf" -> text(Stacks.monitorStack(json.decodeFromJsonElement(ListSerializer(ChatEvent.serializer()), o["events"]!!))?.id)
                "graceInfo" -> {
                    val dueAt = Stacks.graceDueAt(cards)
                    val now = o["now"]?.jsonPrimitive?.content?.toDoubleOrNull() ?: 0.0
                    buildJsonObject {
                        put("count", Stacks.unsent(cards).size)
                        put("dueAt", (dueAt ?: 0.0).toInt())
                        put("sec", Stacks.graceCountdownSec(dueAt, now))
                    }
                }
                "filterStackCards" -> list(Stacks.filterCards(cards, str(o["filter"]) ?: "all").map { it.id })
                "filterCountsOf" -> Stacks.filterCounts(cards).let { fc ->
                    buildJsonObject { put("all", fc.all); put("open", fc.open); put("active", fc.active); put("done", fc.done) }
                }
                "shownReset" -> {
                    fun shown(e: JsonElement?) = e!!.jsonObject.let { Stacks.Shown(str(it["id"]), it["rev"]!!.jsonPrimitive.content.toInt()) }
                    text(Stacks.shownReset(shown(o["seen"]), shown(o["shown"])).name.lowercase())
                }
                else -> error("unknown fn $fn")
            }
            assertEquals(name, o["want"], got)
        }
    }

    @Test
    fun navigateWraps() {
        val cards = listOf("a", "b", "c").map { StackCard(id = it, question = it, rev = 1, state = "open") }
        assertEquals("b", Stacks.navigate(cards, "a", 1))
        assertEquals("a", Stacks.navigate(cards, "c", 1))
        assertEquals("c", Stacks.navigate(cards, "a", -1))
        assertEquals("a", Stacks.navigate(cards, "b", -1))
    }

    @Test
    fun applyingClosedOptimisticallyAndRollback() {
        val card = StackCard(id = "a", question = "Merge?", rev = 1, state = "open")
        val s1 = ChatEvent(id = "s1", at = 1.0, kind = "stack", cards = listOf(card))
        val s2 = ChatEvent(id = "s2", at = 2.0, kind = "stack", closed = "Closed by server", cards = listOf(card))
        val ask = ChatEvent(id = "a1", at = 3.0, kind = "ask", question = "Wait?")

        val patched = Stacks.applyingClosed(listOf(s1, s2, ask), mapOf("s1" to "Closed by you", "s2" to "Override", "a1" to "Ignored"))
        assertEquals("Closed by you", patched[0].closed)
        assertEquals("Closed by server", patched[1].closed)
        assertEquals(null, patched[2].closed)
        assertEquals(null, Stacks.openStack(patched))
        // Rollback (empty closed map) restores the open stack.
        assertEquals("s1", Stacks.openStack(Stacks.applyingClosed(listOf(s1, s2), emptyMap()))?.id)
    }

    @Test
    fun askKeyAndCardExplain() {
        assertEquals("c1||Why?", Stacks.askKey("c1", "  Why?  ", null))
        assertEquals("c1|0|Why?", Stacks.askKey("c1", "Why?", 0))
        assertTrue(Stacks.askKey("c1", "", null) != Stacks.askKey("c1", "", 0))
        assertTrue(Stacks.isCardExplain("", null))
        assertTrue(Stacks.isCardExplain("   ", null))
        assertTrue(!Stacks.isCardExplain("Why?", null))
        assertTrue(!Stacks.isCardExplain("", 0))
    }
}
