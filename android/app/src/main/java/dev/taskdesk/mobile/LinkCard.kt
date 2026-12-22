package dev.taskdesk.mobile

import dev.taskdesk.mobile.api.ChatEvent

/**
 * The card of a page the agent opened or a visual it made (activity rows `page` and `widget`): the rules of
 * web/linkcard.ts (`linkCardOf`), checked by the same cases (web/linkcard.cases.json, LinkCardTest). Pure.
 */
data class LinkCard(val kind: Kind, val title: Words, val sub: Words, /** what Open opens; null: nothing yet */ val url: String?) {
    enum class Kind { PAGE, WIDGET }

    /** A text to translate (`key` with `vars`) or one that reads the same in every language (`text`). */
    sealed interface Words {
        data class Key(val key: String, val vars: Map<String, String> = emptyMap()) : Words
        data class Text(val text: String) : Words
        fun shown(t: ToolTr = ToolGroups.appTr): String = when (this) {
            is Key -> t(key, vars)
            is Text -> text
        }
    }

    companion object {
        /** The longest title a card shows. */
        const val TITLE_MAX = 120
        private val WEB = Regex("^(https?)://([^/?#@]*@)?([^/?#:]+)(:\\d+)?([/?#].*)?$", RegexOption.IGNORE_CASE)
        private fun bad(s: String) = s.any { it.code < 0x20 || it.code == 0x7F || it.isWhitespace() }
        private fun clean(s: String?) = s.orEmpty().trim().split(Regex("\\s+")).filter { it.isNotEmpty() }.joinToString(" ")
        private fun cut(s: String): String {
            val cps = s.codePoints().toArray()
            return if (cps.size <= TITLE_MAX) s else String(cps, 0, TITLE_MAX - 1).trimEnd() + "…"
        }

        /** A web page's address (http or https) and its host, or null. */
        fun web(raw: String?): Pair<String, String>? {
            val s = raw.orEmpty().trim()
            if (s.isEmpty() || bad(s)) return null
            val m = WEB.matchEntire(s) ?: return null
            val host = m.groupValues[3].takeIf { it.isNotEmpty() } ?: return null
            return s to host.lowercase() + m.groupValues[4]
        }

        /** The card of a `page` or `widget` activity, or null (any other event, or a page without a web address). */
        fun of(kind: String?, act: String?, url: String?, label: String?, title: String?, where: String?): LinkCard? {
            if (kind != "activity") return null
            return when (act) {
                "page" -> {
                    val (address, host) = web(url) ?: return null
                    val l = cut(clean(label))
                    LinkCard(Kind.PAGE, Words.Text(l.ifEmpty { host }),
                        Words.Key(if (where == "browser") "{host}, opened in the browser" else "{host}, opened in the preview", mapOf("host" to host)), address)
                }
                "widget" -> {
                    val t = cut(clean(title))
                    val s = url.orEmpty().trim()
                    val open = if ((s.startsWith("/local-browser/") || s.startsWith("/preview/")) && !bad(s)) s else web(s)?.first
                    LinkCard(Kind.WIDGET, if (t.isEmpty()) Words.Key("Visual") else Words.Text(t), Words.Key("Visual made by the agent"), open)
                }
                else -> null
            }
        }

        fun of(e: ChatEvent): LinkCard? = of(e.kind, e.act, e.url, e.label, e.title, e.where)
    }
}
