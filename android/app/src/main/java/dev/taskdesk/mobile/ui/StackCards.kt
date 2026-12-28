package dev.taskdesk.mobile.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.List
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowLeft
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.KeyboardArrowUp
import androidx.compose.material3.Checkbox
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.taskdesk.mobile.Stacks
import dev.taskdesk.mobile.api.ChatEvent
import dev.taskdesk.mobile.api.StackCard
import dev.taskdesk.mobile.tr
import kotlinx.coroutines.delay

/** What the stack's card does: a pick (reconciles 200/409 server snapshots), taking a decision back (or asking the
 *  agent to, once it runs), flushing queued grace picks, and a question on the card or one of its options. */
class StackActions(
    val pick: (stack: ChatEvent, card: StackCard, option: Int, note: String?, skip: List<Int>, done: (Stacks.PickOutcome) -> Unit) -> Unit,
    val undo: (stack: ChatEvent, card: StackCard, done: (String?, String?) -> Unit) -> Unit,
    val openUrl: (String) -> Unit,
    /** `done(ok, error, decided)`: decided when the server read the text as instructions and decided the card with it. */
    val ask: (stack: ChatEvent, card: StackCard, text: String, index: Int?, done: (Boolean, String?, Boolean) -> Unit) -> Unit = { _, _, _, _, _ -> },
    val flush: (stack: ChatEvent, done: (Boolean, String?) -> Unit) -> Unit = { _, _ -> },
    val close: (stack: ChatEvent) -> Unit = {},
    /** The app's toast with Undo, after a pick (web: record() in Stack.tsx). */
    val toast: (text: String, undo: () -> Unit) -> Unit = { _, _ -> },
)

/** What the chat's reply box writes to when it is not a plain message (web/cardtarget.ts): "Question or instructions"
 *  on a card, a question on one of its options, or on the whole stack. The box shows `label` as a chip above the text,
 *  and Send hands the text to `send` instead of sending a message; `done(false)` puts the text back in the box.
 *  `card` is "<stack id>:<card id>" ("<stack id>:" for the stack), so a card that leaves the screen drops its own. */
class CardTarget(
    val label: String,
    val card: String,
    /** A form's field the text goes to (Cards.kt CardForm), else null. */
    val field: Int? = null,
    /** Read at Send (web: a `send` that returns "message"): true when the card takes nothing this time and the text goes
     *  out as a plain message (a done card's Question or instructions with no step ticked). The target is dropped. */
    val asMessage: () -> Boolean = { false },
    val send: (text: String, done: (Boolean) -> Unit) -> Unit,
) {
    /** What the reply box held when the form first pointed it at a field: the person's own message, never a field's
     *  value (web/cardtarget.ts `had`). Set by ComposerLink.pointField, not by the card. */
    var had: String? = null
}

/** The chat's reply box as the stack's card sees it (state kept by the chat screen, in memory only): its target, and its
 *  text, which a pick on the target's card takes along as the note. */
class ComposerLink(
    /** The target now (read at call time, not when the link was made). */
    val target: () -> CardTarget?,
    /** Points the box at a card (and focuses it), or (null) back at a plain message. */
    val set: (CardTarget?) -> Unit,
    /** The trimmed text in the box; empties the box. Empty when no target is set. */
    val takeDraft: () -> String,
    /** A pick that failed gives its note back to the box, so nothing typed is lost. */
    val restoreDraft: (String) -> Unit,
    /** Points the box at a card without focusing it (a card that just came in must not take the box). */
    val point: (CardTarget) -> Unit = { set(it) },
    /** Puts the text into the box in place of what it holds (a form field moves its value there to edit it). */
    val putDraft: (String) -> Unit = {},
    /** The person is writing something in the reply box now: a card that comes in must not take the focus from it. */
    val typing: () -> Boolean = { false },
    /** The trimmed text in the box, left in it (a form reads it to tell a value typed for a field from the message). */
    val peek: () -> String,
) {
    /** Points the box at a form's field (`focus`: and gives it the keyboard). The text the box holds when the form first
     *  points it at a field is the person's own message (web/cardtarget.ts setCardTarget). */
    fun pointField(t: CardTarget, focus: Boolean) {
        val prev = target()
        t.had = if (prev?.card == t.card && prev.field != null) prev.had else peek()
        if (focus) set(t) else point(t)
    }

    /** The box's text as the value of the field the target points at: what was typed for it, never the message that
     *  waited there before the form came in. Null: nothing for the field (web/cardtarget.ts `fieldText`). */
    fun fieldText(): String? {
        val t = target() ?: return null
        val text = peek()
        return if (t.field != null && text.isNotEmpty() && text != t.had) text else null
    }

    /** The box holds the person's own message while a form points it at a field: Send sends it as a message, and a
     *  field's value is not put over it. */
    fun holdsMessage(): Boolean = target()?.field != null && peek().isNotEmpty() && fieldText() == null

    /** The value typed for the form `card` points at, and which field; it leaves the box (the person's message stays). */
    fun takeFieldDraft(card: String): Pair<Int, String>? {
        val t = target() ?: return null
        val f = t.field ?: return null
        if (t.card != card || fieldText() == null) return null
        return f to takeDraft()
    }

    /** Takes the target away (`card`: only when it is still that card's). */
    fun clear(card: String? = null) {
        val t = target() ?: return
        if (card == null || t.card == card) set(null)
    }
}

/** The chip above the reply box while it writes to a card (like the quote above it, QuoteBlock): what the text goes to,
 *  and an x back to a normal message. */
