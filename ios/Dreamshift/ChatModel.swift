import Combine
import Observation
import SwiftUI

/// A reply sent from this phone that the chat from Dreamshift does not show yet: it shows at once, marked "Sending…".
struct ChatOutgoing: Identifiable, Equatable {
    let event: ChatEvent
    /// Replies from the person in the chat when this one was sent; one more means Dreamshift has it.
    let before: Int
    var accepted = false
    var id: String { event.id }
}

/// What the open chat shows from the Store. The chat screen does not observe the Store (every list poll, every 4 s
/// while an agent works, built the whole chat again); it rebuilds only when this changes.
struct ChatStoreView: Equatable {
    var task: TaskItem?
    var me: Me?
    var offline = false
    var people: [String: PersonItem] = [:]
    var places: [PlaceItem] = []
    var browser = false
    var bot: BotStats?
    var flash: Store.Flash?
    var sharedInto: Store.SharedInto?
    var paired = false
    var tabs: [TaskItem] = []
    var fullContext = false
    var starting = false
}

/// Everything the chat shows that is worked out from its events, in one pass whenever the events, the sent replies,
/// the voice messages on their way, the answered cards or the people change. The view's body reads only these: before,
/// each build walked the whole chat about a hundred times (rows, answers, the dock, the quotable messages, the steps).
struct ChatDerived: Equatable {
    /// The chat without the cards in the dock; tool calls in a row fold into one line.
    var rows: [ChatRow] = []
    /// Edited file paths for each finished turn that edited files, keyed by the id of that turn's last shown row.
    var turnFiles: [String: [String]] = [:]
    /// What the dock shows, in this order: questions, else a proposal, else the done card.
    var dockIds: Set<String> = []
    var noOpenAsks = true
    /// The one open question card (the newest; the server keeps one open).
    var focusedAsk: ChatEvent?
    /// An open merge, split, move or Mac card: the "Dreamshift suggests" bar.
    var dockProposal: ChatEvent?
    /// The open done card.
    var dockDone: ChatEvent?
    /// The decision stack whose cards wait (Stack.swift): in the dock while no question card is open.
    var dockStack: ChatEvent?
    var askAnswers: [String: PastAnswer] = [:]
    var doneAnswers: [String: PastAnswer] = [:]
    /// Messages that only picked an option of a card: the folded card shows them, not a bubble.
    var picks: Set<String> = []
    /// Multiplayer: who answered each question card, when it was someone else.
    var answeredBy: [String: String] = [:]
    /// Multiplayer: the name above a message someone else typed.
    var authors: [String: String] = [:]
    /// The messages a reply can quote (their long-press menu has Reply).
    var quotable: Set<String> = []
    var replyCount = 0
    /// The task's prompt as the first message while the server's chat has none of the person yet.
    var firstMessage: ChatEvent?
    /// This task's voice messages that the chat from Dreamshift does not show yet, by their chat event's id.
    var myVoice: [VoiceOutbox.Item] = []
    var voiceItems: [String: VoiceOutbox.Item] = [:]
    /// This task's replies that did not get through or go out again (MessageOutbox), by their chat event's id; not the
    /// ones whose first send still shows as `ChatOutgoing`, nor the ones the chat already shows.
    var kept: [MessageOutbox.Item] = []
    var keptItems: [String: MessageOutbox.Item] = [:]
    /// The last message, answer or card is the agent's text (the small Archive under it).
    var lastIsAssistant = false
    /// Between turns: the newest item is the person's message (a turn starting, web Chat.tsx `turnStarting`).
    var turnStarting = true
    /// The person's messages after the open card (CardFold).
    var sentAfterCard = 0
    /// Agent messages that cite each person message ("1 reply" / "{n} replies", web/cite.ts).
    var replies: [String: [String]] = [:]
    /// Parsed `[On: …]` and `[Replying to …]` cites above assistant messages (web/cite.ts).
    var cites: [String: Cites.Resolved] = [:]

    /// The open card (the one the dock draws).
    var openCardId: String? { focusedAsk?.id ?? dockStack?.id ?? dockProposal?.id ?? dockDone?.id }
}

/// What the one pass (`ChatModel.compute`) reads besides the events: copies of the model's and the Store's values, so
/// it can run off the main actor (a load's answer is worked out there, `ChatModel.load`).
struct ChatInput: Equatable {
    var task: ChatTaskInfo?
    var me: String?
    var multiplayer = false
    var people: [String: PersonItem] = [:]
    var chatSteps: String?
    var closed: [String: String] = [:]
    var pending: [String: [String: Stacks.PendingPick]] = [:]
    var replied: Set<String> = []
    var outbox: [ChatOutgoing] = []
    var voice: [VoiceOutbox.Item] = []
    var kept: [MessageOutbox.Item] = []
}

/// Only what `ChatModel.compute` reads of the task (the same as `DeriveKey`). The list's refresh changes the rest of
/// `TaskItem` (unread, viewAt, the status line) often; with the whole item, a load held while the person typed was
/// almost never shown as worked out off the main actor (`ChatModel.apply`).
struct ChatTaskInfo: Equatable {
    var id: String
    var prompt: String?
    var createdAt: Double?
    /// The task's prompt shows at this time (`createdAt`; `updatedAt` only on old servers without it).
    var at: Double
    var owner: String?
    /// The agent works now (`ChatModel.live`), and since when (only then: it folds the running turn).
    var live: Bool
    var turnStartedAt: Double?

    init(_ t: TaskItem) {
        id = t.id
        prompt = t.prompt
        createdAt = t.createdAt
        at = t.createdAt ?? t.updatedAt
        owner = t.owner
        live = ChatModel.live(t)
        turnStartedAt = live ? t.turnStartedAt : nil
    }
}

/// What the work off the main actor found out about a load's events (`ChatModel.load`).
private struct ChatWorked {
    var changed = false
    /// The chat cache already has these events (no write).
    var cacheSame = false
    var d = ChatDerived()
    var cache: ChatModel.QuotableCache = [:]
}

