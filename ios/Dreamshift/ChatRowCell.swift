import SwiftUI

// MARK: - Chat row environment keys

private struct OpenChatMediaKey: EnvironmentKey {
    static let defaultValue: (([String], Int) -> Void)? = nil
}

private struct ChatRowAnimatesLocallyKey: EnvironmentKey {
    static let defaultValue = true
}

extension EnvironmentValues {
    /// Chat-level full-screen media presenter so `RefText` and `MediaList` inside reusable cells never lose their
    /// `fullScreenCover` when a cell is reconfigured or reused. Nil outside a chat: rows keep their own cover.
    var openChatMedia: (([String], Int) -> Void)? {
        get { self[OpenChatMediaKey.self] }
        set { self[OpenChatMediaKey.self] = newValue }
    }

    /// True in the plain VStack (rows animate open/fold with SwiftUI `.snappy`); false inside the virtualized
    /// collection view where UIKit animates the cell resize so adjacent cells do not overlap.
    var chatRowAnimatesLocally: Bool {
        get { self[ChatRowAnimatesLocallyKey.self] }
        set { self[ChatRowAnimatesLocallyKey.self] = newValue }
    }
}

/// Full-screen media sheet target owned by `TaskChat` (lifted out of `RefText` and `MediaList`).
struct ChatMediaPresentation: Identifiable, Equatable {
    let id = UUID()
    let paths: [String]
    let index: Int
}

// MARK: - Per-row inputs & actions

/// Keys in `TaskChat.unfolded` for row-level `@State` lifted out of reusable cells.
enum ChatRowStateKey {
    static func tools(_ rowId: String) -> String { "tools:\(rowId)" }
    static func step(_ eventId: String) -> String { "step:\(eventId)" }
    static func note(_ eventId: String) -> String { "note:\(eventId)" }
    static func acted(_ eventId: String) -> String { "acted:\(eventId)" }
    static func automation(_ eventId: String) -> String { "auto:\(eventId)" }
    static func agentSent(_ eventId: String) -> String { "agent:\(eventId)" }
    static func compact(_ eventId: String) -> String { "compact:\(eventId)" }
}

/// Shared chat context used to derive normalized `ChatRowInputs` for any `ChatRow`. Pure, unit-tested.
struct ChatRowContext {
    var taskId: String
    var lastRowId: String?
    var activeFindId: String?
    var isWorking: Bool
    var developer: Bool
    var offline: Bool
    var archived: Bool
    var multiplayer: Bool
    var mePerson: String?
    var teammateName: String?
    var liveQueue: Bool
    var busy: Bool
    var hasSchedule: Bool
    var canRunHere: Bool
    var unfolded: Set<String>
    var sendingNow: Set<String>
    var editingQueued: Set<String>
    var voiceBusy: Set<String>
    var activeNoticeIds: Set<String>
    var speakingId: String?
    var pendingReacts: [String: [Reactions.Pending]]
    var loadedFolds: [String: [ChatRow]]
    var loadingFolds: Set<String>
    var derived: ChatDerived
    var canFork: (ChatEvent) -> Bool
    var canRewind: (ChatEvent) -> Bool
    var jobName: (String?) -> String?
    /// What `canFork`, `canRewind` and `jobName` read (closures cannot be compared): `ChatRowInputsMemo` makes every
    /// row again when it changes.
    var rules = Rules()

    struct Rules: Equatable {
        var editable = false
        var incognito = false
        var provider: String?
        var workflow: TaskItem.Workflow?
    }

    /// Everything `ChatRowInputs.make` reads that is the same for every row. When it changes, every row is made again.
    struct Shared: Equatable {
        var taskId: String
        var isWorking: Bool
        var developer: Bool
        var offline: Bool
        var archived: Bool
        var multiplayer: Bool
        var mePerson: String?
        var teammateName: String?
        var liveQueue: Bool
        var busy: Bool
        var hasSchedule: Bool
        var canRunHere: Bool
        var unfolded: Set<String>
        var sendingNow: Set<String>
        var editingQueued: Set<String>
        var voiceBusy: Set<String>
        var activeNoticeIds: Set<String>
        var speakingId: String?
        var pendingReacts: [String: [Reactions.Pending]]
        var loadedFolds: [String: [ChatRow]]
        var loadingFolds: Set<String>
        var rules: Rules
    }

