import Foundation

/// The chat rows come from the item (shared/contracts/chatitem.schema.json): the app asks for the events page with
/// `item=1` (API.eventsPath), and the server sends each event once, as its item plus what the item does not carry
/// (server/phoneitems.ts). The views read the event's fields, so every event is filled from its item when it is
/// decoded: each field the event leaves out is taken from the item. An older server sends the event's own fields
/// (and maybe no item), which then stay as they are. The same rule as Android's ItemFields.kt, both run every case of
/// shared/items/itemonly.cases.json.
protocol ItemBaseFields {
    var labelKey: String? { get }
    var vars: [String: String]? { get }
    var subs: [String: ChatItem.Part]? { get }
    var label: String? { get }
    var icon: String? { get }
    var act: String? { get }
    var source: ChatItem.Source? { get }
    var args: [ChatItem.StepArg]? { get }
    var cmd: String? { get }
}

extension ChatItem.UserMessageItem: ItemBaseFields {}
extension ChatItem.AssistantMessageItem: ItemBaseFields {}
extension ChatItem.ReasoningItem: ItemBaseFields {}
extension ChatItem.CommandItem: ItemBaseFields {}
extension ChatItem.FileChangeItem: ItemBaseFields {}
extension ChatItem.SearchItem: ItemBaseFields {}
extension ChatItem.WebItem: ItemBaseFields {}
extension ChatItem.BrowserItem: ItemBaseFields {}
extension ChatItem.ComputerItem: ItemBaseFields {}
extension ChatItem.DynamicToolItem: ItemBaseFields {}
extension ChatItem.SubagentItem: ItemBaseFields {}
extension ChatItem.TodoListItem: ItemBaseFields {}
extension ChatItem.RequestItem: ItemBaseFields {}
extension ChatItem.NoticeItem: ItemBaseFields {}
extension ChatItem.ErrorItem: ItemBaseFields {}
extension ChatItem.CompactionItem: ItemBaseFields {}
extension ChatItem.ActivityItem: ItemBaseFields {}

extension ChatItem {
    /// The fields every item has; nil for an item of a type this app does not know.
    var base: ItemBaseFields? {
        switch self {
        case .userMessage(let x): return x
        case .assistantMessage(let x): return x
        case .reasoning(let x): return x
        case .command(let x): return x
        case .fileChange(let x): return x
        case .search(let x): return x
        case .web(let x): return x
        case .browser(let x): return x
        case .computer(let x): return x
        case .dynamicTool(let x): return x
        case .subagent(let x): return x
        case .todoList(let x): return x
        case .request(let x): return x
        case .notice(let x): return x
        case .error(let x): return x
        case .compaction(let x): return x
        case .activity(let x): return x
        case .unknown: return nil
        }
    }

    /// A tool step's output as the opened step shows it (a thought's is its text).
    var stepOutput: String? {
        switch self {
        case .reasoning(let x): x.text
        case .command(let x): x.output
        case .fileChange(let x): x.output
        case .search(let x): x.output
        case .web(let x): x.output
        case .browser(let x): x.output
        case .computer(let x): x.output
        case .dynamicTool(let x): x.output
        case .subagent(let x): x.output
        case .todoList(let x): x.output
        default: nil
        }
    }
}

extension ChatEvent {
    /// The event with every field it leaves out read from its item (server/phoneitems.ts `SAME`: which field of which
    /// kind). A tool step takes its label, icon, argument lines, command and output from the item only when it has no
    /// label of its own (the older shape always has one).
    func filledFromItem() -> ChatEvent {
        guard let item else { return self }
        var e = self
        func some(_ s: String?) -> String? { (s ?? "").isEmpty ? nil : s }
        switch (kind, item) {
        case ("user", .userMessage(let x)): e.text = e.text ?? some(x.text)
        case ("assistant", .assistantMessage(let x)): e.text = e.text ?? some(x.text)
        case ("status", .notice(let x)): e.text = e.text ?? some(x.text)
        case ("orchestrator", .notice(let x)):
            e.text = e.text ?? some(x.text)
            e.reason = e.reason ?? some(x.detail)
        case ("error", .error(let x)): e.text = e.text ?? some(x.text)
        case ("activity", .activity(let x)):
            e.text = e.text ?? some(x.text)
            e.labelKey = e.labelKey ?? some(x.labelKey)
            e.labelVars = e.labelVars ?? x.vars
            e.labelSubs = e.labelSubs ?? x.subs?.mapValues(Self.notePart)
            e.icon = e.icon ?? some(x.icon)
            e.act = e.act ?? some(x.act)
            e.ref = e.ref ?? x.ref.map { TaskRef(id: $0.id, title: $0.title) }
            e.who = e.who ?? some(x.who)
            e.whoKey = e.whoKey ?? some(x.whoKey)
            e.whoVars = e.whoVars ?? x.whoVars
            e.url = e.url ?? some(x.url)
            e.title = e.title ?? some(x.title)
            e.`where` = e.`where` ?? some(x.`where`)
        case ("compact", .compaction(let x)):
            e.summary = e.summary ?? some(x.summary)
            e.labelKey = e.labelKey ?? some(x.labelKey)
            e.icon = e.icon ?? some(x.icon)
            e.sizeKey = e.sizeKey ?? some(x.sizeKey)
            e.sizeVars = e.sizeVars ?? x.sizeVars
        case ("command", .command(let x)):
            e.command = e.command ?? some(x.command)
            e.output = e.output ?? some(x.output)
            e.exitCode = e.exitCode ?? x.exitCode
            e.approvedBy = e.approvedBy ?? some(x.person)
        case ("ask", .request(let x)):
            e.question = e.question ?? some(x.title)
            e.closed = e.closed ?? some(x.closedReason)
        case ("done", .request(let x)):
            e.summary = e.summary ?? some(x.title)
            e.closed = e.closed ?? some(x.closedReason)
        case ("stack", .request(let x)):
            e.title = e.title ?? some(x.title)
            e.closed = e.closed ?? some(x.closedReason)
        case ("tool", _):
            guard e.label == nil, e.labelKey == nil, let b = item.base else { break }
            // Exactly as the older fields had it (an empty text or list too).
            e.label = b.label
            e.labelKey = b.labelKey
            e.labelVars = e.labelVars ?? b.vars
            e.labelSub = e.labelSub ?? b.subs?["sub"].map { LabelPart(key: $0.key, vars: $0.vars) }
            e.icon = e.icon ?? b.icon
            e.act = e.act ?? b.act
            e.source = e.source ?? b.source.map { ToolSource(name: $0.name) }
            e.kv = e.kv ?? b.args?.map(Self.argRow)
            if case .command(let c) = item { e.cmd = e.cmd ?? b.cmd ?? some(c.command) } else { e.cmd = e.cmd ?? b.cmd }
            e.result = e.result ?? item.stepOutput
            if case .fileChange(let f) = item {
                e.added = e.added ?? f.added
                e.removed = e.removed ?? f.removed
            }
        default: break
        }
        return e
    }

    private static func notePart(_ p: ChatItem.Part) -> NotePart {
        NotePart(key: p.key, vars: p.vars, subs: p.subs?.mapValues(notePart))
    }

    private static func argRow(_ a: ChatItem.StepArg) -> ArgRow {
        ArgRow(k: a.k, v: a.v, d: a.d, label: a.label.map { ArgRow.RowLabel(key: $0.key, vars: $0.vars, sub: $0.sub.map { LabelPart(key: $0.key, vars: $0.vars) }) })
    }
}
