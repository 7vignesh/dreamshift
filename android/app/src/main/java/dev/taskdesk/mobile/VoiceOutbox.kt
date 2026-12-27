package dev.taskdesk.mobile

import android.content.Context
import android.util.Log
import dev.taskdesk.mobile.api.Api
import dev.taskdesk.mobile.api.ApiException
import dev.taskdesk.mobile.api.ChatEvent
import dev.taskdesk.mobile.api.json
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.JsonPrimitive
import java.io.File

/**
 * One task's sends go one after the other, as in WhatsApp: a text typed while a voice message or a file still uploads
 * reaches Dreamshift after it (web/optimistic.ts afterPrevious, the iPhone's SendOrder). A fair Mutex per task.
 */
object SendOrder {
    private val locks = mutableMapOf<String, Mutex>()
    suspend fun <T> run(taskId: String, block: suspend () -> T): T =
        synchronized(locks) { locks.getOrPut(taskId) { Mutex() } }.withLock { block() }
}

/**
 * Voice messages on their way to Dreamshift, like ios/Dreamshift/VoiceOutbox.swift: the person taps Send and is done. The
 * recording uploads (POST /api/voice), then goes out as a reply or as a new task with its id; Dreamshift transcribes it
 * afterwards and the chat's voice bubble shows the text when it is ready (server voice.ts).
 * - Lives outside the task's screen: the upload goes on when the person leaves the chat.
 * - Network and server errors are tried again a few times. When it still fails, the item stays as "Not sent" with
 *   Retry and Delete, and its WAV stays in the app's files (also across an app restart), so a recording is never lost.
 * - An item leaves when the chat from Dreamshift shows the message (`settle`), or a while after it was sent.
 * - A reply that got no answer at all (`network`) also goes out again by itself once the connection is back, by the
 *   outbox rule (OutboxRules.resendNow, Store `resendKept`), with the same keys.
 */
object VoiceOutbox {
    /** The id of an item's chat row: "local-" like every unsent message. */
    const val PREFIX = "local-voice-"

    /** The item starts a task (New task): how. `id` of the item's task is picked here, so a retry never starts it twice. */
    @Serializable data class NewTask(val cwd: String, val place: String? = null, val provider: String? = null, val model: String? = null, val projectId: String? = null, val incognito: Boolean = false, val traits: Map<String, JsonPrimitive>? = null)

    @Serializable data class Item(
        val id: String,
        val taskId: String,
        /** The WAV's file name in the outbox folder. */
        val file: String,
        /** What was typed in the box (with the attachments' lines and the quote); may be empty. */
        val typed: String = "",
        val askId: String? = null,
        val seconds: Double = 0.0,
        val at: Long = 0,
        /** Set once the upload went through (the reply or the create can then be tried again without a new upload). */
        val voiceId: String? = null,
        /** Dreamshift has the message; the item only waits for the chat to show it. */
        val sent: Boolean = false,
        /** Why it was not sent; null while it is on its way. */
        val failed: String? = null,
        val newTask: NewTask? = null,
        /** The saved server it was recorded for (SavedServers): it goes there also when another one is current now. */
        val server: String? = null,
        /** It failed without any answer from Dreamshift (no connection), so it may go out again by itself. */
        val network: Boolean = false,
        /** The last automatic try (this phone's clock); 0: none. */
        val triedAt: Long = 0,
        /** When it last became "Not sent" (this phone's clock): on that connection it does not go again by itself. */
        val failedAt: Long = 0,
    )