    var shared: Shared {
        Shared(taskId: taskId, isWorking: isWorking, developer: developer, offline: offline, archived: archived,
               multiplayer: multiplayer, mePerson: mePerson, teammateName: teammateName, liveQueue: liveQueue, busy: busy,
               hasSchedule: hasSchedule, canRunHere: canRunHere, unfolded: unfolded, sendingNow: sendingNow,
               editingQueued: editingQueued, voiceBusy: voiceBusy, activeNoticeIds: activeNoticeIds, speakingId: speakingId,
               pendingReacts: pendingReacts, loadedFolds: loadedFolds, loadingFolds: loadingFolds, rules: rules)
    }

    /// What `ChatRowInputs.make` reads for one row besides `Shared`: the row itself and its own entries of the derived
    /// values. Same slice, same shared context: same inputs.
    struct Slice: Equatable {
        var row: ChatRow
        var last: Bool
        var findHit: Bool
        var turnFiles: [String]?
        var answeredBy: String?
        var askAnswer: PastAnswer?
        var doneAnswer: PastAnswer?
        var voiceItem: VoiceOutbox.Item?
        var keptItem: MessageOutbox.Item?
        var author: String?
        var cite: Cites.Resolved?
        var replies: [String]?
        var quotable: Bool
    }

    func slice(for row: ChatRow) -> Slice {
        let id = row.id
        // Only a tools row reads whether it is the last one (its live spinner): a new row keeps the others as they are.
        var tools = false
        if case .tools = row { tools = true }
        return Slice(row: row, last: tools && id == lastRowId, findHit: id == activeFindId, turnFiles: derived.turnFiles[id],
                     answeredBy: derived.answeredBy[id], askAnswer: derived.askAnswers[id], doneAnswer: derived.doneAnswers[id],
                     voiceItem: derived.voiceItems[id], keptItem: derived.keptItems[id], author: derived.authors[id], cite: derived.cites[id],
                     replies: derived.replies[id], quotable: derived.quotable.contains(id))
    }
}

/// The rows' inputs of the last build, kept per row: a build makes them again only for the rows whose row, own
/// derived values or the shared context changed (a live event: the new and changed rows; before, every row of the
/// chat on every build). Unchanged rows keep the very same value, so the list reconfigures only the changed cells
/// (ChatList, `ChatListItems.changedRows`). One per open chat (TaskChat); pure apart from what it keeps. Tested.
final class ChatRowInputsMemo {
    private var shared: ChatRowContext.Shared?
    private var kept: [String: (slice: ChatRowContext.Slice, inputs: ChatRowInputs)] = [:]
    /// How many rows the last call made again (ChatRowInputsTests; the numbers in the PR text).
    private(set) var made = 0

    func inputs(for rows: [ChatRow], in ctx: ChatRowContext) -> [String: ChatRowInputs] {
        let sh = ctx.shared
        let sameShared = sh == shared
        shared = sh
        made = 0
        var next: [String: (slice: ChatRowContext.Slice, inputs: ChatRowInputs)] = [:]
        next.reserveCapacity(rows.count)
        var out: [String: ChatRowInputs] = [:]
        out.reserveCapacity(rows.count)
        for row in rows {
            let slice = ctx.slice(for: row)
            // An open turn's inner rows read their own derived values: made every time (it is one row).
            if sameShared, !Self.openTurn(row, ctx), let k = kept[row.id], k.slice == slice {
                next[row.id] = k
                out[row.id] = k.inputs
                continue
            }
            let inputs = ChatRowInputs.make(for: row, in: ctx)
            made += 1
            next[row.id] = (slice, inputs)
            out[row.id] = inputs
        }
        kept = next
        return out
    }

