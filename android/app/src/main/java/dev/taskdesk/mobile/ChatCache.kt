package dev.taskdesk.mobile

import android.content.Context
import dev.taskdesk.mobile.api.ChatEvent
import dev.taskdesk.mobile.api.Me
import dev.taskdesk.mobile.api.TaskItem
import dev.taskdesk.mobile.api.json
import kotlinx.serialization.SerializationException
import kotlinx.serialization.builtins.ListSerializer
import java.io.File

/**
 * The last task list and the chats opened lately, kept in the app's own files (never backed up), so the app opens on
 * them at once and shows them while the Dreamshift is out of reach (view only). Like the iPhone's chat cache.
 */
class ChatCache(ctx: Context) {
    private val dir = File(ctx.filesDir, "cache").apply { mkdirs() }

    fun tasks(): List<TaskItem> = read("tasks.json") { json.decodeFromString(ListSerializer(TaskItem.serializer()), it) }.orEmpty()
    fun saveTasks(list: List<TaskItem>) = saveTasksText(encodeTasks(list))
    /** The list as saved, worked out off the main thread (Store: a long list took a frame or more to encode). */
    fun encodeTasks(list: List<TaskItem>): String = json.encodeToString(ListSerializer(TaskItem.serializer()), list)
    /** Saves the list; `etag`: the server's ETag of exactly this list (a list the server sent as it is), else none. The
     *  ETag file goes before the list changes and comes back only after the list is whole, so a crash between never
     *  pairs an ETag with another list. */
    fun saveTasksText(text: String, etag: String? = null) {
        val tag = File(dir, ETAG)
        if (tag.exists() && !tag.delete()) return
        if (write("tasks.json", text) && etag != null) write(ETAG, etag)
    }
    /** The server's ETag of the saved list (null: none, an older cache or a list the app put together): the first load
     *  after a start sends it and gets a 304 or only what changed (Store). */
    fun listEtag(): String? = read(ETAG) { it.trim().takeIf { t -> t.isNotEmpty() } }
    /** When the saved list was last current (ms, this phone's clock): the time of its file, null without one. */
    fun listAt(): Long? = runCatching { File(dir, "tasks.json").lastModified().takeIf { it > 0 } }.getOrNull()
    /** The saved list is still current (a 304): its time moves on, nothing is written. */
    fun touchList(at: Long = System.currentTimeMillis()) { runCatching { File(dir, "tasks.json").takeIf { it.exists() }?.setLastModified(at) } }
    /** Who the phone acted as when the list was saved: the next start filters Mine before GET /api/me answers. */
    fun me(): Me? = read("me.json") { json.decodeFromString(Me.serializer(), it) }
    fun saveMe(me: Me) = write("me.json", json.encodeToString(Me.serializer(), me))

    fun events(id: String): List<ChatEvent> = read(name(id)) { json.decodeFromString(ListSerializer(ChatEvent.serializer()), it) }.orEmpty()
    fun saveEvents(id: String, list: List<ChatEvent>) = saveEventsText(id, encodeEvents(list))
    /** A chat as saved (its newest KEEP_EVENTS), worked out off the main thread (Store). */
    fun encodeEvents(list: List<ChatEvent>): String = json.encodeToString(ListSerializer(ChatEvent.serializer()), list.takeLast(KEEP_EVENTS))
    fun saveEventsText(id: String, text: String) {
        write(name(id), text)
        // Only the newest chats stay.
        dir.listFiles { f -> f.name.startsWith("chat-") }?.sortedByDescending { it.lastModified() }?.drop(KEEP_CHATS)?.forEach { it.delete() }
    }

    fun clear() { dir.listFiles()?.forEach { it.delete() } }

    private fun name(id: String) = "chat-" + id.filter { it.isLetterOrDigit() || it == '-' } + ".json"
    private fun <T> read(name: String, parse: (String) -> T): T? = runCatching { File(dir, name).takeIf { it.exists() }?.readText()?.let(parse) }.getOrNull()
    private fun write(name: String, text: String): Boolean =
        // The folder moves away while another server is current (ServerFiles): made again when it is not there.
        runCatching { dir.mkdirs(); val tmp = File(dir, "$name.tmp"); tmp.writeText(text); tmp.renameTo(File(dir, name)) }.getOrDefault(false)

    companion object {
        /** The saved list's ETag, next to tasks.json. */
        const val ETAG = "tasks.etag"
        const val KEEP_CHATS = 30
        const val KEEP_EVENTS = 400
    }
}

/** A chat's first load and load errors (#1417, like iOS ChatLoad #1322): what shows and what goes into the error log. */
object ChatLoad {
    enum class State { CONTENT, LOADING, FAILED }

    /** What the chat body shows before events arrive: placeholders while loading, or the error with Try again. */
    fun state(loaded: Boolean, hasEvents: Boolean, loadError: String?): State = when {
        loaded || hasEvents -> State.CONTENT
        loadError != null -> State.FAILED
        else -> State.LOADING
    }

    /** The line for the bug report's ErrorLog, once per failure. */
    fun logLine(taskId: String, loaded: Boolean, error: Throwable): String {
        val what = if (error is SerializationException) "did not decode" else "did not load"
        val detail = error.message?.takeIf { it.isNotBlank() } ?: error.javaClass.simpleName
        return "Chat $taskId $what${if (loaded) "" else " (first load)"}: $detail"
    }

    /** The reason shown in ChatLoadFailed when the first load failed. */
    fun errorMessage(error: Throwable): String =
        error.message?.takeIf { it.isNotBlank() } ?: tr("The chat did not load")
}
