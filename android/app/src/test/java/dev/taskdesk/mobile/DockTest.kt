package dev.taskdesk.mobile

import dev.taskdesk.mobile.api.ChatEvent
import dev.taskdesk.mobile.api.InputField
import dev.taskdesk.mobile.api.NextStep
import dev.taskdesk.mobile.api.Option
import dev.taskdesk.mobile.api.Proposal
import dev.taskdesk.mobile.api.VoiceMeta
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Test

/** The cases of web/dock.cases.json and the rest of web/dock.test.ts: the phone opens and folds cards exactly like the web and the iPhone. */
class DockTest {
    private var n = 0
    private fun id() = "e${++n}"
    private fun user(text: String, by: String = "person", mode: String = "continue", explain: Boolean? = null, asks: Boolean? = null, hidden: String? = null, voice: String? = null) =
        ChatEvent(id(), kind = "user", text = text, by = by, mode = mode, explain = explain, asks = asks, hidden = hidden, voice = voice?.let { VoiceMeta(it) })
    private val two = listOf(Option("EU"), Option("US"))
    private fun ask(q: String, answered: Boolean? = null, closed: String? = null, deciding: Boolean? = null, hidden: String? = null, input: InputField? = null, proposal: Proposal? = null, options: List<Option> = two) =
        ChatEvent(id(), kind = "ask", question = q, options = options, answered = answered, closed = closed, deciding = deciding, hidden = hidden, input = input, proposal = proposal)
    private fun done(chosen: Int? = null, steps: List<NextStep> = listOf(NextStep("Go on", kind = "here"))) =
        ChatEvent(id(), kind = "done", summary = "Done.", nextSteps = steps, chosen = chosen)
    private fun said(text: String) = ChatEvent(id(), kind = "assistant", text = text)

    /** An archived chat has no open card, but a takeover offered to me (the live dock is in web/dock.cases.json "open"). */
    @Test fun archivedHasNoDockButATakeoverOfferedToMe() {
        val q = ask("Region?")
        assertEquals(Dock(), Cards.dockOf(listOf(user("a"), q), false))
        val offer = ask("Take over X?", proposal = Proposal("takeover", to = "ben"))
        assertEquals(offer.id, Cards.dockOf(listOf(user("a"), q, offer), false, "ben").proposal?.id)
        assertNull(Cards.dockOf(listOf(user("a"), q, offer), false, "ana").proposal)
        assertNull(Cards.dockOf(listOf(user("a"), q, offer), false).proposal)
    }

    @Test fun archiveUnderTheLastText() {
        val d = done()
        val s = said("Because.")
        val events = listOf(user("a"), d, user("Why X?"), s)
        val dock = Cards.dockOf(events, true)
        assertNull(dock.done)
        assertEquals(s.id, Cards.replyArchive(events, dock, false, "input"))
        val stamped = listOf(user("a"), d, user("Why X?", asks = true), s)
        assertNull(Cards.replyArchive(stamped, Cards.dockOf(stamped, true), false, "input"))
        assertNull(Cards.replyArchive(events, dock, true, "input"))
        assertNull(Cards.replyArchive(events, dock, false, "working"))
        assertNull(Cards.replyArchive(events + user("more"), dock, false, "input"))
        // A quiet scheduled run (system prompt + hidden quiet line) after an earlier reply keeps Back to Bots / Archive visible.
        val afterQuiet = events + listOf(
            user("[scheduled run]", by = "system"),
            said("Quiet: nothing new").copy(hidden = "cancelled"),
        )
        assertEquals(s.id, Cards.replyArchive(afterQuiet, Cards.dockOf(afterQuiet, true), false, "input"))
        val afterOrch = events + user("Continue", by = "orchestrator")
        assertEquals(s.id, Cards.replyArchive(afterOrch, Cards.dockOf(afterOrch, true), false, "input"))
        // A reply that asks something ("Which demo do you mean?") still gets Archive: the person may just end the task.
        val asking = listOf(user("Try the demo"), said("Which demo do you mean?"))
        assertEquals(asking[1].id, Cards.replyArchive(asking, Cards.dockOf(asking, true), false, "input"))
    }