    private static func openTurn(_ row: ChatRow, _ ctx: ChatRowContext) -> Bool {
        if case let .turn(id, _, _, _, _) = row { return ctx.unfolded.contains(id) }
        return false
    }
}

/// Normalized, `Equatable` inputs for one `ChatRowCell`. Every field is scoped to what that row actually displays so
/// flipping `busy`, `activeFindId`, `isWorking` or another row's `unfolded` key never invalidates unrelated rows.
struct ChatRowInputs: Equatable {
    var open = false
    var openSteps: Set<String> = []
    var acted = false
    var findHit = false
    var liveTools = false
    var developer = false
    var taskId = ""
    var author: String? = nil
    var answeredBy: String? = nil
    var owner: String? = nil
    var pastAnswer: PastAnswer? = nil
    var cite: Cites.Resolved? = nil
    var replyCount = 0
    var firstReplyId: String? = nil
    var reactionChips: [Reactions.Chip] = []
    var canReact = false
    var quotable = false
    var sendingNow = false
    var editingQueued = false
    var liveQueue = false
    var busy = false
    var voiceBusy = false
    var voiceItem: VoiceOutbox.Item? = nil
    var keptItem: MessageOutbox.Item? = nil
    var speaking = false
    var canActNotice = false
    var canFork = false
    var canRewind = false
    var jobName: String? = nil
    var hasSchedule = false
    var canRunShell = false
    var turnFiles: [String] = []
    var loadedFold: [ChatRow] = []
    var loadingFold = false
    var innerInputs: [String: ChatRowInputs] = [:]

