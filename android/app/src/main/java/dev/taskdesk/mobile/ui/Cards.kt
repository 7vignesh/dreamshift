package dev.taskdesk.mobile.ui

import androidx.compose.foundation.layout.Spacer
import androidx.compose.material.icons.automirrored.filled.ArrowForward
import androidx.compose.material.icons.filled.Check
import dev.taskdesk.mobile.tr
import androidx.compose.foundation.background
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.combinedClickable
import androidx.compose.ui.draw.clip
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.material.icons.filled.Notifications
import androidx.compose.material3.Button
import androidx.compose.material3.Checkbox
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import dev.taskdesk.mobile.RemindTimes
import androidx.compose.ui.unit.dp
import dev.taskdesk.mobile.Cards
import dev.taskdesk.mobile.api.canDismissOffer
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowLeft
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material3.RadioButton
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import dev.taskdesk.mobile.MultiAsk
import dev.taskdesk.mobile.CardParts
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.height
import androidx.compose.material.icons.filled.Lock
import androidx.compose.material.icons.filled.Person
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.runtime.DisposableEffect
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay
import dev.taskdesk.mobile.api.ChatEvent
import dev.taskdesk.mobile.Recorder
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.text.input.ImeAction

/** What the open card can do (Store's actions for the open task). */
class CardActions(
    val pick: (ChatEvent, List<Int>) -> Unit,
    /** "?" under an option or a next step: a question on it (null or empty text: the default "Explain …"); the answer
     *  shows inside the card (CardQA.kt). */
    val explain: (cardId: String, index: Int, text: String?) -> Unit,
    val remindOption: (ChatEvent, Int) -> Unit,
    val remindStep: (Int) -> Unit,
    val run: (ChatEvent, Int) -> Unit,
    val next: (ChatEvent, List<Int>) -> Unit,
    val todo: (Int, Boolean) -> Unit,
    val archive: () -> Unit,
    val openUrl: (String) -> Unit,
    /** The server browser's live view, on the card's sign-in page (null: what is open). */
    val openBrowser: (String?) -> Unit = {},
    /** The card's form sent, or a card with several questions (`more`): the text as one answer to the card (MultiAsk.text). */
    val answer: (ChatEvent, String) -> Unit = { _, _ -> },
    /** The decision stack (StackCards.kt): a pick (reconciles 200/409 server snapshots) and undo. */
    val stackPick: (stack: ChatEvent, card: dev.taskdesk.mobile.api.StackCard, option: Int, note: String?, skip: List<Int>, done: (dev.taskdesk.mobile.Stacks.PickOutcome) -> Unit) -> Unit = { _, _, _, _, _, _ -> },
    val stackUndo: (stack: ChatEvent, card: dev.taskdesk.mobile.api.StackCard, done: (String?, String?) -> Unit) -> Unit = { _, _, _ -> },
    /** A question on a stack card (`index` null: the whole card); `done` receives `(ok, error)`. */
    val stackAsk: (stack: ChatEvent, card: dev.taskdesk.mobile.api.StackCard, text: String, index: Int?, done: (Boolean, String?, Boolean) -> Unit) -> Unit = { _, _, _, _, _ -> },
    /** Flush queued picks inside the 5 s grace window immediately (`stack-flush`). */
    val stackFlush: (stack: ChatEvent, done: (Boolean, String?) -> Unit) -> Unit = { _, _ -> },
    /** Close a decision stack without deciding the rest (optimistic, rolls back on refusal). */
    val stackClose: (stack: ChatEvent) -> Unit = {},
    /** A card's tickbox (Report to Dreamshift on a blocked-site card): the person's tap. */
    val tick: (ChatEvent, Boolean) -> Unit = { _, _ -> },
    val openApproval: (ChatEvent) -> Unit = { card -> card.approval?.let { openUrl(it.url) } },
    /** The app's toast with an Undo action (a stack pick: "Decided D-3: Merge", like the web's toast). */
    val stackToast: (text: String, undo: () -> Unit) -> Unit = { _, _ -> },
    /** An option (or several) with the text that waited in the reply box for the card as its note (web onPick's note). */
    val pickNote: (ChatEvent, List<Int>, String) -> Unit = { card, indices, _ -> pick(card, indices) },
    /** Skip on a question card: the agent goes on without an answer; the reply box's text for the card goes along. */
    val skip: (ChatEvent, String) -> Unit = { _, _ -> },
    /** A form field's microphone: the recording as text (like the reply box's Text button), which goes into that field. */
    val dictate: (ByteArray, (String) -> Unit) -> Unit = { _, _ -> },
    /** Next steps of a done card started with the reply box's text as their note (web onNextMany's note). */
    val nextNote: (ChatEvent, List<Int>, String) -> Unit = { card, indices, _ -> next(card, indices) },
)

/** The open card folded to one line (Cards.cardFolded): the person sent something while it stays open, so their
 *  message and the agent's answer show right above it. The one fold row of every card (FoldRow): the card's icon and
 *  title, "Show card" on the right; a tap shows the whole card (iPhone FoldedCard, web FoldedOpenCard). */
@Composable
fun FoldedOpenCard(card: ChatEvent, onOpen: () -> Unit) {
    if (card.kind == "stack") {
        FoldRow(STACK_ICON, tr("Decisions") + " · " + Cards.noMarks(card.title.orEmpty()), tr("Show card"), onOpen, accent = true)
        return
    }
    val line = Cards.foldLine(card)
    FoldRow(foldIcon(line.icon), line.title.ifEmpty { if (card.kind == "done") tr("Done") else "" }, tr("Show card"), onOpen, ok = line.icon == "done", accent = true)
}

/** The raised card of the Mac app (Theme.swift raisedCard) with its head. */
@Composable
fun RaisedCard(title: String, strong: Boolean, modifier: Modifier = Modifier, icon: androidx.compose.ui.graphics.vector.ImageVector? = null, trailing: (@Composable () -> Unit)? = null, content: @Composable () -> Unit) {
    val p = LocalPalette.current
    Column(
        modifier.fillMaxWidth().background(p.surface, RoundedCornerShape(12.dp))
            .border(0.5.dp, p.line, RoundedCornerShape(12.dp)).padding(14.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            if (icon != null) Box(Modifier.size(22.dp).background(p.bubble, androidx.compose.foundation.shape.CircleShape), contentAlignment = Alignment.Center) {
                Icon(icon, null, tint = p.inkMuted, modifier = Modifier.size(IconSize.inline))
            }
            Text(title, modifier = if (trailing != null) Modifier.weight(1f) else Modifier, style = MaterialTheme.typography.labelLarge, fontWeight = FontWeight.SemiBold, color = if (strong) p.ink else p.inkMuted)
            trailing?.invoke()
        }
        content()
    }
}

/** The open question card, a "Dreamshift suggests" proposal or a suggested chat, in the one decision look
 *  (DecisionLook.kt, web Dock.tsx DockAsk / DockProposal / DockSplit). `link`: the chat's reply box, which "?" on an
 *  option and the foot point at this card; `runs`: the card's command runs (kind "command" with its askId), for their
 *  ✓/✗. */
