package dev.taskdesk.mobile

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import java.net.IDN
import java.net.URI
import java.net.URLEncoder
import kotlin.math.*

/** Only ordinary web addresses go directly into the WebView. A Dreamshift link goes through Previews.resolve. */
fun previewAddress(input: String): String? {
    val s = DeepLink.canonical(input.trim()) // `dreamshift://netshare/…` too
    if (s.isEmpty()) return null
    if (s.startsWith("taskdesk://netshare/") || s.startsWith("/local-browser/") || s.startsWith("/preview/")) return s
    if (s.startsWith('/') || s.startsWith("~/")) return null
    val address = Omnibox.addressOrSearch(s) ?: return null
    if (!Omnibox.looksLikeUrl(s)) return address // a search page
    // URI reads no host with letters outside ASCII (müller.de): it gets the host's xn-- form; and none of the characters
    // it refuses in a pasted address ("?q=a b", "a|b", a bare %): encoded, as a browser and iOS's URL do.
    return runCatching { URI(uriSafe(address.replace(HOST) { it.groupValues[1] + IDN.toASCII(it.groupValues[2]) })) }.getOrNull()?.takeIf { it.host != null && it.userInfo == null }?.toString()
}

private val HOST = Regex("""^(https?://)([^/:?#@\[]+)""", RegexOption.IGNORE_CASE)
/** What java.net.URI refuses but a browser encodes: spaces (also Unicode ones), control characters, " < > \\ ^ ` { | },
 *  a % that starts no %XX, and after the host [ ] and every # after the first. Percent-encoded as UTF-8; tabs and line
 *  breaks are dropped, as a browser does with a pasted address; everything else stays as it is. */
private fun uriSafe(raw: String): String {
    val s = raw.replace(Regex("[\t\r\n]"), "")
    val pathAt = s.indexOf("://").let { at -> if (at < 0) 0 else s.indexOfAny(charArrayOf('/', '?', '#'), at + 3).let { if (it < 0) s.length else it } }
    val out = StringBuilder()
    var hashes = 0
    var i = 0
    while (i < s.length) {
        val cp = s.codePointAt(i)
        val hex = { k: Int -> k < s.length && s[k] in "0123456789abcdefABCDEF" }
        if (cp == '#'.code) hashes++
        val refused = if (cp == '%'.code) !(hex(i + 1) && hex(i + 2))
        else Character.isWhitespace(cp) || Character.isSpaceChar(cp) || Character.isISOControl(cp) || (cp < 128 && "\"<>\\^`{|}".indexOf(cp.toChar()) >= 0) ||
            (i >= pathAt && (cp == '['.code || cp == ']'.code || (cp == '#'.code && hashes > 1)))
        if (refused) String(Character.toChars(cp)).toByteArray(Charsets.UTF_8).forEach { out.append('%').append("%02X".format(it.toInt() and 0xFF)) }
        else out.appendCodePoint(cp)
        i += Character.charCount(cp)
    }
    return out.toString()
}

/** What ↵ in an address bar opens: the rule of web/omnibox.ts (`addressOrSearch`, `looksLikeUrl`, `numberLike`,
 *  `foreignScheme`); web, iOS and Android all run the cases of web/omnibox.cases.json. null: nothing, or a foreign scheme. */
object Omnibox {
    private val SCHEME = Regex("""^[a-z][a-z0-9+.-]*://""", RegexOption.IGNORE_CASE)
    private val WEB = Regex("""^https?://""", RegexOption.IGNORE_CASE)
    private val FULL_WITH_PATH = Regex("""^https?://[^${Quotes.WS}/?#]+[/?#]""", RegexOption.IGNORE_CASE)
    private val BARE_SCHEME = Regex("""^(javascript|vbscript|data|blob|file|about|view-source|mailto|tel|sms|intent):""", RegexOption.IGNORE_CASE)
    private val LOCAL = Regex("""^(localhost|\[::1])(:[0-9]+)?([/?#]|$)""", RegexOption.IGNORE_CASE)
    private val NAMED = Regex("""^[\p{L}\p{M}\p{N}_-]+(\.[\p{L}\p{M}\p{N}_-]+)+(:[0-9]+)?([/?#]|$)""")
    private val IP = Regex("""^[0-9]{1,3}(\.[0-9]{1,3}){3}(:[0-9]+)?([/?#]|$)""")
    private val HOST_PART = Regex("""^(\[[^]]*]|[^:/?#]*)""")
    private val LOCAL_HOST = Regex("""^(?:(?:[A-Za-z0-9_-]+\.)*localhost|\[::1]|[0-9]{1,3}(?:\.[0-9]{1,3}){3})$""", RegexOption.IGNORE_CASE)

