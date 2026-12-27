package dev.taskdesk.mobile

import dev.taskdesk.mobile.api.CareFailure
import dev.taskdesk.mobile.api.CareStatus
import dev.taskdesk.mobile.api.ServerUpdate
import kotlinx.serialization.Serializable
import java.text.DateFormat
import java.util.Date
import java.util.Locale
import kotlin.math.roundToInt

/** GET /api/devices (server/devices.ts `SeenDevice`): one device of the person, its Dreamshift version and channel;
 *  `channels`: where a phone build can be when it is not known for sure. */
@Serializable data class SeenDevice(
    val id: String = "",
    val kind: String = "",
    val name: String = "",
    val version: String? = null,
    val build: Int? = null,
    val commit: String? = null,
    val channel: String? = null,
    val channels: List<String>? = null,
    val at: Double? = null,
)

/** Update settings › Versions: one row (web/devices.ts `deviceRows`). `tone`: ok | now | neutral | outline. */
@Serializable data class DeviceRow(val title: String, val what: String, val version: String, val channel: String? = null, val tone: String, val mismatch: Boolean)

/** The update's steps (web/updateprogress.ts): what the phone shows from Update now until the new version runs. */
@Serializable data class UpdateFeed(
    val where: String = "server",
    val phase: String = "starting",
    val percent: Double? = null,
    val received: Double? = null,
    val total: Double? = null,
    val version: String? = null,
    val message: String? = null,
)

@Serializable data class UpdateProgressView(
    val title: String,
    val line: String,
    val detail: String? = null,
    val percent: Double,
    val moving: Boolean,
    /** busy | done | failed */
    val tone: String,
    val steps: List<Step>,
) {
    /** state: done | now | todo */
    @Serializable data class Step(val label: String, val state: String)
}

/** The server's own state when the person asked (the answer to Update now): its clock and its running commit. */
@Serializable data class UpdateBefore(val running: String? = null, val checkedAt: Double? = null, val updatedAt: Double? = null)

/**
 * Settings › Maintenance's words: web/care.ts, the same cases (web/care.cases.json) run by CareTest here, web/care.test.ts and
 * the iPhone's CareTests. Change them together.
 */
object CareRules {
    /** `tone`: ok | now | warn | muted. */
    data class Label(val text: String, val tone: String)
    data class Line(val text: String, val warn: Boolean)

    /** id, label, tip; the web's REPORT_CHOICES. Label and tip in the app's language (a getter: they follow a change). */
    val reports: List<Triple<String, String, String>> get() = listOf(
        Triple("issue", tr("Issue"), tr("A GitHub issue for each problem in Dreamshift itself, masked, after a search for the same one (default)")),
        Triple("off", tr("Off"), tr("Nothing leaves by itself; Report a bug still works")),
    )

    fun kindLabel(k: String): String = when (k) {
        "run-failed" -> tr("Run failed")
        "gate-error" -> tr("Gate failed")
        "gate-timeout" -> tr("Gate too slow")
        "paused" -> tr("Job paused")
        "stuck" -> tr("Bot stuck")
        "turn-error" -> tr("Error")
        else -> k
    }

    /** The one-word state of a failure: fixed, repairing, reported, open. */
    fun failureState(f: CareFailure): Label = when {
        f.fixedAt != null && f.fixedAt != 0.0 -> Label(if (f.report != null) tr("Fixed · reported") else tr("Fixed"), "ok")
        f.repair?.state == "started" -> Label(tr("Repairing"), "now")
        f.repair?.state == "queued" -> Label(tr("Repair waits"), "now")
        f.report != null -> Label(tr("Reported"), "muted")
        else -> Label(tr("Open"), "warn")
    }

    /** The update line: up to date, behind, failed or off (a server or a single computer). */
    fun updateLine(u: CareStatus.Update): Line {
        val server = u.mode == "server"
        if (server && u.installed == false) return Line(tr("Not set up on this server (one root command, see General)"), true)
        if (u.state == "failed") return Line(u.message?.takeIf { it.isNotEmpty() }?.let { tr("The last update failed: {message}", "message" to it) } ?: tr("The last update failed"), true)
        if (server && u.auto == false) return Line(tr("Automatic updates are off"), true)
        val b = u.version?.behind
        if (b != null && b.commits > 0) {
            val gap = plural("{n} change behind", "{n} changes behind", b.commits)
            return Line(if (server) gap else tr("{gap}; this computer updates within 5 minutes", "gap" to gap), b.stale == true)
        }
        if (server && !u.channel.isNullOrEmpty()) return Line(tr("Up to date · automatic · {channel}", "channel" to ServerInfo.channelName(u.channel).lowercase()), false)
        return Line(tr("Up to date · automatic"), false)
    }