    val items = MutableStateFlow<List<Item>>(emptyList())
    /** Reads the list again after a message went out (the Store sets it). */
    var onSent: () -> Unit = {}
    private var dir: File? = null
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)

    fun init(ctx: Context) {
        if (dir != null) return
        val d = File(ctx.filesDir, "voice-outbox").apply { mkdirs() }
        dir = d
        val saved = runCatching { json.decodeFromString(ListSerializer(Item.serializer()), File(d, "outbox.json").readText()) }.getOrNull().orEmpty()
        items.value = restored(saved) { File(d, it.file).exists() }
    }

    /**
     * The list after an app start: sent ones go; ones that were on their way wait for Retry (the reply is idempotent
     * per voice id); ones whose recording is gone and that were never uploaded go. Pure, tested.
     */
    fun restored(list: List<Item>, hasFile: (Item) -> Boolean): List<Item> =
        list.filterNot { it.sent }
            .map { if (it.failed == null) it.copy(failed = tr("the app closed before it went out."), network = true) else it }
            .filter { hasFile(it) || it.voiceId != null }

    /** The items whose messages the chat from Dreamshift shows by now (a user event with the same voice id). Pure, tested. */
    fun settled(list: List<Item>, taskId: String, events: List<ChatEvent>): List<Item> {
        val shown = events.filter { it.kind == "user" }.mapNotNull { it.voice?.id }.toSet()
        if (shown.isEmpty()) return list
        return list.filterNot { it.taskId == taskId && it.voiceId != null && it.voiceId in shown }
    }

    /** The length of a 16 kHz mono 16-bit WAV (Recorder): the bubble shows it at once. */
    fun seconds(wav: ByteArray): Double = ((wav.size - 44).coerceAtLeast(0)) / 32_000.0

    fun forTask(taskId: String): List<Item> = items.value.filter { it.taskId == taskId && it.newTask == null }
    val unsentNewTasks: List<Item> get() = items.value.filter { it.newTask != null && it.failed != null }

    /** Takes a finished recording and sends it in the background. `done` gets null when Dreamshift has it, else why not. */
    fun send(ctx: Context, taskId: String, wav: ByteArray, typed: String, askId: String? = null, newTask: NewTask? = null, done: (String?) -> Unit = {}) {
        init(ctx)
        val d = dir ?: return
        val id = java.util.UUID.randomUUID().toString()
        val name = "voice-$id.wav"
        runCatching { File(d, name).writeBytes(wav) }.onFailure { done(tr("The recording could not be saved.")); return }
        update { it + Item(id, taskId, name, typed, askId, seconds(wav), System.currentTimeMillis(), newTask = newTask, server = SavedServers.current(ctx)) }
        scope.launch { run(ctx, id, done) }
    }

    /** `auto`: an automatic try after the connection came back (Store `resendKept`), not the person's Retry. */
    fun retry(ctx: Context, id: String, auto: Boolean = false, done: (String?) -> Unit = {}) {
        val it = items.value.firstOrNull { it.id == id } ?: return
        if (it.failed == null) return
        change(id) { i -> i.copy(failed = null, network = false, triedAt = if (auto) System.currentTimeMillis() else i.triedAt) }
        scope.launch { run(ctx, id, done) }
    }

    /** Delete: the recording is dropped for good. */
    fun discard(id: String) {
        val it = items.value.firstOrNull { it.id == id } ?: return
        dir?.let { d -> File(d, it.file).delete() }
        update { l -> l.filterNot { x -> x.id == id } }
    }

    /** The chat from Dreamshift is in: the messages it shows leave the outbox. */
    fun settle(taskId: String, events: List<ChatEvent>) {
        val next = settled(items.value, taskId, events)
        if (next.size != items.value.size) update { next }
    }

    /** A recording is uploading or going out now: the phone does not switch servers until it is through. */
    fun onItsWay(): Boolean = items.value.any { !it.sent && it.failed == null }

    /** Another server is current (ServerFiles moved the folder): its own outbox, as at an app start. */
    fun reload(ctx: Context) {
        val d = File(ctx.filesDir, "voice-outbox").apply { mkdirs() }
        dir = d
        val saved = runCatching { json.decodeFromString(ListSerializer(Item.serializer()), File(d, "outbox.json").readText()) }.getOrNull().orEmpty()
        items.value = restored(saved) { File(d, it.file).exists() }
    }

    /** Unpairing: every unsent recording goes. */
    fun clear() {
        dir?.listFiles()?.forEach { it.delete() }
        items.value = emptyList()
    }

    private suspend fun run(ctx: Context, id: String, done: (String?) -> Unit) {
        val first = items.value.firstOrNull { it.id == id } ?: return
        // Its own server, never the one that is current by now.
        val pairing = first.server?.let { SavedServers.pairing(ctx, it) } ?: Pairing.load(ctx).takeIf { first.server == null }
        if (pairing == null) { fail(id, tr("Not connected."), done); return }
        try {
            SendOrder.run(first.taskId) { deliver(Api(pairing), id) }
            val it = items.value.firstOrNull { it.id == id } ?: return
            // Dreamshift has the recording and the message: the local copy of the audio is no longer needed.
            dir?.let { d -> File(d, it.file).delete() }
            change(id) { i -> i.copy(sent = true) }
            done(null)
            onSent()
            // The chat normally shows it within seconds (settle); this is only for a screen that was closed.
            scope.launch { delay(30_000); update { l -> l.filterNot { x -> x.id == id && x.sent } } }
        } catch (e: Exception) {
            if (e !is ApiException) Log.w("dreamshift", "Voice message not sent", e)
            // No answer at all (Api.sendRaw's code 0): the connection, not Dreamshift, so it goes again once it is back.
            fail(id, e.message ?: tr("Not sent."), done, network = e is ApiException && e.code == 0 && !e.removed)
        }
    }

    /** The upload and the reply (or the new task) of one item. */
    internal suspend fun deliver(api: Api, id: String) {
        var it = items.value.firstOrNull { it.id == id } ?: return
        if (it.voiceId == null) {
            val wav = withContext(Dispatchers.IO) { File(dir, it.file).readBytes() }
            // One key per recording: a try whose answer was lost saves it once (server/idempotency.ts).
            val up = retrying { api.voice(wav, key = "voice:$id") }
            change(id) { i -> i.copy(voiceId = up.id) }
            it = it.copy(voiceId = up.id)
        }
        val voiceId = it.voiceId ?: return
        val n = it.newTask
        if (n != null) retrying { api.newTask(it.typed, n.cwd, n.place, provider = n.provider, model = n.model, voice = voiceId, id = it.taskId, incognito = n.incognito, traits = n.traits, projectId = n.projectId) }
        else retrying { api.reply(it.taskId, it.typed, askId = it.askId, voice = voiceId) }
    }

    private fun fail(id: String, message: String, done: (String?) -> Unit, network: Boolean = false) {
        change(id) { it.copy(failed = message, network = network, failedAt = System.currentTimeMillis()) }
        done(message)
    }

    /** Tries a call again on a network error (no answer) or a server error (5xx), at most 4 times in about 10 s. */
    private suspend fun <T> retrying(call: suspend () -> T): T {
        var wait = 1_000L
        var attempt = 1
        while (true) {
            try { return call() } catch (e: Exception) {
                val again = e !is ApiException || e.code == 0 || e.code >= 500
                if (attempt >= 4 || !again) throw e
                delay(wait); wait *= 2; attempt++
            }
        }
    }

    private fun change(id: String, f: (Item) -> Item) = update { l -> l.map { if (it.id == id) f(it) else it } }

    private fun update(f: (List<Item>) -> List<Item>) {
        val next = f(items.value)
        items.value = next
        val d = dir ?: return
        runCatching { File(d, "outbox.json").writeText(json.encodeToString(ListSerializer(Item.serializer()), next)) }
    }
}
