package dev.taskdesk.mobile

import dev.taskdesk.mobile.api.ChatEvent
import dev.taskdesk.mobile.api.NextStep
import dev.taskdesk.mobile.api.Option
import dev.taskdesk.mobile.api.Proposal

/**
 * The open cards and how past cards were answered: the rules of web/dock.ts (docs/cards.md), the same as the web and the
 * iPhone. Pure, tested in DockTest against the cases of web/dock.test.ts.
 */
data class Dock(
    /** The open question card: at most one (the newest). */
    val ask: ChatEvent? = null,
    /** An open merge/split/move/Mac proposal ("Dreamshift suggests"), only when no question is open. */
    val proposal: ChatEvent? = null,
    /** The open done card, only when nothing else is open. */
    val done: ChatEvent? = null,
    /** The decision stack whose cards wait (Stack.kt), only when no question is open. */
    val stack: ChatEvent? = null,
) {
    /** The one card the dock draws. */
    val card: ChatEvent? get() = ask ?: stack ?: proposal ?: done
}

object Cards {
    const val SEVERAL = "I pick several of the options:\n"

    fun askIsOpen(e: ChatEvent): Boolean =
        e.kind == "ask" && e.answered != true && e.closed == null && e.hidden == null && e.deciding != true

    /** A person's message that moves the work on: not a question only (wait), not an Explain, not one the agent only answered,
     *  not a voice message in which nothing was said (the service gives it to nobody). */
    fun movesOn(e: ChatEvent): Boolean =
        e.kind == "user" && e.hidden == null && (e.by == "person" || e.by == "coordinator" || e.handover == true) && e.explain != true && e.asks != true && e.mode != "wait" && e.voice?.state != "empty"

    fun openDoneOf(events: List<ChatEvent>): ChatEvent? {
        for (e in events.asReversed()) {
            if (e.hidden != null) continue
            if (movesOn(e)) return null
            if (e.kind == "done") return if (e.chosen == null && e.chosenMany.isNullOrEmpty() && e.closed == null) e else null
        }
        return null
    }

    private fun closesCard(e: ChatEvent): Boolean =
        e.kind == "user" && e.hidden == null && e.explain != true && e.by == "person" && e.voice?.state != "empty"

    private fun voiceOnItsWay(e: ChatEvent): Boolean =
        e.kind == "user" && e.hidden == null && e.explain != true && e.by != "system" && e.by != "orchestrator" && e.voice?.state == "pending"

    /** The open question cards a voice message on its way answers: every one before such a message. */
    fun voiceAnswered(events: List<ChatEvent>): Set<String> {
        val last = events.indexOfLast(::voiceOnItsWay)
        return (0 until maxOf(last, 0)).map { events[it] }.filter { askIsOpen(it) && it.proposal == null }.map { it.id }.toSet()
    }

    /** Open bug-report offer cards (`proposal.kind == "bug"`) superseded by a later `done` card or by a person's direct
     *  message while no plain question card consumed that message (web/dock.ts `supersededBugOffers`). */
    fun supersededBugOffers(events: List<ChatEvent>): Set<String> {
        val out = mutableSetOf<String>()
        var waitingPlain = mutableListOf<ChatEvent>()
        val openBugs = mutableListOf<String>()
        for (e in events) {
            if (e.hidden != null) continue
            when {
                e.kind == "ask" -> {
                    val plainTakesReply =
                        e.proposal == null &&
                            e.closed == null &&
                            e.byOrchestrator != true &&
                            e.watch?.done == null &&
                            e.approval?.done == null &&
                            e.deciding != true &&
                            !(e.answered == true && !e.commands.isNullOrEmpty() && e.options.isNullOrEmpty())
                    if (plainTakesReply) waitingPlain += e
                    else if (e.proposal?.kind == "bug" && askIsOpen(e)) openBugs += e.id
                }
                e.kind == "activity" && e.act == "remind" -> waitingPlain.removeAll { it.answered == true }
                e.kind == "done" -> {
                    out += openBugs
                    openBugs.clear()
                    waitingPlain.clear()
                }
                closesCard(e) || voiceOnItsWay(e) -> {
                    if (waitingPlain.isNotEmpty()) {
                        waitingPlain = waitingPlain.filter { e.asks == true && sideQuestion(it, e.text.orEmpty()) }.toMutableList()
                    } else if (openBugs.isNotEmpty()) {
                        out += openBugs
                        openBugs.clear()
                    }
                }
            }
        }
        return out
    }

