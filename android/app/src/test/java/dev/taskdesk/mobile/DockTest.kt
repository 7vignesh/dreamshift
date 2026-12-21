package dev.taskdesk.mobile

import dev.taskdesk.mobile.api.ChatEvent
import dev.taskdesk.mobile.api.InputField
import dev.taskdesk.mobile.api.NextStep
import dev.taskdesk.mobile.api.Option
import dev.taskdesk.mobile.api.Proposal
import dev.taskdesk.mobile.api.VoiceMeta
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Test

/** The cases of web/dock.test.ts: the phone opens and folds cards exactly like the web and the iPhone. */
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

    @Test fun openQuestionFirstOnlyTheNewest() {
        val a = ask("Region?")
        val b = ask("Name?", input = InputField("A name"))
        val gone = listOf(ask("x", answered = true), ask("y", closed = "not needed"), ask("z", deciding = true), ask("w", hidden = "rewound"))
        val d = Cards.dockOf(listOf(user("Build"), done(), a) + gone + b, true)
        assertEquals(b.id, d.ask?.id)
        assertEquals(a.id, Cards.dockOf(listOf(user("Build"), a), true).ask?.id)
        assertNull(d.done)
        assertNull(d.proposal)
    }

    @Test fun proposalOnlyWithoutQuestionsArchivedHasNone() {
        val p = ask("Merge with X?", proposal = Proposal("merge"))
        assertEquals(p.id, Cards.dockOf(listOf(user("a"), p), true).proposal?.id)
        val q = ask("Region?")
        val both = Cards.dockOf(listOf(user("a"), p, q), true)
        assertNull(both.proposal)
        assertEquals(q.id, both.ask?.id)
        assertEquals(Dock(), Cards.dockOf(listOf(user("a"), q), false))
        // A takeover offered to me stays on an archived task (web/dock.test.ts).
        val offer = ask("Take over X?", proposal = Proposal("takeover", to = "ben"))
        assertEquals(offer.id, Cards.dockOf(listOf(user("a"), q, offer), false, "ben").proposal?.id)
        assertNull(Cards.dockOf(listOf(user("a"), q, offer), false, "ana").proposal)
        assertNull(Cards.dockOf(listOf(user("a"), q, offer), false).proposal)
    }

    @Test fun doneCardStaysThroughSideQuestions() {
        val d = done()
        assertEquals(d.id, Cards.openDoneOf(listOf(user("a"), d))?.id)
        assertEquals(d.id, Cards.openDoneOf(listOf(user("a"), d, user("why?", mode = "wait"), said("a")))?.id)
        assertEquals(d.id, Cards.openDoneOf(listOf(user("a"), d, user("Explain", explain = true)))?.id)
        assertNull(Cards.openDoneOf(listOf(user("a"), d, user("Now do Y"))))
        assertNull(Cards.openDoneOf(listOf(user("a"), done(chosen = 0))))
        assertEquals(d.id, Cards.openDoneOf(listOf(user("a"), d, user("Now do Y", hidden = "rewound")))?.id)
        assertEquals(d.id, Cards.openDoneOf(listOf(user("a"), d, user("restarted", by = "system")))?.id)
        assertEquals(d.id, Cards.openDoneOf(listOf(user("a"), d, user("Why X?", asks = true), said("Because.")))?.id)
    }

    @Test fun doneCardClosedByBackToBotsIsNotOpen() {
        val d = ChatEvent(id(), kind = "done", summary = "Done.", closed = "Back to Bots")
        assertNull(Cards.openDoneOf(listOf(user("a"), d)))
    }

    @Test fun emptyVoiceDoesNotCloseDoneCard() {
        val d = done()
        assertEquals(d.id, Cards.openDoneOf(listOf(user("a"), d, user("", voice = "empty")))?.id)
        // A voice message on its way moves on, as it answers a question card before it.
        assertNull(Cards.openDoneOf(listOf(user("a"), d, user("", voice = "pending"))))
        assertNull(Cards.openDoneOf(listOf(user("a"), d, user("more"))))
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

    @Test fun readsAnswers() {
        val opts = listOf(Option("Send (Recommended)", reply = "Send"), Option("Send and archive"), Option("Later", kind = "remind", at = "+2h"))
        assertEquals(listOf(0) to "", Cards.readAnswer(opts, "Send"))
        assertEquals(listOf(1) to "", Cards.readAnswer(opts, "Send and archive"))
        assertEquals(listOf(0) to "but without the PS", Cards.readAnswer(opts, "Send\n\nbut without the PS"))
        assertEquals(listOf(0, 1) to "both please", Cards.readAnswer(opts, "I pick several of the options:\n- Send\n- Send and archive\n\nboth please"))
        assertEquals(emptyList<Int>() to "", Cards.readAnswer(opts, "Why not tomorrow?"))
        assertEquals(emptyList<Int>() to "", Cards.readAnswer(opts, "Later"))
        assertEquals("I pick several of the options:\n- Send\n- Send and archive", Cards.combine(listOf("Send", "Send and archive")))
        assertEquals("Send", Cards.combine(listOf("Send")))

        val evs = listOf(
            ChatEvent("q", kind = "ask", question = "Send it?", options = opts, answered = true),
            ChatEvent("u", kind = "user", text = "Send", by = "person", mode = "continue"),
            ChatEvent("q2", kind = "ask", question = "Gone?", options = emptyList(), answered = true, closed = "Replaced by a newer card."),
            ChatEvent("q3", kind = "ask", question = "Explain first?", options = opts, answered = true),
            ChatEvent("x", kind = "user", text = "Explain this option", by = "person", mode = "wait", explain = true),
            ChatEvent("u3", kind = "user", text = "Wait for Bob", by = "person", mode = "continue"),
        )
        val a = Cards.cardAnswers(evs)
        assertEquals(Cards.Answer("u", "Send", listOf(0), ""), a["q"])
        assertNull(a["q2"])
        assertEquals(Cards.Answer("u3", "Wait for Bob", emptyList(), ""), a["q3"])
    }

    @Test fun doneAnswers() {
        val steps = listOf(NextStep("Check the archive", kind = "here", reply = "Check the archive"), NextStep("Write the changelog"), NextStep("Docs page", kind = "new", prompt = "x"))
        val evs = listOf(
            ChatEvent("d1", kind = "done", summary = "Removed the old demo tasks.", nextSteps = steps, chosen = 0),
            ChatEvent("u1", kind = "user", text = "Check the archive\n\nand the trash too", by = "person", mode = "continue"),
            ChatEvent("d2", kind = "done", summary = "Done again.", nextSteps = steps, chosen = 0, chosenMany = listOf(0, 1, 2)),
            ChatEvent("u2", kind = "user", text = "Alice picked several next steps at once. Do all of them:\n1. Check the archive\n2. Write the changelog\n\n(Started as their own tasks: Docs page.)", by = "person", mode = "continue"),
            ChatEvent("d3", kind = "done", summary = "Moved on.", nextSteps = steps),
            ChatEvent("u3", kind = "user", text = "Also rename the folder", by = "person", mode = "continue"),
        )
        val a = Cards.doneAnswers(evs)
        assertEquals(Cards.DoneAnswer("u1", "and the trash too"), a["d1"])
        assertEquals(Cards.DoneAnswer("u2", ""), a["d2"])
        assertNull(a["d3"])
    }

    @Test fun sideQuestionAnswersNothing() {
        val card = ask("Region?", options = listOf(Option("EU (Recommended)", reply = "EU"), Option("US"), Option("Later", kind = "remind", at = "+2h")))
        assertEquals(true, Cards.sideQuestion(card, "What are the options again?"))
        assertEquals(true, Cards.sideQuestion(card, "Explain option 2 first?"))
        assertEquals(false, Cards.sideQuestion(card, "Go with US"))
        assertEquals(false, Cards.sideQuestion(card, "EU"))
        assertEquals(false, Cards.sideQuestion(card, "EU\n\nbut is it GDPR-safe?"))
        assertEquals(false, Cards.sideQuestion(card, "Run `ls ?` first"))
        assertEquals(false, Cards.sideQuestion(ask("Name?", input = InputField()), "Maybe \"Atlas\"?"))
        assertEquals(false, Cards.sideQuestion(ask("Merge?", proposal = Proposal(kind = "merge")), "Why?"))
    }

    @Test fun sideQuestionIsNotTheCardsAnswerThePickAfterItIs() {
        val q = ask("Region?", answered = true)
        val side = user("What do they cost?", asks = true)
        val pick = user("US")
        val a = Cards.cardAnswers(listOf(q, side, said("EU is cheaper."), pick))
        assertEquals(pick.id, a[q.id]?.evId)
        assertEquals(listOf(1), a[q.id]?.picked)
        // A card that wants text still takes the message as its answer, also when the agent only answered.
        val t = ask("Name?", answered = true, input = InputField())
        val named = user("Atlas?", asks = true)
        assertEquals(named.id, Cards.cardAnswers(listOf(t, named))[t.id]?.evId)
        // A card the orchestrator answered: no later message of the person is its answer.
        val o = ask("Region?", answered = true).copy(byOrchestrator = true)
        assertNull(Cards.cardAnswers(listOf(o, user("EU")))[o.id])
    }

    @Test fun voiceMessageOnItsWayAnswersTheCardBefore() {
        val a = ask("Region?")
        val pending = user("", voice = "pending")
        assertEquals(setOf(a.id), Cards.voiceAnswered(listOf(user("a"), a, pending)))
        assertNull(Cards.dockOf(listOf(user("a"), a, pending), true).ask)
        assertEquals(a.id, Cards.dockOf(listOf(user("a"), a, user("EU", voice = "empty")), true).ask?.id)
        val later = ask("Name?")
        assertEquals(later.id, Cards.dockOf(listOf(user("a"), a, pending, later), true).ask?.id)
        assertEquals(emptySet<String>(), Cards.voiceAnswered(listOf(ask("Merge?", proposal = Proposal("merge")), pending)))
        assertEquals(emptySet<String>(), Cards.voiceAnswered(listOf(a, user("", explain = true, voice = "pending"))))
    }

    @Test fun noMarks() {
        // A past question card's folded line: names keep their underscores, an issue number its #, inline code its signs.
        assertEquals("Rename user_id in #4512?", Cards.noMarks("**Rename** `user_id` in #4512?"))
        assertEquals("Ship it\nnow", Cards.noMarks("## Ship _it_\n> now"))
        assertEquals("Fixed __init__.py and **kwargs?", Cards.noMarks("Fixed `__init__.py` and `**kwargs`?"))
        // A link reads as its text, outside inline code (web/headline.test.ts).
        assertEquals("Merge the PR now?", Cards.noMarks("Merge [the PR](https://example.com/pull/1) now?"))
        assertEquals("See the docs and [x](y)", Cards.noMarks("See [**the docs**](https://example.com/d) and `[x](y)`"))
        assertEquals("Renamed user_id and logo.", Cards.firstSentence("Renamed [`user_id`](https://example.com/a) and ![logo](a.png). More."))
        assertEquals("Rust and **kwargs", Cards.noMarks("[Rust](https://w.org/Rust_(lang)) and [`**kwargs`](u)"))
        assertEquals("Check [draft\nSee the PR", Cards.noMarks("Check [draft\nSee [the PR](u)"))
    }

    @Test fun firstSentence() {
        assertEquals("Removed the old demo tasks.", Cards.firstSentence("**Removed the old demo tasks.** Then more."))
        assertEquals("No dot here", Cards.firstSentence("No dot here\nsecond line"))
        assertEquals("Fixed the parse_date helper in date_utils.ts.", Cards.firstSentence("Fixed the `parse_date` helper in date_utils.ts. 3 tests fixed."))
        assertEquals("Done, all tests pass.", Cards.firstSentence("_Done_, **all** tests __pass__."))
        assertEquals("Fixed the login bug.", Cards.firstSentence("1. Fixed the login bug.\n2. Added tests."))
        assertEquals("step one done.", Cards.firstSentence("- 2. step one done. Then more."))
        assertEquals("2026 was the year.", Cards.firstSentence("2026 was the year. More."))
        // Inline code keeps every sign it holds (web/headline.test.ts).
        assertEquals("Moved __main__.py into src/.", Cards.firstSentence("Moved `__main__.py` into `src/`. Then more."))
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
        assertEquals("Done · Shipped the fix.", Cards.foldLineText(ChatEvent("d", kind = "done", summary = "**Shipped** the fix.\n\nMore text.")))
        assertEquals("Which region?", Cards.foldLineText(ask("Which `region`?")))
        assertEquals("Fixed __init__.py and **kwargs?", Cards.foldLineText(ask("Fixed `__init__.py` and `**kwargs`?")))
        assertEquals("Dreamshift suggests · Merge with X?", Cards.foldLineText(ask("Merge with X?", proposal = Proposal("merge"))))
    }

    /** The folded line keeps the underscores of names and a # or > inside the text, like the web (dock.test.ts). */
    @Test fun foldLineKeepsNames() {
        assertEquals("Done · Fixed the parse_date helper in date_utils.ts.", Cards.foldLineText(ChatEvent("d", kind = "done", summary = "Fixed the `parse_date` helper in date_utils.ts.\n\n3 tests fixed.")))
        assertEquals("Should I rename user_id to account_id in MAX_RETRIES?", Cards.foldLineText(ask("Should I rename `user_id` to `account_id` in MAX_RETRIES?")))
        assertEquals("#4512 is merged: close it if a > b?", Cards.foldLineText(ask("#4512 is merged: close it if a > b?")))
        assertEquals("Done · Shipped the fix", Cards.foldLineText(ChatEvent("d", kind = "done", summary = "## _Shipped_ the __fix__\n\nMore text.")))
        assertEquals("Sign in again?", Cards.foldLineText(ask("> **Sign in** again?")))
    }

    @Test fun bugOfferClosesOnDirectReplyOrDoneButStaysBehindPlainQuestionAnswer() {
        val bug = ask("Report this error?", proposal = Proposal("bug"))
        assertEquals(bug.id, Cards.dockOf(listOf(user("a"), bug), true).proposal?.id)
        val q = ask("Which draft?", answered = true)
        assertNull(Cards.dockOf(listOf(user("a"), bug, user("Fix that error directly"), q, user("(skipped)")), true).proposal)
        val d = done()
        assertNull(Cards.dockOf(listOf(user("a"), bug, d), true).proposal)
        assertEquals(d.id, Cards.dockOf(listOf(user("a"), bug, d), true).done?.id)
        val bugAfterDone = ask("Report this error?", proposal = Proposal("bug"))
        assertEquals(bugAfterDone.id, Cards.dockOf(listOf(user("a"), d, bugAfterDone), true).proposal?.id)
        assertEquals(bug.id, Cards.dockOf(listOf(user("a"), bug, q, user("(skipped)")), true).proposal?.id)
        val merge = ask("Merge with X?", proposal = Proposal("merge"))
        assertEquals(merge.id, Cards.dockOf(listOf(user("a"), merge, user("More work")), true).proposal?.id)
    }
}
