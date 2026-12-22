package dev.taskdesk.mobile

/**
 * The chat list's status while it updates (web/liststatus.cases.json, the same cases as the iPhone's ListStatus.swift):
 * the list on screen stays, and the status says only what matters. An update that is quick, or a list that is recent,
 * shows nothing; a slow update shows a small sync mark in the top bar (`SYNC`, ui `SyncMark`); a slow update of an old
 * list says from when the list is (`STALE`, ui `StaleLine`); then offline and errors. No list yet: the shadow rows say it.
 */
object ListStatus {
    enum class Show { NONE, SYNC, STALE, OFFLINE, ERROR }

    /** An update shows its mark only when it takes longer than this. */
    const val SYNC_AFTER_MS = 800.0
    /** A list older than this says its time during a slow update. */
    const val STALE_AFTER_MS = 600_000.0

    /** Screenshots (`--ez demoSyncing true`, `--ez demoStaleList true`, MainActivity): the sync mark, or an old list's
     *  line with the list from `demoListAt` (3 hours ago). */
    @Volatile var demo: Show? = null
    @Volatile var demoListAt: Long? = null

    /** `listAgeMs`: how old the list on screen is (null: none yet). */
    fun show(updating: Boolean, updatingForMs: Double, listAgeMs: Double?, offline: Boolean, error: Boolean): Show {
        if (updating) {
            if (listAgeMs == null || updatingForMs < SYNC_AFTER_MS) return Show.NONE
            return if (listAgeMs > STALE_AFTER_MS) Show.STALE else Show.SYNC
        }
        if (offline) return Show.OFFLINE
        if (error) return Show.ERROR
        return Show.NONE
    }
}
