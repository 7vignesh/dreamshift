package dev.taskdesk.mobile

import dev.taskdesk.mobile.api.ServerSecurity
import java.text.DateFormat
import java.util.Date

/**
 * The words of Settings › Maintenance › Server security (docs/server-security.md), the web's and the iPhone's block:
 * the status line, the three choices, the last scan, what waits for the safety delay and the last actions. Pure (tested
 * in SecurityRulesTest); ServerPage.kt's `securityBlock` shows them.
 */
object SecurityRules {
    const val TITLE = "Server security"
    const val NO_GUARANTEE = "No guarantee: Server Security lowers the risk, it does not make a server secure. You stay responsible for your server."

    /** The three choices of the setup, recommended first: the mode (`settings.mode`) and its label. */
    val modes = listOf(
        "full" to "Dreamshift takes care of it (recommended)",
        "basic" to "Base layer only",
        "off" to "I'll take care of it myself",
    )
    val delays = listOf(1, 3, 7)

    fun paused(s: ServerSecurity.Settings, now: Double = System.currentTimeMillis().toDouble()): Boolean = s.pausedUntil > now

    /** "Off", "Base layer only", "Dreamshift takes care of it", or "Paused until <time>" while paused (not when off). */
    fun status(g: ServerSecurity.Guard, now: Double = System.currentTimeMillis().toDouble(), time: (Double) -> String = ::dateTime): String {
        val s = g.settings
        if (s.mode != "off" && paused(s, now)) return tr("Paused until {time}", "time" to time(s.pausedUntil))
        return when (s.mode) {
            "full" -> tr("Dreamshift takes care of it")
            "basic" -> tr("Base layer only")
            else -> tr("Off")
        }
    }

    /** "Checked 12 min ago · 2 need action · 14 to watch", with "Scan is late" when the last scan is older than 3 h;
     *  "Not checked yet" before the first scan. */
    fun scanLine(scan: ServerSecurity.Scan?, now: Double = System.currentTimeMillis().toDouble()): String {
        scan ?: return tr("Not checked yet")
        val parts = mutableListOf(checked(scan.at, now))
        val act = scan.counts.act
        val watch = scan.counts.watch
        if (act == 0 && watch == 0) parts += tr("nothing needs action")
        if (act > 0) parts += plural("1 needs action", "{n} need action", act)
        if (watch > 0) parts += tr("{n} to watch", "n" to watch)
        if (scan.stale) parts += tr("Scan is late")
        return parts.joinToString(" · ")
    }

    private fun checked(at: Double, now: Double): String {
        val m = ((now - at) / 60_000).toLong().coerceAtLeast(0)
        return when {
            m < 1 -> tr("Checked just now")
            m < 60 -> tr("Checked {n} min ago", "n" to m)
            m < 48 * 60 -> tr("Checked {n} h ago", "n" to m / 60)
            else -> tr("Checked {n} days ago", "n" to m / 1440)
        }
    }

    /** The findings that need action, at most 10, in the server's order. */
    fun actFindings(scan: ServerSecurity.Scan?): List<ServerSecurity.Finding> = scan?.findings.orEmpty().filter { it.level == "act" }.take(10)

    /** "openssl · Critical · known exploited". */
    fun findingTitle(f: ServerSecurity.Finding): String = listOfNotNull(
        f.pkg.ifEmpty { null },
        severity(f.severity),
        if (f.kev.isNotEmpty()) tr("known exploited") else null,
    ).joinToString(" · ")

    /** Where it is: the target, and every name of the image that says more. */
    fun findingWhere(f: ServerSecurity.Finding): String =
        listOfNotNull(
            f.target.ifEmpty { null },
            (f.images ?: listOfNotNull(f.image)).filter { it.isNotEmpty() && it != f.target }.joinToString(", ").ifEmpty { null },
        ).joinToString(" · ")

    fun severity(s: String): String? = when (s.uppercase()) {
        "CRITICAL" -> tr("Critical")
        "HIGH" -> tr("High")
        "MEDIUM" -> tr("Medium")
        "LOW" -> tr("Low")
        "" -> null
        else -> tr("Unknown severity")
    }

    /** "3 updates wait for the safety delay"; null when none waits. */
    fun waitingLine(u: ServerSecurity.Updates?): String? {
        val n = u?.waiting?.size ?: 0
        if (n == 0) return null
        return plural("1 update waits for the safety delay", "{n} updates wait for the safety delay", n)
    }

    /** The first few waiting updates: "openssl until 18.12.26". */
    fun waitingRows(u: ServerSecurity.Updates?, max: Int = 3, day: (Double) -> String = ::date): List<String> =
        u?.waiting.orEmpty().take(max).map { tr("{pkg} until {date}", "pkg" to it.pkg, "date" to day(it.until)) }

    /** The last 5 actions, newest first as the server sends them. */
    fun lastActions(g: ServerSecurity.Guard): List<ServerSecurity.Action> = g.actions.take(5)

    fun actionState(a: ServerSecurity.Action): String = if (a.ok) tr("Done") else tr("Refused")

    fun delayLabel(days: Int): String = plural("1 day", "{n} days", days)

    fun dateTime(at: Double): String = DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.SHORT, I18n.locale).format(Date(at.toLong()))
    fun date(at: Double): String = DateFormat.getDateInstance(DateFormat.SHORT, I18n.locale).format(Date(at.toLong()))
}