@Composable
fun OpenAskCard(card: ChatEvent, a: CardActions, runSecret: ((Int) -> Unit)? = null, link: ComposerLink? = null, runs: List<ChatEvent> = emptyList()) {
    when {
        card.proposal?.splitText != null -> SplitCard(card, a)
        card.proposal != null -> ProposalCard(card, a)
        else -> AskCard(card, a, runSecret, link, runs)
    }
}

/** A site's host (and port) for a row's line under it, like the web's `new URL(url).host`. */
private fun hostOf(url: String): String = runCatching {
    val u = java.net.URI(url)
    u.host?.let { h -> if (u.port > 0) "$h:${u.port}" else h }
}.getOrNull() ?: url

/** The shown question (web DockAsk): an optional tag ("Approval", "Sign-in"), the question and its context, one list of
 *  rows (the card's commands, the passkey page, the server browser, the options; numbered 1–9 in that order for the
 *  keyboard), and the centred foot. Every text goes in the chat's reply box: "?" on an option and Question or
 *  instructions point it at this card (CardTarget); a pick or Skip takes the text waiting there along as its note. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun AskCard(card: ChatEvent, a: CardActions, runSecret: ((Int) -> Unit)?, link: ComposerLink?, runs: List<ChatEvent>) {
    val p = LocalPalette.current
    val clipboard = LocalClipboardManager.current
    val opts = card.options.orEmpty()
    val paged = MultiAsk.paged(card)
    val choices = opts.mapIndexedNotNull { i, o -> if (o.isRemind) null else i to o }
    val multi = !paged && card.multi == true && choices.size > 1
    var ticked by rememberSaveable(card.id) { mutableStateOf(listOf<Int>()) }
    val commands = card.commands.orEmpty()
    val approval = card.approval
    // The site's request ended (Approval.gone): its page has nothing to approve, so the row is off until a new request.
    var clock by remember(card.id) { mutableStateOf(System.currentTimeMillis()) }
    LaunchedEffect(card.id, approval?.expires) {
        while (approval?.expires != null && !approval.gone(clock.toDouble())) {
            delay(30_000)
            clock = System.currentTimeMillis()
        }
    }
    val gone = approval?.gone(clock.toDouble()) == true
    val cmds = commands.size + (if (approval != null) 1 else 0)
    val key = card.id + ":"
    val text = !paged && Cards.wantsText(card)
    val short = card.question.orEmpty().replace(Regex("\\s+"), " ").trim().take(48)
    val here = link?.target()?.card == key
    /** The text waiting in the reply box for this card: it goes along with a pick or Skip as the note. */
    fun takeNote(): String {
        val l = link ?: return ""
        if (l.target()?.card != key) return ""
        return l.takeDraft().also { l.clear(key) }
    }
    // The form (ask_user `fields`): its values live here, not in the form, so a pick sends them too (replyWithFields).
    // What was typed stays as a draft of this card on this device (Drafts.cardFields): leaving the task never loses it.
    val fields = card.fields.orEmpty()
    val labels = fields.map { it.label }
    val ctx = androidx.compose.ui.platform.LocalContext.current
    var values by rememberSaveable(card.id) {
        mutableStateOf(dev.taskdesk.mobile.Drafts.cardFields(ctx, card.id)?.takeIf { it.size == fields.size } ?: fields.map { it.value.orEmpty() })
    }
    LaunchedEffect(card.id, values) { if (fields.isNotEmpty()) dev.taskdesk.mobile.Drafts.setCardFields(ctx, card.id, values.takeIf { v -> v.any { it.isNotBlank() } }) }
    val hasOptions = choices.isNotEmpty()
    // The form field that takes the keyboard next (a field's Enter moves on); null: none asked.
    var focusField by remember(card.id) { mutableStateOf<Int?>(null) }
    fun withFields(reply: String) = CardParts.replyWithFields(labels, values, reply)
    /** Sends the form: one "label: value" line per field. A value still in the reply box for the field it points at goes
     *  along (never the message that was there before the form, ComposerLink.fieldText). */
    fun sendForm(given: List<String> = values) {
        val typed = link?.takeFieldDraft(key)
        val all = if (typed == null) given else given.mapIndexed { k, x -> if (k == typed.first) typed.second else x }
        if (typed != null) values = all
        if (all.none { it.isNotBlank() }) return
        link?.clear(key)
        a.answer(card, CardParts.fieldsReply(labels, all))
    }
    /** Points the reply box at field `i` ("Field 2 of 2 · Code"): its text becomes that field's value and the box moves
     *  on to the next empty field (else the next one); after the last one a card without options sends the form.
     *  `focus`: a tap on the row, which also puts the field's value into the box to edit. */
    fun point(i: Int, focus: Boolean) {
        val l = link ?: return
        val t = CardTarget(tr("Field {n} of {of} · {label}", "n" to i + 1, "of" to fields.size, "label" to fields[i].label), key, field = i) { text, done ->
            val all = values.mapIndexed { k, x -> if (k == i) text else x }
            values = all
            val next = all.indices.firstOrNull { it > i && all[it].isBlank() }
            when {
                next != null -> point(next, true)
                i + 1 < fields.size -> point(i + 1, true)
                !hasOptions -> sendForm(all)
            }
            done(true)
        }
        l.pointField(t, focus)
        if (focus && !l.holdsMessage()) l.putDraft(values.getOrElse(i) { "" })
    }
    // The reply box points at the first empty field once the card is there, without taking the focus.
    LaunchedEffect(card.id, link != null) {
        if (fields.isEmpty() || link == null) return@LaunchedEffect
        val first = values.indexOfFirst { it.isBlank() }
        point(if (first >= 0) first else 0, false)
        // The first empty field takes the keyboard when the card comes in, but never while the person writes in the reply box.
        if (link.typing()) return@LaunchedEffect
        focusField = if (first >= 0) first else 0
    }
    /** An option's (or Skip's) reply goes out: while the reply box writes a form field, its text is that field's value
     *  (not a note) and the values go in front of the reply; else the box's text for this card is the note. */
    fun out(reply: String, plain: (note: String) -> Unit) {
        val l = link
        val t = l?.target()
        if (l != null && t != null && t.card == key && t.field != null) {
            // The person's own message that waited in the box before the form came in stays there.
            val typed = l.takeFieldDraft(key)
            l.clear(key)
            val all = values.mapIndexed { k, x -> if (k == typed?.first) typed.second else x }
            values = all
            a.answer(card, CardParts.replyWithFields(labels, all, reply))
            return
        }
        val note = takeNote()
        if (values.any { it.isNotBlank() }) a.answer(card, withFields(reply) + (if (note.isNotEmpty()) "\n\n$note" else ""))
        else plain(note)
    }
    fun send(indices: List<Int>) = out(Cards.combine(indices.map { opts[it].replyText })) { note -> a.pickNote(card, indices, note) }
    // "?" on an option: the reply box asks about it; the agent answers inside the card, nothing is picked.
    fun askOn(i: Int, n: Int, label: String) {
        val l = link ?: return a.explain(card.id, i, null)
        l.set(CardTarget(tr("Question on option {n} · {label}", "n" to n, "label" to label), key) { t, done -> a.explain(card.id, i, t); done(true) })
    }
    // Question or instructions: the reply box writes to this card (its text answers the card).
    val instructions: (() -> Unit)? = link?.let { l ->
        {
            val label = if (text) tr("Your answer · {q}", "q" to short) else tr("Question or instructions · {card}", "card" to short)
            l.set(CardTarget(label, key) { t, done -> a.answer(card, withFields(t)); done(true) })
        }
    }
    // Skip: the agent goes on without an answer (the text in the reply box goes along). A next-step offer
    // (card.canDismissOffer) has no Skip: its second option, Not now, is that.
    val offer = card.offer == true || card.canDismissOffer
    val skip: (() -> Unit)? = if (paged || offer) null else ({ out(Cards.SKIPPED) { note -> a.skip(card, note) } })
    DisposableEffect(card.id) { onDispose { link?.clear(key) } }
    DecisionCard {
        when {
            approval != null -> CardTag(tr("Approval"), Icons.Filled.Lock, TagTone.lock)
            card.browser != null -> CardTag(tr("Sign-in"), Glyphs.Globe, TagTone.lock)
        }
        if (!paged) Markdown(card.question.orEmpty(), card = true)
        card.context?.takeIf { it.isNotBlank() }?.let { Markdown(it, muted = true, card = true) }
        if (fields.isNotEmpty()) {
            val t = link?.target()
            CardForm(
                fields, values, at = if (t?.card == key) t.field else null, hasOptions = hasOptions,
                onRow = { point(it, false) }, onSend = { sendForm() },
                onValue = { i, text -> values = values.mapIndexed { k, x -> if (k == i) text else x } },
                onEnter = { i ->
                    val next = values.indices.firstOrNull { it > i && values[it].isBlank() } ?: (if (i + 1 < fields.size) i + 1 else null)
                    when {
                        next != null -> focusField = next
                        !hasOptions -> sendForm()
                    }
                },
                dictate = a.dictate,
                focus = focusField, onFocused = { focusField = null }, autoFocus = link?.typing?.invoke() != true,
                cardId = card.id,
            )
        }
        val rows = commands.isNotEmpty() || approval != null || card.browser != null || (!paged && choices.isNotEmpty())
        if (rows) DecisionRows {
            var n = 0
            commands.forEachIndexed { ci, c ->
                if (n++ > 0) RowLine()
                val run = runs.lastOrNull { it.index == ci }
                if (c.where == "mac") MacCommandRow(c) { a.run(card, ci) }
                else CommandRow(c, run, first = ci == 0 && run == null, canRun = c.secret != true || runSecret != null, onCopy = { clipboard.setText(AnnotatedString(c.command)) }) {
                    if (c.secret == true) runSecret?.invoke(ci) else a.run(card, ci)
                }
            }
            approval?.let { ap ->
                if (n++ > 0) RowLine()
                val now = clock
                val at = { ms: Double -> RemindTimes.text(ms.toLong(), now) }
                val hint = if (gone) {
                    val t = ap.expires ?: ap.expired ?: 0.0
                    if (RemindTimes.isToday(t.toLong(), now)) tr("The request on {host} expired at {time}. Pick New request below for a fresh one.", "host" to hostOf(ap.url), "time" to at(t))
                    else tr("The request on {host} expired ({when}). Pick New request below for a fresh one.", "host" to hostOf(ap.url), "when" to at(t))
                } else {
                    val until = ap.expires?.let { e -> " · " + if (RemindTimes.isToday(e.toLong(), now)) tr("valid until {time}", "time" to at(e)) else tr("valid until {when}", "when" to at(e)) }.orEmpty()
                    hostOf(ap.url) + until + " · " + (if (ap.check != null) tr("this card closes by itself once you approved") else tr("tap Approved below when you are done"))
                }
                val first = !gone
                DecisionRow(first = first, enabled = !gone, onClickLabel = tr("Open the approval page"), onClick = { a.openApproval(card) }) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        Icon(Icons.Filled.Lock, null, Modifier.size(12.dp), tint = rowInk(first)) // design-lint: allow the 12 dp icon inside a row label, as the web
                        Text(tr("Approve with passkey") + (ap.label?.takeIf { it.isNotBlank() }?.let { " · $it" } ?: ""), fontWeight = FontWeight.Medium, color = rowInk(first).let { if (gone) it.copy(alpha = 0.5f) else it })
                    }
                    Text(hint, style = MaterialTheme.typography.bodySmall, color = if (gone) p.warn else rowInk(first, faint = true))
                }
            }
            card.browser?.let { u ->
                if (n++ > 0) RowLine()
                DecisionRow(first = cmds == 0, onClick = { a.openBrowser(u) }) { RowText(tr("Open the server browser"), hostOf(u), first = cmds == 0) }
            }
            if (!paged) choices.forEachIndexed { k, (i, o) ->
                if (n++ > 0) RowLine()
                val on = i in ticked
                val first = k == 0 && cmds == 0 && card.browser == null
                val (label, rec) = recommended(o.label)
                fun toggle() { ticked = if (on) ticked - i else (ticked + i).sorted() }
                DecisionRow(
                    first = first,
                    picked = on,
                    onClick = { if (multi) toggle() else send(listOf(i)) },
                    leading = if (multi) ({
                        Checkbox(
                            checked = on,
                            onCheckedChange = { toggle() },
                            colors = if (first) androidx.compose.material3.CheckboxDefaults.colors(checkedColor = p.onInk, uncheckedColor = p.onInk.copy(alpha = 0.72f), checkmarkColor = p.ink) else androidx.compose.material3.CheckboxDefaults.colors(),
                        )
                    }) else null,
                    trailing = {
                        IconButton(onClick = { askOn(i, cmds + k + 1, o.label) }) {
                            Icon(Glyphs.Help, tr("Ask about this option"), tint = if (first) p.onInk.copy(alpha = 0.75f) else p.inkFaint.copy(alpha = 0.7f), modifier = Modifier.size(IconSize.row))
                        }
                    },
                ) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text(label, fontWeight = FontWeight.Medium, color = rowInk(first), modifier = Modifier.weight(1f, fill = false))
                        if (rec) RecommendedTag(onDark = first)
                    }
                    o.description?.takeIf { it.isNotBlank() }?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = rowInk(first, faint = true)) }
                }
                QuestionThread(card.qa, i)
            }
        }
        // A multi card's Send is there from the start (greyed out until a tick): the first tick never adds a row and moves
        // the options, so a quick second tap lands on the option it was meant for, not on Send.
        if (multi) CardFootRow {
            CardButton(if (ticked.size <= 1) tr("Send") else tr("Send {n}", "n" to ticked.size), { send(ticked); ticked = emptyList() }, primary = true, icon = Icons.AutoMirrored.Filled.Send, enabled = ticked.isNotEmpty())
        }
        if (paged) PagedQuestions(card, link) { a.answer(card, it) }
        val reminds = opts.indices.filter { opts[it].isRemind }
        if (reminds.isNotEmpty()) FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            reminds.forEach { i ->
                val o = opts[i]
                val tag = RemindTimes.preview(o.at, o.atMs) ?: o.label
                CardRemindChip(tag, onClick = { a.remindOption(card, i) })
            }
        }
        Links(card, a)
        if (!paged) CardFoot(instructions, skip, answer = text && card.fields.isNullOrEmpty(), here = here)
    }
}