    fun addressOrSearch(q: String): String? {
        val s = q.trim()
        if (s.isEmpty() || foreignScheme(s)) return null
        if (!looksLikeUrl(s)) return searchUrl(s)
        if (WEB.containsMatchIn(s)) return s
        val host = HOST_PART.find(s)?.groupValues?.get(1).orEmpty()
        return (if (LOCAL_HOST.matches(host)) "http://" else "https://") + s
    }

    /** Does the input look like an address rather than words to search for? A host may have letters of any script. A
     *  space makes it words, except after the host of a full http(s) address. */
    fun looksLikeUrl(q: String): Boolean {
        val s = q.trim()
        if (s.isEmpty() || numberLike(s)) return false
        if (s.any { it.isWhitespace() } && !FULL_WITH_PATH.containsMatchIn(s)) return false
        return SCHEME.containsMatchIn(s) || LOCAL.containsMatchIn(s) || NAMED.containsMatchIn(s) || IP.containsMatchIn(s)
    }

    /** A scheme an address bar never opens: one with "//" other than http(s), or one of the few without (javascript:, …).
     *  Words with a colon ("TypeError: x", "site:github.com x") are no scheme. */
    fun foreignScheme(q: String): Boolean {
        val s = q.trim()
        return (SCHEME.containsMatchIn(s) && !WEB.containsMatchIn(s)) || BARE_SCHEME.containsMatchIn(s)
    }

    /** The Google search page for the words, encoded like the web's encodeURIComponent. */
    fun searchUrl(q: String): String = "https://www.google.com/search?q=" + URLEncoder.encode(q.trim(), "UTF-8")
        .replace("+", "%20").replace("%21", "!").replace("%27", "'").replace("%28", "(").replace("%29", ")").replace("%7E", "~")
}

/** A number or a version ("3.14", "1.2.3", "v1.2.3"): dotted, its last label digits only, and no four-part IPv4
 *  address. A site's last label has a letter, so this is words to search for (`numberLike` in web/omnibox.ts). */
internal fun numberLike(s: String): Boolean {
    val host = s.trim().split(Regex("[:/?#]"))[0]
    return Regex("""^[\p{L}\p{M}\p{N}_-]+(\.[\p{L}\p{M}\p{N}_-]+)+$""").matches(host) &&
        Regex("""\.[0-9]+$""").containsMatchIn(host) &&
        !Regex("""^[0-9]{1,3}(\.[0-9]{1,3}){3}$""").matches(host)
}

@Serializable data class BrowserItem(
    val id: String = "", val task: String? = null, val url: String = "", val title: String = "",
    val name: String = "", val state: String = "", val path: String? = null,
    val tool: String = "", val target: String = "", val note: String = "", val n: Int = 0,
    val thumb: String? = null,
)

@Serializable data class PickRect(val x: Float, val y: Float, val w: Float, val h: Float) {
    fun map() = mapOf("x" to x, "y" to y, "w" to w, "h" to h)
    fun crop(width: Int, height: Int): PickRect? {
        val l = (x * width).coerceIn(0f, width.toFloat())
        val t = (y * height).coerceIn(0f, height.toFloat())
        val r = ((x + w) * width).coerceIn(0f, width.toFloat())
        val b = ((y + h) * height).coerceIn(0f, height.toFloat())
        return if (r > l && b > t) PickRect(l, t, r - l, b - t) else null
    }
    companion object {
        fun between(a: Pt, b: Pt) = PickRect(min(a.x, b.x), min(a.y, b.y), abs(a.x - b.x), abs(a.y - b.y))
    }
}
@Serializable data class BrowserPick(val name: String, val selector: String, val rect: PickRect, val url: String = "", val component: String = "")

@Serializable data class BrowserTools(
    val t: String, val id: String? = null, val list: List<BrowserItem> = emptyList(),
    val steps: List<BrowserItem> = emptyList(), val step: BrowserItem? = null, val info: BrowserPick? = null,
    val shot: String? = null, val data: String? = null, val name: String? = null,
) {
    companion object {
        val json = Json { ignoreUnknownKeys = true; coerceInputValues = true; explicitNulls = false; isLenient = true }
    }
}

data class BrowserDraft(val url: String, val image: ByteArray? = null, val pick: BrowserPick? = null, val prompt: String = "") {
    fun message(note: String, path: String?): String {
        fun clean(s: String) = s.replace(Regex("[\\r\\n]+"), " ").take(2048)
        val label = if (path == null) "element" else "[image #1]"
        val text = when {
            pick != null -> buildString {
                append(Picks.HEAD + "\n- " + label + ": " + clean(pick.name))
                append("\n  selector: " + clean(pick.selector) + "\n  page: " + clean(url))
                if (pick.component.isNotBlank()) append("\n  react: " + clean(pick.component))
            }
            image != null -> "Screenshot of " + clean(url)
            else -> ""
        }
        return Attachments.compose(listOf(note.trim(), text).filter { it.isNotBlank() }.joinToString("\n\n"), listOfNotNull(path?.let { it + " (image #1)" }))
    }
}