    /** What the last nightly care run did, in one line. `now` in milliseconds. */
    fun nightlyLine(n: CareStatus.Nightly, now: Double = System.currentTimeMillis().toDouble()): String {
        if (!n.available) return n.why?.let { tr(it) } ?: tr("Not on this install")
        if (!n.on) return tr("Off")
        // The words of every "how long ago" on the web (agoText in web/ago.ts): minutes, hours up to two days, then days.
        fun whenOf(t: Double): String {
            val m = ((now - t) / 60_000).roundToInt()
            if (m < 1) return tr("just now")
            if (m < 60) return tr("{n} min ago", "n" to m)
            val h = (m / 60.0).roundToInt()
            return if (h < 48) tr("{n} h ago", "n" to h) else tr("{n} days ago", "n" to (m / 1440.0).roundToInt())
        }
        if (!n.summary.isNullOrEmpty() && n.summaryAt != null && n.summaryAt != 0.0) return "${whenOf(n.summaryAt)}: ${n.summary}"
        if (n.lastRunAt != null && n.lastRunAt != 0.0) return whenOf(n.lastRunAt) + (n.last?.takeIf { it.isNotEmpty() }?.let { ": $it" } ?: "")
        return tr("Not run yet; every night at 03:30")
    }

    // Update settings › Versions (web/devices.ts).

    private fun deviceWhat(kind: String): String = when (kind) {
        "server" -> tr("Server")
        "computer" -> tr("Computer")
        "desktop" -> tr("Desktop app")
        "iphone" -> tr("Phone app (iPhone)")
        "android" -> tr("Phone app (Android)")
        else -> kind
    }

    /** The channel's word, or "Stable or Beta" for a phone build that is on both. */
    fun channelLabel(d: SeenDevice): String? = d.channel?.let { ServerInfo.channelName(it) }
        ?: d.channels?.takeIf { it.isNotEmpty() }?.joinToString(tr(" or ")) { ServerInfo.channelName(it) }

    /** The service "0.3.3 · 1ea5f97", an app "0.3.3 (build 195)", an old phone "build 195". */
    fun versionLabel(d: SeenDevice): String {
        if (d.kind == "server" || d.kind == "computer") return ServerInfo.serverVersion(d.version, d.commit) ?: tr("Unknown")
        return ServerInfo.appVersion(d.version, d.build?.toString()) ?: d.build?.let { tr("build {build}", "build" to it.toString()) } ?: tr("Unknown")
    }

    private fun tone(c: String?): String = when (c) {
        "stable" -> "ok"
        "beta" -> "now"
        "edge", "trunk" -> "neutral"
        else -> "outline"
    }

    /** The rows: the server (or this computer) first, then the devices. `mismatch`: not on the server's channel. */
    fun deviceRows(list: List<SeenDevice>): List<DeviceRow> {
        val hub = list.indexOfFirst { it.kind == "server" }.takeIf { it >= 0 } ?: list.indexOfFirst { it.id == "self" }.takeIf { it >= 0 }
        val track = hub?.let { list[it].channel }
        return list.mapIndexed { i, d ->
            val on = d.channel?.let { listOf(it) } ?: d.channels.orEmpty()
            DeviceRow(
                title = d.name,
                what = deviceWhat(d.kind),
                version = versionLabel(d),
                channel = channelLabel(d),
                tone = tone(d.channel ?: d.channels?.singleOrNull()),
                mismatch = i != hub && track != null && on.isNotEmpty() && track !in on,
            )
        }
    }

    // The update's steps (web/updateprogress.ts).

    private val ENDED = setOf("ready", "latest", "failed")
    fun ended(f: UpdateFeed?): Boolean = f != null && f.phase in ENDED

    private val STEPS: Map<String, List<Pair<String, List<String>>>> = mapOf(
        "mac" to listOf("Download" to listOf("starting", "downloading"), "Install" to listOf("installing"), "Build" to listOf("building", "app"), "Restart" to listOf("restarting"), "Finish" to listOf("finishing")),
        "windows" to listOf("Check" to listOf("starting"), "Download" to listOf("downloading"), "Restart" to listOf("restarting")),
        "server" to listOf("Start" to listOf("starting", "waiting"), "Install" to listOf("downloading", "installing", "building"), "Restart" to listOf("restarting")),
    )

    private fun lineOf(phase: String): String = when (phase) {
        "starting" -> tr("Looking for the newest version…")
        "waiting" -> tr("Waiting for a moment without a working chat…")
        "downloading" -> tr("Downloading the new version…")
        "installing" -> tr("Installing packages…")
        "building" -> tr("Building the new version…")
        "restarting" -> tr("Restarting into the new version…")
        "app" -> tr("Building the desktop app again…")
        "finishing" -> tr("Setting up connectors and tools…")
        "ready" -> tr("The new version is installed")
        "latest" -> tr("Dreamshift is up to date")
        else -> tr("The update stopped")
    }

    private fun stepLabel(s: String): String = when (s) {
        "Download" -> tr("Download")
        "Install" -> tr("Install")
        "Build" -> tr("Build")
        "Restart" -> tr("Restart")
        "Finish" -> tr("Finish")
        "Check" -> tr("Check")
        else -> tr("Start")
    }