/** A card's command as a row (web Dock.tsx): its label (+ "secret", + ✓/✗ with the exit code after a run), the command
 *  small in monospace under it, a play icon; a tap runs it. The copy button sits beside the row. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun CommandRow(c: dev.taskdesk.mobile.api.Command, run: ChatEvent?, first: Boolean, canRun: Boolean, onCopy: () -> Unit, onRun: () -> Unit) {
    val p = LocalPalette.current
    var copied by remember(c.command) { mutableStateOf(false) }
    val ok = run?.exitCode == 0
    DecisionRow(
        first = first,
        enabled = canRun,
        onClick = onRun,
        onClickLabel = if (run != null) tr("Runs it again in the terminal") else tr("Runs in the terminal; the agent gets the result"),
        end = { Icon(if (run != null) Glyphs.Repeat else Icons.Filled.PlayArrow, null, tint = rowInk(first, faint = true), modifier = Modifier.padding(start = 6.dp).size(IconSize.inline)) },
        trailing = {
            IconButton(onClick = { onCopy(); copied = true }) {
                Icon(if (copied) Icons.Filled.Check else Glyphs.Copy, tr("Copy the command"), tint = rowInk(first, faint = true), modifier = Modifier.size(IconSize.inline))
            }
        },
    ) {
        FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.Center) {
            Text(c.label, fontWeight = FontWeight.Medium, color = rowInk(first), modifier = Modifier.align(Alignment.CenterVertically))
            if (c.secret == true) Badge(tr("secret"), size = BadgeSize.sm, modifier = Modifier.align(Alignment.CenterVertically))
            if (run != null) Row(Modifier.align(Alignment.CenterVertically), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(2.dp)) {
                val tone = if (ok) p.live else p.danger
                Icon(if (ok) Icons.Filled.Check else Icons.Filled.Close, null, Modifier.size(12.dp), tint = tone) // design-lint: allow the 12 dp exit mark beside the label, as the web
                Text(tr("exit {code}", "code" to (run.exitCode?.toString() ?: "")), style = MaterialTheme.typography.labelSmall, color = tone)
            }
        }
        Text(c.command, fontFamily = GeistMono, style = MaterialTheme.typography.bodySmall, color = rowInk(first, faint = true), maxLines = 2, overflow = TextOverflow.Ellipsis)
        if (!canRun) Text(tr("Asks for a secret: run it from the web."), style = MaterialTheme.typography.bodySmall, color = rowInk(first, faint = true))
    }
}

/** A command for the person's computer (`where: mac`) keeps its own view inside the list: label, command, Copy and
 *  Run on computer. */
