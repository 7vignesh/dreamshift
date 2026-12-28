package dev.taskdesk.mobile

import dev.taskdesk.mobile.api.ChatEvent
import dev.taskdesk.mobile.api.StackCard
import dev.taskdesk.mobile.api.StackDecision
import kotlinx.serialization.Serializable

/**
 * The decision stack (docs/cards.md "Decision stack"): which card shows, in which order, what it waits for, the counts.
 * The rules of web/stack.ts, one to one; StackRuleTest runs every case of web/stack.cases.json (change them together).
 */
object Stacks {
    /** The option of a pick without an option (server/stack.ts SKIP): Skip, or the person's instructions alone. */
    const val SKIP = -1
    /** Grace window before queued picks go to the agent (matches server/stack.ts GRACE_MS / BUNDLE_MAX_MS). */
    const val GRACE_MS = 5_000.0
    const val BUNDLE_MAX_MS = 15_000.0

    /** The card on screen and its revision (id null: none, the monitor view). */
    data class Shown(val id: String?, val rev: Int)
    enum class ShownReset { NONE, ITEMS, ALL }
    /** What a change of the card on screen clears (web/stack.ts shownReset): another card starts clean (ALL: every item
     *  ticked, no error), a newer revision of the same card ticks every item again (ITEMS). A failed pick hands its own
     *  card as `seen` before it returns there, so the way back is a retry that keeps both (NONE). */
    fun shownReset(seen: Shown, now: Shown): ShownReset =
        if (seen.id != now.id) ShownReset.ALL else if (seen.rev != now.rev) ShownReset.ITEMS else ShownReset.NONE

    data class Counts(val total: Int, val waiting: Int, val decided: Int, val running: Int, val done: Int, val failed: Int, val withdrawn: Int)
    data class FilterCounts(val all: Int, val open: Int, val active: Int, val done: Int)

    /** An optimistic local pick held while `stack-pick` is in flight or before the server's update arrives (web/stack.ts). */
    @Serializable
    data class PendingPick(
        val option: Int,
        val label: String,
        val note: String? = null,
        val skip: List<Int>? = null,
        val rev: Int = 1,
        val at: Double = 0.0,
    )

    /** Reconciled outcome of `stack-pick` after applying the authoritative 200/409 server snapshot. */
    sealed class PickOutcome {
        data object Ok : PickOutcome()
        data object ReconciledSame : PickOutcome()
        data class Withdrawn(val message: String) : PickOutcome()
        data class DecidedOther(val message: String) : PickOutcome()
        data class Changed(val message: String) : PickOutcome()
        data class Failed(val message: String) : PickOutcome()
    }

    /** A card that waits for the person: open, or brought back by the agent. */
    fun waiting(c: StackCard): Boolean = c.state == "open" || c.state == "back"
    fun shown(cards: List<StackCard>): List<StackCard> = cards.filter { it.state != "withdrawn" }

    /** Key for an in-flight question on a card (card id, option index, trimmed text) so rapid taps never send duplicates. */
    fun askKey(cardId: String, text: String, index: Int?): String = "$cardId|${index ?: ""}|${text.trim()}"

    /** True when the question is the whole-card "Ask the agent to explain more" request (no option, empty text). */
    fun isCardExplain(text: String, index: Int?): Boolean = index == null && text.isBlank()

    /** The stack that waits: the newest one not closed and not rewound, with a card that waits. */
    fun openStack(events: List<ChatEvent>): ChatEvent? =
        events.lastOrNull { it.kind == "stack" && it.hidden == null && it.closed.isNullOrEmpty() && it.cards.orEmpty().any(::waiting) }

    /** A stack whose cards are all decided yet still in flight (queued in grace, sent, or running) and not superseded
     *  by a newer done card: stays in the dock as a live progress monitor (web/stack.ts `monitorStackOf`). */
    fun monitorStack(events: List<ChatEvent>): ChatEvent? {
        for (i in events.lastIndex downTo 0) {
            val e = events[i]
            if (e.hidden != null) continue
            if (e.kind == "done") return null
            if (e.kind == "stack" && e.closed.isNullOrEmpty()) {
                val cards = e.cards.orEmpty()
                if (cards.any(::waiting)) return null
                if (cards.any { it.state == "decided" || it.state == "running" }) return e
            }
        }
        return null
    }

    /** Decided cards still inside the 5 s grace window (not yet handed to the agent). */
    fun unsent(cards: List<StackCard>): List<StackCard> =
        cards.filter { it.state == "decided" && it.decision != null && it.decision.sent != true }