    /** Open question cards and superseded bug-report offer cards closed by a person's message or done card below them. */
    fun answeredBelow(events: List<ChatEvent>): Set<String> {
        val last = events.indexOfLast(::closesCard)
        // A reply answers the newest open question card above it: older open ones (a Mac-waiting card beside a newer
        // ask) stay open. Already answered cards stay in the running, so the service's later `answered` patch does not
        // shift it.
        val answered = events.take(maxOf(last, 0)).lastOrNull { it.hidden == null && it.kind == "ask" && it.proposal == null }?.id
        return setOfNotNull(answered) + voiceAnswered(events) + supersededBugOffers(events)
    }

    /** The replies of a Bot takeover card's two buttons (server routes/tasks.ts answerProposal, web/takeover.ts). */
    const val TAKEOVER_YES = "takeover-yes"
    const val TAKEOVER_NO = "takeover-no"

    /**
     * Whether a card with this proposal shows to `me` (web/takeover.ts `proposalShown`, the cases of
     * web/takeover.cases.json): a Bot takeover offer only for the person it is offered to, a teammate's message held for
     * the owner's OK (kind "teammate") only for the owner (`me` null: single-user, no person, never); every other
     * proposal and a plain question for everyone.
     */
    fun proposalShown(p: Proposal?, me: String?): Boolean = (p?.kind != "takeover" && p?.kind != "teammate") || (me != null && p.to == me)

    /** The replies of a teammate's held message's two buttons (server teammatemsg.ts, web/takeover.ts). */
    const val TEAMMATE_ALLOW = "teammate-allow"
    const val TEAMMATE_DECLINE = "teammate-decline"

    /**
     * A handover offered to `me` that waits for their answer (web/takeover.ts `offeredToMe`, the `offered` cases of
     * web/takeover.cases.json): it heads my list, above the pins, with its own mark.
     */
    fun offeredToMe(o: dev.taskdesk.mobile.api.TaskItem.OwnerOffer?, status: String?, me: String?): Boolean =
        me != null && o != null && o.to == me && o.taken != true && status != "archived"

    /** The open cards. `live`: the task is not archived (an archived task has none, but a takeover card offered to me,
     *  web/dock.ts). `me`: the viewer's person id
     *  (null on a single-user Dreamshift): a takeover offer for someone else is never this person's card. */
    fun dockOf(events: List<ChatEvent>, live: Boolean, me: String? = null): Dock {
        if (!live) return Dock(proposal = events.lastOrNull { askIsOpen(it) && it.proposal?.kind == "takeover" && me != null && proposalShown(it.proposal, me) })
        val closedBelow = answeredBelow(events)
        val open = events.filter { askIsOpen(it) && it.id !in closedBelow }
        // A teammate's message that waits for my OK comes first, the oldest first: before the agent's own question,
        // which it may answer (web/dock.ts dockOf).
        open.firstOrNull { it.proposal?.kind == "teammate" && proposalShown(it.proposal, me) }?.let { return Dock(proposal = it) }
        open.lastOrNull { it.proposal == null }?.let { return Dock(ask = it) }
        Stacks.openStack(events)?.let { return Dock(stack = it) }
        open.lastOrNull { it.proposal != null && proposalShown(it.proposal, me) }?.let { return Dock(proposal = it) }
        openDoneOf(events)?.let { return Dock(done = it) }
        Stacks.monitorStack(events)?.let { return Dock(stack = it) }
        return Dock()
    }

