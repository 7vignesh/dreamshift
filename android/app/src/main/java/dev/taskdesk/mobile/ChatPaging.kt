package dev.taskdesk.mobile

import dev.taskdesk.mobile.api.ChatEvent

/**
 * The open chat in pages, like the iPhone's ChatPaging (ChatModel.swift; .claude/rules/chat-load.md). The poll asks
 * only for the chat's end (ChatPage: its own run from `from` on, and older open cards and decision stacks the server
 * carries along before it). Older pages go in front as the person scrolls up (`prepend`), and each changed end page
 * joins onto the older pages loaded (`join`), so no poll ever downloads the whole chat again: a Bot's chat of 10k rows
 * was 27 MB of JSON decoded at every change while it worked. Every case of web/chatpaging.cases.json runs in
 * ChatPagingTest (the iPhone runs the same): change them together. Pure, tested.
 */
object ChatPaging {
    /** The events a page brings along before its own run (open cards, unfinished stacks): empty without a run start. */
    fun carried(page: List<ChatEvent>, from: String?): List<ChatEvent> {
        if (from == null) return emptyList()
        val at = page.indexOfFirst { it.id == from }
        return if (at < 0) emptyList() else page.subList(0, at)
    }

    /** A new end page joined onto the rows shown (older pages loaded in front of the page before). Null: start again
     *  from the page alone, because the page has no run start, its run start is not among the rows (a gap: more came
     *  than one page), or a card the page before carried is no longer carried (it finished, and its new state is not
     *  in this page). `carried`: the ids the page before carried. */
    fun join(shown: List<ChatEvent>, page: List<ChatEvent>, from: String?, carried: Set<String>): List<ChatEvent>? {
        if (from == null) return null
        val cut = shown.indexOfFirst { it.id == from }
        if (cut < 0) return null
        val pageIds = page.mapTo(HashSet(page.size)) { it.id }
        if (carried.any { it !in pageIds }) return null
        val start = page.indexOfFirst { it.id == from }
        if (start < 0) return null
        val run = page.subList(start, page.size)
        val runIds = run.mapTo(HashSet(run.size)) { it.id }
        val byId = page.associateBy { it.id }
        // The older rows stay; a card the page carries takes its new state in its own place.
        val head = shown.subList(0, cut).filter { it.id !in runIds }.map { byId[it.id] ?: it }
        val headIds = head.mapTo(HashSet(head.size)) { it.id }
        // A card newly carried that is older than every row loaded goes in front.
        val front = page.subList(0, start).filter { it.id !in headIds }
        return front + head + run
    }

    /** An older page in front of the rows shown, before `from` (the run start it was asked before). A card the poll
     *  carried keeps its newer state at its own place in the older page; one the older page does not have stays in
     *  front (it is older still). */
    fun prepend(shown: List<ChatEvent>, from: String?, page: List<ChatEvent>): List<ChatEvent> {
        if (page.isEmpty()) return shown
        val cut = from?.let { f -> shown.indexOfFirst { it.id == f } }?.takeIf { it >= 0 } ?: 0
        val pageIds = page.mapTo(HashSet(page.size)) { it.id }
        val shownById = shown.associateBy { it.id }
        return shown.subList(0, cut).filter { it.id !in pageIds } +
            page.map { shownById[it.id] ?: it } +
            shown.subList(cut, shown.size).filter { it.id !in pageIds }
    }
}