    /** When queued picks flush to the agent (matches server/stack.ts `flushAt`), or null when none wait in grace. */
    fun graceDueAt(cards: List<StackCard>): Double? {
        val times = unsent(cards).mapNotNull { it.decision?.at }.filter { it.isFinite() }
        if (times.isEmpty()) return null
        return minOf(times.max() + GRACE_MS, times.min() + BUNDLE_MAX_MS)
    }

    /** Remaining whole seconds for the grace countdown bar (clamped to 0..BUNDLE_MAX_MS/1000). */
    fun graceCountdownSec(dueAt: Double?, now: Double): Int {
        if (dueAt == null) return 0
        val rem = (dueAt - now).coerceIn(0.0, BUNDLE_MAX_MS)
        return kotlin.math.ceil(rem / 1000.0).toInt()
    }

    /** Overview & live-monitor filter buckets ("all", "open", "active", "done"). */
    fun filterCards(cards: List<StackCard>, filter: String, allowWithdrawn: Boolean = false): List<StackCard> {
        val base = if (allowWithdrawn) cards else shown(cards)
        return when (filter) {
            "open" -> base.filter(::waiting)
            "active" -> base.filter { it.state == "decided" || it.state == "running" }
            "done" -> base.filter { it.state == "done" || it.state == "failed" }
            else -> base
        }
    }

    fun filterCounts(cards: List<StackCard>, allowWithdrawn: Boolean = false): FilterCounts {
        val base = if (allowWithdrawn) cards else shown(cards)
        return FilterCounts(
            all = base.size,
            open = base.count(::waiting),
            active = base.count { it.state == "decided" || it.state == "running" },
            done = base.count { it.state == "done" || it.state == "failed" },
        )
    }

    /** Applies optimistic local closes so a closed stack leaves the dock at once, before the server confirms. */
    fun applyingClosed(events: List<ChatEvent>, closed: Map<String, String>): List<ChatEvent> =
        if (closed.isEmpty()) events
        else events.map { e ->
            val reason = if (e.kind == "stack" && e.closed.isNullOrEmpty()) closed[e.id] else null
            if (reason != null) e.copy(closed = reason) else e
        }

    /** A card with a question of the person the agent has not answered yet (server/cardqa.ts): it waits at the end of
     *  the queue and comes back with the answer. */
    fun asking(c: StackCard): Boolean = c.qa.orEmpty().any { it.a == null }

    /** The waiting cards in the order the person goes through them: the stack's order, the skipped ones after them (in
     *  skip order), and last the ones with an open question (in the stack's order). */
    fun queue(cards: List<StackCard>, skipped: List<String> = emptyList()): List<String> {
        val waitCards = cards.filter(::waiting)
        val askingIds = waitCards.filter(::asking).map { it.id }
        val wait = waitCards.map { it.id }.filter { it !in askingIds }
        val later = skipped.filter { it in wait }
        return wait.filter { it !in later } + later + askingIds
    }

    fun current(cards: List<StackCard>, skipped: List<String> = emptyList(), at: String? = null): StackCard? {
        val s = shown(cards)
        if (at != null) s.firstOrNull { it.id == at }?.let { return it }
        val first = queue(cards, skipped).firstOrNull() ?: return null
        return s.firstOrNull { it.id == first }
    }

    fun next(cards: List<StackCard>, skipped: List<String>, from: String?): String? {
        val q = queue(cards, skipped).filter { it != from }
        if (q.isEmpty()) return null
        val order = shown(cards).map { it.id }
        val at = if (from == null) -1 else order.indexOf(from)
        return q.firstOrNull { id -> order.indexOf(id) > at && id !in skipped && cards.none { it.id == id && asking(it) } } ?: q[0]
    }

    fun previous(cards: List<StackCard>, from: String?): String? {
        val order = shown(cards).map { it.id }
        val i = if (from == null) order.size else order.indexOf(from).let { if (it < 0) order.size else it }
        return if (i > 0) order[i - 1] else null
    }

    /** Move back or forth along the shown cards (wrapping), without deciding or deferring anything. */
    fun navigate(cards: List<StackCard>, from: String?, direction: Int): String? {
        val order = shown(cards).map { it.id }
        if (order.size < 2) return from ?: order.firstOrNull()
        val i = from?.let { order.indexOf(it).takeIf { idx -> idx >= 0 } } ?: 0
        return order[(i + direction + order.size) % order.size]
    }

    fun waitsFor(cards: List<StackCard>, c: StackCard): List<String> =
        c.after.orEmpty().filter { id -> cards.firstOrNull { it.id == id }?.let(::waiting) ?: false }

    fun counts(cards: List<StackCard>): Counts {
        fun n(f: (StackCard) -> Boolean) = cards.count(f)
        return Counts(
            total = shown(cards).size, waiting = n(::waiting),
            decided = n { it.state in setOf("decided", "running", "done", "failed") },
            running = n { it.state == "running" }, done = n { it.state == "done" }, failed = n { it.state == "failed" },
            withdrawn = n { it.state == "withdrawn" },
        )
    }