/// One open chat: its events, the poll, and what is worked out from them (`d`). Owned by the chat screen (made once
/// per open task through `OwnedModel`, not on every build of the screen), so the poll is one loop.
///
/// Observed with Observation (`@Observable`, iOS 17), not as an ObservableObject: a view builds again only when a
/// value it read changes. As an ObservableObject every change (a pending pick, a reaction in flight, a load under way)
/// built the whole chat screen again, also when the screen shows nothing of it.
///
/// The one pass (`compute`) never runs on the main actor once the chat is open: a load's answer, a tap on an option,
/// a pick's reply (`patchStack`), a sent reply and a change of the Store are all worked out off it (`derive`), and
/// only the newest of them is shown (`DeriveOrder`).
@MainActor
@Observable
final class ChatModel {
    let taskId: String
    let store: Store
    /// Read once per opened chat so the list engine never flips mid-chat (`ChatListMode.lazy`).
    let useLazyList = ChatListMode.lazy
    private(set) var events: [ChatEvent]
    /// The chat from Dreamshift is in (until then the saved copy or the loading look shows).
    private(set) var loaded = false
    var error: String?
    /// The chat could not load yet (no events from the server or the cache): an error with Try again (#1322).
    private(set) var loadError: String?
    /// Replies sent from this phone that the chat does not show yet. A change is worked out again (`derive`).
    var outbox: [ChatOutgoing] {
        get { outboxValue }
        set {
            guard newValue != outboxValue else { return }
            outboxValue = newValue
            if !applying { derive() }
        }
    }
    private var outboxValue: [ChatOutgoing] = []
    /// Cards the person replied to on this phone: they leave the dock at once, before Dreamshift confirms.
    var repliedCards: Set<String> {
        get { repliedValue }
        set {
            guard newValue != repliedValue else { return }
            repliedValue = newValue
            derive()
        }
    }
    private var repliedValue: Set<String> = []
    /// Decision stacks closed on this phone while `stack-close` is in flight: they leave the dock at once and roll back on refusal.
    var closedStacks: [String: String] {
        get { closedValue }
        set {
            guard newValue != closedValue else { return }
            closedValue = newValue
            derive()
        }
    }
    private var closedValue: [String: String] = [:]
    /// Optimistic local stack picks in flight (`stackId -> cardId -> PendingPick`), overlaid onto `events` so rapid
    /// sequential taps and stale loads never bounce back to a card whose pick is already processing.
    var pendingPicks: [String: [String: Stacks.PendingPick]] {
        get { pendingValue }
        set {
            guard newValue != pendingValue else { return }
            pendingValue = newValue
            if !patching { derive() }
        }
    }
    private var pendingValue: [String: [String: Stacks.PendingPick]] = [:]
    /// While `patchStack` changes the events and the pending picks together: one pass at its end, not one per change.
    @ObservationIgnored private var patching = false
    /// Optimistic emoji reactions in flight per event id, applied on top of server reactions until the next load settles.
    var pendingReacts: [String: [Reactions.Pending]] = [:]
    /// Bumped by the person's own send: the chat scrolls to it wherever it was.
    private(set) var sent = 0
    /// Reply to one earlier message (Quote.swift): kept per task next to the draft.
    var quote: QuoteDrafts.Saved? {
        get { quoteValue }
        set {
            guard newValue != quoteValue else { return }
            quoteValue = newValue
            QuoteDrafts.set(taskId, newValue)
        }
    }
    private var quoteValue: QuoteDrafts.Saved?
    /// A card of the decision stack points the reply box at itself (CardTarget, web cardtarget.ts): the chip above the
    /// text, and Send goes to the card instead of as a message. In memory only: a chat opened again starts without one.
    var cardTarget: CardTarget?
    /// Debug builds: what the last Send did (the UI tests read it as the Send button's value).
    var sendTrace = ""
    private(set) var d = ChatDerived()
    private(set) var seen = ChatStoreView()
    /// The reply box has the focus (TaskDetailView): the Store's changes then come without animation, the agent's text
    /// on its way updates less often (`AgentText.slow`), and a changed load waits for a pause in the typing (`hold`).
    @ObservationIgnored var composing = false {
        didSet {
            guard composing != oldValue else { return }
            live.slow = composing
            if !composing { applyHeld() }
        }
    }
    /// When the person last typed a key into the reply box (DraftBox.typed). Not published.
    var lastKeyAt: Date { draftBox.lastKeyAt }
    /// The reply box's text (observed by the reply box only) and its attachments (the composer only).
    let draftBox: DraftBox
    let files: AttachmentDraft
    /// The recording and dictation of the reply box, observed only by the composer's parts. Owned by VoiceRecorder,
    /// not by this model: a screen made again (a preview beside the chat, back to the list) never ends a recording.
    var dictation: Dictation { VoiceRecorder.shared.box(taskId).dictation }
    var voice: VoiceNote { VoiceRecorder.shared.box(taskId).voice }
    /// The agent's text while it writes (the push stream's `delta`, AgentText.swift): observed by the StreamingBubble
    /// only. It goes in the same update in which a load brings its message (`live.settle`).
    let live: AgentText

    /// The ETag of the chat the model has (the poll mostly gets a 304 with it).
    @ObservationIgnored private var etag: String?
    /// Every load counts up: an answer to an older load that comes after a newer one's is dropped.
    @ObservationIgnored private var generation = 0
    @ObservationIgnored private var inFlight = 0
    @ObservationIgnored private var pollTask: Task<Void, Never>?
    /// When the last load started: while the push stream is connected the poll loads only after `chatFallback` seconds.
    @ObservationIgnored private var loadedAt = Date.distantPast
    /// The stream said the chat changed while a load was under way: one more load when it ends.
    @ObservationIgnored private var pushedAgain = false
    nonisolated static let chatFallback: TimeInterval = 15
    /// A changed load while the person types, worked out and waiting for a pause (`hold`); the newest one only.
    @ObservationIgnored private var held: Loaded?
    @ObservationIgnored private var holdTask: Task<Void, Never>?
    /// Since when a load waits (the first one held): it shows at the latest `maxHold` later, also while keys go on.
    @ObservationIgnored private var heldSince: Date?
    /// The held load worked out again off the main actor, when what `compute` read changed while it waited.
    @ObservationIgnored private var reworkTask: Task<Void, Never>?
    /// Counts every change of the events on screen (`apply`, `hide`, `patchStack`): a load compares with the events of
    /// before its await, so after another change meanwhile its "unchanged" no longer holds.
    @ObservationIgnored private var revision = 0
    /// When a changed load was last shown.
    @ObservationIgnored private var appliedAt = Date.distantPast
    /// While typing, a changed load shows at most every `typingGap` and never within `keyQuiet` of the last key.
    nonisolated static let typingGap: TimeInterval = 2
    nonisolated static let keyQuiet: TimeInterval = 0.3
    nonisolated static let maxHold: TimeInterval = 5
    /// `apply` sets the outbox and `d` itself: the outbox's own `derive` would work the chat out a second time.
    @ObservationIgnored private var applying = false
    /// Which change `d` follows, so an older pass never replaces a newer one (`derive`).
    @ObservationIgnored private var order = DeriveOrder()
    /// The pass under way off the main actor (one at a time; changes meanwhile are worked out after it, together).
    @ObservationIgnored private var deriveTask: Task<Void, Never>?
    /// The animation the newest change asked for (the Store's changes come `.snappy`, a hidden reply fades).
    @ObservationIgnored private var deriveAnimation: Animation?
    /// How often the one pass ran, on the main actor and off it (ChatDeriveTests; the numbers in the PR text).
    @ObservationIgnored private(set) var passes = (main: 0, off: 0)

    /// A load's answer that changed the chat, worked out off the main actor and ready to show.
    private struct Loaded {
        var list: [ChatEvent]
        var d: ChatDerived
        var cache: QuotableCache
        /// What `d` was worked out from: when it is still the same at `apply`, `d` is used as it is.
        var input: ChatInput
        var started: Date
    }
    @ObservationIgnored private var subs: Set<AnyCancellable> = []
    @ObservationIgnored private var storeDirty = false
    @ObservationIgnored private var voiceDirty = false
    /// What the derived values read from the Store, to work them out again only when one of these changed.
    @ObservationIgnored private var deriveKey: DeriveKey?
    typealias QuotableCache = [String: (text: String?, ok: Bool)]
    @ObservationIgnored private var quotableCache: QuotableCache = [:]
    /// The view's link handling, in a box the OpenURLAction holds (not the model itself).
    private final class LinkBox { var handler: ((URL) -> OpenURLAction.Result)? }
    private let links: LinkBox
    /// One OpenURLAction for the chat's whole life: a new one on every build changed the environment of every message.
    private let linkAction: OpenURLAction

    private struct DeriveKey: Equatable {
        var me: String?
        var multiplayer: Bool
        var people: [String: PersonItem]
        var prompt: String?
        var createdAt: Double?
        var updatedAt: Double?
        var owner: String?
        /// "Steps in the chat" and whether the agent works now (since when): the fold of finished turns.
        var steps: String?
        var live: Bool
        var liveSince: Double?
    }