@Composable
fun CardTargetChip(label: String, onRemove: () -> Unit, modifier: Modifier = Modifier) {
    val p = LocalPalette.current
    Row(
        modifier.fillMaxWidth().height(IntrinsicSize.Min).background(p.surfaceStrong.copy(alpha = 0.55f), RoundedCornerShape(8.dp)),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(Modifier.width(3.dp).fillMaxHeight().background(p.ink, RoundedCornerShape(topStart = 8.dp, bottomStart = 8.dp)))
        Row(Modifier.weight(1f).padding(horizontal = 8.dp, vertical = 5.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            Icon(Glyphs.Reply, null, Modifier.size(IconSize.inline), tint = p.ink)
            Text(label, style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.SemiBold, color = p.ink, maxLines = 2, overflow = TextOverflow.Ellipsis)
        }
        IconButton(onClick = onRemove) { Icon(Icons.Filled.Close, tr("Write a normal message"), Modifier.size(IconSize.inline)) }
    }
}

@Composable
fun StackStateTag(state: String) {
    val tone = when (state) {
        "failed" -> BadgeTone.bad
        "back" -> BadgeTone.warn
        "running" -> BadgeTone.ok
        else -> BadgeTone.neutral
    }
    Badge(tr(Stacks.word(state)), tone, size = BadgeSize.sm)
}

/** A card's text under its question: the context, and what older stacks still send apart (plain words, risks), like
 *  web Stack.tsx cardText. */
internal fun stackCardText(c: StackCard): String {
    val parts = mutableListOf(c.context?.trim(), c.explain?.trim())
    c.risks?.takeIf { it.isNotEmpty() }?.let { r -> parts.add(r.joinToString("\n") { "- $it" }) }
    return parts.filterNot { it.isNullOrEmpty() }.joinToString("\n\n")
}

/** The decision stack's waiting card at the end of the chat (docs/cards.md "Decision stack", web Stack.tsx StackDock):
 *  the question and its context, the options (each with its "?"), then centred: "Question or instructions" and Skip,
 *  a tile per card between ← and →, and the count ("4 / 14") in the head's corner. Every text is typed in the chat's reply box (`link`), never
 *  in a field on the card: "Question or instructions" and an option's "?" point the box at the card, and an option or
 *  Skip takes the typed text along as its note. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun StackDockCard(stack: ChatEvent, a: StackActions, link: ComposerLink? = null) {
    val p = LocalPalette.current
    val density = LocalDensity.current
    val rawCards = stack.cards.orEmpty()
    var pending by remember(stack.id) { mutableStateOf<Map<String, Stacks.PendingPick>>(emptyMap()) }
    var inFlight by remember(stack.id) { mutableStateOf<Set<String>>(emptySet()) }
    var undoing by remember(stack.id) { mutableStateOf<String?>(null) }
    var error by remember(stack.id) { mutableStateOf<String?>(null) }
    LaunchedEffect(rawCards) {
        val pruned = Stacks.prunePendingPicks(rawCards, pending)
        if (pruned != pending) pending = pruned
    }
    val cards = remember(rawCards, pending) { Stacks.applyPendingPicks(rawCards, pending) }
    var at by rememberSaveable(stack.id) { mutableStateOf<String?>(null) }
    var flushing by remember(stack.id) { mutableStateOf(false) }
    var leftOut by rememberSaveable(stack.id) { mutableStateOf(listOf<Int>()) }
    // The card on screen stays there while the stack changes under it (an answer brings another card back to its place).
    var pin by rememberSaveable(stack.id) { mutableStateOf<String?>(null) }
    // Notice shown on the next card (after a question, or a card that was withdrawn), with the card it came from.
    var info by rememberSaveable(stack.id) { mutableStateOf<Pair<String, String>?>(null) }
    val allDecided = cards.none { Stacks.waiting(it) }
    val monitorMode = allDecided && at == null
    val unsent = remember(cards) { Stacks.unsent(cards) }
    val dueAt = remember(cards) { Stacks.graceDueAt(cards) }
    val pinned = pin?.takeIf { id -> cards.any { it.id == id && Stacks.waiting(it) } }
    val card = Stacks.current(cards, emptyList(), at ?: pinned)
    LaunchedEffect(card?.id, card?.state) { if (card != null && Stacks.waiting(card) && card.id != pin) pin = card.id }
    val decidedView = card != null && !Stacks.waiting(card) && !monitorMode
    val shownId = if (monitorMode) null else card?.id
    // Callbacks run after the stack moved on: they read the card and the cards on screen now.
    val nowShown by rememberUpdatedState(shownId)
    val nowCards by rememberUpdatedState(cards)
    // What a change of the card on screen clears (`Stacks.shownReset`, the rule of every client). A target in the reply box
    // set on another card goes. `lastShown` is the card and revision seen last: a failed pick sets it before it returns
    // to its card, so that is a retry, not a new card.
    val lastShown = remember(stack.id) { arrayOf(Stacks.Shown(null, 0)) }
    LaunchedEffect(shownId, card?.rev) {
        val now = Stacks.Shown(shownId, card?.rev ?: 0)
        val reset = Stacks.shownReset(lastShown[0], now)
        if (reset != Stacks.ShownReset.NONE) leftOut = emptyList()
        if (reset == Stacks.ShownReset.ALL) error = null
        lastShown[0] = now
        val t = link?.target()
        if (t != null && t.card.startsWith("${stack.id}:") && t.card != "${stack.id}:${shownId ?: ""}") link?.clear()
    }

    fun go(id: String?) {
        error = null
        info = null
        at = id
        if (id == null) pin = null
    }
    fun advanceTo(nextId: String?) {
        error = null
        at = null
        pin = nextId
    }
    fun takeBack(target: StackCard) {
        if (undoing == target.id || target.id in inFlight) return
        undoing = target.id
        error = null
        a.undo(stack, target) { kind, err ->
            if (undoing == target.id) undoing = null
            if (err != null) {
                error = err
                return@undo
            }
            pending = pending - target.id
            if (kind != "ask") advanceTo(target.id)
        }
    }
    /** Back to a card as a retry with the items it had left out (not the next card's); the error is set next. */
    fun returnTo(c: StackCard, out: List<Int>) {
        lastShown[0] = Stacks.Shown(c.id, c.rev)
        at = c.id
        leftOut = out
    }
    /** A pick the agent's change or an error refused: back to the card, the typed note back into the reply box. */
    fun back(c: StackCard, note: String?, out: List<Int>, message: String) {
        returnTo(c, out)
        note?.let { link?.restoreDraft(it) }
        error = message
    }
    /** An option (0…), or SKIP: the card is done for the person without an option. Text that waits in the reply box for
     *  this card goes with it as its note (with Skip it is the whole answer); "Change answer" opens it again. */
    fun pickCard(c: StackCard, option: Int) {
        if (!Stacks.waiting(c) || c.id in inFlight) return
        if (option != Stacks.SKIP && c.options.getOrNull(option) == null) return
        val mineTarget = link?.target()?.card == "${stack.id}:${c.id}"
        val n = (if (mineTarget) link?.takeDraft().orEmpty() else "").ifEmpty { null }
        if (mineTarget) link?.clear()
        val out = leftOut.toList()
        val label = if (option == Stacks.SKIP) (if (n != null) tr("Instructions only") else tr("Skipped")) else (c.options.getOrNull(option)?.label ?: "")
        val entry = Stacks.PendingPick(option = option, label = label, note = n, skip = out.ifEmpty { null }, rev = c.rev, at = System.currentTimeMillis().toDouble())
        val nextPending = pending + (c.id to entry)
        val nextCards = Stacks.applyPendingPicks(rawCards, nextPending)
        val next = Stacks.next(nextCards, emptyList(), c.id)
        pending = nextPending
        inFlight = inFlight + c.id
        info = null
        advanceTo(next)
        a.pick(stack, c, option, n, out) { outcome ->
            inFlight = inFlight - c.id
            pending = pending - c.id
            when (outcome) {
                Stacks.PickOutcome.Ok -> {
                    // Like the web's toast: Undo takes the decision back and shows the card again.
                    val text = if (option == Stacks.SKIP && n == null) tr("Skipped {card}", "card" to c.id)
                    else tr("Decided {card}: {label}", "card" to c.id, "label" to label)
                    a.toast(text) { takeBack(nowCards.firstOrNull { it.id == c.id } ?: c) }
                }
                Stacks.PickOutcome.ReconciledSame -> {
                    // Already decided by the same person with the same option: reconcile silently, never bounce back.
                }
                is Stacks.PickOutcome.Withdrawn -> info = c.id to outcome.message
                is Stacks.PickOutcome.DecidedOther -> {
                    at = c.id
                    info = "" to outcome.message
                }
                is Stacks.PickOutcome.Changed -> back(c, n, out, outcome.message)
                is Stacks.PickOutcome.Failed -> back(c, n, out, outcome.message)
            }
        }
    }
    fun skip() {
        val c = card ?: return
        if (Stacks.waiting(c)) pickCard(c, Stacks.SKIP)
    }
    /** Both arrows only move along the tiles (wrapping); nothing is decided. From "All decided" → is the first card. */
    fun navigate(direction: Int) {
        val order = Stacks.shown(cards)
        if (order.isEmpty()) return
        val index = if (monitorMode || card == null) (if (direction == 1) -1 else 0) else order.indexOfFirst { it.id == card.id }
        go(order[((index + direction) % order.size + order.size) % order.size].id)
    }
    /** A question or instructions on the card or one of its options: it goes to the agent, and the person goes on with
     *  the next card; a question comes back with the answer (Stacks.queue). Instructions on the whole card the server
     *  decides it with (`decided`, Skip with the text as its note): like a pick, with Undo. */
    fun ask(asked: StackCard, text: String, index: Int?, done: (Boolean) -> Unit) {
        val wasWaiting = Stacks.waiting(asked)
        val askedOut = leftOut
        error = null
        // The next card shows at once, before the server answers (it may first let a small model read the text, up to
        // 8 s; web Stack.tsx `ask`). Text on the whole card without a "?" most likely decides it (Skip with the text as
        // its note): it shows as decided (saving) meanwhile, like a pick.
        val whole = wasWaiting && index == null && nowShown == asked.id && asked.id !in inFlight
        val likelyDecides = whole && !dev.taskdesk.mobile.Cards.asksSomething(text)
        val ahead = if (likelyDecides) pending + (asked.id to Stacks.PendingPick(option = Stacks.SKIP, label = tr("Instructions only"), note = text, skip = null, rev = asked.rev, at = System.currentTimeMillis().toDouble())) else pending
        val next0 = if (whole) Stacks.next(Stacks.applyPendingPicks(rawCards, ahead), emptyList(), asked.id) else null
        val moved = whole && (likelyDecides || (next0 != null && next0 != asked.id))
        if (moved) {
            if (likelyDecides) {
                pending = ahead
                inFlight = inFlight + asked.id
            }
            info = if (likelyDecides) null else asked.id to tr("The agent’s reply will appear on the card.")
            advanceTo(next0)
        }
        a.ask(stack, asked, text, index) { ok, err, decided ->
            if (likelyDecides) {
                inFlight = inFlight - asked.id
                pending = pending - asked.id
            }
            if (!ok) {
                if (moved) {
                    // Back to the card, and the reply box points at it again: the caller puts the text back there.
                    info = null
                    returnTo(asked, askedOut)
                    link?.set(CardTarget(tr("Question or instructions · {card}", "card" to asked.id), "${stack.id}:${asked.id}") { t, d -> ask(asked, t, null, d) })
                }
                if (moved || nowShown == asked.id) error = err ?: tr("Did not go through.")
                done(false)
                return@ask
            }
            done(true)
            if (moved) {
                if (decided && info?.first == asked.id) info = null
                if (decided) a.toast(tr("Decided {card}: {label}", "card" to asked.id, "label" to tr("Instructions only"))) { takeBack(nowCards.firstOrNull { it.id == asked.id } ?: asked) }
                // A question after all: the card waits again and gets the agent's answer.
                else if (likelyDecides) info = asked.id to tr("The agent’s reply will appear on the card.")
                return@ask
            }
            if (decided) {
                a.toast(tr("Decided {card}: {label}", "card" to asked.id, "label" to tr("Instructions only"))) { takeBack(nowCards.firstOrNull { it.id == asked.id } ?: asked) }
                info = null
                if (nowShown == asked.id) advanceTo(Stacks.next(nowCards, emptyList(), asked.id))
                return@ask
            }
            if (nowShown != asked.id) return@ask
            val next = if (wasWaiting) Stacks.next(nowCards, emptyList(), asked.id) else null
            if (next != null && next != asked.id) {
                info = asked.id to tr("The agent’s reply will appear on the card.")
                advanceTo(next)
            } else info = null
        }
    }
    /** Points the chat's reply box at this card (`k` null), one of its options, or (all decided) the whole stack. */
    fun openTarget(k: Int? = null) {
        val l = link ?: return
        if (monitorMode) {
            l.set(CardTarget(tr("Question on the stack · {title}", "title" to (stack.title ?: "")), "${stack.id}:") { text, done ->
                val last = nowCards.lastOrNull { it.state != "withdrawn" }
                if (last == null) done(false) else ask(last, text, null, done)
            })
            return
        }
        val target = card ?: return
        val o = k?.let { target.options.getOrNull(it) }
        val label = if (o != null) tr("Question on option {n} · {label}", "n" to ((k ?: 0) + 1), "label" to o.label)
        else tr("Question or instructions · {card}", "card" to target.id)
        l.set(CardTarget(label, "${stack.id}:${target.id}") { text, done -> ask(target, text, if (o != null) k else null, done) })
    }
    fun flushNow() {
        if (flushing || inFlight.isNotEmpty() || unsent.isEmpty()) return
        flushing = true
        error = null
        a.flush(stack) { ok, err ->
            flushing = false
            if (!ok && err != null) error = err
        }
    }

    val swipePx = with(density) { 64.dp.toPx() }
    val counts = Stacks.counts(cards)
    val phase = card?.let { Stacks.decisionPhase(it, inFlight) }
    Column(
        Modifier.fillMaxWidth().background(p.surface, RoundedCornerShape(12.dp)).border(1.dp, p.line, RoundedCornerShape(12.dp)).padding(14.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        val status = listOf(
            if (monitorMode) tr("All decided") else card?.let { c -> Stacks.position(cards, c.id).let { (n, of) -> tr("Card {n} of {of}", "n" to n, "of" to of) } } ?: "",
            if (!monitorMode && counts.waiting > 0) tr("{n} wait", "n" to counts.waiting) else "",
            if (counts.running > 0) tr("{n} running", "n" to counts.running) else "",
            if (counts.done > 0) tr("{n} done", "n" to counts.done) else "",
            if (counts.failed > 0) tr("{n} failed", "n" to counts.failed) else "",
        ).filter { it.isNotEmpty() }.joinToString(" · ")
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(stack.title ?: tr("Decisions"), fontWeight = FontWeight.SemiBold, color = p.ink, maxLines = 2, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
            // Where the person is, in the corner: "4 / 14" (the full status is its accessibility label), or the
            // decisions that wait to go out with Send now.
            val small = MaterialTheme.typography.bodySmall
            if (unsent.isNotEmpty()) {
                GraceCountdown(dueAt, flushing, small)
                TextButton(
                    onClick = ::flushNow,
                    enabled = !flushing && inFlight.isEmpty(),
                    contentPadding = PaddingValues(horizontal = 8.dp, vertical = 0.dp),
                    modifier = Modifier.heightIn(min = 32.dp),
                ) { Text(tr("Send now"), style = small) }
            } else {
                val corner = if (monitorMode) tr("All decided") else card?.let { c -> Stacks.position(cards, c.id).let { (n, of) -> "$n / $of" } }
                corner?.let { Text(it, style = small, color = p.inkFaint, maxLines = 1, modifier = Modifier.semantics { contentDescription = status }) }
            }
            if (inFlight.isEmpty()) {
                IconButton(onClick = { a.close(stack) }) {
                    Icon(Icons.Filled.Close, tr("Close decision stack"), Modifier.size(IconSize.inline), tint = p.inkFaint)
                }
            }
        }
        // Swipe on the card's body moves between cards like the arrows (the tiles below scroll on their own).
        Column(
            Modifier.fillMaxWidth().pointerInput(stack.id, card?.id, cards, monitorMode) {
                if (monitorMode || Stacks.shown(cards).size < 2) return@pointerInput
                var dx = 0f
                detectHorizontalDragGestures(onDragStart = { dx = 0f }, onDragEnd = { if (dx < -swipePx) navigate(1) else if (dx > swipePx) navigate(-1) }) { _, d -> dx += d }
            },
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            if (monitorMode || card == null) {
                error?.let { Banner(it, p.danger.copy(alpha = 0.14f)) }
                Text(tr("Every card is decided. The agent works on them; a tile shows each card with its answer."), color = p.inkMuted, style = MaterialTheme.typography.bodyMedium)
            } else {
                val waits = Stacks.waiting(card)
                val isBusy = card.id in inFlight
                if (decidedView) StackStateTag(card.state)
                if (card.state == "back" && card.note != null) Banner("↩ " + tr("Came back") + ": " + card.note, p.warn.copy(alpha = 0.14f))
                if (waits && card.changed != null) Banner("↻ " + tr("Changed by the agent") + (card.changed.why?.let { ": $it" } ?: ""), p.bubble)
                val blocked = Stacks.waitsFor(cards, card)
                if (blocked.isNotEmpty()) Banner("⏸ " + tr("Waits for {ids}. You can still decide it now.", "ids" to blocked.joinToString(", ")), p.bubble)
                if (Stacks.asking(card)) Banner(tr("Waiting for the agent’s reply. You can decide the other cards now."), p.info.copy(alpha = 0.12f))
                info?.let { (from, text) -> if (card.id != from) Banner(text, p.bubble) }
                error?.let { Banner(it, p.danger.copy(alpha = 0.14f)) }
                Markdown(card.question, card = true)
                stackCardText(card).takeIf { it.isNotBlank() }?.let { Markdown(it, muted = true, card = true) }
                card.media?.takeIf { it.isNotEmpty() }?.let { MediaList(it, card.captions) }
                card.links.orEmpty().forEach { l ->
                    Text(l.label, color = p.ink, fontWeight = FontWeight.Medium, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.clickable { a.openUrl(l.url) }.padding(vertical = 2.dp))
                }
                QuestionThread(card.qa, null)
                card.items?.takeIf { it.isNotEmpty() }?.let { items ->
                    val skippedItems = if (waits) leftOut else card.decision?.skip.orEmpty()
                    Column {
                        items.forEachIndexed { i, it ->
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                Checkbox(checked = i !in skippedItems, enabled = waits, onCheckedChange = { on -> leftOut = if (on) leftOut - i else leftOut + i })
                                Text(it.label, color = p.ink, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.weight(1f))
                                it.url?.takeIf { url -> android.util.Patterns.WEB_URL.matcher(url).matches() && (url.startsWith("https://", true) || url.startsWith("http://", true)) }?.let { url ->
                                    TextButton(onClick = { a.openUrl(url) }) { Text(tr("Open")) }
                                }
                            }
                        }
                    }
                }
                if (decidedView) {
                    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        val ansText = card.decision?.let { d ->
                            tr("Your answer: {label}", "label" to d.label) + (d.note?.takeIf { it.isNotBlank() }?.let { " · $it" } ?: "")
                        } ?: tr(Stacks.word(card.state))
                        Text(ansText, color = p.ink, style = MaterialTheme.typography.bodyMedium)
                        val phaseText = when (phase) {
                            "saving" -> tr("Saving your answer…")
                            "queued" -> tr("Queued for the agent · Undo is instant")
                            "sent" -> tr("Sent to the agent · processing")
                            "running" -> tr("Agent is working on this")
                            else -> null
                        }
                        phaseText?.let { pt ->
                            if (phase == "saving") ShimmerText(pt)
                            else Text(pt, color = p.inkMuted, style = MaterialTheme.typography.bodySmall)
                        }
                        card.note?.let { Text(it, color = p.inkMuted, style = MaterialTheme.typography.bodySmall) }
                        card.link?.let { l -> Text(l.label, color = p.ink, fontWeight = FontWeight.Medium, modifier = Modifier.clickable { a.openUrl(l.url) }) }
                    }
                } else {
                    Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(10.dp)).border(0.5.dp, p.line, RoundedCornerShape(10.dp))) {
                        card.options.forEachIndexed { k, o ->
                            if (k > 0) Box(Modifier.fillMaxWidth().background(p.line).heightIn(min = 0.5.dp, max = 0.5.dp))
                            val first = k == 0
                            val showRec = first && !o.label.contains("recommend", ignoreCase = true)
                            Row(
                                Modifier.fillMaxWidth().background(if (first) p.ink else p.surface).clickable(enabled = !isBusy) {
                                    pickCard(card, k)
                                }.padding(start = 12.dp, end = 4.dp, top = 6.dp, bottom = 6.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Column(Modifier.weight(1f).padding(vertical = 4.dp)) {
                                    Text(o.label, fontWeight = FontWeight.Medium, color = if (first) p.onInk else p.ink)
                                    o.description?.takeIf { it.isNotBlank() }?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = if (first) p.onInk.copy(alpha = 0.72f) else p.inkMuted) }
                                }
                                if (showRec) Text(tr("Recommended"), style = MaterialTheme.typography.labelSmall, color = p.onInk.copy(alpha = 0.72f))
                                // "?": a question on this option, typed in the chat's reply box.
                                IconButton(onClick = { openTarget(k) }) {
                                    Icon(Glyphs.Help, tr("Ask about this option"), tint = if (first) p.onInk.copy(alpha = 0.75f) else p.inkFaint.copy(alpha = 0.7f), modifier = Modifier.size(IconSize.row))
                                }
                            }
                            QuestionThread(card.qa, k)
                        }
                    }
                }
            }
        }
        StackFoot(
            cards = cards,
            current = shownId,
            inFlight = inFlight,
            monitorMode = monitorMode,
            waits = card != null && Stacks.waiting(card),
            busy = card != null && card.id in inFlight,
            undo = if (decidedView && card != null) Stacks.undoKind(card) else null,
            undoEnabled = card != null && undoing != card.id && phase != "saving",
            targetHere = link?.target()?.card == "${stack.id}:${shownId ?: ""}",
            onTarget = { openTarget() },
            onSkip = ::skip,
            onUndo = { card?.let(::takeBack) },
            onNavigate = ::navigate,
            onGo = { go(it) },
        )
    }
}