@Composable
private fun MacCommandRow(c: dev.taskdesk.mobile.api.Command, onRun: () -> Unit) {
    val p = LocalPalette.current
    val clipboard = LocalClipboardManager.current
    var copied by remember(c.command) { mutableStateOf(false) }
    Row(Modifier.fillMaxWidth().background(p.surface).padding(start = 12.dp, top = 8.dp, bottom = 8.dp, end = 6.dp), verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Text(c.label, fontWeight = FontWeight.Medium, color = p.ink, style = MaterialTheme.typography.bodyMedium)
            Text(c.command, fontFamily = GeistMono, style = MaterialTheme.typography.bodySmall, color = p.inkMuted, maxLines = 4, overflow = TextOverflow.Ellipsis)
            if (c.secret == true) Text(tr("Asks for a secret: run it from the web."), style = MaterialTheme.typography.bodySmall, color = p.inkFaint)
        }
        TextButton(
            onClick = { clipboard.setText(AnnotatedString(c.command)); copied = true },
            modifier = Modifier.semantics { contentDescription = tr("Copy the command") },
        ) {
            Text(if (copied) tr("Copied") else tr("Copy"))
        }
        if (c.secret != true) CardButton(tr("Run on computer"), onRun)
    }
}

/** The pages of a several-questions card (ask_user `more`, web Dock.tsx DockPages): one question at a time with radio
 *  buttons or tick boxes and Other, then the decision stack's foot: Skip and Next / Submit, ← a tile per question →, and
 *  "Question n of m". Other's text is typed in the chat's reply box (CardTarget "Your answer · …"); sending it writes it
 *  as the page's answer and moves on (or submits on the last page). Submit sends once. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun PagedQuestions(card: ChatEvent, link: ComposerLink?, send: (String) -> Unit) {
    val p = LocalPalette.current
    val pages = remember(card.id) { MultiAsk.pages(card) }
    // Goes on where it was: the picks, Other texts and the page stay as a draft of this card (Drafts.cardPages).
    val ctx = androidx.compose.ui.platform.LocalContext.current
    val kept = remember(card.id) { dev.taskdesk.mobile.Drafts.cardPages(ctx, card.id)?.takeIf { it.states.size == pages.size } }
    var at by rememberSaveable(card.id) { mutableStateOf((kept?.at ?: 0).coerceIn(0, pages.size - 1)) }
    var states by remember(card.id) { mutableStateOf(kept?.states ?: List(pages.size) { MultiAsk.PageState() }) }
    LaunchedEffect(card.id, at, states) {
        val touched = at > 0 || states.any { it.skipped || it.picked.isNotEmpty() || it.other != null }
        dev.taskdesk.mobile.Drafts.setCardPages(ctx, card.id, if (touched) dev.taskdesk.mobile.Drafts.PagesDraft(at, states) else null)
    }
    var sent by rememberSaveable(card.id) { mutableStateOf(false) }
    val key = card.id + ":"
    val page = pages[at.coerceIn(0, pages.size - 1)]
    val st = states.getOrNull(at) ?: MultiAsk.PageState()
    val last = at == pages.size - 1
    fun go(to: Int) { at = to.coerceIn(0, pages.size - 1) }
    /** Moves on from page `from` with its state `s`; on the last page the answers go out together. */
    fun finish(from: Int, s: MultiAsk.PageState) {
        if (sent) return
        val all = states.mapIndexed { i, x -> if (i == from) s else x }
        states = all
        if (from < pages.size - 1) return go(from + 1)
        sent = true
        link?.clear(key)
        send(MultiAsk.text(pages, all))
    }
    fun next(skip: Boolean) = finish(at, if (skip) MultiAsk.PageState(skipped = true) else st)
    // Other: the own answer is typed in the chat's reply box; Send there writes it here and moves on.
    fun writeOther(n: Int) {
        val l = link ?: return
        val q = pages[n].question.replace(Regex("\\s+"), " ").trim().take(48)
        l.set(CardTarget(tr("Your answer · {q}", "q" to q), key) { text, done ->
            finish(n, MultiAsk.PageState(picked = if (pages[n].multi == true) states.getOrNull(n)?.picked.orEmpty() else emptyList(), other = text))
            done(true)
        })
    }
    fun choose(k: Int) {
        val s = MultiAsk.pick(page, st, k)
        states = states.mapIndexed { i, x -> if (i == at) s else x }
        if (k < 0 && s.other != null) writeOther(at) else if (k < 0) link?.clear(key)
    }
    DisposableEffect(card.id) { onDispose { link?.clear(key) } }
    val multi = page.multi == true
    // The question with where the person is in the corner ("2 / 3"), like the decision stack's head.
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.Top, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Box(Modifier.weight(1f)) { Markdown(page.question, card = true) }
        Text(
            "${at + 1} / ${pages.size}", style = MaterialTheme.typography.bodySmall, color = p.inkFaint,
            modifier = Modifier.padding(top = 2.dp).semantics { contentDescription = tr("Question {n} of {of}", "n" to at + 1, "of" to pages.size) },
        )
    }
    val otherDesc = st.other?.trim()?.takeIf { it.isNotEmpty() } ?: if (st.other != null) tr("Type it in the reply box below") else null
    DecisionRows {
        @Composable
        fun row(k: Int, label: String, description: String?) {
            val on = if (k < 0) st.other != null else k in st.picked
            if (k != 0) RowLine()
            DecisionRow(
                first = false,
                picked = on,
                enabled = !sent,
                onClick = { if (k < 0 && on && !multi) writeOther(at) else choose(k) },
                leading = {
                    if (multi) Checkbox(checked = on, enabled = !sent, onCheckedChange = { choose(k) })
                    else RadioButton(selected = on, enabled = !sent, onClick = { if (k < 0 && on) writeOther(at) else choose(k) })
                },
            ) { RowText(label, description) }
        }
        page.options.forEachIndexed { k, o -> row(k, o.label, o.description) }
        row(-1, tr("Other"), otherDesc)
    }
    Column(Modifier.fillMaxWidth().padding(top = 2.dp), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(8.dp)) {
        RowLine()
        CardFootRow {
            CardButton(if (sent) tr("Sent") else if (last) tr("Submit") else tr("Next##step"), { next(skip = false) }, primary = true, enabled = MultiAsk.answered(st) && !sent)
            CardButton(tr("Skip"), { next(skip = true) }, enabled = !sent)
        }
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.Center) {
            IconButton(onClick = { go(at - 1) }, enabled = at > 0, modifier = Modifier.size(36.dp)) { // design-lint: allow 36 dp arrows beside the tiles, the same size on every app
                Icon(Icons.AutoMirrored.Filled.KeyboardArrowLeft, tr("Previous question"), tint = if (at > 0) p.inkMuted else p.inkFaint, modifier = Modifier.size(IconSize.row))
            }
            Row(Modifier.weight(1f, fill = false).semantics { contentDescription = tr("Questions") }, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                pages.forEachIndexed { i, _ ->
                    val s = states.getOrNull(i) ?: MultiAsk.PageState()
                    val done = MultiAsk.answered(s)
                    val cur = i == at
                    val (fill, ink) = when {
                        done && s.skipped -> p.bubble to p.inkFaint
                        done -> p.surfaceStrong to p.inkMuted
                        else -> p.surface to p.inkMuted
                    }
                    val shape = RoundedCornerShape(6.dp)
                    Box(
                        Modifier.size(28.dp).clip(shape).background(fill, shape)
                            .border(if (cur) 2.dp else 1.dp, if (cur) p.ink else if (done) androidx.compose.ui.graphics.Color.Transparent else p.line, shape)
                            .clickable(onClickLabel = tr("Question {n}", "n" to i + 1)) { go(i) },
                        contentAlignment = Alignment.Center,
                    ) {
                        Text((i + 1).toString(), fontFamily = GeistMono, fontSize = 11.sp, fontWeight = FontWeight.Medium, color = if (cur) p.ink else ink, maxLines = 1)
                    }
                }
            }
            IconButton(onClick = { go(at + 1) }, enabled = !last, modifier = Modifier.size(36.dp)) { // design-lint: allow 36 dp arrows beside the tiles, the same size on every app
                Icon(Icons.AutoMirrored.Filled.KeyboardArrowRight, tr("Next question"), tint = if (!last) p.inkMuted else p.inkFaint, modifier = Modifier.size(IconSize.row))
            }
        }
    }
}

