package dev.taskdesk.mobile

/**
 * The chat holds still while the person reads (web/chatscroll.ts has the why): only a chat scrolled to the very bottom
 * follows what comes in; scrolled up even a little, nothing moves, and a pill counts the messages that came in
 * meanwhile. Every case of web/chatscroll.cases.json runs in ChatScrollTest (the web and the iPhone run the same):
 * change them together. Pure, tested.
 */
object ChatScroll {
    /** How far from the bottom still counts as at the bottom: rounding only, not a real scroll. */
    const val BOTTOM_SLACK = 4.0

    fun atBottom(scrollHeight: Double, scrollTop: Double, clientHeight: Double): Boolean =
        scrollHeight - scrollTop - clientHeight <= BOTTOM_SLACK

    /** A row the pill counts: what the agent writes, a card, a done report, an error (not tools, status rows or the
     *  person's own messages). Rewound rows never count. */
    fun isNewMessage(kind: String, hidden: Boolean = false): Boolean =
        !hidden && (kind == "assistant" || kind == "ask" || kind == "done" || kind == "error")

    /** How many messages came in after the first [seen] rows (the count when the person left the bottom; null: at it). */
    fun newSince(rows: List<Pair<String, Boolean>>, seen: Int?): Int =
        if (seen == null) 0 else rows.drop(maxOf(0, seen)).count { (kind, hidden) -> isNewMessage(kind, hidden) }

    /** The small ↓ at the right above the reply box: while the chat is scrolled up and no "N new messages" pill shows
     *  (the pill goes to the same place). A way back to the end, where the open card waits. */
    fun showsJumpDown(atEnd: Boolean, newCount: Int): Boolean = !atEnd && newCount == 0

    fun pillText(n: Int): String = plural("1 new message", "{n} new messages", n)

    /** A card that just opened while the chat follows the bottom: where to scroll so it reads from its top when it is
     *  taller than the chat (null: it fits, the bottom stays). */
    fun cardTop(offsetTop: Double, height: Double, clientHeight: Double, gap: Double = 12.0): Double? =
        if (height + gap <= clientHeight) null else maxOf(0.0, offsetTop - gap)
}