    /** What the toast says after a proposal's option (`reply`: the option's reply): a takeover's yes or no, else "Sent". */
    fun proposalResult(p: Proposal?, reply: String): String = when {
        p?.kind == "takeover" && reply == TAKEOVER_YES -> tr("Taken over")
        p?.kind == "takeover" && reply == TAKEOVER_NO -> tr("Said no")
        p?.kind == "teammate" && reply == TEAMMATE_ALLOW -> tr("Allowed")
        p?.kind == "teammate" && reply == TEAMMATE_DECLINE -> tr("Declined")
        else -> tr("Sent")
    }

    /** A question card that wants a written answer: it has `input`, or nothing to click. */
    fun wantsText(a: ChatEvent): Boolean =
        a.proposal == null && (a.input != null || (a.options.orEmpty().all { it.isRemind } && a.commands.isNullOrEmpty() && a.browser == null))

    /** The reply of Skip on a question card (web Dock.tsx): the agent goes on without an answer. */
    const val SKIPPED = "(skipped)"

    /** One answer for several picked options (combineReplies in web/Chat.tsx, Picks.combine on the iPhone). */
    fun combine(replies: List<String>): String =
        if (replies.size == 1) replies[0] else SEVERAL + replies.joinToString("\n") { "- $it" }

    data class Steps(val primary: Int?, val more: List<Int>, val remind: List<Int>)

    /** The done card's steps: the first plain one is the recommendation, reminders are chips. */
    fun doneSteps(steps: List<NextStep>): Steps {
        val plain = steps.indices.filter { !steps[it].isRemind }
        return Steps(plain.firstOrNull(), plain.drop(1), steps.indices.filter { steps[it].isRemind })
    }

    data class Answer(val evId: String, val text: String, val picked: List<Int>, val note: String)

    /** Reads an answer message against the card's options (the forms `withNote` and `combine` make). */
    fun readAnswer(options: List<Option>, text: String): Pair<List<Int>, String> {
        val t = text.trim()
        val replies = options.map { if (it.isRemind) "" else it.replyText.trim() }
        fun index(r: String) = replies.indexOfFirst { it.isNotEmpty() && it == r.trim() }
        if (t.startsWith(SEVERAL)) {
            val parts = t.removePrefix(SEVERAL).split("\n\n")
            val picked = parts[0].split("\n").map { index(it.removePrefix("- ")) }.filter { it >= 0 }
            if (picked.isNotEmpty()) return picked to parts.drop(1).joinToString("\n\n").trim()
        }
        // The longest reply first: "Send" must not win over "Send and archive".
        val order = replies.indices.filter { replies[it].isNotEmpty() }.sortedByDescending { replies[it].length }
        for (i in order) {
            val r = replies[i]
            if (t == r) return listOf(i) to ""
            if (t.startsWith("$r\n\n")) return listOf(i) to t.substring(r.length).trim()
        }
        return emptyList<Int>() to ""
    }

    private val NOT_ASKING = Regex("```[\\s\\S]*?```|`[^`]*`|https?://\\S+")

    /** A question mark outside code and links: the message asks something (web/dock.ts `asksSomething`). */
    fun asksSomething(text: String): Boolean = NOT_ASKING.replace(text, "").contains('?')

    /**
     * A side question while a choice card is open (web/dock.ts `sideQuestion`): it asks something, picks none of the
     * card's options, and the card has options to click. It answers no card: the card stays open for the pick after it.
     */
    fun sideQuestion(card: ChatEvent, text: String): Boolean {
        if (card.proposal != null || wantsText(card) || !asksSomething(text)) return false
        val t = text.trim()
        // The answers of a card with several questions repeat the questions (and their "?"): an answer.
        if (MultiAsk.isPagedAnswer(card, t)) return false
        // A pick (also "option + note" with a "?" in the note) is an answer.
        val replies = card.options.orEmpty().filter { !it.isRemind }.map { it.replyText.trim() }.filter { it.isNotEmpty() }
        if (replies.any { t == it || t.startsWith("$it\n") }) return false
        return readAnswer(card.options.orEmpty(), t).first.isEmpty()
    }