    fun mb(n: Double): String {
        val v = n / (1024 * 1024)
        return if (v < 10) String.format(Locale.ROOT, "%.1f MB", v) else "${v.roundToInt()} MB" // i18n-ignore: a size
    }

    private fun clamp(n: Double) = n.coerceIn(0.0, 100.0)

    /** The percent of the current phase: given, or from the bytes. */
    fun phasePercent(f: UpdateFeed): Double? {
        f.percent?.takeIf { it.isFinite() }?.let { return clamp(it) }
        if (f.total != null && f.total > 0 && f.received != null) return clamp(f.received / f.total * 100)
        return null
    }

    fun updateView(f: UpdateFeed): UpdateProgressView {
        val steps = STEPS[f.where] ?: STEPS.getValue("server")
        val server = f.where == "server"
        val version = f.version?.let { " $it" } ?: ""
        if (f.phase in ENDED) {
            val done = f.phase != "failed"
            val title = if (f.phase == "latest") tr("Up to date") else if (done) tr("Updated{version}", "version" to version) else tr("Update failed")
            val text = if (f.phase == "latest") (if (server) tr("Dreamshift is up to date on this server") else tr("Dreamshift is up to date on this computer"))
                else if (done) (if (f.where == "windows") tr("Restarting into the new version…") else tr("The new version loads in a moment")) else lineOf("failed")
            return UpdateProgressView(title, text, f.message, 100.0, false, if (done) "done" else "failed", steps.map { UpdateProgressView.Step(stepLabel(it.first), if (done) "done" else "todo") })
        }
        val at = steps.indexOfFirst { f.phase in it.second }.coerceAtLeast(0)
        val own = phasePercent(f)
        // Each step is an equal share of the bar; a step without its own percent shows a third of its share, moving.
        val percent = clamp((at + (own ?: 33.0) / 100) / steps.size * 100)
        var detail = f.message
        if (f.phase == "downloading" && f.total != null && f.total > 0) detail = tr("{received} of {total}", "received" to mb(f.received ?: 0.0), "total" to mb(f.total))
        else if (f.phase == "downloading" && own != null) detail = "${own.roundToInt()} %" // i18n-ignore: a number
        return UpdateProgressView(
            title = if (server) tr("Updating this server{version}", "version" to version) else tr("Updating this computer{version}", "version" to version),
            line = lineOf(f.phase), detail = detail, percent = percent, moving = own == null, tone = "busy",
            steps = steps.mapIndexed { i, s -> UpdateProgressView.Step(stepLabel(s.first), if (i < at) "done" else if (i == at) "now" else "todo") },
        )
    }

    /** The server's own state in the answer to Update now, or null when it has none of it (an older server). */
    fun serverBefore(s: ServerUpdate?): UpdateBefore? =
        if (s != null && (s.running != null || s.checkedAt != null || s.updatedAt != null)) UpdateBefore(s.running, s.checkedAt, s.updatedAt) else null

    /**
     * A server's update state (GET /api/server-update) since the person asked at `askedAt` (ms), as a feed. With `before`,
     * a result counts as new when the server's own times moved past it or another commit runs, never this phone's clock
     * against the server's.
     */
    fun serverFeed(s: ServerUpdate?, askedAt: Double, unreachable: Boolean = false, before: UpdateBefore? = null): UpdateFeed {
        // The service restarts during an install: the phone cannot reach it for a moment.
        if (unreachable) return UpdateFeed("server", "restarting")
        if (s == null || s.pending == true) return UpdateFeed("server", "starting")
        fun fresh(t: Double?, was: Double?): Boolean = t != null && t != 0.0 && (if (before != null) t > (was ?: 0.0) else t >= askedAt - 2000)
        val wasRunning = before?.running
        if (wasRunning != null && s.running != null && s.running != wasRunning && (s.state == "updated" || s.state == "current")) return UpdateFeed("server", "ready", message = s.message)
        if (s.state == "waiting") {
            val parts = mutableListOf<String>()
            s.working?.takeIf { it != 0 }?.let { parts += plural("{n} chat working", "{n} chats working", it) }
            s.waitUntil?.takeIf { it != 0.0 }?.let { parts += tr("by {time} at the latest", "time" to DateFormat.getTimeInstance(DateFormat.SHORT, dev.taskdesk.mobile.I18n.locale).format(Date(it.toLong()))) }
            return UpdateFeed("server", "waiting", message = if (parts.isEmpty()) s.message else parts.joinToString(" · "))
        }
        if (s.state == "updating") return UpdateFeed("server", "installing", message = s.message)
        if (s.state == "failed" && fresh(s.checkedAt, before?.checkedAt)) return UpdateFeed("server", "failed", message = s.message)
        if (s.state == "updated" && fresh(s.updatedAt, before?.updatedAt)) return UpdateFeed("server", "ready", message = s.message)
        if ((s.state == "current" || s.state == "updated") && fresh(s.checkedAt, before?.checkedAt)) return UpdateFeed("server", "latest")
        return UpdateFeed("server", "starting")
    }
}
