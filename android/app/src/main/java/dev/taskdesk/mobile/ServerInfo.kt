package dev.taskdesk.mobile

import dev.taskdesk.mobile.api.MeshSwitchFacts
import dev.taskdesk.mobile.api.ServerUpdate
import dev.taskdesk.mobile.api.VersionInfo

/**
 * The server's state in a few words: web/serverinfo.ts, the same cases (web/serverinfo.cases.json) run by
 * ServerInfoTest here and the iPhone's ServerInfoTests. Change them together.
 */
object ServerInfo {
    /** `tone`: ok | now | warn. */
    data class Label(val text: String, val tone: String)

    /** The update state as a badge, in the app's language. */
    fun updateLabel(s: ServerUpdate?): Label? = updateLabelEn(s)?.let { it.copy(text = tr(it.text)) }

    /** The same in English (the words the rules compare; updateLabel translates). */
    private fun updateLabelEn(s: ServerUpdate?): Label? {
        if (s == null) return null
        if (!s.installed) return Label("Not set up", "warn") // i18n-ignore
        if (s.pending == true) return Label("Starting…", "now") // i18n-ignore
        return when (s.state) {
            "updating" -> Label("Updating…", "now") // i18n-ignore
            "waiting" -> Label("New version waits", "now") // i18n-ignore
            "failed" -> Label("Last update failed", "warn") // i18n-ignore
            "off" -> Label("Paused", "warn") // i18n-ignore
            else -> Label("Up to date", "ok") // i18n-ignore
        }
    }

    fun behindLabel(commits: Int?): String? {
        val n = commits ?: 0
        if (n <= 0) return null
        return if (n == 1) tr("{n} change behind", "n" to n) else tr("{n} changes behind", "n" to n)
    }

    /** The Updates row's badge (web/serverinfo.ts updateBadge): the update state, and when the server says it is up to
     *  date or paused but a newer version of its channel is out, how far it is behind instead. */
    fun updateBadge(update: ServerUpdate?, behind: Int?): Label? {
        val u = updateLabelEn(update)
        if (u != null && (u.text == "Up to date" || u.text == "Paused")) behindLabel(behind)?.let { return Label(it, "now") } // i18n-ignore: the English the rules compare
        return u?.let { it.copy(text = tr(it.text)) }
    }

    /** Update now only when it has something to do (web/serverinfo.ts updateNowLabel): a new version waits for working
     *  chats, the last update failed, or a newer version of the channel is out. Its label; null: no button (up to
     *  date, not set up, or an update already runs). */
    fun updateNowLabel(update: ServerUpdate?, behind: Int?): String? {
        val u = update ?: return null
        if (!u.installed || u.pending == true || u.state == "updating") return null
        if (u.state == "waiting") return tr("Update now, chats resume")
        if (u.state == "failed") return tr("Try again")
        return if ((behind ?: 0) > 0) tr("Update now") else null
    }

    fun summary(offline: Boolean, update: ServerUpdate?, behind: VersionInfo.Behind?): String {
        if (offline) return tr("Offline")
        val u = updateLabelEn(update)
        if (u != null && u.text !in setOf("Up to date", "Not set up", "Paused")) return tr(u.text)
        if (behind?.stale == true) return behindLabel(behind.commits) ?: tr("Connected")
        return tr("Connected")
    }

    /** An app's version as every app shows it (web/serverinfo.ts appVersionLabel): the Dreamshift version, the same on
     *  every platform, and the build that counts up: "0.3.3 (build 195)". */
    fun appVersion(version: String?, build: String?): String? {
        if (version.isNullOrEmpty()) return null
        if (build.isNullOrEmpty()) return version
        return tr("{version} (build {build})", "version" to version, "build" to build)
    }

    /** The server's version (web/serverinfo.ts serverVersionLabel): the Dreamshift version and the commit it runs. */
    fun serverVersion(version: String?, commit: String?): String? {
        val c = commit?.take(7) ?: ""
        if (version.isNullOrEmpty()) return c.ifEmpty { null }
        return if (c.isEmpty()) version else "$version · $c"
    }

    /** The one command that sets the Dreamshift network up on a server (web/serverinfo.ts MESH_COMMAND). */
    const val MESH_COMMAND = "sudo /opt/taskdesk-deploy/scripts/server/mesh.sh"
    data class MeshNotice(val title: String, val text: String, val command: String?)

    /** The admins' notice at the top of the list about the server's automatic switch to the Dreamshift network
     *  (web/serverinfo.ts meshNotice): why it is still missing, with the command, or once that it switched. */
    /** A shared server's one-time notice (GET /api/me `sharedChats`, web/serverinfo.ts sharedChatsNotice): teammates
     *  read your chats, and what they send waits for your OK. In the network notice's place, closed once everywhere. */
    fun sharedChatsNotice(on: Boolean?): MeshNotice? =
        if (on != true) null else MeshNotice(tr("Chats are shared on this server"), tr("Your teammates can read your chats and write in them. What they send waits for your OK: it reaches your agent only once you allow it."), null)

    fun meshNotice(s: MeshSwitchFacts?): MeshNotice? {
        if (s?.state == "switched") return MeshNotice(tr("This server now uses the Dreamshift network"), tr("Pair your phone and other computers again: Settings › Environments › Add"), null)
        if (s?.state != "failed") return null
        val reason = when (s.reason) {
            "port443" -> tr("Port 443 is already used by another program")
            "noip" -> tr("The server has no public IPv4 address")
            "firewall" -> tr("Port 443 is blocked from outside by a firewall in front of the server")
            else -> tr("The server could not set up the Dreamshift network")
        }
        return MeshNotice(
            tr("No Dreamshift network on this server"),
            tr("{reason}. Run this command on the server, then pair your phone and other computers again: Settings › Environments › Add", "reason" to reason),
            MESH_COMMAND,
        )
    }

    /** Canonical channel id (`stable` | `beta` | `edge`); `trunk` is edge's old name. */
    fun channelId(c: String?): String = when (c) {
        "beta" -> "beta"
        "edge", "trunk" -> "edge"
        else -> "stable"
    }

    /** Whether the signed-in person can switch this server's update channel from the app. */
    fun canSwitchChannel(u: ServerUpdate?): Boolean = u?.admin == true && u.installed

    /** The channel's name, as the web's channelName (web/care.ts); `trunk` is edge's old name. */
    fun channelName(c: String?): String = when (channelId(c)) {
        "beta" -> "Beta"
        "edge" -> "Edge"
        else -> "Stable"
    }

    /** The channels with their help, as the web's CHANNEL_CHOICES (web/care.ts); the names stay, the help in the app's
     *  language (a getter: it follows a change). */
    val channels get() = listOf(
        Triple("stable", "Stable", tr("Releases only, the safest choice")),
        Triple("beta", "Beta", tr("Tested builds a few days before stable")),
        Triple("edge", "Edge", tr("Every change as it is merged, for the people who build Dreamshift")),
    )
}
