package dev.taskdesk.mobile

/**
 * Card parts: how a card's markdown turns into controls (web/cardparts.ts): a line that is only one link is a link row
 * with Open, a numbered list is steps, a quote that starts with [!WARNING] (NOTE, TIP, IMPORTANT, CAUTION) is a
 * callout, any other quote a text with Copy; `fields` is a small form. The same rules as the web and the iPhone: all
 * three run the cases of web/cardparts.cases.json (CardPartsTest).
 */
object CardParts {
    data class LinkLine(val url: String, val label: String)

    private const val URL = "https?://(?:[^\\s<>`()\\[\\]]|\\([^\\s<>`()\\[\\]]*\\)){1,1999}(?:\\([^\\s<>`()\\[\\]]*\\)|[^\\s<>`()\\[\\].,;:!?'\"])"
    private val BARE = Regex("^($URL)$")
    private val ANGLE = Regex("^<(https?://[^\\s<>`]{1,2000})>$")
    private val MDLINK = Regex("^\\[([^\\]\\n`]{1,160})\\]\\((https?://(?:[^\\s<>`()]|\\([^\\s<>`()]*\\)){1,2000})\\)$")
    private val ALERT = Regex("^\\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\\][ \\t]*(?:\\n|$)", RegexOption.IGNORE_CASE)

    /** The link row of one line's markdown (only one link, nothing else), or null. */
    fun linkLine(src: String): LinkLine? {
        val s = src.trim()
        (BARE.find(s) ?: ANGLE.find(s))?.let { return LinkLine(it.groupValues[1], "") }
        MDLINK.find(s)?.let { m ->
            val label = m.groupValues[1].trim()
            return LinkLine(m.groupValues[2], if (label == m.groupValues[2]) "" else label)
        }
        return null
    }

    private fun hostOf(url: String): String? = runCatching { java.net.URI(url).host }.getOrNull()

    /** Host and path under a link row's label, without "www." and the query. */
    fun linkPlace(url: String): String {
        val u = runCatching { java.net.URI(url) }.getOrNull() ?: return url
        val host = u.host ?: return url
        var path = u.path.orEmpty()
        if (path == "/") path = "" else if (path.endsWith("/")) path = path.dropLast(1)
        return host.removePrefix("www.") + path
    }

    /** Second-level labels that are part of a country's suffix (co.uk, com.au, ac.jp), not a site's name; the same
     *  list as the web and the iPhone. A short name alone is not enough: web.de, gmx.de and x.ai are sites. */
    private val suffixSecond = setOf("ac", "co", "com", "edu", "gob", "gov", "ltd", "mil", "ne", "net", "nhs", "or", "org", "plc", "sch")

    /** The site's own name: "stripe" for dashboard.stripe.com, "bbc" for www.bbc.co.uk, "gmx" for mail.gmx.de. */
    fun siteOf(url: String): String {
        val host = hostOf(url)?.removePrefix("www.") ?: return ""
        val parts = host.split('.')
        if (parts.size < 2 || parts.last().all { it.isDigit() }) return host
        val i = if (parts.size >= 3 && parts[parts.size - 2] in suffixSecond && parts.last().length == 2) parts.size - 3 else parts.size - 2
        return parts[i]
    }

    /** The label a link row shows: the link's own, else the site's name ("Stripe"). */
    fun rowLabel(line: LinkLine): String {
        if (line.label.isNotEmpty()) return line.label
        val site = siteOf(line.url)
        if (site.isEmpty()) return linkPlace(line.url)
        return if (site.first().isLetter() && '.' !in site) site.replaceFirstChar { it.uppercase() } else site
    }

    /** A quote's callout kind ("warning", …; its first line is "[!WARNING]") and the text after it, or null. */
    fun calloutOf(text: String): Pair<String, String>? {
        val t = text.trimStart()
        val m = ALERT.find(t) ?: return null
        return m.groupValues[1].lowercase() to t.substring(m.value.length).trim()
    }

    /** The message a card's form sends: one "label: value" line per field (several lines indented below the label). */
    fun fieldsReply(labels: List<String>, values: List<String>): String = labels.mapIndexed { i, label ->
        val v = values.getOrNull(i).orEmpty().trim()
        when {
            v.isEmpty() -> "$label: (left empty)"
            '\n' in v -> "$label:\n" + v.split('\n').joinToString("\n") { "  $it" }
            else -> "$label: $v"
        }
    }.joinToString("\n")

    /** Dictated words come in at the end of what a form field holds (web voicetext.ts appendSaid). */
    fun appendSaid(saved: String, said: String): String = if (saved.isBlank()) said.trim() else saved.trimEnd() + " " + said.trim()

    /** An option's reply with the form's filled values in front (web cardparts.ts replyWithFields): a pick sends what
     *  was typed into the fields too. */
    fun replyWithFields(labels: List<String>, values: List<String>, reply: String): String {
        val filled = labels.indices.filter { values.getOrNull(it).orEmpty().isNotBlank() }
        if (filled.isEmpty()) return reply
        return fieldsReply(filled.map { labels[it] }, filled.map { values[it] }) + "\n" + reply
    }

        private val QUOTE_PREFIX = Regex("^(?:>\\s*)+")
    private val LIST_PREFIX = Regex("^(?:[-*+•]|\\d{1,3}[.)])\\s+")

    /** URLs already shown as link rows in a card's markdown (trailing slash stripped), so link chips do not repeat them. */
    fun linkRowUrls(vararg texts: String?): Set<String> {
        val out = linkedSetOf<String>()
        for (t in texts) {
            if (t.isNullOrEmpty()) continue
            var fence = false
            for (raw in t.replace("\r\n", "\n").split('\n')) {
                val s = raw.trim()
                if (s.startsWith("```") || s.startsWith("~~~")) { fence = !fence; continue }
                if (fence) continue
                val line = s.replace(QUOTE_PREFIX, "").replace(LIST_PREFIX, "")
                linkLine(line)?.let { out += it.url.removeSuffix("/") }
            }
        }
        return out
    }

    /** Links not already shown as link rows in the card's own text. */
    fun <T> extraLinks(links: List<T>, urlOf: (T) -> String, vararg texts: String?): List<T> {
        if (links.isEmpty()) return links
        val shown = linkRowUrls(*texts)
        return if (shown.isEmpty()) links else links.filter { urlOf(it).removeSuffix("/") !in shown }
    }
}