    @Test fun wantsTextWithInputOrNothingToClick() {
        assertEquals(true, Cards.wantsText(ask("A", input = InputField())))
        assertEquals(true, Cards.wantsText(ask("A", options = emptyList())))
        assertEquals(false, Cards.wantsText(ask("A")))
    }

    @Test fun doneSteps() {
        val s = Cards.doneSteps(listOf(NextStep("Later", kind = "remind", at = "+1d"), NextStep("A"), NextStep("B", kind = "new", prompt = "p"), NextStep("C")))
        assertEquals(1, s.primary)
        assertEquals(listOf(2, 3), s.more)
        assertEquals(listOf(0), s.remind)
        assertNull(Cards.doneSteps(emptyList()).primary)
    }

    @Test fun combinesSeveralPicks() {
        assertEquals("I pick several of the options:\n- Send\n- Send and archive", Cards.combine(listOf("Send", "Send and archive")))
        assertEquals("Send", Cards.combine(listOf("Send")))
    }

    @Test fun voiceMessageOnItsWayAnswersTheCardBefore() {
        val a = ask("Region?")
        val pending = user("", voice = "pending")
        assertEquals(setOf(a.id), Cards.voiceAnswered(listOf(user("a"), a, pending)))
        assertEquals(emptySet<String>(), Cards.voiceAnswered(listOf(ask("Merge?", proposal = Proposal("merge")), pending)))
        assertEquals(emptySet<String>(), Cards.voiceAnswered(listOf(a, user("", explain = true, voice = "pending"))))
    }

    /** Cards.noMarks: every line without its heading or quote mark at the start and without Markdown marks. */
    @Test fun noMarksLineByLine() {
        assertEquals("Rename user_id in #4512?", Cards.noMarks("**Rename** `user_id` in #4512?"))
        assertEquals("Ship it\nnow", Cards.noMarks("## Ship _it_\n> now"))
    }

    /** Every case of web/headline.cases.json (the test resources include web/), like the web (headline.test.ts) and
     *  the iPhone (HeadlineTests). */
    @Test fun noMarksSharedCases() {
        val cases = kotlinx.serialization.json.Json.parseToJsonElement(javaClass.classLoader!!.getResource("headline.cases.json")!!.readText()).jsonObject
        val list = cases["noMarks"]!!.jsonArray
        assertTrue(list.size >= 10)
        for (c in list) {
            val o = c.jsonObject
            assertEquals(o["name"]!!.jsonPrimitive.content, o["want"]!!.jsonPrimitive.content, Cards.unmark(o["text"]!!.jsonPrimitive.content))
        }
    }

    /** Every case of web/cardfold.cases.json (the test resources include web/): the open card folds to one line once
     *  the person sends something while it stays open, like the web (dock.test.ts) and the iPhone (CardFoldTests). */
    @Test fun openCardFoldsSharedCases() {
        val cases = kotlinx.serialization.json.Json.parseToJsonElement(javaClass.classLoader!!.getResource("cardfold.cases.json")!!.readText()).jsonObject
        val sent = cases["sent"]!!.jsonArray
        org.junit.Assert.assertTrue(sent.size >= 5)
        for (c in sent) {
            val o = c.jsonObject
            val events = o["events"]!!.jsonArray.map { dev.taskdesk.mobile.api.json.decodeFromJsonElement(ChatEvent.serializer(), it) }
            assertEquals(o["name"]!!.jsonPrimitive.content, o["n"]!!.jsonPrimitive.int, Cards.sentAfterCard(events, o["card"]!!.jsonPrimitive.content))
        }
        for (c in cases["folded"]!!.jsonArray) {
            val o = c.jsonObject
            val opened = o["opened"]?.takeIf { it !is kotlinx.serialization.json.JsonNull }?.jsonObject
            val got = Cards.cardFolded(
                o["card"]!!.jsonPrimitive.content, o["sent"]!!.jsonPrimitive.int,
                fold = o["fold"]?.jsonPrimitive?.contentOrNull, opened = opened?.get("id")?.jsonPrimitive?.content, openedAt = opened?.get("n")?.jsonPrimitive?.int ?: 0,
            )
            assertEquals(o["name"]!!.jsonPrimitive.content, o["folded"]!!.jsonPrimitive.boolean, got)
        }
        // "line": what every folded card shows (icon, title, the answer on the right), web/dock.ts foldLine.
        val lines = cases["line"]!!.jsonArray
        org.junit.Assert.assertTrue(lines.size >= 10)
        for (c in lines) {
            val o = c.jsonObject
            val name = o["name"]!!.jsonPrimitive.content
            val card = dev.taskdesk.mobile.api.json.decodeFromJsonElement(ChatEvent.serializer(), o["card"]!!)
            val ans = o["answer"]?.takeIf { it !is kotlinx.serialization.json.JsonNull }?.jsonObject?.let { a ->
                Cards.FoldAnswer(a["picked"]!!.jsonArray.map { it.jsonPrimitive.int }, a["note"]?.jsonPrimitive?.content.orEmpty())
            }
            val want = o["line"]!!.jsonObject
            val got = Cards.foldLine(card, ans)
            assertEquals(name, want["icon"]!!.jsonPrimitive.content, got.icon)
            assertEquals(name, want["title"]!!.jsonPrimitive.content, got.title)
            assertEquals(name, want["answer"]?.jsonPrimitive?.content, got.answer)
            assertEquals(name, want["answerKey"]?.jsonPrimitive?.content, got.answerKey)
            assertEquals(name, want["n"]?.jsonPrimitive?.int, got.n)
        }
    }