/** The icon of a proposal's tag (web PROPOSAL_ICON): a Bot takeover shows the Bot. */
private fun proposalIcon(kind: String?): androidx.compose.ui.graphics.vector.ImageVector = when (kind) {
    "takeover" -> Glyphs.SmartToy
    "teammate" -> Icons.Filled.Person
    "risky-login", "hard-site", "site-blocked" -> Glyphs.ErrorCircle
    "security-mode" -> Glyphs.Shield
    "merge" -> Glyphs.Merge
    "move", "mac" -> Glyphs.Server
    "bug" -> Glyphs.Bug
    else -> Glyphs.Split
}

/** "Dreamshift suggests", in the decision look (web DockProposal): the tag (suggests, warns, a handover), the question
 *  and the first paragraph of its context (Server Security's choices: the whole context), then every choice as a row in
 *  their order, the first one primary. The tickbox (Report to Dreamshift) and its hint stay below. */
@Composable
private fun ProposalCard(card: ChatEvent, a: CardActions) {
    val p = LocalPalette.current
    val kind = card.proposal?.kind
    val warns = kind == "risky-login" || kind == "hard-site" || kind == "site-blocked"
    val tag = when {
        kind == "takeover" -> tr("Handover from {name}", "name" to (card.proposal?.fromPerson?.takeIf { it.isNotEmpty() }?.let { dev.taskdesk.mobile.PeopleRules.name(it, emptyMap()) } ?: tr("Owner")))
        kind == "teammate" -> tr("Message from {name}", "name" to (card.proposal?.fromPerson?.takeIf { it.isNotEmpty() }?.let { dev.taskdesk.mobile.PeopleRules.name(it, emptyMap()) } ?: ""))
        warns -> tr("Dreamshift warns")
        else -> tr("Dreamshift suggests")
    }
    val opts = card.options.orEmpty().mapIndexedNotNull { i, o -> if (o.isRemind) null else i to o }
    DecisionCard {
        CardTag(tag, proposalIcon(kind), if (warns) TagTone.warn else TagTone.info)
        Markdown(card.question.orEmpty(), card = true)
        // A bug offer, a handover and a warning say what it means in their first paragraph; Server Security's three
        // choices say what each one does, in full.
        // A teammate's held message: all of what they sent.
        if (kind == "security-mode" || kind == "teammate") card.context?.takeIf { it.isNotBlank() }?.let { Markdown(it, muted = true, card = true) }
        else if (kind == "bug" || kind == "takeover" || warns) card.context?.substringBefore("\n\n")?.trim()?.takeIf { it.isNotEmpty() }?.let {
            Text(it, style = MaterialTheme.typography.bodyMedium, color = p.inkMuted)
        }
        card.commands.orEmpty().forEach { c ->
            Text(c.command, fontFamily = GeistMono, style = MaterialTheme.typography.bodySmall, color = p.inkMuted, maxLines = 4, overflow = TextOverflow.Ellipsis)
        }
        if (opts.isNotEmpty()) DecisionRows {
            opts.forEachIndexed { k, (i, o) ->
                if (k > 0) RowLine()
                DecisionRow(first = k == 0, onClick = { a.pick(card, listOf(i)) }) { RowText(o.label, o.description, first = k == 0) }
            }
        }
        card.tick?.let { t ->
            var on by rememberSaveable(card.id + ":tick") { mutableStateOf(t.on) }
            Row(Modifier.fillMaxWidth().clickable { on = !on; a.tick(card, on) }, verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                Checkbox(checked = on, onCheckedChange = { on = it; a.tick(card, it) })
                Text(if (t.label == "Report to Dreamshift") tr("Report to Dreamshift") else t.label, style = MaterialTheme.typography.bodySmall, color = p.inkMuted)
            }
            t.hint?.let { Text(tr(it), style = MaterialTheme.typography.labelSmall, color = p.inkFaint) }
        }
        Links(card, a)
    }
}

