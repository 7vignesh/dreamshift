package dev.taskdesk.mobile.api

import kotlinx.serialization.Serializable

/**
 * The open chat loads its end only (like the iPhone's `ChatModel.page`): `SIZE` events, and the server brings its open
 * cards and decision stacks along (server/store.ts eventsPage). A Bot's whole chat (37k events) was 20 MB to download
 * and decode at every change while it worked; unfolded it was 100 MB. Older pages load one at a time as the person
 * scrolls up (`before`, Store.loadEarlierChat), and a changed end page joins onto them (ChatPaging); only Find in chat
 * loads the whole chat, once (Store.loadAllEarlierChat).
 */
object ChatPage {
    const val SIZE = 300
    /** A chat read for its card (the heads-up's quick answer, an approval it waits for): its last events. */
    const val TAIL = 60

    /** `from`: the id where the page's own run starts (events before it in the list are cards the server carried
     *  along); `older`: how many events are before that run. */
    @Serializable private data class Page(val events: List<ChatEvent> = emptyList(), val older: Int = 0, val from: String? = null)

    /** What a read of the chat brought: its events, how many are before them (0: the whole chat is here) and where the
     *  page's own run starts (null: the whole chat, or a server from before pages). */
    data class Decoded(val events: List<ChatEvent>, val older: Int, val from: String?)

    /** `before`: the page before that event (an older page as the person scrolls up); such pages carry no cards. */
    fun path(id: String, folded: Boolean, limit: Int?, before: String? = null): String {
        val q = listOfNotNull(
            if (folded) "folded=1" else null,
            limit?.let { "limit=$it" },
            before?.let { "before=" + java.net.URLEncoder.encode(it, "UTF-8") },
            // The app reads each event's item (ItemFields): the server sends every field once (server/phoneitems.ts).
            ItemFields.SHAPE,
        )
        return "/api/tasks/$id/events" + if (q.isEmpty()) "" else "?" + q.joinToString("&")
    }

    /** A page (`{events, older, from}`) or the whole chat as a plain list (no `limit`, or a server from before pages). */
    fun decode(text: String): Decoded =
        if (text.firstOrNull() == '{') json.decodeFromString(Page.serializer(), text).let { Decoded(it.events.map(ItemFields::fill), it.older, it.from) }
        else Decoded(json.decodeFromString(kotlinx.serialization.builtins.ListSerializer(ChatEvent.serializer()), text).map(ItemFields::fill), 0, null)
}
