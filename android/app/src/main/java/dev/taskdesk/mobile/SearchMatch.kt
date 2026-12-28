package dev.taskdesk.mobile

import java.text.Normalizer

/**
 * One search rule for every list in Dreamshift (docs/search.md), the port of web/search.ts and its fold (kit/lib/fold.mjs): fold, terms, matches, score
 * and highlight. SearchMatchTest runs every case of web/search.cases.json, the same cases the web and the iPhone run;
 * change the three together. Offsets are UTF-16 units (Kotlin strings), like the web's and the iPhone's.
 */
object SearchMatch {
    /** The folded text and, for every UTF-16 unit of it, where its original character starts and ends. */
    class FoldMap(val text: String, val from: IntArray, val to: IntArray)

    /** A highlight: [start, end) in the original text. */
    data class Hit(val start: Int, val end: Int)

    /** Letters that do not come apart under NFD, the final sigma, the apostrophes ’ and ʼ, and Lao and Thai letters also typed as two (kit/lib/fold.mjs SPECIAL). */
    private val SPECIAL = mapOf(
        0xDF to "ss", 0x1E9E to "ss", 0xE6 to "ae", 0xC6 to "ae", 0x153 to "oe", 0x152 to "oe", 0xF8 to "o", 0xD8 to "o",
        0x142 to "l", 0x141 to "l", 0x111 to "d", 0x110 to "d", 0xF0 to "d", 0xD0 to "d", 0xFE to "th", 0xDE to "th",
        0x131 to "i", 0x130 to "i", 0x3C2 to "σ", 0x2019 to "'", 0x2BC to "'",
        0xEB3 to "\u0ECD\u0EB2", 0xEDC to "\u0EAB\u0E99", 0xEDD to "\u0EAB\u0EA1", 0xE33 to "\u0E4D\u0E32",
    )

    /** Lao and Thai "am" with a tone mark: the tone goes before the ring (kit/lib/fold.mjs toneFirst). */
    private val RING_TONE = Regex("([\u0E4D\u0ECD])([\u0E48-\u0E4B\u0EC8-\u0ECB])(?=[\u0E32\u0EB2])")

    /** The combining accents NFD splits off Latin, Greek and Cyrillic letters; only these are dropped. */
    private fun isAccent(u: Int) = u in 0x300..0x36F

    /** Whitespace, the same list on every platform (Kotlin's isWhitespace leaves out the no-break spaces). */
    fun isSpace(u: Int): Boolean =
        u == 0x20 || u in 0x09..0x0D || u == 0x85 || u == 0xA0 || u == 0x1680 || u in 0x2000..0x200A ||
            u == 0x2028 || u == 0x2029 || u == 0x202F || u == 0x205F || u == 0x3000 || u == 0xFEFF

    /** Quote marks that make a phrase: " and the ones a phone keyboard types (“ ” „). */
    private fun isQuote(c: Char) = c == '"' || c == '“' || c == '”' || c == '„'

    /** One character (a code point) folded: accents off, special letters spelled out, lower case. */
    /** One character (a code point, or a half-width katakana with its voicing mark) folded (kit/lib/fold.mjs foldChar):
     *  compatibility forms as their plain letter (NFKD/NFKC), accents off, special letters spelled out, lower case. */
    private fun foldPiece(one: String): String {
        val cp = one.codePointAt(0)
        if (Character.charCount(cp) == one.length) SPECIAL[cp]?.let { return it }
        if (isSpace(cp)) return " "
        // Hangul compatibility jamo (what a Korean keyboard types alone) stay: NFKC would make them conjoining jamo.
        if (cp in 0x3131..0x318E) return one
        val d = Normalizer.normalize(one, Normalizer.Form.NFKD)
        val bare = StringBuilder()
        var removed = false
        var k = 0
        while (k < d.length) {
            val c = d.codePointAt(k)
            if (isAccent(c)) removed = true else bare.appendCodePoint(c)
            k += Character.charCount(c)
        }
        // Without an accent, the composed form: a kana keeps its voicing mark, a Hangul syllable its jamo.
        val base = if (removed) bare.toString() else Normalizer.normalize(one, Normalizer.Form.NFKC)
        val out = StringBuilder()
        k = 0
        while (k < base.length) {
            val c = base.codePointAt(k)
            out.append(SPECIAL[c] ?: String(Character.toChars(c)).lowercase())
            k += Character.charCount(c)
        }
        return out.toString()
    }