/** "Sends in 4 s" while queued decisions wait out their 5 s. Its own composable with its own clock: the clock in
 *  StackDockCard ticked the whole card (its Markdown, options and tiles) 4 times a second for the 5 s after every pick,
 *  right while the next card came in. Here it ticks once a second and only this text recomposes. */
@Composable
private fun GraceCountdown(dueAt: Double?, flushing: Boolean, style: androidx.compose.ui.text.TextStyle) {
    val p = LocalPalette.current
    var now by remember { mutableStateOf(System.currentTimeMillis().toDouble()) }
    LaunchedEffect(dueAt) {
        if (dueAt == null) return@LaunchedEffect
        now = System.currentTimeMillis().toDouble()
        while (true) {
            val rem = dueAt - System.currentTimeMillis()
            if (rem <= 0) break
            delay((rem % 1000).toLong().coerceAtLeast(20) + 5)
            now = System.currentTimeMillis().toDouble()
        }
    }
    val sec = Stacks.graceCountdownSec(dueAt, now)
    if (flushing || sec <= 0) ShimmerText(tr("Sending to the agent…"), style = style)
    else Text(tr("Sends in {s} s", "s" to sec), style = style, color = p.inkFaint)
}

/** The card's foot, centred: "Question or instructions" and Skip (or "Change answer" on a decided card), the tiles
 *  between ← and →. The count and the 5 s before queued decisions go out sit in the head's corner. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun StackFoot(
    cards: List<StackCard>,
    current: String?,
    inFlight: Set<String>,
    monitorMode: Boolean,
    waits: Boolean,
    busy: Boolean,
    undo: String?,
    undoEnabled: Boolean,
    targetHere: Boolean,
    onTarget: () -> Unit,
    onSkip: () -> Unit,
    onUndo: () -> Unit,
    onNavigate: (Int) -> Unit,
    onGo: (String) -> Unit,
) {
    val p = LocalPalette.current
    Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(8.dp)) {
        CardFootRow {
            CardButton(if (monitorMode) tr("Question on the stack") else tr("Question or instructions"), onTarget, picked = targetHere)
            if (!monitorMode && waits) CardButton(tr("Skip"), onSkip, enabled = !busy)
            if (undo != null) CardButton(if (undo == "undo") tr("Change answer") else tr("Ask to undo"), onUndo, enabled = undoEnabled)
        }
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.Center, modifier = Modifier.fillMaxWidth()) {
            IconButton(onClick = { onNavigate(-1) }, modifier = Modifier.size(36.dp)) { // design-lint: allow 36 dp arrows beside the tiles, the same size on every app
                Icon(Icons.AutoMirrored.Filled.KeyboardArrowLeft, tr("Previous card"), tint = p.inkMuted, modifier = Modifier.size(IconSize.row))
            }
            StackTiles(cards, current, inFlight, onGo, Modifier.weight(1f, fill = false))
            IconButton(onClick = { onNavigate(1) }, modifier = Modifier.size(36.dp)) { // design-lint: allow 36 dp arrows beside the tiles, the same size on every app
                Icon(Icons.AutoMirrored.Filled.KeyboardArrowRight, tr("Next card"), tint = p.inkMuted, modifier = Modifier.size(IconSize.row))
            }
        }
    }
}

/** One tile per card, in the stack's order: its number while it waits, its state after, the card on screen framed. A
 *  tap shows that card; many cards scroll sideways and the one on screen scrolls into view. */