    /// Builds normalized inputs for `row` from `ctx`. Pure, tested (`ChatRowInputsTests`).
    static func make(for row: ChatRow, in ctx: ChatRowContext, includeOuter: Bool = true) -> ChatRowInputs {
        var out = ChatRowInputs()
        if includeOuter {
            out.findHit = ctx.activeFindId == row.id
            if ctx.developer, let changed = ctx.derived.turnFiles[row.id], !changed.isEmpty {
                out.turnFiles = changed
            }
        }
        switch row {
        case let .turn(id, inner, _, _, foldId):
            out.open = ctx.unfolded.contains(id)
            out.loadingFold = foldId.map { ctx.loadingFolds.contains($0) } ?? false
            let shownInner = inner.isEmpty ? (foldId.flatMap { ctx.loadedFolds[$0] } ?? []) : inner
            out.loadedFold = inner.isEmpty ? shownInner : []
            if out.open {
                let grouped = TurnFold.groupFileOverlaps(shownInner)
                var map: [String: ChatRowInputs] = [:]
                map.reserveCapacity(grouped.count)
                for child in grouped {
                    map[child.id] = Self.make(for: child, in: ctx, includeOuter: false)
                }
                out.innerInputs = map
            }

        case let .fileOverlaps(alerts):
            let _ = alerts
            out.open = ctx.unfolded.contains(row.id)

        case let .tools(list):
            out.liveTools = ctx.isWorking && row.id == ctx.lastRowId
            out.developer = ctx.developer
            out.taskId = ctx.taskId
            out.open = ctx.unfolded.contains(ChatRowStateKey.tools(row.id))
            var steps: Set<String> = []
            for ev in list where ctx.unfolded.contains(ChatRowStateKey.step(ev.id)) {
                steps.insert(ev.id)
            }
            out.openSteps = steps

        case let .event(e) where (e.kind == "ask" || e.kind == "done") && !e.id.hasPrefix(ChatModel.localPrefix):
            out.open = ctx.unfolded.contains(e.id)
            out.owner = ctx.teammateName
            out.answeredBy = ctx.derived.answeredBy[e.id]
            out.pastAnswer = e.kind == "done" ? ctx.derived.doneAnswers[e.id] : ctx.derived.askAnswers[e.id]

        case let .event(e) where e.id.hasPrefix(MessageOutbox.prefix):
            out.keptItem = ctx.derived.keptItems[e.id]

        case let .event(e) where e.id.hasPrefix(VoiceOutbox.prefix):
            out.voiceItem = ctx.derived.voiceItems[e.id]

        case let .event(e) where e.id.hasPrefix(ChatModel.localPrefix):
            break

        case let .event(e):
            out.author = ctx.derived.authors[e.id]
            out.answeredBy = ctx.derived.answeredBy[e.id]
            out.owner = ctx.teammateName
            let canReact = !ctx.offline && !ctx.archived
            let reactMe = ctx.multiplayer ? ctx.mePerson : nil
            let reactList = Reactions.applying(e.reactions, pending: ctx.pendingReacts[e.id] ?? [], who: reactMe)
            out.reactionChips = Reactions.chips(reactList, me: reactMe)
            out.canReact = canReact
            out.cite = ctx.derived.cites[e.id]
            let replyIds = ctx.derived.replies[e.id] ?? []
            out.replyCount = replyIds.count
            out.firstReplyId = replyIds.first
            out.quotable = ctx.derived.quotable.contains(e.id)
            if e.queued == true {
                out.sendingNow = ctx.sendingNow.contains(e.id)
                out.editingQueued = ctx.editingQueued.contains(e.id)
                out.liveQueue = ctx.liveQueue
                out.busy = ctx.busy
            }
            if e.voice != nil {
                out.voiceBusy = ctx.voiceBusy.contains(e.id)
            }
            out.canFork = ctx.canFork(e)
            out.canRewind = ctx.canRewind(e)
            out.canActNotice = ctx.activeNoticeIds.contains(e.id)
            if e.kind == "assistant" {
                out.speaking = ctx.speakingId == e.id
                out.canRunShell = ctx.canRunHere && !(e.shellBlocks ?? []).isEmpty
            }
            // Lifted row-level expand/acted state keyed by event kind.
            switch e.kind {
            case "user" where e.by == "system":
                if case .userMessage(let u) = e.item, let origin = u.origin {
                    switch origin.kind {
                    case .automation:
                        out.open = ctx.unfolded.contains(ChatRowStateKey.automation(e.id))
                        out.jobName = ctx.jobName(origin.jobId)
                        out.hasSchedule = ctx.hasSchedule
                    case .agent:
                        out.open = ctx.unfolded.contains(ChatRowStateKey.agentSent(e.id))
                    default:
                        out.open = ctx.unfolded.contains(ChatRowStateKey.note(e.id))
                    }
                } else {
                    out.open = ctx.unfolded.contains(ChatRowStateKey.note(e.id))
                }
            case "compact":
                out.open = ctx.unfolded.contains(ChatRowStateKey.compact(e.id))
            case "orchestrator", "command":
                out.open = ctx.unfolded.contains(ChatRowStateKey.step(e.id))
            case "status", "error":
                out.open = ctx.unfolded.contains(ChatRowStateKey.note(e.id))
                out.acted = ctx.unfolded.contains(ChatRowStateKey.acted(e.id))
            default:
                break
            }
        }
        return out
    }
}

/// Stable reference-type container for all row callbacks (allocated once per open chat via `@State` in `TaskChat` and
/// rebound each body). Cells never compare closures, and every callback always acts on the current `TaskChat`.
@MainActor
final class ChatRowActions {
    var toggle: (String) -> Void = { _ in }
    var loadFold: (String) -> Void = { _ in }
    var retryVoice: (String) -> Void = { _ in }
    var discardVoice: (String) -> Void = { _ in }
    var retryKept: (String) -> Void = { _ in }
    var editKept: (String) -> Void = { _ in }
    var queuedAction: (String, ChatEvent) -> Void = { _, _ in }
    var editQueued: (ChatEvent) -> Void = { _ in }
    var voiceAction: (String, ChatEvent) -> Void = { _, _ in }
    var startQuote: (ChatEvent) -> Void = { _ in }
    var showQuoted: (Quote, String) -> Void = { _, _ in }
    var fork: (ChatEvent) -> Void = { _ in }
    var rewind: (ChatEvent) -> Void = { _ in }
    var noticeAction: (ChatItem.Action) -> Void = { _ in }
    var openTask: (String) -> Void = { _ in }
    var openSchedule: () -> Void = {}
    var jumpToEvent: (String) -> Void = { _ in }
    var react: (String, String, Bool) -> Void = { _, _, _ in }
    var speak: (String, String) -> Void = { _, _ in }
    var runShell: (String, String) -> Void = { _, _ in }
    var showTurnFiles: ([String]) -> Void = { _ in }
    var openMedia: ([String], Int) -> Void = { _, _ in }
}

