package dev.taskdesk.mobile

/**
 * The outbox rule (docs/mesh.md "The outbox"; web/outbox.ts, the iPhone's OutboxRules in ios/Dreamshift/Outbox.swift):
 * a message that got no answer within the send's budget stays "Not sent" in the chat, is kept on the phone across an
 * app restart, and goes out again by itself once the connection is back. All three apps run every case of
 * web/outbox.cases.json (OutboxRulesTest): change them together.
 *
 * - A kept message settles (leaves the outbox) when the task's chat shows its copy: a message of mine with the same
 *   text that is newer than the newest event the chat had when I sent it (`after`, the service's clock). Each copy
 *   settles one message, oldest first.
 * - It goes out again by itself only when it is "Not sent", the connection is back, the chat was loaded after that
 *   (so a copy that did arrive settles it first, and it is never sent twice), no try of it ran since the
 *   connection came back (an automatic try, or the send itself failing on this connection: it waits for the next
 *   reconnect, no loop), and it is at most a day old. It goes with its own Idempotency-Key.
 * - A refusal of the service (its own error answer) never goes in: that text goes back into the reply box as before.
 */
object OutboxRules {
    /** A message older than this goes out again only by the person's Retry. */
    const val AUTO_RESEND_MS = 24L * 60 * 60 * 1000

    /** What the rule reads of a kept message. `person`: its author in a team task, null with one person on the
     *  service; `after`: the time of the newest event the chat had when it was sent (the service's clock), -1: none. */
    data class Msg(val text: String, val person: String?, val after: Double)

    /** The part of a chat event the rule reads. */
    data class Event(val kind: String, val by: String?, val text: String?, val at: Double, val person: String?)

    enum class State(val id: String) { SENDING("sending"), FAILED("failed"), SENT("sent"); companion object { fun of(id: String) = entries.first { it.id == id } } }

    /** Where the connection stands for one kept message: `online` the service answers, `loadedSince` the task's chat
     *  was loaded after the connection came back, `triedSince` a try of it ran since then (an automatic one, or it
     *  became "Not sent" on this connection). */
    data class Ctx(val now: Long, val online: Boolean, val loadedSince: Boolean, val triedSince: Boolean)

    // Only a whole head counts: a sentence that starts with the same words is a new message.
    private val ADDED = listOf(Attachments.MARKER, Picks.HEAD, Picks.OLD_HEAD).map { "\n\n$it\n" }

    /** The service's copy of a kept message. */
    fun isEcho(m: Msg, e: Event): Boolean {
        if (e.kind != "user" || e.by != "person" || e.at <= m.after) return false
        if (m.person != null && e.person != m.person) return false
        val t = m.text.trim()
        if (t.isEmpty()) return false
        val text = e.text.orEmpty()
        return text.trim() == t || ADDED.any { text.startsWith(t + it) }
    }

    /** The kept messages the chat does not show yet (their indexes, in order): each copy settles one, oldest first. */
    fun stillKept(msgs: List<Msg>, events: List<Event>): List<Int> {
        val used = HashSet<Int>()
        val left = ArrayList<Int>()
        msgs.forEachIndexed { i, m ->
            val at = events.indices.firstOrNull { j -> j !in used && isEcho(m, events[j]) }
            if (at != null) used += at else left += i
        }
        return left
    }

    /** Send this kept message again now, by itself. `at`: when it was first sent (this phone's clock). */
    fun resendNow(at: Long, state: State, c: Ctx): Boolean =
        state == State.FAILED && c.online && c.loadedSince && !c.triedSince && c.now - at <= AUTO_RESEND_MS
}
