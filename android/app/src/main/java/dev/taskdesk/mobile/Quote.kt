package dev.taskdesk.mobile

import dev.taskdesk.mobile.api.ChatEvent

/** A quoted earlier message: whose ("the agent's message", "my message", "Alice's message") and its first lines. */
data class Quote(val who: String, val excerpt: String) {
    /** The name above the quote block: "Agent", "You" or the person's name (web QuoteBlock), in the app's language. */
    val label: String
        get() = when (who) {
            "the agent's message" -> tr("Agent")
            "my message" -> tr("You")
            else -> who.removeSuffix("'s message")
        }
}

/**
 * Reply to one earlier message, like WhatsApp's reply: web/quote.ts written again here (`ios/Dreamshift/Quote.swift` too).
 * The quote is part of the message's text:
 *
 *     [Replying to the agent's message]
 *     > first line of that message
 *
 *     The person's own text
 *
 * Every case of web/quote.cases.json runs in QuoteTest. Change them together. Pure, tested.
 */
object Quotes {
    const val LINES = 4
    const val CHARS = 280

    // `\z`: the end of the text only (JavaScript's `$` without the m flag), never before a last line break.
    private val HEAD = Regex("""^\[Replying to ([^\]\n]{1,80})\]\n((?:>[^\n]*(?:\n|\z))+)\n?""")
    // JavaScript's \s (Unicode spaces too), spelled out: the JVM's \s is ASCII only, and Android's ICU refuses `(?U)`.
    // For a regex character class (BrowserTools.kt uses it too).
    const val WS = """\s\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF"""
    private val SPACES = Regex("[$WS]+")
    private val LAST_WORD = Regex("[$WS]+[^$WS]*\\z")

    // Elements picked in the local browser (web picker.ts PICKED_HEADS): never part of a quote, either wording.
    private val PICKED = listOf(Picks.HEAD, Picks.OLD_HEAD)

    /** The person's text without the quote it starts with and without the attached files' list. */
    private fun ownText(text: String): String {
        var body = withoutFiles(text)
        for (h in PICKED) {
            if (body.startsWith(h)) { body = ""; break }
            val i = body.indexOf("\n$h")
            if (i >= 0) { body = body.substring(0, i); break }
        }
        return split(body).second.trim()
    }

    /** The text without the attached files' list (its header and "- path" lines); a voice message's transcript comes after it. */
    private fun withoutFiles(text: String): String {
        val i = text.indexOf(Attachments.MARKER)
        if (i < 0) return text
        val rest = text.substring(i + Attachments.MARKER.length).split("\n")
        var n = 1
        while (n < rest.size && rest[n].startsWith("- ")) n++
        return text.substring(0, i) + rest.drop(n).joinToString("\n")
    }

    /** The short quote of a message's text: its first lines, without code fences, the file list or an older quote. */
    fun excerptOf(text: String): String {
        val lines = ownText(text).split("\n").map { it.replace(SPACES, " ").trim() }.filter { it.isNotEmpty() && !it.startsWith("```") }
        var out = lines.take(LINES).joinToString("\n")
        var cut = lines.size > LINES
        if (out.length > CHARS) {
            // Never half an emoji: a cut right after the first half of a surrogate pair goes one unit earlier (web/quote.ts).
            val end = if (Character.isHighSurrogate(out[CHARS - 1])) CHARS - 1 else CHARS
            out = out.substring(0, end).replace(LAST_WORD, "")
            cut = true
        }
        return if (cut) out.trimEnd() + " …" else out
    }

    /** The message to send: the quote first, then the person's text (the file list comes after). */
    fun withQuote(text: String, quote: Quote?): String {
        if (quote == null || quote.excerpt.isBlank()) return text
        val lines = quote.excerpt.split("\n").joinToString("\n") { "> $it".trimEnd() }
        return "[Replying to ${quote.who}]\n$lines\n\n$text"
    }

    /** A message's quote and the rest of its text; the quote is null when it answers no earlier message. */
    fun split(text: String): Pair<Quote?, String> {
        val m = HEAD.find(text) ?: return null to text
        val excerpt = m.groupValues[2].removeSuffix("\n").split("\n").joinToString("\n") { it.replace(Regex("^> ?"), "") }
        return Quote(m.groupValues[1], excerpt) to text.substring(m.range.last + 1)
    }

    /** Whose message, in the words the agent reads. `me`: the person who replies. */
    fun whoOf(kind: String, by: String?, person: String?, me: String?, nameOf: (String) -> String = { it }): String {
        if (kind != "user") return "the agent's message"
        if (by == "coordinator") return "the coordinator's message"
        if (person == null || person == me) return "my message"
        return "${nameOf(person)}'s message"
    }

    /**
     * The newest of `events` whose excerpt is this quote's: where a tap on a quote goes. `reply`: the id of the message
     * that carries the quote. A reply quotes only what came before it, so the search stops at the reply: a later message
     * with the same words, or the reply itself, is never its source. A reply not in `events` (not sent yet) comes after
     * all of them (web sourceOf).
     */
    fun sourceOf(events: List<ChatEvent>, quote: Quote, reply: String? = null): ChatEvent? {
        val at = if (reply == null) -1 else events.indexOfFirst { it.id == reply }
        return events.subList(0, if (at >= 0) at else events.size).lastOrNull { excerptOf(it.text.orEmpty()) == quote.excerpt }
    }

    /** The messages a reply can quote: the agent's and the people's (no picks, no system lines, no empty ones). */
    fun quotable(e: ChatEvent, picks: Set<String>): Boolean =
        e.hidden == null && (e.kind == "assistant" || (e.kind == "user" && e.by != "system" && e.by != "orchestrator" && e.id !in picks)) &&
            excerptOf(e.text.orEmpty()).isNotEmpty()
}
