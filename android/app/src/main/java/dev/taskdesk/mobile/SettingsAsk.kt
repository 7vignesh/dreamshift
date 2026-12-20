package dev.taskdesk.mobile

import kotlinx.serialization.Serializable

/**
 * An agent's Settings page for its chat (`ui` open_local_browser with url "#/settings/<section>", server/tools.ts). The
 * desktop app and the web open it beside the chat; here it opens over the chat as that Settings page, once, when the chat
 * is open (MainActivity's ChatRoute). The server keeps the newest one on the task (`settingsAsk`), so an ask for another
 * chat waits there until the person opens that chat; this phone keeps per task the time of the one it opened last
 * (`seen`), and asks from before it kept track (`since`) count as opened, so old chats do not all open Settings. The
 * pure parts (`page`, `opens`) run the cases of web/settingsask.cases.json (SettingsAskTest; the web and the iPhone run
 * the same).
 */
object SettingsAsk {
    /** The task's ask (server Task.settingsAsk). `person`: on a shared server, the owner it is for. */
    @Serializable data class Ask(val url: String = "", val at: Double = 0.0, val person: String? = null)

    /** Old section ids (web/route.ts RENAMED): the id they have now. */
    private val renamed = mapOf("iphone" to "phone", "github" to "connector-github", "home-ip" to "residential-ip", "browser-sites" to "residential-ip")

    /** The web's pages inside a section and its old ids: the section whose page the phone opens for them. */
    private val within = mapOf(
        "features" to "app", "reports" to "care",
        "phone" to "places", "add-phone" to "places", "network" to "places", "load" to "places",
        "logins" to "connectors", "folders" to "connectors", "providers" to "accounts", "import" to "mac",
        "whatsapp" to "chats", "telegram" to "chats", "slack" to "chats", "discord" to "chats", "email" to "chats",
        "residential-ip" to "browser", "browser-signout" to "browser",
    )

    private val word = Regex("^[A-Za-z0-9_-]+$")

    /** The Settings page for an address: a section id of SettingsTree (or the profile); null: Settings' main page. */
    fun page(url: String): String? {
        if (!url.startsWith("#/settings")) return null
        val rest = url.removePrefix("#/settings")
        if (rest.isNotEmpty() && !rest.startsWith("/")) return null
        val parts = rest.split("/").drop(1)
        if (parts.any { it.isNotEmpty() && !word.matches(it) }) return null
        val raw = parts.firstOrNull().orEmpty()
        val id = renamed[raw] ?: raw
        val to = within[id] ?: id
        if (to == SettingsTree.profile.id) return to
        return to.takeIf { s -> SettingsTree.sections.any { it.id == s } }
    }

    /** Whether this phone opens the ask now: one for this person, newer than the one it opened last and than `since`. */
    fun opens(ask: Ask?, me: String?, seen: Double?, since: Double): Boolean {
        if (ask == null || ask.url.isEmpty()) return false
        if (ask.person != null && ask.person != me) return false
        return ask.at > maxOf(seen ?: 0.0, since)
    }

    private fun prefs(ctx: android.content.Context) = ctx.applicationContext.getSharedPreferences("settingsAsk", 0)

    /** When this phone first kept track of asks (set once). */
    fun since(ctx: android.content.Context): Double {
        val pr = prefs(ctx)
        if (!pr.contains("since")) pr.edit().putLong("since", System.currentTimeMillis()).apply()
        return pr.getLong("since", 0L).toDouble()
    }

    fun seen(ctx: android.content.Context, task: String): Double? = prefs(ctx).let { if (it.contains("t.$task")) it.getLong("t.$task", 0L).toDouble() else null }

    /** The task's ask was opened: its time counts as seen (never back to an older one). */
    fun mark(ctx: android.content.Context, task: String, at: Double) {
        if (at <= (seen(ctx, task) ?: 0.0)) return
        prefs(ctx).edit().putLong("t.$task", at.toLong()).apply()
    }
}
