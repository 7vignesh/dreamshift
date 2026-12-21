package dev.taskdesk.mobile

import android.content.Context
import dev.taskdesk.mobile.api.ApiException
import dev.taskdesk.mobile.api.ChatEvent
import dev.taskdesk.mobile.api.json
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import java.io.File

/**
 * Text replies that got no answer from Dreamshift (the outbox, docs/mesh.md "The outbox"; OutboxRules.kt is the rule,
 * VoiceOutbox.kt the same for voice messages). A reply that ends without any answer within its budget (the request
 * rule, api/ConnectionRules.kt) stays in the chat as "Not sent" with Retry and Edit instead of going back into the
 * reply box, is kept in the app's files across an app restart, and goes out again by itself once the connection is back
 * (Store `resendKept`). Each item keeps the Idempotency-Key of its first send for every try, so a try whose answer was
 * lost is saved once (server/idempotency.ts). It leaves when the chat from Dreamshift shows its copy (`settle`).
 * A refusal of Dreamshift (its own error answer) never comes here: that text goes back into the reply box as before.
 */
object TextOutbox {
    /** The id of an item's chat row: "local-" like every unsent message. */
    const val PREFIX = "local-text-"

    @Serializable data class Item(
        val id: String,
        val taskId: String,
        /** The message as it goes out and as the chat shows its copy (with the quote and the attached files' lines). */
        val text: String,
        val mode: String = "continue",
        val askId: String? = null,
        val note: String? = null,
        /** The Idempotency-Key of the first send, the same on every try. */
        val key: String,
        /** The first send (this phone's clock). */
        val at: Long,
        /** The `at` of the newest event the task's chat had when it was sent (Dreamshift's clock); -1: none. */
        val after: Double = -1.0,
        /** Me in a team task (the `person` of my messages in its chat); null with one person on the server. */
        val person: String? = null,
        /** OutboxRules.State: "sending" while a try is on its way, "failed" when it waits for the connection or Retry. */
        val state: String = OutboxRules.State.SENDING.id,
        /** Why the last try did not go through. */
        val error: String? = null,
        /** The last automatic try (this phone's clock); 0: none. */
        val triedAt: Long = 0,
        /** When it last became "Not sent" (this phone's clock): on that connection it does not go again by itself. */
        val failedAt: Long = 0,
        /** The saved server it was written for (SavedServers): it only ever goes there. */
        val server: String? = null,
    ) {
        val failed: Boolean get() = state == OutboxRules.State.FAILED.id
        val msg: OutboxRules.Msg get() = OutboxRules.Msg(text, person, after)
    }

    val items = MutableStateFlow<List<Item>>(emptyList())
    private var dir: File? = null

    fun init(ctx: Context) {
        if (dir != null) return
        load(ctx)
    }

    /** Another server is current (ServerFiles moved the folder): its own outbox, as at an app start. */
    fun reload(ctx: Context) = load(ctx)

    private fun load(ctx: Context) {
        val d = File(ctx.filesDir, "text-outbox").apply { mkdirs() }
        dir = d
        val saved = runCatching { json.decodeFromString(ListSerializer(Item.serializer()), File(d, "outbox.json").readText()) }.getOrNull().orEmpty()
        items.value = restored(saved)
    }

    /** How long a message stays kept at most (its task deleted, or never opened again): then it goes. */
    const val KEEP_DAYS = 7

    /** The list after an app start: a try that was on its way when the app closed is "Not sent" now (not lost); one
     *  kept longer than a week goes. Pure, tested. */
    fun restored(list: List<Item>, now: Long = System.currentTimeMillis()): List<Item> =
        list.filter { now - it.at <= KEEP_DAYS * 86_400_000L }.map { if (it.state != OutboxRules.State.FAILED.id) it.copy(state = OutboxRules.State.FAILED.id, error = it.error ?: tr("the app closed before it went out.")) else it }

    /** The items still waiting after the task's chat came in: the ones whose copy it shows leave (OutboxRules.stillKept;
     *  only that task's, in the order they were sent). Pure, tested. */
    fun settled(list: List<Item>, taskId: String, events: List<ChatEvent>): List<Item> {
        val mine = list.filter { it.taskId == taskId }
        if (mine.isEmpty()) return list
        val left = OutboxRules.stillKept(mine.map { it.msg }, events.map { OutboxRules.Event(it.kind, it.by, it.text, it.at, it.person) }).map { mine[it].id }.toSet()
        return list.filter { it.taskId != taskId || it.id in left }
    }

    /** A try of a kept message ran on the connection that came back at `backAt`: an automatic one, or it became "Not
     *  sent" on it. `backAt` is when the connection answered again, not when that read started: a read waits within its
     *  budget (20 s), so a send that failed while the read was still waiting failed while Dreamshift was away and goes
     *  again on this connection (Store `refreshNow`). Pure, tested. */
    fun triedSince(triedAt: Long, failedAt: Long, backAt: Long): Boolean = maxOf(triedAt, failedAt) >= backAt

    /** The read of a kept message's chat before it goes again was refused with 404: the task is gone (deleted on
     *  another device while this phone was away). Its chat can never show a copy, so the message goes once and the
     *  service's refusal puts the text back (Store `sendKept`), instead of that chat being read again with every poll
     *  and the message waiting for a week. Pure, tested. */
    fun chatGone(e: Throwable): Boolean = e is ApiException && e.code == 404 && !e.removed

    /** The chat from Dreamshift is in: the messages it shows leave the outbox. */
    fun settle(taskId: String, events: List<ChatEvent>) {
        val now = items.value
        val next = settled(now, taskId, events)
        if (next.size != now.size) update { cur -> cur.filter { c -> c.taskId != taskId || next.any { it.id == c.id } || now.none { it.id == c.id } } }
    }

    fun forTask(taskId: String): List<Item> = items.value.filter { it.taskId == taskId }
    fun get(id: String): Item? = items.value.firstOrNull { it.id == id }

    /** A try is on its way now: the phone does not switch servers until it is through. */
    fun onItsWay(): Boolean = items.value.any { !it.failed }

    fun add(item: Item) = update { it + item }
    fun change(id: String, f: (Item) -> Item) = update { l -> l.map { if (it.id == id) f(it) else it } }
    fun remove(id: String) = update { l -> l.filterNot { it.id == id } }

    /** Unpairing: every kept message goes. */
    fun clear() {
        dir?.listFiles()?.forEach { it.delete() }
        items.value = emptyList()
    }

    @Synchronized private fun update(f: (List<Item>) -> List<Item>) {
        val next = f(items.value)
        items.value = next
        val d = dir ?: return
        runCatching { File(d, "outbox.json").writeText(json.encodeToString(ListSerializer(Item.serializer()), next)) }
    }
}