// MARK: - Cell view

/// Renders one `ChatRow` (including folded turns, developer `N files changed` button and find highlight) from
/// normalized `ChatRowInputs` and stable `ChatRowActions`. Shared by the plain VStack and the virtualized list.
struct ChatRowCell: View {
    let row: ChatRow
    let inputs: ChatRowInputs
    let actions: ChatRowActions

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            switch row {
            case let .turn(id, inner, ms, stopped, foldId):
                let shownInner = inner.isEmpty ? inputs.loadedFold : inner
                TurnFoldLine(
                    label: TurnFold.label(ms: ms, stopped: stopped) { tr($0, $1) },
                    open: inputs.open,
                    loading: inputs.loadingFold
                ) {
                    actions.toggle(id)
                    if !inputs.open, inner.isEmpty, let fid = foldId {
                        actions.loadFold(fid)
                    }
                } content: {
                    ForEach(TurnFold.groupFileOverlaps(shownInner)) { child in
                        ChatRowLeaf(row: child, inputs: inputs.innerInputs[child.id] ?? ChatRowInputs(), actions: actions)
                    }
                }
            default:
                ChatRowLeaf(row: row, inputs: inputs, actions: actions)
            }
            if !inputs.turnFiles.isEmpty {
                Button { actions.showTurnFiles(inputs.turnFiles) } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "doc.badge.ellipsis").font(.caption)
                        Text(TurnFold.filesChangedLabel(inputs.turnFiles.count) { tr($0, $1) }).font(.callout)
                    }
                    .foregroundStyle(Palette.inkFaint)
                }
                .buttonStyle(.plain)
            }
        }
        .padding(inputs.findHit ? 4 : 0)
        .background(inputs.findHit ? Palette.prioritySoft : Color.clear, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    }
}

/// Renders one non-turn `ChatRow` (used directly by `ChatRowCell` and for rows inside an unfolded `.turn`).
private struct ChatRowLeaf: View {
    let row: ChatRow
    let inputs: ChatRowInputs
    let actions: ChatRowActions