    private fun byPerson(e: ChatEvent) = e.kind == "user" && (e.by == "person" || e.by == "coordinator") && e.explain != true

    /** The answers of the past question cards, by card id: the next message a person wrote after the card. */
    fun cardAnswers(events: List<ChatEvent>): Map<String, Answer> {
        val out = mutableMapOf<String, Answer>()
        val waiting = mutableListOf<ChatEvent>()
        for (e in events) {
            if (e.hidden != null) continue
            if (e.kind == "ask" && e.answered == true && e.byOrchestrator != true && e.closed == null && e.proposal == null) waiting += e
            else if (byPerson(e) && waiting.isNotEmpty()) {
                // A side question the card stayed open for (stamped `asks`) answers no card: the pick after it does.
                val left = mutableListOf<ChatEvent>()
                for (a in waiting) {
                    if (e.asks == true && sideQuestion(a, e.text.orEmpty())) { left += a; continue }
                    val (picked, note) = readAnswer(a.options.orEmpty(), e.text.orEmpty())
                    out[a.id] = Answer(e.id, e.text.orEmpty(), picked, note)
                }
                waiting.clear()
                waiting += left
            }
        }
        return out
    }

    data class DoneAnswer(val evId: String, val note: String)

    /** How past done cards were answered: the message that picked the step(s) and the note with it. */
    fun doneAnswers(events: List<ChatEvent>): Map<String, DoneAnswer> {
        val out = mutableMapOf<String, DoneAnswer>()
        var waiting: ChatEvent? = null
        for (e in events) {
            if (e.hidden != null) continue
            if (e.kind == "done") waiting = if (e.chosen != null || !e.chosenMany.isNullOrEmpty()) e else null
            else if (waiting != null && byPerson(e)) {
                val w = waiting
                val steps = w.nextSteps.orEmpty()
                val picked = (if (!w.chosenMany.isNullOrEmpty()) w.chosenMany else listOf(w.chosen ?: -1)).mapNotNull { steps.getOrNull(it) }
                val here = picked.filter { it.kind != "new" && !it.isRemind }
                val t = e.text.orEmpty().trim()
                var note: String? = null
                if (Regex("picked several next steps at once", RegexOption.IGNORE_CASE).containsMatchIn(t.substringBefore('\n'))) {
                    note = t.split("\n\n").drop(1).joinToString("\n\n")
                } else if (here.size == 1) {
                    val r = (here[0].reply?.trim()?.takeIf { it.isNotEmpty() } ?: here[0].label).trim()
                    if (t == r || t.startsWith("$r\n\n")) note = t.substring(r.length)
                }
                if (note != null) {
                    // Dreamshift's own line (server routes/tasks.ts), in its older wording ("tasks") too.
                    note = note.split("\n\n").filter { b -> b.trim().let { !it.startsWith("(Started as their own chats") && !it.startsWith("(Started as their own tasks") } }.joinToString("\n\n").trim()
                    out[w.id] = DoneAnswer(e.id, note)
                }
                waiting = null
            }
        }
        return out
    }

    /** Where the small Archive goes under the agent's last text (replyArchiveOf in web/dock.ts), or null. */
    fun replyArchive(events: List<ChatEvent>, dock: Dock, busy: Boolean, status: String): String? {
        // Whenever the agent is idle and no card is open, whatever the turn ended with (also a question or an error).
        if (busy || status != "input") return null
        val closedBelow by lazy { answeredBelow(events) }
        if (dock.card != null || events.any { it.kind == "ask" && it.answered != true && it.closed == null && it.hidden == null && it.id !in closedBelow }) return null
        val last = events.lastOrNull {
            it.hidden == null &&
                ((it.kind == "user" && it.by != "system" && it.by != "orchestrator") || it.kind in setOf("ask", "done", "assistant"))
        }
        return if (last?.kind == "assistant") last.id else null
    }