    /** `fold` with the way back to the original (kit/lib/fold.mjs foldMap). */
    fun foldMap(original: String, collapseSpaces: Boolean = false): FoldMap {
        val s = RING_TONE.replace(original, "$2$1")
        val text = StringBuilder()
        val from = ArrayList<Int>()
        val to = ArrayList<Int>()
        var i = 0
        while (i < s.length) {
            var cp = s.codePointAt(i)
            var end = i + Character.charCount(cp)
            // Unicode Hangul composition (L + V, then LV + T), retaining the original jamo span.
            val next = s.getOrNull(end)?.code
            if (cp in 0x1100..0x1112 && next != null && next in 0x1161..0x1175) {
                cp = 0xAC00 + ((cp - 0x1100) * 21 + next - 0x1161) * 28
                end++
            }
            val trailing = s.getOrNull(end)?.code
            if (cp in 0xAC00..0xD7A3 && (cp - 0xAC00) % 28 == 0 && trailing != null && trailing in 0x11A8..0x11C2) {
                cp += trailing - 0x11A7
                end++
            }
            // A half-width katakana and its half-width voicing mark (ｶﾞ, ﾊﾟ) are one letter (ガ, パ).
            var piece = String(Character.toChars(cp))
            val mark = s.getOrNull(end)?.code
            if (cp in 0xFF66..0xFF9D && (mark == 0xFF9E || mark == 0xFF9F)) {
                piece += s[end]
                end++
            }
            val out = foldPiece(piece)
            if (out.isEmpty()) {
                // A lone accent: it belongs to the letter before it.
                if (from.isNotEmpty()) {
                    val last = from.last()
                    var k = from.size - 1
                    while (k >= 0 && from[k] == last) { to[k] = end; k-- }
                }
            } else if (collapseSpaces && out == " " && text.lastOrNull() == ' ') {
                to[to.lastIndex] = end
            } else {
                repeat(out.length) { from.add(i); to.add(end) }
                text.append(out)
            }
            i = end
        }
        return FoldMap(text.toString(), from.toIntArray(), to.toIntArray())
    }

    /** Case- and accent-insensitive form (kit/lib/fold.mjs fold). */
    fun fold(s: String): String = foldMap(s).text

    /** The query's terms, folded: split on whitespace; a "quoted phrase" (also “…” or „…“) is one term. */
    fun terms(q: String): List<String> {
        val f = fold(q)
        val out = ArrayList<String>()
        var i = 0
        while (i < f.length) {
            val c = f[i]
            if (c == ' ') { i++; continue }
            if (isQuote(c)) {
                var j = i + 1
                while (j < f.length && !isQuote(f[j])) j++
                val phrase = f.substring(i + 1, j).split(' ').filter { it.isNotEmpty() }.joinToString(" ")
                if (phrase.isNotEmpty()) out.add(phrase)
                i = j + 1
                continue
            }
            var j = i
            while (j < f.length && f[j] != ' ' && !isQuote(f[j])) j++
            out.add(f.substring(i, j))
            i = j
        }
        return out
    }

    /** Whether `term` occurs in `text` where a word starts: at the start or after a non-letter, non-digit. */
    private fun startsWord(text: String, term: String): Boolean {
        var i = text.indexOf(term)
        while (i >= 0) {
            if (i == 0 || !Character.isLetterOrDigit(text[i - 1])) return true
            i = text.indexOf(term, i + 1)
        }
        return false
    }

    /** Whether every term of `q` is in at least one of the fields, in any order. An empty query matches everything. */
    fun matches(fields: List<String?>, q: String): Boolean = matchesTerms(fields, terms(q))

    fun matchesTerms(fields: List<String?>, t: List<String>): Boolean {
        if (t.isEmpty()) return true
        val fs = fields.map { foldMap(it.orEmpty(), collapseSpaces = true).text }
        return t.all { w -> fs.any { it.contains(w) } }
    }

    fun matches(field: String, q: String): Boolean = matches(listOf(field), q)

    /**
     * How well a row matches, lower is better; null when it does not (web/search.ts score): 0 the first field is the
     * query, 1 it starts with it, 2 every term starts a word of the first field, 3 every term is in the first field,
     * 4 every term starts a word of some field, 5 found anywhere. An empty query scores 0.
     */
    fun score(fields: List<String?>, q: String): Int? {
        val t = terms(q)
        if (t.isEmpty()) return 0
        val fs = fields.map { foldMap(it.orEmpty(), collapseSpaces = true).text }
        if (!t.all { w -> fs.any { it.contains(w) } }) return null
        val first = fs.firstOrNull().orEmpty()
        val whole = t.joinToString(" ")
        val flat = first.split(' ').filter { it.isNotEmpty() }.joinToString(" ")
        if (flat == whole) return 0
        if (flat.startsWith(whole)) return 1
        if (t.all { startsWord(first, it) }) return 2
        if (t.all { first.contains(it) }) return 3
        if (t.all { w -> fs.any { startsWord(it, w) } }) return 4
        return 5
    }

