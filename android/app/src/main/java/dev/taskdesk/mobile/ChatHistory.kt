package dev.taskdesk.mobile

import dev.taskdesk.mobile.api.ChatEvent
import dev.taskdesk.mobile.api.TaskItem
import kotlinx.serialization.Serializable

/** Keep the real tasks for the open chat. Only the list rolls side-chat activity into its main row (web/sidechats.ts). */
object ChatHistory {
    fun tabs(t: TaskItem, all: List<TaskItem>): List<TaskItem> {
        val main = all.find { it.id == t.sideOf } ?: t
        return listOf(main) + all.filter { it.sideOf == main.id && (it.status != "archived" || main.status == "archived") }.sortedBy { it.createdAt }
    }

    fun rollUp(all: List<TaskItem>): List<TaskItem> {
        val ids = all.mapTo(mutableSetOf()) { it.id }
        val sides = all.filter { it.sideOf != null && it.status != "archived" }.groupBy { it.sideOf }
        fun works(t: TaskItem) = t.busy || t.status == "working" && !ViewRule.needsYou(t)
        return all.mapNotNull { main ->
            if (main.sideOf in ids) return@mapNotNull null
            val tabs = sides[main.id] ?: return@mapNotNull main
            when {
                main.status == "archived" -> main
                tabs.any { ViewRule.needsYou(it) && !(works(main) && it.asking != true && it.pending == "done") } -> main.copy(asking = true)
                !ViewRule.needsYou(main) && !works(main) && tabs.any(::works) -> main.copy(busy = true)
                else -> main
            }
        }
    }

    fun message(e: ChatEvent) = e.kind == "user" && e.by == "person" && e.queued != true && e.hidden == null && !e.id.startsWith("local-")
    fun checkpoint(t: TaskItem, e: ChatEvent) = message(e) && (e.uuid != null || (t.provider ?: "claude") != "claude")

    /** The server shares web/slash.ts's menu (including the session's project commands) when the person types /. */
    @Serializable data class Command(val name: String, val description: String, val aliases: List<String> = emptyList(), val argumentHint: String? = null, val run: Run)
    @Serializable data class Run(val kind: String, val id: String? = null)
    private val query = Regex("^/([\\w:.-]*)$")
    /** The commands for the draft; the slash and name as a Chinese or Japanese keyboard types them count too
     *  (TextIn.slashDraft). */
    fun matches(typed: String, list: List<Command>): List<Command> {
        val draft = TextIn.slashDraft(typed) ?: return emptyList()
        val q = query.matchEntire(draft)?.groupValues?.get(1)?.lowercase() ?: return emptyList()
        return list.mapNotNull { c ->
            val rank = when {
                c.name.startsWith(q, true) -> 0
                c.aliases.any { it.startsWith(q, true) } -> 1
                c.name.contains(q, true) -> 2
                q.length >= 3 && c.description.contains(q, true) -> 3
                else -> return@mapNotNull null
            }
            rank to c
        }.sortedBy { it.first }.map { it.second }
    }

    fun local(typed: String, list: List<Command>): Command? {
        val draft = TextIn.slashDraft(typed.trim()) ?: typed
        val match = Regex("^/([\\w:.-]+)(?:[ \\t]+([\\s\\S]*))?$").matchEntire(draft.trim()) ?: return null
        val name = match.groupValues[1]
        return list.find { it.name == name || name in it.aliases }?.takeUnless {
            it.run.kind == "agent" || it.name == "compact" && match.groupValues[2].isNotBlank()
        }
    }

    @Serializable data class Preview(val files: Files, val conversation: Conversation)
    @Serializable data class Files(val canRewind: Boolean, val filesChanged: List<String> = emptyList(), val error: String? = null)
    @Serializable data class Conversation(val ok: Boolean, val later: Int, val error: String? = null)
    @Serializable data class Opened(val newTaskId: String, val text: String? = null)
    @Serializable data class Restored(val text: String)
}
