package dev.taskdesk.mobile

import dev.taskdesk.mobile.api.TaskItem

/**
 * A chat marked read or unread on this phone (Store.markSeen) shows so at once: the mark stays on top of the server's
 * list until that list shows it, or for [KEEP_MS] (the web's rule for local changes, web/optimistic.ts; the iPhone's
 * TaskPatch.seen). Cases in web/readmark.cases.json, run by ReadMarkTest and the iPhone's ReadMarkTests.
 */
data class ReadMark(val who: String, val seen: Double, val at: Long) {
    /** On top of the server's copy: read covers the task's news as it shows now; other people's marks stay. */
    fun applyTo(t: TaskItem): TaskItem =
        t.copy(seen = (t.seen ?: emptyMap()) + (who to if (seen == -1.0) -1.0 else maxOf(seen, t.viewAt ?: t.updatedAt)))

    /** The server shows it. Unread: it has -1. Read: the task is read there, or it has a read time at or after the news
     *  marked read (both server times), so news that came after the server took the read is not hidden. */
    fun shown(t: TaskItem?): Boolean {
        if (t == null) return true
        val got = t.seen?.get(who) ?: 0.0
        return if (seen == -1.0) got == -1.0 else (got != -1.0 && got >= seen) || !Unread.isUnread(t, who)
    }

    /** Still on top of the server's copy `t` at `now`. */
    fun kept(t: TaskItem?, now: Long): Boolean = now - at < KEEP_MS && !shown(t)

    companion object {
        const val KEEP_MS = 15_000L

        /** The mark for `t` as the phone shows it: -1 for unread, else the news time (`viewAt`, else `updatedAt`) marked read. */
        fun of(t: TaskItem, who: String, unread: Boolean, now: Long): ReadMark =
            ReadMark(who, if (unread) -1.0 else t.viewAt ?: t.updatedAt, now)

        /** The server's list with the marks still kept on top; marks it shows, and old ones, leave `marks`. */
        fun onTop(list: List<TaskItem>, marks: MutableMap<String, ReadMark>, now: Long): List<TaskItem> {
            if (marks.isEmpty()) return list
            val byId = list.associateBy { it.id }
            marks.entries.removeAll { (id, m) -> !m.kept(byId[id], now) }
            if (marks.isEmpty()) return list
            return list.map { t -> marks[t.id]?.applyTo(t) ?: t }
        }
    }
}