    var body: some View {
        switch row {
        case let .event(e) where (e.kind == "ask" || e.kind == "done") && !e.id.hasPrefix(ChatModel.localPrefix):
            FoldedCard(
                event: e,
                answer: inputs.pastAnswer,
                open: inputs.open,
                owner: inputs.owner,
                answeredBy: inputs.answeredBy
            ) {
                actions.toggle(e.id)
            }
            .equatable()

        case let .event(e) where e.id.hasPrefix(MessageOutbox.prefix):
            // A reply that did not get through (MessageOutbox): "Not sent" with Retry and Edit while it waits, faded
            // while it goes out again.
            let item = inputs.keptItem
            let failed = item?.state == .failed
            EventView(
                event: e,
                sending: !failed,
                notSent: failed ? item.map { MessageOutbox.line($0) } : nil,
                retry: failed ? item.map { it in { actions.retryKept(it.id) } } : nil,
                edit: failed ? item.map { it in { actions.editKept(it.id) } } : nil
            )
            .equatable()

        case let .event(e) where e.id.hasPrefix(VoiceOutbox.prefix):
            let item = inputs.voiceItem
            EventView(
                event: e,
                sending: item?.failed == nil,
                notSent: item?.failed,
                retry: item.map { it in { actions.retryVoice(it.id) } },
                discard: item.map { it in { actions.discardVoice(it.id) } }
            )
            .equatable()

        case let .event(e) where e.id.hasPrefix(ChatModel.localPrefix):
            EventView(event: e, sending: true).equatable()

        case let .event(e):
            let openKey = eventOpenKey(e)
            EventView(
                event: e,
                author: inputs.author,
                answeredBy: inputs.answeredBy,
                owner: inputs.owner,
                sendingNow: inputs.sendingNow,
                liveQueue: inputs.liveQueue,
                busy: inputs.busy,
                editingQueued: inputs.editingQueued,
                sendNow: e.queued == true ? { actions.queuedAction("send-now", e) } : nil,
                editQueued: e.queued == true && e.voice == nil && !(e.text ?? "").isEmpty ? { actions.editQueued(e) } : nil,
                cancelQueued: e.queued == true ? { actions.queuedAction("cancel-queued", e) } : nil,
                voiceBusy: inputs.voiceBusy,
                voiceCancel: { actions.voiceAction("voice-cancel", e) },
                voiceRetry: { actions.voiceAction("voice-retry", e) },
                reply: inputs.quotable ? { actions.startQuote(e) } : nil,
                showQuote: { q in actions.showQuoted(q, e.id) },
                fork: inputs.canFork ? { actions.fork(e) } : nil,
                rewind: inputs.canRewind ? { actions.rewind(e) } : nil,
                canActNotice: inputs.canActNotice,
                onNoticeAction: { actions.noticeAction($0) },
                openTask: { actions.openTask($0) },
                jobNameOf: { _ in inputs.jobName },
                onOpenSchedule: inputs.hasSchedule ? { actions.openSchedule() } : nil,
                cite: inputs.cite,
                jumpToEvent: { actions.jumpToEvent($0) },
                replyCount: inputs.replyCount,
                showReplies: inputs.firstReplyId.map { target in { actions.jumpToEvent(target) } },
                reactionChips: inputs.reactionChips,
                canReact: inputs.canReact,
                onReact: inputs.canReact ? { emoji, on in actions.react(e.id, emoji, on) } : nil,
                speaking: inputs.speaking,
                onSpeak: e.kind == "assistant" ? { actions.speak(e.id, inputs.cite?.body ?? e.text ?? "") } : nil,
                rowOpen: openKey != nil ? inputs.open : nil,
                onToggleOpen: openKey.map { key in { actions.toggle(key) } },
                noticeActed: (e.kind == "status" || e.kind == "error") ? inputs.acted : nil,
                onMarkActed: (e.kind == "status" || e.kind == "error") ? { actions.toggle(ChatRowStateKey.acted(e.id)) } : nil
            )
            .equatable()
            if inputs.canRunShell, let blocks = e.shellBlocks {
                ShellButtons(blocks: blocks) { block in
                    actions.runShell(e.id, block)
                }
            }

        case let .tools(list):
            ToolGroup(
                tools: list,
                live: inputs.liveTools,
                developer: inputs.developer,
                taskId: inputs.taskId,
                isOpen: inputs.open,
                onToggle: { actions.toggle(ChatRowStateKey.tools(row.id)) },
                openSteps: inputs.openSteps,
                onToggleStep: { actions.toggle(ChatRowStateKey.step($0)) }
            )

        case let .fileOverlaps(alerts):
            TurnFoldLine(label: tr("File overlap"), open: inputs.open) {
                actions.toggle(row.id)
            } content: {
                ForEach(alerts, id: \.id) { ActivityRow(event: $0, details: true) }
            }

        case .turn:
            EmptyView()
        }
    }

    private func eventOpenKey(_ e: ChatEvent) -> String? {
        switch e.kind {
        case "user" where e.by == "system":
            if case .userMessage(let u) = e.item, let origin = u.origin {
                switch origin.kind {
                case .automation: return ChatRowStateKey.automation(e.id)
                case .agent: return ChatRowStateKey.agentSent(e.id)
                default: return ChatRowStateKey.note(e.id)
                }
            }
            return ChatRowStateKey.note(e.id)
        case "compact": return ChatRowStateKey.compact(e.id)
        case "orchestrator", "command": return ChatRowStateKey.step(e.id)
        case "status", "error": return ChatRowStateKey.note(e.id)
        default: return nil
        }
    }
}