/** A suggested chat (propose_split, web DockSplit): the tag "Suggested chat", the new chat's title as the question, the
 *  brief clamped to three lines (Show the whole brief and why; Copy the brief), then Start chat and Do it here. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun SplitCard(card: ChatEvent, a: CardActions) {
    val p = LocalPalette.current
    val clipboard = LocalClipboardManager.current
    var whole by rememberSaveable(card.id) { mutableStateOf(false) }
    val title = card.proposal?.title.orEmpty()
    val brief = card.proposal?.brief.orEmpty()
    val why = card.context.orEmpty().split(Regex("\n\nThe new (?:chat|task)'s brief:")).first().trim()
    val opts = card.options.orEmpty()
    val start = opts.indexOfFirst { it.replyText == "split" }.takeIf { it >= 0 } ?: 0
    val here = opts.indexOfFirst { it.replyText == "together" }.takeIf { it >= 0 } ?: 1
    DecisionCard {
        CardTag(tr("Suggested chat"), Glyphs.Split, TagTone.info)
        Markdown(title, card = true)
        if (whole) Markdown(brief, card = true)
        else Text(Cards.noMarks(brief), style = MaterialTheme.typography.bodyMedium, color = p.ink, maxLines = 3, overflow = TextOverflow.Ellipsis)
        if (whole && why.isNotEmpty()) Markdown(why, muted = true, card = true)
        FlowRow(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
            TextButton(onClick = { whole = !whole }) { Text(if (whole) tr("Show less") else tr("Show the whole brief and why"), color = p.inkMuted) }
            TextButton(onClick = { clipboard.setText(AnnotatedString(card.proposal?.splitText ?: brief)) }) {
                Icon(Glyphs.Copy, null, Modifier.size(IconSize.inline), tint = p.inkMuted)
                Text(" " + tr("Copy the brief"), color = p.inkMuted)
            }
        }
        val rows = listOf(
            Triple(start, tr("Start chat"), tr("Start it as a chat of its own, in the same folder")),
            Triple(here, tr("Do it here"), tr("Keep it in this chat: the agent does it here")),
        ).filter { it.first in opts.indices }
        if (rows.isNotEmpty()) DecisionRows {
            rows.forEachIndexed { k, (i, label, desc) ->
                if (k > 0) RowLine()
                DecisionRow(first = k == 0, onClick = { a.pick(card, listOf(i)) }) { RowText(label, desc, first = k == 0) }
            }
        }
    }
}

/** A card's link chips: a tap opens the link the set way (Settings › App › Links › Open links in), holding it the other way once. */
@OptIn(ExperimentalLayoutApi::class, androidx.compose.foundation.ExperimentalFoundationApi::class)
@Composable
private fun Links(card: ChatEvent, a: CardActions) {
    val links = dev.taskdesk.mobile.CardParts.extraLinks(card.links.orEmpty(), { it.url }, card.question, card.context, card.summary)
    if (links.isEmpty()) return
    val ctx = androidx.compose.ui.platform.LocalContext.current
    FlowRow(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
        links.forEach { l ->
            Text(
                l.label.ifBlank { l.url }, maxLines = 1, color = MaterialTheme.colorScheme.primary, style = MaterialTheme.typography.labelLarge,
                modifier = Modifier.clip(androidx.compose.foundation.shape.RoundedCornerShape(20.dp))
                    .combinedClickable(
                        onClick = { a.openUrl(l.url) },
                        onLongClick = { dev.taskdesk.mobile.LinkOpening.open(ctx, l.url, inApp = !dev.taskdesk.mobile.LinkOpening.inApp.value) },
                        onLongClickLabel = tr("Open it the other way"),
                    )
                    .padding(horizontal = 12.dp, vertical = 10.dp),
            )
        }
    }
}

/** The open done card in the decision look (web Dock.tsx DockDone): the tag "Done", the summary, the to-dos, the next
 *  steps as one list of option rows (a tap starts that step at once, the box on the right ticks it, "?" points the
 *  reply box at it), reminders as bell chips, then the centred foot: Start the ticked steps (else the first), the
 *  first reminder when there are only reminders, Archive, and Question or instructions (with ticked steps the reply
 *  box's text starts them as their note; else it goes out as a plain message). */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun OpenDoneCard(card: ChatEvent, a: CardActions, link: ComposerLink? = null) {
    val p = LocalPalette.current
    val steps = card.nextSteps.orEmpty()
    val s = Cards.doneSteps(steps)
    val keys = listOfNotNull(s.primary).plus(s.more)
    var ticked by rememberSaveable(card.id) { mutableStateOf(listOf<Int>()) }
    val key = card.id + ":"
    val here = link?.target()?.card == key
    val keyboard = dev.taskdesk.mobile.PhoneKeys.connected(androidx.compose.ui.platform.LocalContext.current)
    // "?" on a step: the reply box asks about it; the agent answers inside the card, nothing starts.
    fun askOn(i: Int, n: Int, label: String) {
        val l = link ?: return a.explain(card.id, i, null)
        l.set(CardTarget(tr("Question on next step {n} · {label}", "n" to n, "label" to label), key) { t, done -> a.explain(card.id, i, t); done(true) })
    }
    fun start() { if (ticked.isNotEmpty()) { a.next(card, ticked); ticked = emptyList() } else keys.firstOrNull()?.let { a.next(card, listOf(it)) } }
    // Question or instructions: with ticked steps the text starts them as their note; else it goes out as a message.
    val instructions: (() -> Unit)? = link?.let { l ->
        {
            l.set(CardTarget(tr("Question or instructions · {card}", "card" to tr("Done")), key, asMessage = { ticked.isEmpty() }) { t, done ->
                a.nextNote(card, ticked, t)
                ticked = emptyList()
                done(true)
            })
        }
    }
    DisposableEffect(card.id) { onDispose { link?.clear(key) } }
    // With only reminders the first one is the main button, before Archive (an archived task gets no reminder;
    // web/dock.ts doneSteps `main`).
    val remindMain = s.primary == null && s.remind.isNotEmpty()
    DecisionCard {
        CardTag(tr("Done"), Icons.Filled.Check, TagTone.info)
        Markdown(card.summary.orEmpty(), card = true)
        if (!card.todos.isNullOrEmpty()) Section(tr("Your to-dos"))
        card.todos.orEmpty().forEachIndexed { i, t ->
            Row(verticalAlignment = Alignment.CenterVertically) {
                Checkbox(checked = t.done == true, onCheckedChange = { a.todo(i, it) })
                Text(t.text, color = if (t.done == true) p.inkFaint else p.ink, style = MaterialTheme.typography.bodyMedium)
            }
        }
        if (keys.isNotEmpty()) DecisionRows {
            keys.forEachIndexed { k, i ->
                if (k > 0) RowLine()
                val st = steps[i]
                val on = i in ticked
                fun toggle() { ticked = if (on) ticked - i else (ticked + i).sorted() }
                DecisionRow(
                    first = false,
                    picked = on,
                    onClick = { a.next(card, listOf(i)) },
                    leading = if (keyboard && k < 9) ({
                        Text(
                            "${k + 1}", style = MaterialTheme.typography.labelSmall, color = p.inkFaint,
                            modifier = Modifier.padding(start = 8.dp, end = 8.dp).border(0.5.dp, p.line, RoundedCornerShape(4.dp)).padding(horizontal = 5.dp, vertical = 1.dp),
                        )
                    }) else null,
                    // The first of two or more steps is the recommended one (the foot's Start; the web's dock-rec tag).
                    end = if ((k == 0 && keys.size > 1 && !RECOMMEND.containsMatchIn(st.label)) || st.kind == "new") ({
                        Row(horizontalArrangement = Arrangement.spacedBy(6.dp), modifier = Modifier.padding(start = 6.dp)) {
                            if (k == 0 && keys.size > 1 && !RECOMMEND.containsMatchIn(st.label)) RecommendedTag()
                            if (st.kind == "new") Text(tr("New chat"), style = MaterialTheme.typography.labelSmall, color = p.inkFaint)
                        }
                    }) else null,
                    trailing = {
                        // Alternatives (report_done `one_of`): no tick box, a tap starts exactly one (web Dock.tsx DockDone).
                        if (card.oneOf != true) Checkbox(checked = on, onCheckedChange = { toggle() })
                        IconButton(onClick = { askOn(i, k + 1, st.label) }) {
                            Icon(Glyphs.Help, tr("Ask about this next step"), tint = p.inkFaint.copy(alpha = 0.7f), modifier = Modifier.size(IconSize.row))
                        }
                    },
                ) { RowText(recommended(st.label).first, st.description) }
                QuestionThread(card.qa, i)
            }
        }
        val chips = if (remindMain) s.remind.drop(1) else s.remind
        if (chips.isNotEmpty()) FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            chips.forEach { i ->
                val st = steps[i]
                CardRemindChip(RemindTimes.preview(st.at, st.atMs) ?: st.label, onClick = { a.remindStep(i) })
            }
        }
        Links(card, a)
        CardFoot(instructions, null, here = here) {
            if (keys.isNotEmpty()) {
                val n = ticked.size
                // Nothing ticked: the button names the step it starts (web Dock.tsx DockDone), not "step 1".
                CardButton(if (n > 1) tr("Start {n} steps", "n" to n) else if (n == 1) tr("Start 1 step") else tr("Start: {step}", "step" to recommended(steps[keys[0]].label).first), { start() }, primary = true, icon = Icons.Filled.PlayArrow)
            }
            if (remindMain) {
                // The time the server read when the card went up ("Remind me tomorrow 9:00"), else the agent's label.
                val first = steps[s.remind[0]]
                CardButton(RemindTimes.preview(first.at, first.atMs)?.let { tr("Remind me {when}", "when" to it) } ?: first.label, { a.remindStep(s.remind[0]) }, primary = true, icon = Icons.Filled.Notifications)
            }
            CardButton(tr("Archive##verb"), a.archive, primary = keys.isEmpty() && !remindMain, icon = Glyphs.Archive)
        }
    }
}