@Composable
private fun StackTiles(cards: List<StackCard>, current: String?, inFlight: Set<String>, onGo: (String) -> Unit, modifier: Modifier = Modifier) {
    val p = LocalPalette.current
    val shown = Stacks.shown(cards)
    val state = rememberLazyListState()
    LaunchedEffect(current, shown.size) {
        val i = shown.indexOfFirst { it.id == current }
        if (i < 0) return@LaunchedEffect
        val layout = state.layoutInfo
        val seen = layout.visibleItemsInfo.firstOrNull { it.index == i }
        val whole = seen != null && seen.offset >= layout.viewportStartOffset && seen.offset + seen.size <= layout.viewportEndOffset
        if (!whole) state.animateScrollToItem((i - 2).coerceAtLeast(0))
    }
    LazyRow(
        modifier.semantics { contentDescription = tr("Cards") }.drawWithContent {
            drawContent()
            // A thin scrollbar under the tiles, so a long row shows that it scrolls sideways.
            val info = state.layoutInfo
            val total = info.totalItemsCount
            val seen = info.visibleItemsInfo
            if (total > 0 && seen.isNotEmpty() && seen.size < total) {
                val first = seen.first()
                val len = (size.width * seen.size / total.toFloat()).coerceAtLeast(24.dp.toPx())
                val x = (size.width - len) * (first.index.toFloat() / (total - seen.size).coerceAtLeast(1)).coerceIn(0f, 1f)
                drawRoundRect(p.line, Offset(x, size.height - 3.dp.toPx()), Size(len, 3.dp.toPx()), CornerRadius(2.dp.toPx()))
            }
        },
        state = state,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
        contentPadding = PaddingValues(start = 3.dp, end = 3.dp, top = 3.dp, bottom = 8.dp),
    ) {
        itemsIndexed(shown, key = { _, c -> c.id }) { i, c ->
            val phase = Stacks.decisionPhase(c, inFlight)
            val asking = Stacks.asking(c)
            val cur = c.id == current
            val statusWord = when (phase) {
                "saving" -> tr("Saving…")
                "sent" -> tr("Sent to the agent")
                else -> tr(Stacks.word(c.state))
            }
            val mark = when {
                c.state == "done" -> "✓"
                c.state == "failed" -> "!"
                c.state == "running" || phase == "sent" -> "…"
                Stacks.waiting(c) -> (i + 1).toString()
                else -> ""
            }
            val (fill, ink, edge) = when {
                c.state == "running" || phase == "sent" -> Triple(p.warn.copy(alpha = 0.22f), p.ink, Color.Transparent)
                c.state == "done" -> Triple(p.live.copy(alpha = 0.2f), p.live, Color.Transparent)
                c.state == "failed" -> Triple(p.dangerSoft, p.danger, Color.Transparent)
                c.state == "decided" -> Triple(p.surfaceStrong, p.inkMuted, Color.Transparent)
                else -> Triple(p.surface, p.inkMuted, p.line)
            }
            val blue = c.state == "back" || asking
            val shape = RoundedCornerShape(6.dp)
            Box(
                Modifier.size(28.dp).clip(shape).background(fill, shape)
                    .border(if (cur) 2.dp else 1.dp, if (cur) p.ink else if (blue) p.info else edge, shape)
                    .clickable { onGo(c.id) }
                    .semantics { contentDescription = c.id + ": " + statusWord + (c.decision?.let { " · " + it.label } ?: "") },
                contentAlignment = Alignment.Center,
            ) {
                Text(mark, fontFamily = GeistMono, fontSize = 11.sp, fontWeight = FontWeight.Medium, color = if (cur) p.ink else if (blue) p.info else ink, maxLines = 1)
            }
        }
    }
}