    init(taskId: String, store: Store) {
        self.taskId = taskId
        self.store = store
        // Once per open task (the memory copy, else the saved file).
        events = ChatCache.get(taskId) ?? []
        draftBox = DraftBox(taskId: taskId)
        files = AttachmentDraft()
        let box = LinkBox()
        links = box
        linkAction = OpenURLAction { url in box.handler?(url) ?? .systemAction }
        live = AgentText.of(taskId)
        quoteValue = QuoteDrafts.get(taskId)
        // A fork's draft lists the message's files (TaskDetailView `branch`): they show as tiles.
        draftBox.text = files.restore(draftBox.text, api: store.api)
        #if DEBUG
        if let t = UserDefaults.standard.string(forKey: "demoStreaming"), !t.isEmpty { AgentText.demo(taskId, t) }
        // `-demoOutbox 1` (ios-shots.sh): a reply that did not get through, "Not sent" with Retry and Edit.
        if UserDefaults.standard.bool(forKey: "demoOutbox") { MessageOutbox.shared.seedDemo(taskId: taskId) }
        #endif
        seen = snapshot()
        deriveKey = key()
        // The first look of the chat (the saved copy): on the main actor, so the screen opens with it, not empty.
        let first = ChatModel.compute(events, input(), quotable: [:])
        passes.main += 1
        d = first.d
        quotableCache = first.cache
        // A chat closed while the person typed left its text box slow (`composing` starts false here).
        live.slow = false
        live.holding = false
        // The Store and the voice messages publish *before* they change: read them on the next turn of the main loop,
        // once for all changes made in one go.
        store.objectWillChange.sink { [weak self] _ in self?.storeWillChange() }.store(in: &subs)
        VoiceOutbox.shared.objectWillChange.sink { [weak self] _ in self?.voiceWillChange() }.store(in: &subs)
        MessageOutbox.shared.objectWillChange.sink { [weak self] _ in self?.voiceWillChange() }.store(in: &subs)
        // The push stream (LiveStream.swift): this task's chat changed (object: its id), or the stream connected again
        // (object: nil). Delivered on the main queue, where the stream posts it.
        NotificationCenter.default.publisher(for: LiveStream.taskChanged).sink { [weak self] n in
            guard let self else { return }
            if let id = n.object as? String, id != self.taskId { return }
            self.pushed()
        }.store(in: &subs)
        // The text's end can come after the load that brought its message: it goes at once then.
        live.onEnd = { [weak self] in
            guard let self else { return }
            self.live.settle(self.events)
        }
    }

    /// The chat's link handling (OpenURLAction), the same object on every build.
    func openURL(_ handler: @escaping (URL) -> OpenURLAction.Result) -> OpenURLAction {
        links.handler = handler
        return linkAction
    }

    func setLinks(_ handler: @escaping (URL) -> OpenURLAction.Result) { links.handler = handler }

    // MARK: The Store and the voice outbox

    private func storeWillChange() {
        guard !storeDirty else { return }
        storeDirty = true
        Task { @MainActor [weak self] in
            guard let self else { return }
            self.storeDirty = false
            if self.store.task(self.taskId) != nil || self.store.bot(self.taskId)?.isFixed != true { self.idleBot = nil }
            let s = self.snapshot()
            let k = self.key()
            guard s != self.seen || k != self.deriveKey else { return }
            // The task on screen needs the person or finished: one tap (never for the first load, never off screen).
            if self.loaded, self.pollTask != nil, Haptics.turnEnded(before: self.seen.task, after: s.task) { Haptics.success() }
            let stepsChanged = s.me?.chatSteps != self.seen.me?.chatSteps
            let justStarted = self.seen.starting && !s.starting
            // The Store's own changes come animated (its publish); the chat follows them the same way. Not while the
            // person types: an animated build of the whole chat under the reply box made keys lag and the field lose
            // its focus.
            withAnimation(self.composing ? nil : .snappy) {
                if s != self.seen { self.seen = s }
            }
            if k != self.deriveKey { self.deriveKey = k; self.derive(self.composing ? nil : .snappy) }
            if (stepsChanged && self.loaded) || (justStarted && !self.loaded) { await self.load() }
        }
    }

    private func voiceWillChange() {
        guard !voiceDirty else { return }
        voiceDirty = true
        Task { @MainActor [weak self] in
            guard let self else { return }
            self.voiceDirty = false
            self.derive()
        }
    }

    // Idle fixed Bots are omitted from the chat list. Keep their details with this screen so
    // a list refresh neither drops the title nor makes a hidden chat appear in Chats.
    @ObservationIgnored private var idleBot: TaskItem?
    var chatTask: TaskItem? { store.task(taskId) ?? idleBot }

    func loadIdleBot() async {
        guard seen.bot?.isFixed == true, store.task(taskId) == nil, let api = store.api,
              let item = try? await api.task(taskId), !Task.isCancelled,
              store.pairing == api.pairing, store.task(taskId) == nil else { return }
        idleBot = item
        storeWillChange()
    }

    private func snapshot() -> ChatStoreView {
        ChatStoreView(task: chatTask, me: store.me, offline: store.offline, people: store.people, places: store.places,
                      browser: store.hasBrowser, bot: store.bot(taskId), flash: store.flash, sharedInto: store.sharedInto,
                      paired: store.pairing != nil, tabs: ChatHistory.tabs(store.task(taskId), store.tasks),
                      fullContext: store.personal?.fullContext == true, starting: store.isStarting(taskId))
    }

    private func key() -> DeriveKey {
        let t = chatTask
        return DeriveKey(me: store.me?.person, multiplayer: store.multiplayer, people: store.multiplayer ? store.people : [:],
                         prompt: t?.prompt, createdAt: t?.createdAt, updatedAt: t?.createdAt == nil ? t?.updatedAt : nil, owner: t?.owner,
                         steps: store.me?.chatSteps, live: Self.live(t), liveSince: Self.live(t) ? t?.turnStartedAt : nil)
    }

    /// The agent works on this task now: its turn never folds.
    nonisolated static func live(_ t: TaskItem?) -> Bool { t?.busy == true || t?.status == "working" }

    // MARK: Events

    /// Works the derived values out again (one pass) off the main actor, from the model's values now; shows them only
    /// when no newer change came meanwhile (`DeriveOrder`), and only when something changed. Changes while a pass
    /// runs are worked out after it, in one pass. `animation`: how the change shows (nil: at once).
    func derive(_ animation: Animation? = nil) {
        order.request()
        if let animation { deriveAnimation = animation }
        guard deriveTask == nil else { return }
        deriveTask = Task { @MainActor [weak self] in await self?.deriveLoop() }
    }

    /// The passes `derive` asked for, one at a time, until `d` follows the newest change.
    private func deriveLoop() async {
        defer { deriveTask = nil }
        while let target = order.next() {
            let shown = events, now = input(), cache = quotableCache, prior = d
            let worked = await Task.detached(priority: .userInitiated) { () -> (d: ChatDerived, cache: QuotableCache, same: Bool) in
                let next = Perf.interval("chat derive") { ChatModel.compute(shown, now, quotable: cache) }
                // The compare too: a long chat's rows compared on the main actor cost a frame.
                return (next.d, next.cache, next.d == prior)
            }.value
            passes.off += 1
            guard order.finished(target) else { continue }
            let animation = deriveAnimation
            deriveAnimation = nil
            quotableCache = worked.cache
            if !worked.same { withAnimation(animation) { d = worked.d } }
        }
    }

    /// Waits until `d` follows every change made so far (tests).
    func settled() async {
        while let t = deriveTask { await t.value }
    }

    /// `d` was set from a pass of the model's values now (`apply`): a pass still under way is older and is dropped.
    private func shownCurrent(_ next: ChatDerived, cache: QuotableCache) {
        order.superseded()
        deriveAnimation = nil
        quotableCache = cache
        d = next
    }

    /// The values the one pass reads, from the model and the Store now (`outbox`: the outbox as it will be).
    private func input(outbox: [ChatOutgoing]? = nil) -> ChatInput {
        ChatInput(task: chatTask.map(ChatTaskInfo.init), me: store.me?.person, multiplayer: store.multiplayer, people: store.people,
                  chatSteps: store.me?.chatSteps, closed: closedStacks, pending: pendingPicks, replied: repliedCards,
                  outbox: outbox ?? self.outbox, voice: VoiceOutbox.shared.items(for: taskId), kept: MessageOutbox.shared.items(for: taskId))
    }

    /// A queued reply's Cancel: hidden at once. The next load must bring the server's whole chat (not a 304), so a
    /// failed Cancel shows it again.
    func hide(_ id: String) {
        etag = nil
        // A load already under way carries the old ETag; its answer must not count (or bring the ETag back).
        generation += 1
        revision += 1
        dropHeld()
        withAnimation {
            events.removeAll { $0.id == id }
        }
        derive(.default)
    }

