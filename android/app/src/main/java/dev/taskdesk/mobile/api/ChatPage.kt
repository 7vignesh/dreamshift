package dev.taskdesk.mobile.api

import kotlinx.serialization.Serializable

/**
 * The open chat loads its end only (like the iPhone's `ChatModel.page`): `SIZE` events, and the server brings its open
 * cards and decision stacks along (server/store.ts eventsPage). A Bot's whole chat (37k events) was 20 MB to download
 * and decode at every change while it worked; unfolded it was 100 MB. The part before loads once the person
 * scrolls to the top or searches the chat (Store.loadWholeChat).
 */
object ChatPage {
    const val SIZE = 300
    /** A chat read for its card (the heads-up's quick answer, an approval it waits for): its last events. */
    const val TAIL = 60

    @Serializable private data class Page(val events: List<ChatEvent> = emptyList(), val older: Int = 0)

    fun path(id: String, folded: Boolean, limit: Int?): String {
        val q = listOfNotNull(if (folded) "folded=1" else null, limit?.let { "limit=$it" })
        return "/api/tasks/$id/events" + if (q.isEmpty()) "" else "?" + q.joinToString("&")
    }

    /** A page (`{events, older}`) or the whole chat as a plain list (no `limit`, or a server from before pages). */
    fun decode(text: String): Pair<List<ChatEvent>, Int> =
        if (text.firstOrNull() == '{') json.decodeFromString(Page.serializer(), text).let { it.events to it.older }
        else json.decodeFromString(kotlinx.serialization.builtins.ListSerializer(ChatEvent.serializer()), text) to 0
}