    /**
     * The person's messages after the open card while it stays open (an Explain, a question): the card then folds to one
     * line at the end of the chat, so the message and the agent's answer show right above it (web/dock.ts
     * `sentAfterCard`, the cases of web/cardfold.cases.json).
     */
    fun sentAfterCard(events: List<ChatEvent>, cardId: String): Int {
        val at = events.indexOfFirst { it.id == cardId }
        if (at < 0) return 0
        // A question on a card (`cardQ`, CardQA.kt) shows inside the card with its answer: it folds nothing.
        return events.drop(at + 1).count { it.kind == "user" && it.hidden == null && (it.by == "person" || it.by == "coordinator") && it.voice?.state != "empty" && it.cardQ == null }
    }

    /** Whether the open card shows as its folded line. `fold`: a card folded at once by a tap on this phone (an
     *  Explain); `opened`/`openedAt`: the card the person opened again and how many messages were after it then. */
    fun cardFolded(cardId: String, sent: Int, fold: String?, opened: String?, openedAt: Int): Boolean {
        if (opened == cardId && openedAt == sent && fold != cardId) return false
        return sent > 0 || fold == cardId
    }

    /** Text without Markdown marks, line by line: `_` only as emphasis, `#`/`>` only where they start a heading or a
     *  quote, so `parse_date`, "#4512" and "a > b" keep theirs (web/headline.ts `noMarks`, as `foldLineText`). */
    fun noMarks(text: String): String =
        text.lineSequence().joinToString("\n") { unmark(it.replace(LINE_MARK, "")) }

    /** What the folded line of the open card says (web/dock.ts `foldLineText`). */
    fun foldLineText(card: ChatEvent): String {
        // `_` only as emphasis, `#`/`>` only where they start a heading or a quote: `parse_date`, "#4512" and "a > b" stay.
        fun first(t: String?) = t.orEmpty().lineSequence().map { unmark(it.replace(LINE_MARK, "")).trim() }.firstOrNull { it.isNotEmpty() }.orEmpty()
        return when {
            card.kind == "done" -> "Done · " + first(card.summary)
            card.kind == "stack" -> "Decisions · " + first(card.title)
            card.proposal?.kind == "risky-login" || card.proposal?.kind == "hard-site" || card.proposal?.kind == "site-blocked" -> "Dreamshift warns · " + first(card.question)
            card.proposal != null -> "Dreamshift suggests · " + first(card.question)
            else -> first(card.question)
        }
    }

    /** The person's answer to a folded card: the picked options (or none) and their note. */
    data class FoldAnswer(val picked: List<Int>, val note: String)

    /** What a card folded in the chat shows (web/dock.ts `foldLine`, docs/cards.md "Folded cards"): its kind's icon
     *  (question | done | suggest | warn | approval), the question (or the done card's first line) and, on the right,
     *  what came of it. `answer` is the person's own text (shown as is); `answerKey` a status to translate (`n` fills
     *  "{n}"). Shared with the web and the iPhone: web/cardfold.cases.json "line". */
    data class FoldLine(val icon: String, val title: String, val answer: String? = null, val answerKey: String? = null, val n: Int? = null)

    private val FOLD_WARNS = setOf("risky-login", "hard-site", "site-blocked")
    private val SPACES = Regex("\\s+")