    /// Records or clears an optimistic local pick on a decision stack card.
    func setPendingPick(stackId: String, cardId: String, pick: Stacks.PendingPick?) {
        var map = pendingPicks[stackId] ?? [:]
        if let pick { map[cardId] = pick } else { map.removeValue(forKey: cardId) }
        if map.isEmpty { pendingPicks.removeValue(forKey: stackId) } else { pendingPicks[stackId] = map }
    }

    /// Patches a decision stack event in place from an authoritative 200/409 server reply so the UI updates at once
    /// without waiting for a second GET or SSE push, and invalidates any stale in-flight load.
    /// `settled`: the card whose pick this reply answers; its optimistic pick goes in the same pass (a pick's reply
    /// worked the whole chat out three times on the main actor, right as the next card came in).
    func patchStack(_ stackId: String, title: String? = nil, cards: [StackCard]? = nil, card: StackCard? = nil, closed: String?? = nil,
                    settled: String? = nil) {
        guard cards != nil || card != nil || closed != nil else {
            if let settled { setPendingPick(stackId: stackId, cardId: settled, pick: nil) }
            return
        }
        guard let i = events.firstIndex(where: { $0.id == stackId && $0.kind == "stack" }) else {
            if let settled { setPendingPick(stackId: stackId, cardId: settled, pick: nil) }
            return
        }
        patching = true
        defer { patching = false }
        if let settled { setPendingPick(stackId: stackId, cardId: settled, pick: nil) }
        etag = nil
        generation += 1
        revision += 1
        dropHeld()
        var ev = events[i]
        if let title { ev.title = title }
        if let cards {
            ev.cards = cards
        } else if let card, var list = ev.cards, let ci = list.firstIndex(where: { $0.id == card.id }) {
            list[ci] = card
            ev.cards = list
        }
        if let closed { ev.closed = closed }
        events[i] = ev
        if let updated = ev.cards, let cur = pendingPicks[stackId] {
            let pruned = Stacks.prunePendingPicks(updated, pending: cur)
            if pruned.isEmpty { pendingPicks.removeValue(forKey: stackId) } else if pruned != cur { pendingPicks[stackId] = pruned }
        }
        derive()
    }

    /// The person sent something from this phone (the chat scrolls to it).
    func didSend() { sent += 1 }