/** A past question card, folded to its one line (FoldRow: the question and how it was answered); a tap shows it whole
 *  with the pick ticked. */
@Composable
fun PastAskCard(e: ChatEvent, answer: Cards.Answer?, openUrl: (String) -> Unit = {}) {
    val p = LocalPalette.current
    var open by rememberSaveable(e.id) { mutableStateOf(false) }
    val opts = e.options.orEmpty()
    if (!open) {
        val line = Cards.foldLine(e, answer?.let { Cards.FoldAnswer(it.picked, it.note) })
        FoldRow(foldIcon(line.icon), line.title, foldAnswerText(line), onOpen = { open = true })
        return
    }
    val how = when {
        e.closed != null -> tr("Closed: {reason}", "reason" to e.closed)
        e.byOrchestrator == true -> tr("Answered by Dreamshift")
        answer == null && e.answered != true -> tr("Not answered")
        answer == null -> tr("Answered")
        answer.picked.isNotEmpty() -> answer.picked.joinToString(", ") { opts[it].label }
        else -> tr("You replied below")
    }
    Column(
        Modifier.fillMaxWidth().border(0.5.dp, p.line, RoundedCornerShape(12.dp)).clickable { open = false }.padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Markdown(e.question.orEmpty())
        e.context?.takeIf { it.isNotBlank() }?.let { Markdown(it, muted = true, card = true) }
        QuestionThread(e.qa, null)
        opts.forEachIndexed { i, o ->
            if (!o.isRemind) {
                val picked = answer?.picked?.contains(i) == true
                IconLabel(icon = {
                    if (picked) Icon(Icons.Filled.Check, tr("Selected"), Modifier.size(IconSize.inline), tint = p.ink)
                    else Spacer(Modifier.size(IconSize.inline))
                }, style = MaterialTheme.typography.bodyMedium) {
                    Text(o.label, color = if (picked) p.ink else p.inkFaint, style = MaterialTheme.typography.bodyMedium)
                }
                QuestionThread(e.qa, i)
            }
        }
        e.links.orEmpty().forEach { l ->
            Text(l.label, color = p.ink, fontWeight = FontWeight.Medium, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.clickable { openUrl(l.url) }.padding(vertical = 2.dp))
        }
        AnswerLine(how, arrow = answer?.picked?.isNotEmpty() == true)
        answer?.note?.takeIf { it.isNotBlank() }?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = p.inkMuted) }
    }
}

/** An older done card, folded to its one line (FoldRow: the summary's first line and the picked step(s) with the
 *  note, or the open to-dos); a tap shows it whole. */
@Composable
fun PastDoneCard(e: ChatEvent, answer: Cards.DoneAnswer?, openUrl: (String) -> Unit = {}) {
    val p = LocalPalette.current
    var open by rememberSaveable(e.id) { mutableStateOf(false) }
    if (!open) {
        val line = Cards.foldLine(e, answer?.let { Cards.FoldAnswer(emptyList(), it.note) })
        FoldRow(foldIcon(line.icon), line.title.ifEmpty { tr("Done") }, foldAnswerText(line), onOpen = { open = true }, ok = true)
        return
    }
    val steps = e.nextSteps.orEmpty()
    val pickedIndices = (if (!e.chosenMany.isNullOrEmpty()) e.chosenMany else listOfNotNull(e.chosen)).toSet()
    val picked = pickedIndices.mapNotNull { steps.getOrNull(it)?.label }
    Column(
        Modifier.fillMaxWidth().border(0.5.dp, p.line, RoundedCornerShape(12.dp)).clickable { open = false }.padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Text(tr("Done"), style = MaterialTheme.typography.labelMedium, color = p.inkMuted, fontWeight = FontWeight.SemiBold)
        Markdown(e.summary.orEmpty())
        if (picked.isNotEmpty()) AnswerLine(picked.joinToString(", "))
        answer?.note?.takeIf { it.isNotBlank() }?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = p.inkMuted) }
        QuestionThread(e.qa, null)
        e.todos?.takeIf { it.isNotEmpty() }?.let { todos ->
            todos.forEach { t ->
                val done = t.done == true
                IconLabel(icon = {
                    if (done) Icon(Icons.Filled.Check, tr("Done"), Modifier.size(IconSize.inline), tint = p.ink)
                    else Spacer(Modifier.size(IconSize.inline))
                }, style = MaterialTheme.typography.bodyMedium) {
                    Text(t.text, color = if (done) p.inkMuted else p.ink, style = MaterialTheme.typography.bodyMedium)
                }
            }
        }
        steps.forEachIndexed { i, st ->
            val on = i in pickedIndices
            IconLabel(icon = {
                if (on) Icon(Icons.Filled.Check, tr("Selected"), Modifier.size(IconSize.inline), tint = p.ink)
                else Spacer(Modifier.size(IconSize.inline))
            }, style = MaterialTheme.typography.bodyMedium) {
                Text(st.label, color = if (on) p.ink else p.inkFaint, style = MaterialTheme.typography.bodyMedium)
            }
            QuestionThread(e.qa, i)
        }
        e.links.orEmpty().forEach { l ->
            Text(l.label, color = p.ink, fontWeight = FontWeight.Medium, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.clickable { openUrl(l.url) }.padding(vertical = 2.dp))
        }
    }
}

