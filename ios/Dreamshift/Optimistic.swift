import Foundation

/// Instant UI: an action changes the task on screen at once; the Mac gets it in the background.
/// The local change stays on top of the Mac's list until the Mac shows it (or after 15 s, or when the call fails). The
/// 15 s run out on every list poll, also an unchanged one (Store.refresh); a change that moves the task into another
/// list gives it the newest place there at once (`viewAt`, Store.publish).
/// The same rules as web/optimistic.ts and the actions in server/index.ts.
struct TaskPatch {
    var status: String?
    var setPending = false, pending: String? = nil
    var setRemind = false, remindAt: Double? = nil
    var busy: Bool?
    var title: String?
    var endWorkflow = false
    var deleted = false
    var setPriority = false, priority: TaskItem.Priority? = nil
    /// Pin or unpin (Store.setPin): the task's pins after the change, and whose pin it is.
    var setPins = false, pins: [String: Double]? = nil, pinWho = ""
    /// Read or unread (Store.markSeen): -1 for unread, else the news time (`viewAt ?? updatedAt`) marked read, and whose
    /// mark it is. The same rule as Android's ReadMark (cases in web/readmark.cases.json).
    var seen: Double? = nil, seenWho = ""

    static let archive = TaskPatch(status: "archived", setPending: true, pending: nil, setRemind: true, remindAt: nil)
    /// Archive on a Bot's chat is Back to Bots: idle, not archived (server bots.ts backToBots). Only End Bot ends it.
    static let backToBots = TaskPatch(status: "input", setPending: true, pending: nil, setRemind: true, remindAt: nil)
    static let unarchive = TaskPatch(status: "input", setPending: true, pending: "reply", setRemind: true, remindAt: nil)
    static let unremind = TaskPatch(setRemind: true, remindAt: nil)
    static let stop = TaskPatch(status: "input", setPending: true, pending: "stopped", busy: false)
    static let resume = TaskPatch(status: "working", setPending: true, pending: nil)
    static let unschedule = TaskPatch(endWorkflow: true)
    static let delete = TaskPatch(deleted: true)
    static func remind(_ until: Double, archived: Bool) -> TaskPatch {
        TaskPatch(status: archived ? "input" : nil, setRemind: true, remindAt: until)
    }
    static func reply(_ mode: String) -> TaskPatch {
        mode == "wait"
            ? TaskPatch(status: "input", setPending: true, pending: "reply", setRemind: true, remindAt: nil)
            : TaskPatch(status: "working", setPending: true, pending: nil, setRemind: true, remindAt: nil)
    }
    static func seen(for t: TaskItem, who: String, unread: Bool) -> TaskPatch {
        TaskPatch(seen: unread ? -1 : t.viewAt ?? t.updatedAt, seenWho: who)
    }

    /// The local change of a task action, nil when it has none to show.
    static func of(_ action: String, task: TaskItem?, body: [String: Any]) -> TaskPatch? {
        switch action {
        case "archive":
            if let task, task.bot != nil, task.channel == nil, body["endJobs"] as? Bool != true { return task.status == "archived" ? nil : .backToBots }
            return .archive
        case "unarchive": return .unarchive
        case "unremind": return .unremind
        case "stop": return .stop
        case "resume": return .resume
        case "unschedule": return .unschedule
        case "delete": return .delete
        case "remind":
            guard let until = body["until"] as? Double else { return nil }
            return .remind(until, archived: task?.status == "archived")
        case "priority":
            // `{on: true, minutes?}` or `{on: false}` (server routes/tasks.ts): pinned on top at once.
            guard let on = body["on"] as? Bool else { return nil }
            guard on else { return TaskPatch(setPriority: true, priority: nil) }
            let now = Date().timeIntervalSince1970 * 1000
            let until = (body["minutes"] as? Int).map { now + Double($0) * 60_000 }
            return TaskPatch(setPriority: true, priority: TaskItem.Priority(at: now, until: until))
        case "rename":
            guard let t = body["title"] as? String else { return nil }
            return TaskPatch(title: String(t.prefix(90)))
        default: return nil
        }
    }

    func apply(_ t: inout TaskItem) {
        if let status { t.status = status }
        if setPending { t.pending = pending }
        if setRemind { t.remindAt = remindAt }
        if let busy { t.busy = busy }
        if let title { t.title = title }
        if endWorkflow { t.workflow = nil }
        if setPriority { t.priority = priority }
        if setPins { t.pins = pins; t.pinned = nil }
        // Read covers the task's news as it shows now (a time from the server or from this phone's clock); other
        // people's marks stay.
        if let seen { t.seen = (t.seen ?? [:]).merging([seenWho: seen == -1 ? -1 : max(seen, t.viewAt ?? t.updatedAt)]) { $1 } }
    }

    /// The Mac shows the change. busy is not compared: the Mac sets it when the turn starts.
    func shown(in t: TaskItem?) -> Bool {
        guard let t else { return true } // gone on the computer: nothing left to show
        if deleted { return false }
        if let status, t.status != status { return false }
        if setPending, t.pending != pending { return false }
        if setRemind, abs((t.remindAt ?? 0) - (remindAt ?? 0)) > 1 { return false }
        if let title, t.title != title { return false }
        if endWorkflow, t.isWorkflow { return false }
        // On: the server has a priority (its own times win); off: it has none.
        if setPriority, (priority == nil) != (t.priority == nil) { return false }
        if setPins, ((pins?[pinWho] ?? 0) > 0) != (Pins.at(t, pinWho) > 0) { return false }
        // Unread: the server has -1. Read: the server shows the task read, or has a read time at or after the news
        // marked read (both server times), so news that came after the server took the read is not hidden.
        if let seen {
            let got = t.seen?[seenWho] ?? 0
            let read = (got != -1 && got >= seen) || !Unread.isUnread(t, seenWho)
            if seen == -1 ? got != -1 : !read { return false }
        }
        return true
    }

    /// A later change on top of an earlier one.
    func then(_ p: TaskPatch) -> TaskPatch {
        var o = self
        if let s = p.status { o.status = s }
        if p.setPending { o.setPending = true; o.pending = p.pending }
        if p.setRemind { o.setRemind = true; o.remindAt = p.remindAt }
        if let b = p.busy { o.busy = b }
        if let t = p.title { o.title = t }
        if p.endWorkflow { o.endWorkflow = true }
        if p.deleted { o.deleted = true }
        if p.setPriority { o.setPriority = true; o.priority = p.priority }
        // A pin or a read mark on top of an earlier change (archive, then pin) must not drop either one.
        if p.setPins { o.setPins = true; o.pins = p.pins; o.pinWho = p.pinWho }
        if let s = p.seen { o.seen = s; o.seenWho = p.seenWho }
        return o
    }
}
