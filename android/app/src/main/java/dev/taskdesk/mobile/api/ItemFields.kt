package dev.taskdesk.mobile.api

import dev.taskdesk.mobile.gen.ActivityItem
import dev.taskdesk.mobile.gen.AssistantMessageItem
import dev.taskdesk.mobile.gen.BrowserItem
import dev.taskdesk.mobile.gen.ChatItem
import dev.taskdesk.mobile.gen.CommandItem
import dev.taskdesk.mobile.gen.CompactionItem
import dev.taskdesk.mobile.gen.ComputerItem
import dev.taskdesk.mobile.gen.DynamicToolItem
import dev.taskdesk.mobile.gen.ErrorItem
import dev.taskdesk.mobile.gen.FileChangeItem
import dev.taskdesk.mobile.gen.NoticeItem
import dev.taskdesk.mobile.gen.Part
import dev.taskdesk.mobile.gen.ReasoningItem
import dev.taskdesk.mobile.gen.RequestItem
import dev.taskdesk.mobile.gen.SearchItem
import dev.taskdesk.mobile.gen.Source
import dev.taskdesk.mobile.gen.StepArg
import dev.taskdesk.mobile.gen.SubagentItem
import dev.taskdesk.mobile.gen.TodoListItem
import dev.taskdesk.mobile.gen.UserMessageItem
import dev.taskdesk.mobile.gen.WebItem

/**
 * The chat rows come from the item (shared/contracts/chatitem.schema.json): the app asks for the events page with
 * `item=1` (ChatPage.path), and the server sends each event once, as its item plus what the item does not carry
 * (server/phoneitems.ts). The screens read the event's fields, so every event is filled from its item when it is
 * decoded: each field the event leaves out is taken from the item. An older server sends the event's own fields (and
 * maybe no item), which then stay as they are. The same rule as the iPhone's ItemFields.swift; both run every case of
 * shared/items/itemonly.cases.json.
 */
object ItemFields {
    /** The query flag of an app that reads the item. */
    const val SHAPE = "item=1"

    /** The fields every item has (ItemBase) that a tool step's row reads. */
    private data class Base(val label: String?, val labelKey: String?, val vars: Map<String, String>?, val subs: Map<String, Part>?, val icon: String?, val act: String?, val source: Source?, val args: List<StepArg>?, val cmd: String?, val output: String?)

    private fun base(it: ChatItem): Base? = when (it) {
        is ReasoningItem -> Base(it.label, it.labelKey, it.vars, it.subs, it.icon, it.act, it.source, it.args, it.cmd, it.text)
        is CommandItem -> Base(it.label, it.labelKey, it.vars, it.subs, it.icon, it.act, it.source, it.args, it.cmd, it.output)
        is FileChangeItem -> Base(it.label, it.labelKey, it.vars, it.subs, it.icon, it.act, it.source, it.args, it.cmd, it.output)
        is SearchItem -> Base(it.label, it.labelKey, it.vars, it.subs, it.icon, it.act, it.source, it.args, it.cmd, it.output)
        is WebItem -> Base(it.label, it.labelKey, it.vars, it.subs, it.icon, it.act, it.source, it.args, it.cmd, it.output)
        is BrowserItem -> Base(it.label, it.labelKey, it.vars, it.subs, it.icon, it.act, it.source, it.args, it.cmd, it.output)
        is ComputerItem -> Base(it.label, it.labelKey, it.vars, it.subs, it.icon, it.act, it.source, it.args, it.cmd, it.output)
        is DynamicToolItem -> Base(it.label, it.labelKey, it.vars, it.subs, it.icon, it.act, it.source, it.args, it.cmd, it.output)
        is SubagentItem -> Base(it.label, it.labelKey, it.vars, it.subs, it.icon, it.act, it.source, it.args, it.cmd, it.output)
        is TodoListItem -> Base(it.label, it.labelKey, it.vars, it.subs, it.icon, it.act, it.source, it.args, it.cmd, it.output)
        else -> null
    }

