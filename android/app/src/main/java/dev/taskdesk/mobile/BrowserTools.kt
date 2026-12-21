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
    val address = when {
        Regex("^https?://", RegexOption.IGNORE_CASE).containsMatchIn(s) -> s
        Regex("""^[\p{L}\p{M}\p{N}_-]+(\.[\p{L}\p{M}\p{N}_-]+)+(:\d+)?([/?#]\S*)?$""").matches(s) && !numberLike(s) -> "https://$s"
        Regex("""^[a-zA-Z][\w+.-]*:""").containsMatchIn(s) -> return null
        else -> return "https://www.google.com/search?q=" + URLEncoder.encode(s, "UTF-8")
    }
    // URI reads no host with letters outside ASCII (müller.de): it gets the host's xn-- form.
    return runCatching { URI(address.replace(HOST) { it.groupValues[1] + IDN.toASCII(it.groupValues[2]) }) }.getOrNull()?.takeIf { it.host != null && it.userInfo == null }?.toString()
}

private val HOST = Regex("""^(https?://)([^/:?#@]+)""", RegexOption.IGNORE_CASE)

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