@Composable
private fun Banner(text: String, fill: Color) {
    val p = LocalPalette.current
    Text(text, style = MaterialTheme.typography.bodySmall, color = p.ink, modifier = Modifier.fillMaxWidth().background(fill, RoundedCornerShape(8.dp)).padding(horizontal = 10.dp, vertical = 6.dp))
}

/** Every card of a past stack with its state and answer (StackRow): a tap shows the card in full. */
@Composable
fun StackOverview(
    cards: List<StackCard>,
    allowWithdrawn: Boolean = false,
    onGo: ((String) -> Unit)? = null,
) {
    val p = LocalPalette.current
    val rows = if (allowWithdrawn) cards else Stacks.shown(cards)
    Column {
        rows.forEach { c ->
            val go = onGo != null && (allowWithdrawn || c.state != "withdrawn")
            Row(
                Modifier.fillMaxWidth().then(if (go) Modifier.clickable { onGo?.invoke(c.id) } else Modifier).padding(vertical = 7.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                StackStateTag(c.state)
                Column(Modifier.weight(1f)) {
                    Text(c.question, color = p.ink, style = MaterialTheme.typography.bodyMedium)
                    c.note?.let { Text(it, color = p.inkMuted, style = MaterialTheme.typography.bodySmall) }
                }
                c.decision?.let { d ->
                    Column(horizontalAlignment = Alignment.End) {
                        Text(d.label, color = p.inkMuted, style = MaterialTheme.typography.labelMedium)
                        d.note?.takeIf { it.isNotBlank() }?.let { Text(it, color = p.inkFaint, style = MaterialTheme.typography.bodySmall) }
                    }
                }
            }
            Box(Modifier.fillMaxWidth().background(p.line).heightIn(min = 0.5.dp, max = 0.5.dp))
        }
    }
}

/** One card of a past decision stack, opened read-only from StackRow so every detail stays inspectable afterwards. */
@Composable
private fun PastStackCard(cards: List<StackCard>, card: StackCard, openUrl: (String) -> Unit, onBack: () -> Unit, onGo: (String) -> Unit) {
    val p = LocalPalette.current
    val idx = cards.indexOfFirst { it.id == card.id }.coerceAtLeast(0)
    val skipped = card.decision?.skip.orEmpty().toSet()
    fun step(dir: Int) {
        if (cards.size < 2) return
        onGo(cards[(idx + dir + cards.size) % cards.size].id)
    }
    Column(Modifier.fillMaxWidth().padding(top = 6.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Box(Modifier.fillMaxWidth().background(p.line).heightIn(min = 0.5.dp, max = 0.5.dp))
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            Row(Modifier.clickable { onBack() }.padding(vertical = 4.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(2.dp)) {
                Icon(Icons.AutoMirrored.Filled.KeyboardArrowLeft, null, tint = p.inkMuted, modifier = Modifier.size(16.dp))
                Text(tr("Overview"), color = p.inkMuted, style = MaterialTheme.typography.labelMedium)
            }
            Spacer(Modifier.weight(1f))
            Text(tr("{n} of {of}", "n" to (idx + 1), "of" to cards.size), color = p.inkFaint, style = MaterialTheme.typography.bodySmall)
            if (cards.size > 1) {
                IconButton(onClick = { step(-1) }, modifier = Modifier.size(28.dp)) {
                    Icon(Icons.AutoMirrored.Filled.KeyboardArrowLeft, tr("Previous card"), tint = p.inkMuted, modifier = Modifier.size(18.dp))
                }
                IconButton(onClick = { step(1) }, modifier = Modifier.size(28.dp)) {
                    Icon(Icons.AutoMirrored.Filled.KeyboardArrowRight, tr("Next card"), tint = p.inkMuted, modifier = Modifier.size(18.dp))
                }
            }
        }
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            Text(card.id, style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace), color = p.inkFaint)
            StackStateTag(card.state)
        }
        Markdown(card.question, card = true)
        stackCardText(card).takeIf { it.isNotBlank() }?.let { Markdown(it, muted = true, card = true) }
        card.media?.takeIf { it.isNotEmpty() }?.let { MediaList(it, card.captions) }
        card.links.orEmpty().forEach { l ->
            Text(l.label, color = p.ink, fontWeight = FontWeight.Medium, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.clickable { openUrl(l.url) }.padding(vertical = 2.dp))
        }
        QuestionThread(card.qa, null)
        card.items?.takeIf { it.isNotEmpty() }?.let { items ->
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                items.forEachIndexed { i, it ->
                    val leftOut = i in skipped
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        if (leftOut) Spacer(Modifier.size(IconSize.inline))
                        else Icon(Icons.Filled.Check, null, Modifier.size(IconSize.inline), tint = p.ink)
                        Text(
                            it.label,
                            color = if (leftOut) p.inkFaint else p.ink,
                            style = MaterialTheme.typography.bodyMedium,
                            textDecoration = if (leftOut) TextDecoration.LineThrough else TextDecoration.None,
                            modifier = if (it.url != null) Modifier.clickable { openUrl(it.url) } else Modifier,
                        )
                    }
                }
            }
        }
        if (card.options.isNotEmpty()) {
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                card.options.forEachIndexed { k, o ->
                    val picked = card.decision?.option == k
                    IconLabel(icon = {
                        if (picked) Icon(Icons.Filled.Check, tr("Selected"), Modifier.size(IconSize.inline), tint = p.ink)
                        else Spacer(Modifier.size(IconSize.inline))
                    }, style = MaterialTheme.typography.bodyMedium) {
                        Text(
                            o.label + (o.description?.takeIf { it.isNotBlank() }?.let { " · $it" } ?: ""),
                            color = if (picked) p.ink else p.inkFaint,
                            fontWeight = if (picked) FontWeight.SemiBold else FontWeight.Normal,
                            style = MaterialTheme.typography.bodyMedium,
                        )
                    }
                    QuestionThread(card.qa, k)
                }
            }
        }
        if (card.decision?.option == Stacks.SKIP || !card.decision?.note.isNullOrBlank() || !card.note.isNullOrBlank() || card.link != null) {
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                card.decision?.takeIf { it.option == Stacks.SKIP }?.let {
                    Text(tr("Your answer: {label}", "label" to it.label), color = p.ink, style = MaterialTheme.typography.bodyMedium)
                }
                card.decision?.note?.takeIf { it.isNotBlank() }?.let { Text(it, color = p.inkMuted, style = MaterialTheme.typography.bodySmall) }
                card.note?.takeIf { it.isNotBlank() }?.let { Text(it, color = p.inkMuted, style = MaterialTheme.typography.bodySmall) }
                card.link?.let { l ->
                    Text(l.label, color = p.ink, fontWeight = FontWeight.Medium, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.clickable { openUrl(l.url) })
                }
            }
        }
    }
}