    private fun some(s: String?): String? = s?.takeIf { it.isNotEmpty() }
    private fun notePart(p: Part): NotePart = NotePart(p.key, p.vars, p.subs?.mapValues { notePart(it.value) })
    private fun argRow(a: StepArg): ArgRow = ArgRow(a.k, a.v, a.d?.toInt(), a.label?.let { l -> RowLabel(l.key, l.vars, l.sub?.let { LabelPart(it.key, it.vars) }) })

    /**
     * The event with every field it leaves out read from its item (server/phoneitems.ts `SAME`: which field of which
     * kind). A tool step takes its label, icon, argument lines, command and output from the item only when it has no
     * label of its own (the older shape always has one).
     */
    fun fill(e: ChatEvent): ChatEvent {
        val item = e.item ?: return e
        return when {
            e.kind == "user" && item is UserMessageItem -> e.copy(text = e.text ?: some(item.text))
            e.kind == "assistant" && item is AssistantMessageItem -> e.copy(text = e.text ?: some(item.text))
            e.kind == "status" && item is NoticeItem -> e.copy(text = e.text ?: some(item.text))
            e.kind == "orchestrator" && item is NoticeItem -> e.copy(text = e.text ?: some(item.text), reason = e.reason ?: some(item.detail))
            e.kind == "error" && item is ErrorItem -> e.copy(text = e.text ?: some(item.text))
            e.kind == "activity" && item is ActivityItem -> e.copy(
                text = e.text ?: some(item.text),
                labelKey = e.labelKey ?: some(item.labelKey),
                labelVars = e.labelVars ?: item.vars,
                labelSubs = e.labelSubs ?: item.subs?.mapValues { notePart(it.value) },
                icon = e.icon ?: some(item.icon),
                act = e.act ?: some(item.act),
                ref = e.ref ?: item.ref?.let { Ref(it.id, it.title) },
                who = e.who ?: some(item.who),
                whoKey = e.whoKey ?: some(item.whoKey),
                whoVars = e.whoVars ?: item.whoVars,
                url = e.url ?: some(item.url),
                title = e.title ?: some(item.title),
                where = e.where ?: some(item.where),
            )
            e.kind == "compact" && item is CompactionItem -> e.copy(
                summary = e.summary ?: some(item.summary),
                labelKey = e.labelKey ?: some(item.labelKey),
                icon = e.icon ?: some(item.icon),
                sizeKey = e.sizeKey ?: some(item.sizeKey),
                sizeVars = e.sizeVars ?: item.sizeVars,
            )
            e.kind == "command" && item is CommandItem -> e.copy(
                command = e.command ?: some(item.command),
                output = e.output ?: some(item.output),
                exitCode = e.exitCode ?: item.exitCode?.toInt(),
                approvedBy = e.approvedBy ?: some(item.person),
            )
            e.kind == "ask" && item is RequestItem -> e.copy(question = e.question ?: some(item.title), closed = e.closed ?: some(item.closedReason))
            e.kind == "done" && item is RequestItem -> e.copy(summary = e.summary ?: some(item.title), closed = e.closed ?: some(item.closedReason))
            e.kind == "stack" && item is RequestItem -> e.copy(title = e.title ?: some(item.title), closed = e.closed ?: some(item.closedReason))
            e.kind == "tool" && e.label == null && e.labelKey == null -> {
                val b = base(item) ?: return e
                val file = item as? FileChangeItem
                // Exactly as the older fields had it (an empty text or list too).
                e.copy(
                    label = b.label,
                    labelKey = b.labelKey,
                    labelVars = e.labelVars ?: b.vars,
                    labelSub = e.labelSub ?: b.subs?.get("sub")?.let { LabelPart(it.key, it.vars) },
                    icon = e.icon ?: b.icon,
                    act = e.act ?: b.act,
                    source = e.source ?: b.source?.let { ToolSource(it.name) },
                    kv = e.kv ?: b.args?.map(::argRow),
                    cmd = e.cmd ?: b.cmd ?: (item as? CommandItem)?.command?.let(::some),
                    result = e.result ?: b.output,
                    added = e.added ?: file?.added?.toInt(),
                    removed = e.removed ?: file?.removed?.toInt(),
                )
            }
            else -> e
        }
    }
}