    fun foldLine(card: ChatEvent, answer: FoldAnswer? = null): FoldLine {
        fun first(t: String?) = t.orEmpty().lineSequence().map { unmark(it.replace(LINE_MARK, "")).trim() }.firstOrNull { it.isNotEmpty() }.orEmpty()
        fun withNote(labels: List<String>, note: String?) = listOf(labels.joinToString(" · "), note.orEmpty().trim().replace(SPACES, " ")).filter { it.isNotEmpty() }.joinToString(" · ")
        if (card.kind == "done") {
            val steps = card.nextSteps.orEmpty()
            val idx = if (!card.chosenMany.isNullOrEmpty()) card.chosenMany else listOfNotNull(card.chosen)
            val picked = idx.mapNotNull { steps.getOrNull(it)?.label?.takeIf { l -> l.isNotEmpty() } }
            val base = FoldLine("done", first(card.summary))
            if (picked.isNotEmpty()) return base.copy(answer = withNote(picked, answer?.note))
            val open = card.todos.orEmpty().count { it.done != true }
            if (open == 1) return base.copy(answerKey = "1 to-do open")
            if (open > 1) return base.copy(answerKey = "{n} to-dos open", n = open)
            return base
        }
        val kind = card.proposal?.kind
        val icon = when {
            card.approval != null -> "approval"
            kind != null && kind in FOLD_WARNS -> "warn"
            card.proposal != null -> "suggest"
            else -> "question"
        }
        val base = FoldLine(icon, first(card.question))
        if (!card.closed.isNullOrEmpty()) return base.copy(answerKey = "No longer needed")
        if (card.approval?.done.let { it != null && it != 0.0 }) return base.copy(answerKey = "Approved")
        if (card.byOrchestrator == true) return base.copy(answerKey = "Answered by Dreamshift")
        // Its watch saw the step work and answered it (server/cardwatch.ts, #5735).
        if (card.watch?.done != null) return base.copy(answerKey = "Done by itself")
        // A proposal keeps the option the person picked (#5734).
        val chosen = if (card.proposal != null) card.chosen?.let { card.options.orEmpty().getOrNull(it)?.label?.takeIf { l -> l.isNotEmpty() } } else null
        if (chosen != null) return base.copy(answer = chosen)
        if (answer == null) return base
        val opts = card.options.orEmpty()
        val labels = answer.picked.mapNotNull { opts.getOrNull(it)?.label?.takeIf { l -> l.isNotEmpty() } }
        if (labels.isNotEmpty()) return base.copy(answer = withNote(labels, answer.note))
        return base.copy(answerKey = "You replied below")
    }

    private val CODE = Regex("`[^`\n]*`")

    /** Without `*`, backticks and `_`/`__` emphasis, and a link as its text (web/headline.ts `noMarks`); `marks`: the
     *  signs that go outside code. Inline code keeps every sign it holds, only its backticks go: `__init__.py` stays
     *  "__init__.py". */
    private fun unmark(raw: String, marks: Regex = Regex("[*`]")): String {
        // A code span stays as it is; a link (or an image) becomes its text, which may hold code: [`user_id`](url).
        val text = raw.replace(LINK_OR_CODE, "$1$2")
        val out = StringBuilder()
        var at = 0
        for (m in CODE.findAll(text)) {
            out.append(text.substring(at, m.range.first).replace(EMPHASIS, "$1$3").replace(marks, ""))
            out.append(m.value, 1, m.value.length - 1)
            at = m.range.last + 1
        }
        out.append(text.substring(at).replace(EMPHASIS, "$1$3").replace(marks, ""))
        return out.toString()
    }

    private val LINK_OR_CODE = Regex("""(`[^`\n]*`)|!?\[((?:[^\[\]`\n]|`[^`\n]*`)*)\]\((?:[^()\n]|\([^()\n]*\))*\)""")
    private val EMPHASIS = Regex("""(^|[^\p{L}\p{N}_])(__?)(?=\S)(.+?)(?<=\S)\2(?![\p{L}\p{N}_])""")
    private val LIST_MARK = Regex("""^[>+\-\s]*(?:\d{1,9}[.)]\s+)?""")
    private val LINE_MARK = Regex("""^\s*(?:>\s*|#{1,6}(?:\s+|$))*""")

    /** The first sentence of a done card's summary: what an older done card folds to. */
    fun firstSentence(text: String): String {
        // `_`/`__` only as emphasis: an underscore inside a name (`parse_date`) stays (web/headline.ts `noMarks`).
        val t = unmark(text.trim(), Regex("[*`#]")).lineSequence().firstOrNull { it.isNotBlank() }.orEmpty().trim()
            // A list or quote mark ("- ", "1. ") is not the first sentence (web/headline.ts).
            .replace(LIST_MARK, "")
        val m = Regex("""^(.+?[.!?])(\s|$)""").find(t)
        return m?.groupValues?.get(1) ?: t
    }
}