    fun position(cards: List<StackCard>, id: String): Pair<Int, Int> {
        val s = shown(cards)
        return (s.indexOfFirst { it.id == id } + 1) to s.size
    }

    /** The word for a state (English, the key for tr()). */
    fun word(state: String): String = if (state == "back") "came back" else state

    private fun parts(cards: List<StackCard>, t: (String, Int) -> String): List<String> {
        val c = counts(cards)
        val decidedOnly = c.decided - c.running - c.done - c.failed
        return listOfNotNull(
            if (c.done > 0) t("{n} done", c.done) else null,
            if (c.running > 0) t("{n} running", c.running) else null,
            if (decidedOnly > 0) t("{n} decided", decidedOnly) else null,
            if (c.failed > 0) t("{n} failed", c.failed) else null,
            if (c.waiting > 0) t(if (c.waiting == 1) "{n} waits" else "{n} wait", c.waiting) else null,
            if (c.withdrawn > 0) t("{n} withdrawn", c.withdrawn) else null,
        )
    }

    /** "1 done · 1 running · 3 wait · 1 withdrawn" (English, like web/stack.ts stackLine; the cases check it). */
    fun line(cards: List<StackCard>): String = parts(cards) { k, n -> k.replace("{n}", n.toString()) }.joinToString(" · ").ifEmpty { "empty" }

    /** The same line in the app's language. */
    fun shownLine(cards: List<StackCard>): String = parts(cards) { k, n -> tr(if (k == "{n} waits") "{n} wait" else k, "n" to n) }.joinToString(" · ")

    /** "undo" while the agent has not started it, "ask" once it runs or is done, null without a decision. */
    fun undoKind(c: StackCard): String? = when {
        c.decision == null -> null
        c.state == "decided" -> "undo"
        c.state == "withdrawn" -> null
        else -> "ask"
    }

    /** Applies pending local picks onto a stack's cards so a quick next pick or stale 4s poll never bounces back. */
    fun applyPendingPicks(cards: List<StackCard>, pending: Map<String, PendingPick>): List<StackCard> {
        if (pending.isEmpty()) return cards
        var changed = false
        val out = cards.map { c ->
            val p = pending[c.id]
            if (p == null || !waiting(c) || c.rev != p.rev) c
            else {
                changed = true
                c.copy(
                    state = "decided",
                    decision = StackDecision(option = p.option, label = p.label, reply = p.label, note = p.note, skip = p.skip, at = p.at, sent = false),
                )
            }
        }
        return if (changed) out else cards
    }

    /** Applies optimistic local picks per stack id onto a chat's events (Store). */
    fun applyingPendingPicks(events: List<ChatEvent>, pending: Map<String, Map<String, PendingPick>>): List<ChatEvent> {
        if (pending.isEmpty()) return events
        return events.map { e ->
            val map = if (e.kind == "stack") pending[e.id] else null
            val cards = e.cards
            if (map.isNullOrEmpty() || cards == null) e
            else {
                val next = applyPendingPicks(cards, map)
                if (next === cards) e else e.copy(cards = next)
            }
        }
    }

    /** Drops pending local picks that the server has caught up with (left waiting, disappeared, or rev changed). */
    fun prunePendingPicks(cards: List<StackCard>, pending: Map<String, PendingPick>): Map<String, PendingPick> {
        if (pending.isEmpty()) return pending
        val byId = cards.associateBy { it.id }
        return pending.filter { (id, p) ->
            val c = byId[id]
            c != null && waiting(c) && c.rev == p.rev
        }
    }

    /** Processing phase of a card (web/stack.ts `decisionPhase`): saving, queued, sent, running, done, failed, or null. */
    fun decisionPhase(c: StackCard, inFlight: Set<String> = emptySet()): String? = when {
        c.id in inFlight -> "saving"
        c.state == "running" || c.state == "done" || c.state == "failed" -> c.state
        c.state == "decided" -> if (c.decision?.sent == true) "sent" else "queued"
        else -> null
    }

    /** Reconciles an HTTP 409 conflict on `stack-pick` given the authoritative server card (web/stack.ts `resolvePickConflict`). */
    fun resolvePickConflict(serverCard: StackCard, attemptedOption: Int, actorId: String? = null): String {
        if (serverCard.state == "withdrawn") return "withdrawn"
        if (waiting(serverCard)) return "changed"
        val d = serverCard.decision
        val sameActor = d?.by == null || actorId == null || d.by == actorId
        if (d != null && sameActor && d.option == attemptedOption) return "same"
        return "other"
    }
}