@Composable
private fun Section(label: String) {
    Text(label.uppercase(), style = MaterialTheme.typography.labelSmall, color = LocalPalette.current.inkFaint, fontWeight = FontWeight.SemiBold,
        modifier = Modifier.padding(top = 6.dp))
}

private val RECOMMEND = Regex("recommend", RegexOption.IGNORE_CASE)
private val RECOMMEND_SUFFIX = Regex("\\s*[(\\[]\\s*recommended\\s*[)\\]]\\s*$|\\s*[·-]\\s*recommended\\s*$", RegexOption.IGNORE_CASE)

/** An option label without its "(Recommended)" suffix, and whether it had one: the card shows a tag instead. */
internal fun recommended(label: String): Pair<String, Boolean> {
    val m = RECOMMEND_SUFFIX.find(label) ?: return label to false
    return label.removeRange(m.range).trimEnd() to true
}

/** The small "Recommended" tag of the web's dock (dock-rec). */
@Composable
private fun RecommendedTag(onDark: Boolean = false) {
    val p = LocalPalette.current
    Text(tr("Recommended"), style = MaterialTheme.typography.labelSmall, fontWeight = FontWeight.Medium, color = if (onDark) p.onInk.copy(alpha = 0.72f) else p.inkFaint)
}

/** A card's form (ask_user `fields`, web Dock.tsx CardFields), in the decision look: one row per field with its value,
 *  typed in the chat's reply box ("Field 2 of 2 · Code from the SMS"). The field the box writes to (`at`) is framed; a
 *  tap on a row moves the box there with its value to edit. A card without options gets a Send row under the fields. */
@Composable
private fun CardForm(
    fields: List<dev.taskdesk.mobile.api.CardFieldItem>, values: List<String>, at: Int?, hasOptions: Boolean,
    onRow: (Int) -> Unit, onSend: () -> Unit, onValue: (Int, String) -> Unit, onEnter: (Int) -> Unit,
    dictate: (ByteArray, (String) -> Unit) -> Unit, focus: Int?, onFocused: () -> Unit, autoFocus: Boolean, cardId: String,
) {
    val p = LocalPalette.current
    val ready = values.any { it.isNotBlank() }
    val latest = rememberUpdatedState(values)
    // One microphone for the form: the field it records into (null: none). It stops with the card.
    var recording by remember(cardId) { mutableStateOf<Pair<Int, Recorder>?>(null) }
    var working by remember(cardId) { mutableStateOf<Int?>(null) }
    DisposableEffect(cardId) { onDispose { recording?.second?.cancel() } }
    fun begin(i: Int) {
        if (recording != null) return
        val r = Recorder()
        if (r.start()) recording = i to r
    }
    DecisionRows(Modifier.semantics { contentDescription = tr("Form") }) {
        fields.forEachIndexed { i, f ->
            if (i > 0) RowLine()
            val v = values.getOrElse(i) { "" }
            val on = at == i
            val requester = remember(cardId, i) { FocusRequester() }
            LaunchedEffect(focus) { if (focus == i) { runCatching { requester.requestFocus() }; onFocused() } }
            val long = f.kind == "long"
            Row(
                Modifier.fillMaxWidth().background(if (on) p.bubble else p.surface).padding(start = 12.dp, end = 4.dp, top = 6.dp, bottom = 6.dp).heightIn(min = 36.dp), // design-lint: allow the stack's row height, the same on every app
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(Modifier.weight(1f).padding(vertical = 4.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text(f.label, style = MaterialTheme.typography.bodySmall, color = p.inkMuted)
                    androidx.compose.foundation.text.BasicTextField(
                        value = v,
                        onValueChange = { onValue(i, it) },
                        modifier = Modifier.fillMaxWidth().focusRequester(requester).onFocusChanged { if (it.isFocused && !on) onRow(i) },
                        singleLine = !long,
                        minLines = if (long) 3 else 1,
                        textStyle = MaterialTheme.typography.bodyMedium.copy(
                            color = p.ink, fontWeight = FontWeight.Medium,
                            fontFamily = if (f.kind == "code") GeistMono else MaterialTheme.typography.bodyMedium.fontFamily,
                        ),
                        cursorBrush = androidx.compose.ui.graphics.SolidColor(p.ink),
                        keyboardOptions = androidx.compose.foundation.text.KeyboardOptions(imeAction = if (long) ImeAction.Default else ImeAction.Next),
                        keyboardActions = androidx.compose.foundation.text.KeyboardActions(onNext = { if (v.isNotBlank()) onEnter(i) }, onDone = { if (v.isNotBlank()) onEnter(i) }),
                        decorationBox = { inner ->
                            Box {
                                if (v.isEmpty()) Text(f.placeholder?.takeIf { it.isNotBlank() } ?: tr("Field {n} of {of}", "n" to i + 1, "of" to fields.size), style = MaterialTheme.typography.bodyMedium, color = p.inkFaint)
                                inner()
                            }
                        },
                    )
                }
                if (v.isNotBlank() && recording?.first != i) Icon(Icons.Filled.Check, null, Modifier.padding(start = 6.dp).size(IconSize.inline), tint = p.ink)
                val rec = recording
                when {
                    rec?.first == i -> IconButton(onClick = {
                        recording = null
                        val wav = rec!!.second.stop()
                        if (wav != null) {
                            working = i
                            dictate(wav) { t -> working = null; if (t.isNotBlank()) { val now = latest.value.getOrElse(i) { "" }; onValue(i, CardParts.appendSaid(now, t)) } }
                        }
                    }) { Icon(Icons.Filled.Check, tr("Stop")) }
                    working == i -> Text("…", color = p.inkFaint, modifier = Modifier.padding(horizontal = 12.dp))
                    else -> MicButton(enabled = rec == null, recording = false, onStart = { begin(i) })
                }
            }
        }
        if (!hasOptions) {
            RowLine()
            DecisionRow(first = true, enabled = ready, onClick = onSend) { RowText(tr("Send"), first = true, enabled = ready) }
        }
    }
}

@Composable
private fun AnswerLine(text: String, arrow: Boolean = true, muted: Boolean = false) {
    val p = LocalPalette.current
    val style = if (muted) MaterialTheme.typography.bodySmall else MaterialTheme.typography.labelMedium
    val color = if (muted) p.inkFaint else p.ink
    val label: @Composable () -> Unit = { Text(text, style = style, color = color, fontWeight = if (muted) null else FontWeight.Medium) }
    if (arrow) IconLabel(icon = { Icon(Icons.AutoMirrored.Filled.ArrowForward, null, Modifier.size(IconSize.inline), tint = color) }, style = style, text = label)
    else label()
}
