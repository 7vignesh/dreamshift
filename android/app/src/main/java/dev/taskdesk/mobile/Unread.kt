package dev.taskdesk.mobile

import dev.taskdesk.mobile.api.TaskItem

/** Which tasks have news the person has not seen: web/unread.ts written again here (the iPhone's Unread.swift; cases in
 *  web/unread.cases.json, run by UnreadTest, the web and the iPhone: change them together). `who` is the person id ("" in
 *  single-user mode). */
object Unread {
    /** Tasks whose news is older than this were read before the feature existed (2026-12-08 15:00 UTC). */
    const val FROM = 1_796_742_000_000.0

    /** An archived chat and a messenger chat (WhatsApp, Telegram, the inbox manager: `channel`) are never bold. */
    fun isUnread(t: TaskItem, who: String): Boolean {
        if (t.status == "archived" || t.channel != null) return false
        val seen = t.seen?.get(who)
        if (seen == -1.0) return true
        return (t.viewAt ?: t.updatedAt) > (seen ?: FROM)
    }

    /**
     * Whether the open chat's task is marked read now (every list load while the chat shows, like the web's open task
     * and the iPhone's chat poll): its news (a turn that ended, a card) shows on screen, so it must not turn bold. Not
     * while this phone still starts it (the server does not have it yet, #1106), and not when the person marked it
     * unread right there (seen -1). Before, the app marked it only when the chat opened, so a task started on the phone
     * turned bold with its first answer although its chat was open (#1106).
     */
    fun seeOpen(t: TaskItem?, who: String, starting: Boolean): Boolean =
        t != null && !starting && t.seen?.get(who) != -1.0 && isUnread(t, who)
}
