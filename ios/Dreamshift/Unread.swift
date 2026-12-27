import Foundation

/// Which tasks have news the person has not seen: web/unread.ts written again here (cases in web/unread.cases.json,
/// run by UnreadTests, the web and Android: change them together). `who` is the person id ("" in single-user mode).
enum Unread {
    /// Tasks whose news is older than this were read before the feature existed (2026-12-08 15:00 UTC).
    static let from: Double = 1_796_742_000_000

    /// An archived chat and a messenger chat (WhatsApp, Telegram, the inbox manager: `channel`) are never bold.
    static func isUnread(_ t: TaskItem, _ who: String) -> Bool {
        if t.status == "archived" || t.channel != nil { return false }
        let seen = t.seen?[who]
        if seen == -1 { return true }
        return (t.viewAt ?? t.updatedAt) > (seen ?? from)
    }
}