    /// The chat's poll every 2.5 s: one loop, a load at a time (a load still under way skips its turn); a running loop
    /// is replaced, so there is never more than one (#1322).
    func startPoll() {
        draftBox.live = true
        // The push stream brings this chat's agent text as it writes it.
        store.watchChat(taskId)
        pollTask?.cancel()
        pollTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(2.5))
                guard !Task.isCancelled, let self else { return }
                guard self.inFlight == 0 else { continue }
                // The stream says when the chat changed: the poll only catches what it might have missed.
                if self.store.streaming, Date().timeIntervalSince(self.loadedAt) < ChatModel.chatFallback { continue }
                await self.turn()
            }
        }
    }

    /// One load of the poll or the stream, then the chat counts as read.
    private func turn() async {
        await load()
        if loaded, let t = store.task(taskId), store.isUnread(t) { await store.markSeen(t, unread: false) }
    }

    /// The push stream said this chat changed: it loads now while it is on screen (a load under way loads once more
    /// when it ends, so the change is never missed).
    private func pushed() {
        guard pollTask != nil else { return }
        if inFlight > 0 { pushedAgain = true; return }
        Task { @MainActor [weak self] in await self?.turn() }
    }

    /// The chat left the screen: the poll stops, and the link handler (it holds the view) is let go.
    func stopPoll() {
        pollTask?.cancel()
        pollTask = nil
        if let r = held { apply(r) }
        live.slow = false
        links.handler = nil
        draftBox.live = false
    }

    /// Server-folded turns loaded on demand (`GET /api/tasks/:id/events?fold=<foldId>`).
    var loadedFolds: [String: [ChatRow]] = [:]
    var loadingFolds: Set<String> = []
    @ObservationIgnored private var loadedFolded = false
    /// How many events the open chat loads: its end only, with its open cards and decision stacks (server eventsPage).
    /// A Bot's whole chat (37k events) was 20 MB to download and decode at every change while it worked.
    static let page = 300
    /// A chat loaded ahead or read for its card (ChatCache.prefetch, the priority card): its last events.
    static let tail = 60
    /// How many events are before the oldest loaded row (0: the whole chat is here).
    private(set) var older = 0
    /// Older pages are loaded in front of the polled page (the person scrolled up, or Find loaded the rest). The poll
    /// still asks only for the chat's end and joins it onto them (ChatPaging.join). Once the whole chat loaded at the
    /// top of the page and then at every change: a Bot's 10k rows, 27 MB of JSON each time, and the phone stuttered.
    @ObservationIgnored private var earlier = false
    /// Where the oldest loaded run starts: the `before` of the next older page.
    @ObservationIgnored private var earlierFrom: String?
    @ObservationIgnored private var loadingEarlier = false
    /// The last polled page as the server sent it (the chat's end, its `older` and `from`), and the cards it brought
    /// along before its run (ChatPaging.carried).
    @ObservationIgnored private var lastPage: (events: [ChatEvent], older: Int, from: String?)?
    @ObservationIgnored private var carried: Set<String> = []

    /// The page before the oldest loaded row, once the person scrolls up to it: one page at a time.
    func loadEarlier() {
        guard loaded, older > 0, let from = earlierFrom, !loadingEarlier, let api = store.api else { return }
        loadingEarlier = true
        let folded = loadedFolded, id = taskId
        Task { @MainActor [weak self] in
            let got = try? await api.events(id, etag: nil, folded: folded, limit: Self.page, before: from)
            guard let self else { return }
            self.loadingEarlier = false
            // The rows it goes in front of must still be shown: a poll meanwhile moves the page's start while an agent
            // works (that page is still fine), but one that could not join dropped the rows before.
            guard let got, let page = got.events, self.loadedFolded == folded,
                  (self.held?.list ?? self.events).contains(where: { $0.id == from }) else { return }
            // A server from before older pages answers the chat's end again: there are no older pages to load from it.
            if page.contains(where: { $0.id == from }) { if self.older != 0 { self.older = 0 }; return }
            self.showEarlier(ChatPaging.prepend(shown: self.held?.list ?? self.events, from: from, page: page), older: got.older, from: got.from)
        }
    }

    /// Find in chat searches the whole chat: the part before the loaded rows comes once (the poll goes on asking only
    /// for the chat's end).
    func loadAllEarlier() {
        guard loaded, older > 0, !loadingEarlier, let api = store.api else { return }
        loadingEarlier = true
        let folded = loadedFolded, id = taskId
        Task { @MainActor [weak self] in
            let got = try? await api.events(id, etag: nil, folded: folded, limit: nil)
            guard let self else { return }
            self.loadingEarlier = false
            guard let got, let all = got.events, self.loadedFolded == folded else { return }
            self.showEarlier(all, older: 0, from: nil)
        }
    }

    /// Back at the newest part (or Find closed there): the chat holds its polled page again, older pages load again on
    /// scroll-up. Rows loaded by scrolling up stayed for as long as the chat was open, and every change worked them out.
    func dropEarlier() {
        guard earlier, !loadingEarlier, let p = lastPage else { return }
        earlier = false
        earlierFrom = p.from
        showRows(p.events, older: p.older)
    }

    /// Older rows went in front (or the whole chat came): shown at once, worked out off the main actor.
    private func showEarlier(_ list: [ChatEvent], older: Int, from: String?) {
        earlier = true
        earlierFrom = from
        showRows(list, older: older)
    }

    private func showRows(_ list: [ChatEvent], older: Int) {
        if self.older != older { self.older = older }
        // A load under way started from the rows before: its answer no longer counts, and one more load follows it.
        generation += 1
        revision += 1
        if inFlight > 0 { pushedAgain = true }
        dropHeld()
        events = list
        derive()
    }

    func loadFold(_ foldId: String) async {
        guard let api = store.api, loadedFolds[foldId] == nil, !loadingFolds.contains(foldId) else { return }
        loadingFolds.insert(foldId)
        defer { loadingFolds.remove(foldId) }
        do {
            let evs = try await api.foldEvents(taskId, fold: foldId)
            var grouped: [ChatRow] = []
            for e in evs {
                if e.kind == "tool", e.quiet == true { continue }
                if ToolSteps.isLiveThought(e) { continue }
                let liveSub = TurnFold.isRunningSubagent(e)
                if ToolSteps.isStep(e), !liveSub, case let .tools(list)? = grouped.last, !list.contains(where: TurnFold.isRunningSubagent) {
                    grouped[grouped.count - 1] = .tools(list + [e])
                } else {
                    grouped.append(ToolSteps.isStep(e) ? .tools([e]) : .event(e))
                }
            }
            loadedFolds[foldId] = grouped
        } catch {
            loadedFolds[foldId] = []
        }
    }

    @discardableResult
    func load() async -> Bool {
        guard let api = store.api else { return false }
        // A new task this phone is still creating (POST /api/tasks in flight) is not on the server yet: wait for
        // `finishStarting` or the list to carry it instead of firing a 404.
        if store.isStarting(taskId) { return false }
        let signpost = Perf.begin("chat load")
        defer { Perf.end("chat load", signpost) }
        generation += 1
        let gen = generation
        inFlight += 1
        let started = Date()
        defer {
            inFlight -= 1
            if inFlight == 0, pushedAgain {
                pushedAgain = false
                if pollTask != nil { Task { @MainActor [weak self] in await self?.turn() } }
            }
        }
        do {
            // Only once the model has the server's chat: an etag of its own (a copy from the cache has none).
            let cacheRound = ChatCache.round
            let wantFolded = (ChatSteps(rawValue: store.me?.chatSteps ?? "") ?? .fold) == .fold
            let foldChanged = wantFolded != loadedFolded
            let useEtag = loaded && !events.isEmpty && !foldChanged ? etag : nil
            // Always the chat's end only, also with older pages loaded (they stay, ChatPaging.join).
            let got = try await api.events(taskId, etag: useEtag, folded: wantFolded, limit: Self.page)
            loadedFolded = wantFolded
            // A newer load started meanwhile: its answer counts, not this older one.
            guard gen == generation else { return false }
            guard var list = got.events else {
                // Only bump `loadedAt` once a load actually succeeded; a failed/superseded load must never silence the fallback poll.
                loadedAt = Date()
                if etag != got.etag { etag = got.etag }
                // Unchanged (304): nothing to decode or build again. A reply or voice message sent meanwhile may already be in it.
                settleOutbox()
                VoiceOutbox.shared.settle(taskId: taskId, events: events)
                MessageOutbox.shared.settle(taskId: taskId, events: events)
                MessageOutbox.shared.loaded(taskId: taskId, started: started)
                if held != nil {
                    // The chat waiting to show (`hold`) is the server's chat now too: it counts as loaded now (the text
                    // on its way gives its place to it when it shows).
                    held?.started = started
                } else {
                    live.settle(events, loadStarted: started)
                }
                if error != nil { error = nil }
                if loadError != nil { loadError = nil }
                return true
            }
            #if DEBUG
            // `-demoVoiceBubbles 1`: the voice bubble's states at the end of the chat (screenshots).
            if UserDefaults.standard.bool(forKey: "demoVoiceBubbles") { list += VoiceBubble.demoEvents }
            #endif
            // The chat's end as the server sent it (what the cache keeps); with older pages loaded it joins onto them.
            let page = list
            if foldChanged { earlier = false }
            if earlier, let joined = ChatPaging.join(shown: held?.list ?? events, page: page, from: got.from, carried: carried) {
                list = joined
            } else {
                earlier = false
                earlierFrom = got.from
                if older != got.older { older = got.older }
            }
            lastPage = (page, got.older, got.from)
            carried = Set(ChatPaging.carried(page, from: got.from).map(\.id))
            // Prune optimistic stack picks the server has already caught up with.
            if !pendingPicks.isEmpty {
                var nextPending = pendingPicks
                for e in list where e.kind == "stack" {
                    if let cur = nextPending[e.id], let cards = e.cards {
                        let pruned = Stacks.prunePendingPicks(cards, pending: cur)
                        if pruned.isEmpty { nextPending.removeValue(forKey: e.id) } else { nextPending[e.id] = pruned }
                    }
                }
                if nextPending != pendingPicks { pendingPicks = nextPending }
            }
            // Whether the chat changed, and what it shows then, are worked out off the main actor (a long chat is
            // thousands of events: the compare and the one pass took the main thread from the keys the person types).
            let fresh = list
            // The replies kept as "Not sent" that this chat shows leave first, so the pass below has the outbox as it will be.
            MessageOutbox.shared.settle(taskId: taskId, events: fresh)
            let base = input(outbox: Self.settled(outbox, events: fresh))
            let rev = revision
            var work = await Self.workOut(fresh, against: events, kept: ChatCache.peek(taskId), page: page, base, quotable: quotableCache)
            // A newer load or a local change (Cancel of a queued reply) came meanwhile: this answer no longer counts.
            guard gen == generation else { return false }
            if !work.changed, revision != rev {
                // A held load showed meanwhile: "unchanged" was against the events before it. This answer is the
                // server's newest chat, so it shows (worked out again, off the main actor).
                let again = await Self.workOut(fresh, against: nil, kept: nil, page: page, base, quotable: quotableCache)
                guard gen == generation else { return false }
                work.changed = true
                work.d = again.d
                work.cache = again.cache
            }
            loadedAt = Date()
            if etag != got.etag { etag = got.etag }
            if work.changed {
                let r = Loaded(list: fresh, d: work.d, cache: work.cache, input: base, started: started)
                // While the person types, a changed chat waits for a pause (the newest one only); their own message
                // shows at once anyway (the outbox), and a load that brings it is not held.
                if loaded, composing, outbox.isEmpty, d.kept.isEmpty,
                   case let wait = Self.holdFor(now: Date(), appliedAt: appliedAt, lastKeyAt: lastKeyAt, heldSince: heldSince), wait > 0 {
                    hold(r, wait)
                } else {
                    apply(r)
                }
            } else {
                // The server's chat is the one on screen: a chat waiting to show is older.
                dropHeld()
                withAnimation(!loaded && events.isEmpty ? .easeOut(duration: 0.2) : nil) {
                    if !loaded { loaded = true }
                    settleOutbox()
                    live.settle(fresh, loadStarted: started)
                }
                VoiceOutbox.shared.settle(taskId: taskId, events: fresh)
            }
            // What waits in the outbox may go out again now (once the connection came back).
            MessageOutbox.shared.loaded(taskId: taskId, started: started)
            // A server switch or Disconnect (ChatCache.clear) ran meanwhile: the old server's chat is not cached again.
            // Only the chat's end goes into the cache, never the older pages loaded in front of it.
            if ChatCache.current(cacheRound) { ChatCache.set(taskId, page, updatedAt: store.task(taskId)?.updatedAt, changed: !work.cacheSame) }
            if error != nil { error = nil }
            if loadError != nil { loadError = nil }
            return true
        } catch {
            guard gen == generation else { return false }
            // A load the view itself ended (it closed) is no failure.
            if error is CancellationError { return false }
            // A new task this phone just started (it opens with its own id at once) may not be on the server yet: its
            // 404 is "not there yet", not an error; the next poll reads it (#1106). Its "seen" waits for that too.
            if case APIError.http(404, _) = error, !loaded, store.isRecentlyStarted(taskId) || store.task(taskId) != nil { return false }
            let message = error.localizedDescription
            // Into the bug report's error log once per failure, not every 2.5 s while it lasts.
            if self.error != message { ErrorLog.add(ChatLoad.logLine(taskId: taskId, loaded: loaded, error: error)) }
            if self.error != message { self.error = message }
            if !loaded, loadError != message { loadError = message }
            return false
        }
    }

    /// A sent reply leaves the outbox when the chat from Dreamshift shows it.
    private func settleOutbox() {
        let next = Self.settled(outbox, events: events)
        // Only when one goes: a write to the state builds the chat again, also when nothing changed.
        if next.count != outbox.count { outbox = next }
    }

    /// The outbox without the replies `events` show (pure).
    nonisolated static func settled(_ outbox: [ChatOutgoing], events: [ChatEvent]) -> [ChatOutgoing] {
        guard !outbox.isEmpty else { return outbox }
        let n = events.filter { $0.kind == "user" && $0.by != "orchestrator" && $0.by != "system" }.count
        let texts = Set(events.filter { $0.kind == "user" }.compactMap { $0.text?.trimmingCharacters(in: .whitespacesAndNewlines) })
        let gone = { (o: ChatOutgoing) in texts.contains(o.event.text ?? "") || (o.accepted && n > o.before) }
        return outbox.contains(where: gone) ? outbox.filter { !gone($0) } : outbox
    }

    /// A load's events against the ones on screen (`prior`; nil: taken as changed), off the main actor: whether they
    /// changed, the one pass for them, and whether the chat cache has its `page` already (`kept`).
    nonisolated private static func workOut(_ fresh: [ChatEvent], against prior: [ChatEvent]?, kept: [ChatEvent]?, page: [ChatEvent], _ base: ChatInput,
                                         quotable: QuotableCache) async -> ChatWorked {
        await Task.detached(priority: .userInitiated) { () -> ChatWorked in
            var w = ChatWorked()
            w.cacheSame = kept.map { $0 == page } ?? false
            if let prior, fresh == prior { return w }
            let next = Perf.interval("chat derive") { ChatModel.compute(fresh, base, quotable: quotable) }
            w.changed = true
            w.d = next.d
            w.cache = next.cache
            return w
        }.value
    }

    // MARK: While the person types

    /// How long a changed load waits while the person types: until `typingGap` after the last change shown and
    /// `keyQuiet` after the last key (0: it shows now), but never past `maxHold` after it began to wait (`heldSince`,
    /// nil: it begins now). Pure, tested.
    nonisolated static func holdFor(now: Date, appliedAt: Date, lastKeyAt: Date, heldSince: Date? = nil) -> TimeInterval {
        let wait = max(0, appliedAt.addingTimeInterval(typingGap).timeIntervalSince(now), lastKeyAt.addingTimeInterval(keyQuiet).timeIntervalSince(now))
        let left = max(0, (heldSince ?? now).addingTimeInterval(maxHold).timeIntervalSince(now))
        return min(wait, left)
    }

    /// Keeps a changed load until the typing allows it (`applyHeld`); a newer one replaces it. The agent's ended text
    /// stays meanwhile (`AgentText.holding`): its message may be in the load that waits.
    private func hold(_ r: Loaded, _ wait: TimeInterval) {
        held = r
        if heldSince == nil { heldSince = Date() }
        live.holding = true
        reworkTask?.cancel()
        reworkTask = nil
        holdTask?.cancel()
        holdTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(wait))
            guard !Task.isCancelled, let self else { return }
            self.applyHeld()
        }
    }

    /// The held load shows now when the typing allows it (or the reply box lost the focus); else it waits on.
    private func applyHeld() {
        guard let r = held, reworkTask == nil else { return }
        if composing, outbox.isEmpty {
            let wait = Self.holdFor(now: Date(), appliedAt: appliedAt, lastKeyAt: lastKeyAt, heldSince: heldSince)
            if wait > 0 { hold(r, wait); return }
        }
        apply(r)
    }

    /// What the one pass read changed after a load was worked out (a reply sent, a card answered, the agent began or
    /// stopped): the load is worked out again off the main actor first, then shows (`apply`). It waits as the held
    /// load meanwhile, so a newer load or a local change of the events (`hold`, `dropHeld`) replaces it.
    private func rework(_ r: Loaded) {
        held = r
        holdTask?.cancel()
        holdTask = nil
        reworkTask?.cancel()
        let now = input(outbox: Self.settled(outbox, events: r.list))
        let list = r.list, cache = r.cache
        reworkTask = Task { @MainActor [weak self] in
            let next = await Task.detached(priority: .userInitiated) {
                Perf.interval("chat derive") { ChatModel.compute(list, now, quotable: cache) }
            }.value
            // A newer load replaced it, or it was dropped or shown meanwhile (`hold`, `dropHeld` end this task).
            guard !Task.isCancelled, let self, var h = self.held else { return }
            self.passes.off += 1
            self.reworkTask = nil
            h.d = next.d
            h.cache = next.cache
            h.input = now
            self.apply(h)
        }
    }

    private func dropHeld() {
        held = nil
        heldSince = nil
        live.holding = false
        holdTask?.cancel()
        holdTask = nil
        reworkTask?.cancel()
        reworkTask = nil
    }

    /// Shows a changed load: its events, the outbox without what they show, and `d` as worked out off the main actor,
    /// all in one update. When what the pass read changed meanwhile, it is worked out again off the main actor first
    /// (`rework`): the events never show with a `d` of other values, and the main actor never runs the pass.
    private func apply(_ r: Loaded) {
        let settled = Self.settled(outbox, events: r.list)
        guard r.input == input(outbox: settled) else { rework(r); return }
        dropHeld()
        appliedAt = Date()
        revision += 1
        // Fades in only when there was nothing on screen; over a saved copy the chat changes in place.
        let fade = !loaded && events.isEmpty
        withAnimation(fade ? .easeOut(duration: 0.2) : nil) {
            events = r.list
            if !loaded { loaded = true }
            if settled.count != outbox.count {
                applying = true
                outbox = settled
                applying = false
            }
            // Always: `d` on screen may be of other events than the load compared with (a held load shown meanwhile).
            // A local pass still under way is of older events: it no longer shows.
            shownCurrent(r.d, cache: r.cache)
            // The text on its way gives its place to its message in this same update (no flash, no jump).
            live.settle(r.list, loadStarted: r.started)
        }
        VoiceOutbox.shared.settle(taskId: taskId, events: r.list)
    }

    // MARK: The one pass

    nonisolated static let localPrefix = "local-"

    /// Everything in `ChatDerived`, the same rules as before (web/dock.ts for the dock and the answers). Pure: it reads
    /// only its arguments (copies), so `load` runs it off the main actor. `quotable`: the last pass's excerpt checks
    /// by message (returned with the new ones).
    nonisolated static func compute(_ shown: [ChatEvent], _ input: ChatInput, quotable quotableCache: QuotableCache) -> (d: ChatDerived, cache: QuotableCache) {
        let events = Stacks.applyingPendingPicks(Stacks.applyingClosed(shown, closed: input.closed), pending: input.pending)
        let me = input.me
        let multiplayer = input.multiplayer
        let task = input.task
        let outbox = input.outbox
        let personName = { (id: String?) in Store.personName(id, people: input.people) }
        var out = ChatDerived()

        // This task's voice messages that the chat from Dreamshift does not show yet.
        let shownVoice = Set(events.compactMap { $0.voice?.id })
        let myVoice = input.voice.filter { $0.voiceId.map { !shownVoice.contains($0) } ?? true }
        out.myVoice = myVoice
        out.voiceItems = Dictionary(myVoice.map { ($0.event.id, $0) }, uniquingKeysWith: { a, _ in a })

        // The replies kept in the outbox (MessageOutbox): not the ones whose first send shows as its `ChatOutgoing`
        // bubble, nor the ones these events show already (the outbox rule's settle; the load removes them for good).
        let outIds = Set(outbox.map(\.id))
        var kept = input.kept.filter { !outIds.contains(Self.localPrefix + $0.id) }
        if !kept.isEmpty {
            let left = OutboxRules.stillKept(kept.map(\.msg), events.filter { $0.kind == "user" }.map { OutboxRules.Event($0) })
            kept = left.map { kept[$0] }
        }
        out.kept = kept
        out.keptItems = Dictionary(kept.map { ($0.event.id, $0) }, uniquingKeysWith: { a, _ in a })

        // The open question cards a voice message on its way answers (web/dock.ts `voiceAnswered`): Dreamshift marks the
        // card only when the transcript is ready, so until then it already counts as answered and moves into the chat.
        var voiceAnswered: Set<String> = []
        if let last = events.lastIndex(where: { $0.kind == "user" && $0.explain != true && $0.by != "system" && $0.by != "orchestrator" && $0.voice?.state == "pending" }) {
            voiceAnswered = Set(events[..<last].filter { $0.kind == "ask" && $0.answered != true && $0.closed == nil && $0.proposal == nil }.map(\.id))
        }
        let supersededBugs = DockRules.supersededBugOffers(events + kept.map(\.event) + outbox.map(\.event) + myVoice.map(\.event))
        // A Bot takeover offer shows only to the person it is offered to, a teammate's held message only to the owner
        // (Takeover.shown); every other card to everyone.
        let shownToMe = { (e: ChatEvent) in e.proposal == nil || Takeover.shown(e.proposal, me: me) }
        // A question card a person's message below it answers leaves the dock at once (web/dock.ts `answeredBelow`).
        let replied = input.replied.union(DockRules.answeredBelow(events))
        let openAsks = events.filter { $0.kind == "ask" && $0.answered != true && !replied.contains($0.id) && !voiceAnswered.contains($0.id) && !supersededBugs.contains($0.id) && shownToMe($0) }
        out.noOpenAsks = openAsks.isEmpty

        // The dock (docs/cards.md §1).
        // A teammate's message that waits for my OK (Takeover.shown: the owner's alone) comes first, the oldest first,
        // before the agent's own question, which it may answer (web/dock.ts dockOf).
        let heldMsg = openAsks.first { $0.proposal?.kind == "teammate" && $0.closed == nil && $0.deciding != true }
        let dockAsks = heldMsg != nil ? [] : openAsks.filter { $0.proposal == nil && $0.closed == nil && $0.deciding != true }
        out.focusedAsk = dockAsks.last
        out.dockProposal = heldMsg ?? openAsks.last { $0.proposal != nil && $0.closed == nil && $0.deciding != true }
        // The open done card: the newest done card that no person message came after (other than a question only,
        // mode "wait", an Explain, a question the agent only answered: `asks`, or a voice message in which nothing
        // was said: `DockRules.movesOn`) and whose next step was not chosen (web/dock.ts `openDoneOf`).
        if let i = events.lastIndex(where: { $0.kind == "done" }) {
            let d = events[i]
            if d.chosen == nil, d.closed == nil, !replied.contains(d.id) {
                let after = events[(i + 1)...].contains { DockRules.movesOn($0) }
                if !after { out.dockDone = d }
            }
        }
        if dockAsks.isEmpty, heldMsg == nil {
            out.dockStack = Stacks.openStack(events)
            if out.dockStack == nil, out.dockProposal == nil, out.dockDone == nil {
                out.dockStack = Stacks.monitorStack(events)
            }
        }
        if !dockAsks.isEmpty {
            out.dockIds = Set(dockAsks.map(\.id) + [out.dockProposal?.id].compactMap { $0 })
        } else if let st = out.dockStack {
            out.dockIds = [st.id]
        } else {
            out.dockIds = Set([out.dockProposal?.id, out.dockDone?.id].compactMap { $0 })
        }

        // What each answered question card was answered with: the next message of a person after it, read as the
        // picked option(s) and the note, or as a written answer (web/dock.ts `cardAnswers`).
        var asked: [String: PastAnswer] = [:]
        var open: [ChatEvent] = []
        for e in events {
            if e.kind == "ask", e.answered == true, e.byOrchestrator != true, e.closed == nil, e.proposal == nil { open.append(e) }
            else if e.kind == "user", e.by != "system", e.by != "orchestrator", e.explain != true, !open.isEmpty {
                let t = Attachments.split(e.text ?? "").body
                // A side question the card stayed open for (stamped `asks`) answers no card: the pick after it does.
                var left: [ChatEvent] = []
                for a in open {
                    if e.asks == true, PastAnswer.sideQuestion(card: a, text: t) { left.append(a); continue }
                    asked[a.id] = PastAnswer.read(eventId: e.id, options: a.options ?? [], text: t)
                }
                open = left
            }
        }
        out.askAnswers = asked

        // The message that picked a past done card's next step(s), and the note with it (web/dock.ts `doneAnswers`).
        var dones: [String: PastAnswer] = [:]
        var waiting: ChatEvent? = nil
        for e in events {
            if e.kind == "done" { waiting = (e.chosen != nil || !(e.chosenMany ?? []).isEmpty) ? e : nil; continue }
            guard let d = waiting, e.kind == "user", e.by != "system", e.by != "orchestrator", e.explain != true else { continue }
            waiting = nil
            let steps = d.nextSteps ?? []
            let idx = (d.chosenMany ?? []).isEmpty ? [d.chosen ?? -1] : (d.chosenMany ?? [])
            let here = idx.compactMap { steps[safe: $0] }.filter { $0.kind != "new" && $0.kind != "remind" }
            let t = Attachments.split(e.text ?? "").body.trimmingCharacters(in: .whitespacesAndNewlines)
            var note: String? = nil
            if (t.components(separatedBy: "\n").first ?? "").range(of: "picked several next steps at once", options: .caseInsensitive) != nil {
                note = t.components(separatedBy: "\n\n").dropFirst().joined(separator: "\n\n")
            } else if here.count == 1 {
                let r = ((here[0].reply ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? here[0].label : here[0].reply!).trimmingCharacters(in: .whitespacesAndNewlines)
                if t == r || t.hasPrefix(r + "\n\n") { note = String(t.dropFirst(r.count)) }
            }
            if let n = note {
                let clean = n.components(separatedBy: "\n\n").filter { b in
                    // Dreamshift's own line (server routes/tasks.ts), in its older wording ("tasks") too.
                    let s = b.trimmingCharacters(in: .whitespaces)
                    return !(s.hasPrefix("(Started as their own chats") || s.hasPrefix("(Started as their own tasks"))
                }
                    .joined(separator: "\n\n").trimmingCharacters(in: .whitespacesAndNewlines)
                dones[d.id] = PastAnswer(eventId: e.id, text: t, picked: idx, note: clean)
            }
        }
        out.doneAnswers = dones

        // Messages that only picked an option of a card (with or without a note): the folded card shows them, so they
        // are not shown a second time as a bubble. A written answer stays a message of its own.
        let picks = Set(asked.values.filter { !$0.picked.isEmpty }.map(\.eventId) + dones.values.map(\.eventId))
        out.picks = picks

        // The task's prompt as the first message while the server's chat has no message of the person yet (a task this
        // phone or the computer just started): the chat shows it at once instead of after the server's first answer.
        // A task started with a voice message: its bubble (VoiceOutbox) shows instead, with the typed part.
        if let t = task, let p = t.prompt?.trimmingCharacters(in: .whitespacesAndNewlines), !p.isEmpty, myVoice.isEmpty,
           Date().timeIntervalSince1970 * 1000 - (t.createdAt ?? 0) < 600_000, // only a task started minutes ago
           !events.contains(where: { $0.kind == "user" && $0.by != "orchestrator" && $0.by != "system" }) {
            out.firstMessage = ChatEvent(id: Self.localPrefix + "first-" + t.id, at: t.at, kind: "user", text: p, by: "person", mode: "continue", person: t.owner)
        }

        // The rows: the chat without the cards in the dock; tool calls in a row fold into one line.
        let pinned = out.dockIds
        var rows: [ChatRow] = []
        if let first = out.firstMessage { rows.append(.event(first)) }
        // An answered card stays where it was while it was open (at the bottom): right above the message that
        // answered it, not up above the text the agent wrote after asking.
        let isReply = { (e: ChatEvent) in e.kind == "user" && e.by != "orchestrator" }
        var held: [ChatRow] = []
        let lastReply = events.lastIndex(where: isReply)
        for (i, e) in events.enumerated() {
            if isReply(e), !held.isEmpty { rows += held; held = [] }
            if picks.contains(e.id), e.queued != true { continue }
            // A question on a card (CardQA.swift): the card shows it with its answer, not a bubble.
            if e.kind == "user", e.cardQ != nil, e.queued != true { continue }
            // The step list's own tool calls and tool loading (`quiet`): the steps line above the reply box shows the list.
            if e.kind == "tool", e.quiet == true { continue }
            // A thought that still runs is the working line ("Thinking"), not a second row labelled "Thought".
            if ToolSteps.isLiveThought(e) { continue }
            // Status lines and Dreamshift's messages in the person's place show as notes (NoteRow.swift), like on the web.
            guard !pinned.contains(e.id) else { continue }
            // Someone else's Bot takeover offer: not even folded (the activity row says what happened).
            if e.kind == "ask", !shownToMe(e) { continue }
            // Tool calls, the commands the person ran from a card and the orchestrator's notes share one step group,
            // as on the web and Android (web/chatitems.ts). A running subagent stays on its own row so it remains
            // visible when its turn folds.
            let liveSub = TurnFold.isRunningSubagent(e)
            if ToolSteps.isStep(e), !liveSub, case let .tools(list)? = rows.last, !list.contains(where: TurnFold.isRunningSubagent) {
                rows[rows.count - 1] = .tools(list + [e])
            } else if e.kind == "ask", e.answered == true || replied.contains(e.id) || voiceAnswered.contains(e.id) || supersededBugs.contains(e.id), (lastReply.map { $0 > i } ?? false) || !outbox.isEmpty || !myVoice.isEmpty || !kept.isEmpty {
                held.append(.event(e))
            } else if e.kind == "stack", !(e.closed ?? "").isEmpty || !(e.cards ?? []).contains(where: Stacks.waiting) {
                held.append(.event(e))
            } else {
                rows.append(ToolSteps.isStep(e) ? .tools([e]) : .event(e))
            }
        }
        rows += held
        for k in kept { rows.append(.event(k.event)) }
        for o in outbox { rows.append(.event(o.event)) }
        for v in myVoice { rows.append(.event(v.event)) }
        out.rows = rows

        // Multiplayer: who answered each question card when it was someone else, and who typed each message.
        if multiplayer {
            var by: [String: String] = [:]
            var waitingIds: [String] = []
            for e in events {
                if e.kind == "ask", e.answered == true, e.byOrchestrator != true { waitingIds.append(e.id) }
                else if e.kind == "user", e.by == "person", !waitingIds.isEmpty {
                    if let p = e.person, p != me, let n = personName(p) { for id in waitingIds { by[id] = n } }
                    waitingIds = []
                }
            }
            out.answeredBy = by
            var authors: [String: String] = [:]
            for e in events where e.kind == "user" && e.by == "person" {
                if let p = e.person, p != me, let n = personName(p) { authors[e.id] = n }
            }
            out.authors = authors
        }

        // The messages a reply can quote: the agent's and the people's as the chat shows them (no picks, no system
        // lines, no reply that is still on its way). The excerpt (a regex) once per message text, not on every build.
        var quotable: Set<String> = []
        var cache: [String: (text: String?, ok: Bool)] = [:]
        for r in rows {
            guard case let .event(e) = r, !e.id.hasPrefix(Self.localPrefix), !e.id.hasPrefix(VoiceOutbox.prefix) else { continue }
            guard e.kind == "assistant" || (e.kind == "user" && e.by != "system" && e.by != "orchestrator" && !picks.contains(e.id)) else { continue }
            let ok: Bool
            if let c = quotableCache[e.id], c.text == e.text { ok = c.ok } else { ok = !Quotes.excerpt(e.text ?? "").isEmpty }
            cache[e.id] = (e.text, ok)
            if ok { quotable.insert(e.id) }
        }
        out.quotable = quotable
        // The person's "Steps in the chat" (TurnFold.swift): finished turns fold into one line, or steps leave the chat.
        let stepsMode = ChatSteps(rawValue: input.chatSteps ?? "") ?? .fold
        let isLive = task?.live ?? false
        let foldedRows = TurnFold.rows(rows, mode: stepsMode, live: isLive, liveSince: task?.turnStartedAt)
        out.rows = foldedRows
        out.turnFiles = TurnFold.turnFiles(rows, shown: foldedRows, live: isLive, liveSince: task?.turnStartedAt)

        out.replyCount = events.filter { $0.kind == "user" && $0.by != "orchestrator" && $0.by != "system" }.count
        out.lastIsAssistant = events.last(where: { ($0.kind == "user" && $0.by != "orchestrator" && $0.by != "system") || ["ask", "done", "assistant"].contains($0.kind) })?.kind == "assistant"
        out.turnStarting = events.last(where: { ["user", "assistant", "ask", "done", "tool"].contains($0.kind) }).map { $0.kind == "user" } ?? true
        out.sentAfterCard = out.openCardId.map { CardFold.sentAfter(events, card: $0) } ?? 0
        (out.replies, out.cites) = Cites.resolve(events, me: me) { personName($0) ?? $0 }
        return (out, cache)
    }
}

