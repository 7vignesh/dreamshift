package dev.taskdesk.mobile

/**
 * The service restarts (an update installs, or someone restarted it): what the app says while it is away. Every answer
 * of the server says so while an update installs or the service stops (`X-Dreamshift-Restart`, server/serverupdate.ts
 * restartHeader; this app polls, it has no push stream). For a few minutes the offline line then reads "Updating your
 * server…" or "Dreamshift is restarting…" calmly (ui/OfflineLine.kt) instead of "Offline · view only". The same rule
 * as the iPhone (LiveStream.swift RestartNotice) and the web (web/restartnotice.ts calmState). Pure but for the
 * remembered notice and the start of the outage; tested in RestartNoticeTest.
 */
object RestartNotice {
    enum class Calm { UPDATE, RESTART }
    data class Notice(val at: Long, val update: Boolean)

    /** How long an outage reads as a restart; after that the line says "Offline" as it is. */
    const val CALM_MS = 3 * 60_000L
    /** The service drains its sessions before it stops: an outage that starts within this time of the notice is that restart. */
    const val NOTICE_MS = 2 * 60_000L
    const val HEADER = "X-Dreamshift-Restart"

    @Volatile var last: Notice? = null
        private set
    @Volatile var outageSince: Long? = null
        private set
    /** Screenshots (`--ez demoRestart true`): the task list offline while the server updates itself. */
    @Volatile var demo = false

    /** An answer's `X-Dreamshift-Restart` header (null: none, nothing to note). */
    fun noteHeader(value: String?, at: Long = System.currentTimeMillis()) {
        if (value == "update" || value == "restart") last = Notice(at, value == "update")
    }

    /** `Store.offline` changed: the outage starts (the first time it goes offline) or ends. */
    fun outage(offline: Boolean, at: Long = System.currentTimeMillis()) {
        outageSince = if (!offline) null else outageSince ?: at
    }

    /** What the offline line says for an outage that began at `since` (null: not known yet, now). */
    fun calm(notice: Notice?, since: Long?, now: Long): Calm? {
        val n = notice ?: return null
        val s = since ?: now
        if (now - s >= CALM_MS) return null
        if (s < n.at - 1000 || s - n.at > NOTICE_MS) return null
        return if (n.update) Calm.UPDATE else Calm.RESTART
    }

    fun now(now: Long = System.currentTimeMillis()): Calm? = if (demo) Calm.UPDATE else calm(last, outageSince, now)
}