    /** Every case of web/dock.cases.json (the test resources include web/), like the web (dock.test.ts) and the iPhone
     *  (DockTests): the open card of a live chat, what a message after a card picked, side questions, and how past cards
     *  were answered. */
    @Test fun dockSharedCases() {
        val file = kotlinx.serialization.json.Json.parseToJsonElement(javaClass.classLoader!!.getResource("dock.cases.json")!!.readText()).jsonObject
        fun events(o: kotlinx.serialization.json.JsonObject) = o["events"]!!.jsonArray.map { dev.taskdesk.mobile.api.json.decodeFromJsonElement(ChatEvent.serializer(), it) }
        fun name(o: kotlinx.serialization.json.JsonObject) = o["name"]!!.jsonPrimitive.content
        fun ints(e: kotlinx.serialization.json.JsonElement?) = e?.jsonArray?.map { it.jsonPrimitive.int }.orEmpty()
        val open = file["open"]!!.jsonArray.map { it.jsonObject }
        assertTrue(open.size >= 30)
        for (o in open) {
            val me = o["me"]?.jsonPrimitive?.contentOrNull
            assertEquals(name(o), o["open"]?.jsonPrimitive?.contentOrNull, Cards.dockOf(events(o), true, me).card?.id)
        }
        for (c in file["readAnswer"]!!.jsonArray.map { it.jsonObject }) {
            val options = c["options"]!!.jsonArray.map { dev.taskdesk.mobile.api.json.decodeFromJsonElement(Option.serializer(), it) }
            assertEquals(name(c), ints(c["picked"]) to c["note"]!!.jsonPrimitive.content, Cards.readAnswer(options, c["text"]!!.jsonPrimitive.content))
        }
        for (c in file["sideQuestion"]!!.jsonArray.map { it.jsonObject }) {
            val card = dev.taskdesk.mobile.api.json.decodeFromJsonElement(ChatEvent.serializer(), c["card"]!!)
            assertEquals(name(c), c["side"]!!.jsonPrimitive.boolean, Cards.sideQuestion(card, c["text"]!!.jsonPrimitive.content))
        }
        for (c in file["cardAnswers"]!!.jsonArray.map { it.jsonObject }) {
            val want = c["answers"]!!.jsonObject.mapValues { (_, a) -> Triple(a.jsonObject["evId"]!!.jsonPrimitive.content, ints(a.jsonObject["picked"]), a.jsonObject["note"]!!.jsonPrimitive.content) }
            assertEquals(name(c), want, Cards.cardAnswers(events(c)).mapValues { (_, a) -> Triple(a.evId, a.picked, a.note) })
        }
        for (c in file["doneAnswers"]!!.jsonArray.map { it.jsonObject }) {
            val want = c["answers"]!!.jsonObject.mapValues { (_, a) -> Cards.DoneAnswer(a.jsonObject["evId"]!!.jsonPrimitive.content, a.jsonObject["note"]!!.jsonPrimitive.content) }
            assertEquals(name(c), want, Cards.doneAnswers(events(c)))
        }
    }
}