/// Which change the chat's derived values follow (`ChatModel.derive`). Every local change asks for a pass; a pass
/// shows only when no change came after it began (else the newest values are worked out again, once for all changes
/// meanwhile); a `d` set from the model's newest values (a load shown, `superseded`) ends every pass under way. So an
/// older result never replaces a newer one, whichever finishes first. Pure, tested (ChatDeriveTests).
struct DeriveOrder: Equatable {
    /// Counts the changes `d` must follow.
    private(set) var wanted = 0
    /// The change `d` on screen follows.
    private(set) var shown = 0

    mutating func request() { wanted += 1 }

    /// The change the next pass works out (the newest), nil when `d` follows it already.
    func next() -> Int? { shown < wanted ? wanted : nil }

    /// A pass for `target` ended: true when it may show (nothing changed since it began, nothing newer shown).
    mutating func finished(_ target: Int) -> Bool {
        guard target == wanted, shown < target else { return false }
        shown = target
        return true
    }

    /// `d` now follows the model's newest values, set without a pass of this order.
    mutating func superseded() {
        wanted += 1
        shown = wanted
    }
}

/// Holds an `@Observable` model for a view's life, made once: `@StateObject`'s autoclosure runs only for a new view,
/// where `@State(initialValue:)` would make (and drop) a new model on every build of the parent. It never publishes:
/// the view observes the model itself, value by value (Observation).
final class OwnedModel<Model: AnyObject>: ObservableObject {
    let model: Model
    init(_ model: Model) { self.model = model }
}