/** The decision stack's icon on its fold row (FoldRow): a list. */
val STACK_ICON: androidx.compose.ui.graphics.vector.ImageVector get() = Icons.AutoMirrored.Filled.List

/** Where the stack stays in the chat once finished or closed: the one fold row of every card (FoldRow) with the counts
 *  on the right; a tap shows every card and lets the person inspect each card in full. */
@Composable
fun StackRow(e: ChatEvent, openUrl: (String) -> Unit = {}) {
    val p = LocalPalette.current
    var open by rememberSaveable(e.id) { mutableStateOf(false) }
    var selectedId by rememberSaveable(e.id) { mutableStateOf<String?>(null) }
    val cards = e.cards.orEmpty()
    val selected = selectedId?.let { id -> cards.firstOrNull { it.id == id } }
    val title = tr("Decisions") + " · " + e.title.orEmpty()
    val counts = Stacks.shownLine(cards) + (e.closed?.takeIf { it.isNotEmpty() }?.let { " · $it" } ?: "")
    if (!open) {
        FoldRow(STACK_ICON, title, counts, onOpen = { open = true })
        return
    }
    Column(Modifier.fillMaxWidth().background(p.surface, RoundedCornerShape(12.dp)).border(0.5.dp, p.line, RoundedCornerShape(12.dp)).padding(horizontal = 12.dp, vertical = 9.dp)) {
        Row(
            Modifier.fillMaxWidth().clickable {
                selectedId = null
                open = false
            },
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(title, fontWeight = FontWeight.SemiBold, color = p.ink, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
            Text(counts, style = MaterialTheme.typography.bodySmall, color = p.inkFaint, maxLines = 1)
            Icon(Icons.Filled.KeyboardArrowUp, null, tint = p.inkFaint, modifier = Modifier.size(18.dp))
        }
        if (selected != null) PastStackCard(cards, selected, openUrl, onBack = { selectedId = null }, onGo = { selectedId = it })
        else StackOverview(cards, onGo = { selectedId = it }, allowWithdrawn = true)
    }
}