    fun score(field: String, q: String): Int? = score(listOf(field), q)

    /** Where the terms of `q` are in `text`: merged [start, end) ranges of the original text, in order. */
    fun highlight(text: String, q: String): List<Hit> {
        val t = terms(q)
        if (t.isEmpty() || text.isEmpty()) return emptyList()
        val m = foldMap(text, collapseSpaces = true)
        val found = ArrayList<Hit>()
        for (w in t) {
            var i = m.text.indexOf(w)
            while (i >= 0) {
                found.add(Hit(m.from[i], m.to[i + w.length - 1]))
                i = m.text.indexOf(w, i + w.length)
            }
        }
        found.sortWith(compareBy<Hit> { it.start }.thenBy { it.end })
        val out = ArrayList<Hit>()
        for (r in found) {
            val last = out.lastOrNull()
            if (last != null && r.start <= last.end) out[out.size - 1] = Hit(last.start, maxOf(last.end, r.end))
            else out.add(r)
        }
        return out
    }

    /** The rows that match, in their own order (chats, to-dos, the archive). */
    fun <T> filter(items: List<T>, q: String, fields: (T) -> List<String?>): List<T> {
        val t = terms(q)
        return if (t.isEmpty()) items else items.filter { matchesTerms(fields(it), t) }
    }

    /** The rows that match, best first; equal scores keep their order (pickers). */
    fun <T> rank(items: List<T>, q: String, fields: (T) -> List<String?>): List<T> {
        if (terms(q).isEmpty()) return items
        return items.mapIndexedNotNull { i, it -> score(fields(it), q)?.let { s -> Triple(it, s, i) } }
            .sortedWith(compareBy<Triple<T, Int, Int>> { it.second }.thenBy { it.third })
            .map { it.first }
    }

    /** A search that names one pull request (web/prs.ts `PrQuery`). */
    data class PrQuery(val num: Int, val repo: String? = null, val name: String? = null)

    private val PR_URL = Regex("https?://github\\.com/([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]+)/pull/([0-9]+)", RegexOption.IGNORE_CASE)
    private val PR_REF = Regex("^(?:(?:([A-Za-z0-9_.-]+)/)?([A-Za-z0-9_.-]+))?#([0-9]{1,7})$")
    private val PR_NUM = Regex("^([0-9]{1,7})$")

    /**
     * A search that names one pull request (web/prs.ts `prQuery`): "123", "#123", "repo#123", "owner/repo#123" or the
     * PR's link; null for any other text. The chat list finds a chat by the PRs its chat names (`TaskItem.prs`,
     * "owner/repo#123" in lower case) as well as by its words, like the web's sidebar search. The `pr` cases of
     * web/search.cases.json.
     */
    fun prQuery(q: String): PrQuery? {
        val s = q.trim()
        PR_URL.find(s)?.let { m ->
            val num = m.groupValues[3].toIntOrNull() ?: return null
            return PrQuery(num, repo = "${m.groupValues[1]}/${m.groupValues[2]}".lowercase())
        }
        PR_REF.find(s)?.let { m ->
            val num = m.groupValues[3].toIntOrNull() ?: return null
            val owner = m.groupValues[1].ifEmpty { null }
            val name = m.groupValues[2].ifEmpty { null }
            return if (owner != null && name != null) PrQuery(num, repo = "$owner/$name".lowercase()) else PrQuery(num, name = name?.lowercase())
        }
        return PR_NUM.find(s)?.groupValues?.get(1)?.toIntOrNull()?.let { PrQuery(it) }
    }

    /** Whether one of the chat's PRs is the one searched for (web/prs.ts `hasPr`). */
    fun hasPr(prs: List<String>?, q: PrQuery): Boolean = prs.orEmpty().any { p ->
        val at = p.lastIndexOf('#')
        if (at < 0 || p.substring(at + 1).toIntOrNull() != q.num) return@any false
        val repo = p.substring(0, at)
        when {
            q.repo != null -> repo == q.repo
            q.name != null -> repo.endsWith("/${q.name}")
            else -> true
        }
    }

    /** A chat found by the search text: by its words (`fields`, the search's `terms`) or, for a text that names a PR, by its PRs. */
    fun chatHit(fields: List<String?>, prs: List<String>?, terms: List<String>, pr: PrQuery?): Boolean =
        matchesTerms(fields, terms) || (pr != null && hasPr(prs, pr))
}