/// Layout values the chat needs only inside its actions (where to scroll, whether a page of earlier messages may
/// load): a plain class held in @State, so a change (each keyboard frame, each scroll frame) never builds the chat
/// again. What the screen shows from them is kept as small yes/no state (`cardInSight`).
final class ChatLayout {
    /// The height the screen gives the chat (below the top bar, above the keyboard).
    var viewHeight: CGFloat = 700
    /// The reply box with the dock line and the steps.
    var insetHeight: CGFloat = 0
    var dockHeight: CGFloat = 0
    /// The open card's top and the chat's end, in the scroll view.
    var cardTop: CGFloat = 0
    /// The open card's place in the chat's content (ChatFollow; it reaches state only while used, `syncCardPlace`).
    var cardPlace: ChatFollow.CardPlace?
    var bottomY: CGFloat = 0
    var spinnerNear = false
    /// The chat is scrolled to its very bottom (ChatScroll.atBottom; TaskDetailView.setAtEnd keeps it).
    var atEnd = true
    /// Earlier pages load only after the chat first scrolled to its newest part (not while it lays out at the top).
    var pagingReady = false
    /// While earlier messages load: the row that was at the top, so the chat stays on it.
    var earlierAnchor: String?

    /// Where the visible chat ends (the top of the reply box).
    var sightLine: CGFloat { viewHeight - insetHeight - 4 }

    /// The person is at the very bottom of the chat: new messages scroll into view. Scrolled up even a little (to
    /// read an older message, or the open card), the chat stays where it is (web/chatscroll.ts).
    func atNewest(card: Bool) -> Bool { atEnd }
}

/// Builds its content again when `object` changes, and only that part of the screen (the composer observes the
/// attachments and the dictations this way).
struct Observing<Object: ObservableObject, Content: View>: View {
    @ObservedObject var object: Object
    @ViewBuilder var content: () -> Content
    var body: some View { content() }
}
