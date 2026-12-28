import SwiftUI

// The decision stack on the phone (docs/cards.md "Decision stack"): many prepared decisions, one card at a time. The
// rules are web/stack.ts ported one to one; StackTests runs every case of web/stack.cases.json (change them together).
// The card (web Stack.tsx): tap an option to pick (the next card shows at once), Skip marks the card done without an
// option, the tiles under the card show every card with its state (a tap opens it, the arrows and a swipe move along
// them), and a decided card offers Change answer or Ask to undo. Every text is typed in the chat's reply box: "Question
// or instructions" and an option's "?" point it at the card (CardTarget), and a pick takes the waiting text along.

struct StackItem: Codable, Equatable { var label: String; var url: String? }
struct StackDecision: Codable, Equatable {
    var option: Int; var label: String; var reply: String?; var note: String?; var skip: [Int]?; var by: String?; var at: Double?; var sent: Bool?
}
struct StackCard: Codable, Equatable, Identifiable {
    var id: String
    var question: String
    var context: String?
    var links: [LinkItem]?
    var options: [Option]
    var explain: String?
    var risks: [String]?
    /// Screenshots or videos (a UI change: before and after) with a caption each, in the same order ("" for none).
    var media: [String]?
    var captions: [String]?
    /// The person's questions on the card and the agent's answers (CardQA.swift); an open one moves it to the end of
    /// the queue.
    var qa: [CardQuestion]?
    var after: [String]?
    var items: [StackItem]?
    var rev: Int
    /// open, back, decided, running, done, failed, withdrawn
    var state: String
    var decision: StackDecision?
    var note: String?
    var link: LinkItem?
    var changed: Changed?
    struct Changed: Codable, Equatable { var at: Double?; var why: String? }
}

enum Stacks {
    /// The option of a pick without an option (server/stack.ts SKIP): Skip, or the person's instructions alone.
    static let skip = -1
    /// Grace window before queued picks go to the agent (matches server/stack.ts GRACE_MS / BUNDLE_MAX_MS).
    static let graceMs: Double = 5_000
    static let bundleMaxMs: Double = 15_000

    struct Counts: Equatable { var total = 0, waiting = 0, decided = 0, running = 0, done = 0, failed = 0, withdrawn = 0 }
    struct FilterCounts: Equatable { var all = 0, open = 0, active = 0, done = 0 }

    /// The card on screen and its revision (id nil: none, the monitor view).
    struct Shown: Equatable, Decodable { var id: String?; var rev: Int }
    enum ShownReset: String, Equatable { case none, items, all }
    /// What a change of the card on screen clears (web/stack.ts `shownReset`): another card starts clean (`all`: every
    /// item ticked, no error), a newer revision of the same card ticks every item again (`items`). A failed pick hands
    /// its own card as `seen` before it returns there, so the way back is a retry that keeps both (`none`).
    static func shownReset(seen: Shown, now: Shown) -> ShownReset {
        seen.id != now.id ? .all : seen.rev != now.rev ? .items : .none
    }

    /// A card that waits for the person: open, or brought back by the agent.
    static func waiting(_ c: StackCard) -> Bool { c.state == "open" || c.state == "back" }
    static func shown(_ cards: [StackCard]) -> [StackCard] { cards.filter { $0.state != "withdrawn" } }

    /// Key for an in-flight question on a card (card id, option index, trimmed text) so rapid taps never send duplicates.
    static func askKey(cardId: String, text: String, index: Int?) -> String {
        "\(cardId)|\(index.map(String.init) ?? "")|\(text.trimmingCharacters(in: .whitespacesAndNewlines))"
    }

    /// True when the question is the whole-card "Ask the agent to explain more" request (no option, empty text).
    static func isCardExplain(text: String, index: Int?) -> Bool {
        index == nil && text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    /// The stack that waits: the newest one not closed, with a card that waits (rewound ones never reach the phone).
    static func openStack(_ events: [ChatEvent]) -> ChatEvent? {
        events.last { $0.kind == "stack" && ($0.closed ?? "").isEmpty && ($0.cards ?? []).contains(where: waiting) }
    }

    /// A stack whose cards are all decided yet still in flight (queued in grace, sent, or running) and not superseded
    /// by a newer done card: stays in the dock as a live progress monitor (web/stack.ts `monitorStackOf`).
    static func monitorStack(_ events: [ChatEvent]) -> ChatEvent? {
        for e in events.reversed() {
            if e.kind == "done" { return nil }
            if e.kind == "stack", (e.closed ?? "").isEmpty {
                let cards = e.cards ?? []
                if cards.contains(where: waiting) { return nil }
                if cards.contains(where: { $0.state == "decided" || $0.state == "running" }) { return e }
            }
        }
        return nil
    }

    /// Decided cards still inside the 5 s grace window (not yet handed to the agent).
    static func unsent(_ cards: [StackCard]) -> [StackCard] {
        cards.filter { $0.state == "decided" && $0.decision != nil && $0.decision?.sent != true }
    }

    /// When queued picks flush to the agent (matches server/stack.ts `flushAt`), or nil when none wait in grace.
    static func graceDueAt(_ cards: [StackCard]) -> Double? {
        let times = unsent(cards).compactMap { $0.decision?.at }.filter { $0.isFinite }
        guard let earliest = times.min(), let latest = times.max() else { return nil }
        return min(latest + graceMs, earliest + bundleMaxMs)
    }

    /// Remaining whole seconds for the grace countdown bar (clamped to 0..bundleMaxMs/1000).
    static func graceCountdownSec(_ dueAt: Double?, now: Double) -> Int {
        guard let dueAt else { return 0 }
        let rem = min(bundleMaxMs, max(0, dueAt - now))
        return Int(ceil(rem / 1000.0))
    }

    /// Filter buckets ("all", "open", "active", "done"): the rule of web/stack.ts (its cases), no view uses them now.
    static func filterCards(_ cards: [StackCard], filter: String, allowWithdrawn: Bool = false) -> [StackCard] {
        let base = allowWithdrawn ? cards : shown(cards)
        switch filter {
        case "open": return base.filter(waiting)
        case "active": return base.filter { $0.state == "decided" || $0.state == "running" }
        case "done": return base.filter { $0.state == "done" || $0.state == "failed" }
        default: return base
        }
    }

    static func filterCounts(_ cards: [StackCard], allowWithdrawn: Bool = false) -> FilterCounts {
        let base = allowWithdrawn ? cards : shown(cards)
        return FilterCounts(
            all: base.count,
            open: base.filter(waiting).count,
            active: base.filter { $0.state == "decided" || $0.state == "running" }.count,
            done: base.filter { $0.state == "done" || $0.state == "failed" }.count
        )
    }

    /// Applies optimistic local closes so a closed stack leaves the dock at once, before the server confirms.
    static func applyingClosed(_ events: [ChatEvent], closed: [String: String]) -> [ChatEvent] {
        guard !closed.isEmpty else { return events }
        return events.map { e in
            guard e.kind == "stack", (e.closed ?? "").isEmpty, let reason = closed[e.id] else { return e }
            var copy = e
            copy.closed = reason
            return copy
        }
    }

    /// A card with a question the agent has not answered yet (server/cardqa.ts): it waits at the end of the queue and
    /// comes back with the answer.
    static func asking(_ c: StackCard) -> Bool { CardQA.hasOpen(c.qa) }

    /// The waiting cards in the order the person goes through them: the stack's order, the skipped ones after them (in
    /// skip order), and last the ones with an open question (in the stack's order).
    static func queue(_ cards: [StackCard], skipped: [String] = []) -> [String] {
        let waitCards = cards.filter(waiting)
        let askingIds = waitCards.filter(asking).map(\.id)
        let wait = waitCards.map(\.id).filter { !askingIds.contains($0) }
        let later = skipped.filter { wait.contains($0) }
        return wait.filter { !later.contains($0) } + later + askingIds
    }

    static func current(_ cards: [StackCard], skipped: [String] = [], at: String? = nil) -> StackCard? {
        let s = shown(cards)
        if let at, let c = s.first(where: { $0.id == at }) { return c }
        guard let first = queue(cards, skipped: skipped).first else { return nil }
        return s.first { $0.id == first }
    }

    static func next(_ cards: [StackCard], skipped: [String], from: String?) -> String? {
        let q = queue(cards, skipped: skipped).filter { $0 != from }
        guard !q.isEmpty else { return nil }
        let order = shown(cards).map(\.id)
        let at = from.flatMap { order.firstIndex(of: $0) } ?? -1
        return q.first { id in (order.firstIndex(of: id) ?? -1) > at && !skipped.contains(id) && !cards.contains { $0.id == id && asking($0) } } ?? q[0]
    }

    static func previous(_ cards: [StackCard], from: String?) -> String? {
        let order = shown(cards).map(\.id)
        let i = from.flatMap { order.firstIndex(of: $0) } ?? order.count
        return i > 0 ? order[i - 1] : nil
    }

    /// Move back or forth along the shown cards (wrapping), without deciding or deferring anything.
    static func navigate(_ cards: [StackCard], from: String?, direction: Int) -> String? {
        let order = shown(cards).map(\.id)
        guard order.count >= 2 else { return from ?? order.first }
        let i = from.flatMap { order.firstIndex(of: $0) } ?? 0
        return order[(i + direction + order.count) % order.count]
    }

    static func waitsFor(_ cards: [StackCard], _ c: StackCard) -> [String] {
        (c.after ?? []).filter { id in cards.first { $0.id == id }.map(waiting) ?? false }
    }

    static func counts(_ cards: [StackCard]) -> Counts {
        let n = { (f: (StackCard) -> Bool) in cards.filter(f).count }
        return Counts(total: shown(cards).count, waiting: n(waiting),
                      decided: n { ["decided", "running", "done", "failed"].contains($0.state) },
                      running: n { $0.state == "running" }, done: n { $0.state == "done" }, failed: n { $0.state == "failed" },
                      withdrawn: n { $0.state == "withdrawn" })
    }

    static func position(_ cards: [StackCard], _ id: String) -> (n: Int, of: Int) {
        let s = shown(cards)
        return ((s.firstIndex { $0.id == id } ?? -1) + 1, s.count)
    }

    /// A card's text under its question: the context, and what older stacks still send apart (plain words, risks as
    /// "- " lines), like web Stack.tsx `cardText`.
    static func cardText(_ c: StackCard) -> String {
        var parts = [c.context, c.explain].compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
        if let r = c.risks, !r.isEmpty { parts.append(r.map { "- " + $0 }.joined(separator: "\n")) }
        return parts.filter { !$0.isEmpty }.joined(separator: "\n\n")
    }

    /// The word for a state (English, the key for tr()).
    static func word(_ state: String) -> String { state == "back" ? "came back" : state }

    /// "1 done · 1 running · 3 wait · 1 withdrawn" (English, like web/stack.ts stackLine; the cases check it).
    static func line(_ cards: [StackCard]) -> String {
        let c = counts(cards)
        var parts: [String] = []
        if c.done > 0 { parts.append("\(c.done) done") }
        if c.running > 0 { parts.append("\(c.running) running") }
        let decidedOnly = c.decided - c.running - c.done - c.failed
        if decidedOnly > 0 { parts.append("\(decidedOnly) decided") }
        if c.failed > 0 { parts.append("\(c.failed) failed") }
        if c.waiting > 0 { parts.append("\(c.waiting) wait\(c.waiting == 1 ? "s" : "")") }
        if c.withdrawn > 0 { parts.append("\(c.withdrawn) withdrawn") }
        return parts.isEmpty ? "empty" : parts.joined(separator: " · ")
    }

    /// The same line in the app's language.
    static func shownLine(_ cards: [StackCard]) -> String {
        let c = counts(cards)
        var parts: [String] = []
        if c.done > 0 { parts.append(tr("{n} done", ["n": c.done])) }
        if c.running > 0 { parts.append(tr("{n} running", ["n": c.running])) }
        let decidedOnly = c.decided - c.running - c.done - c.failed
        if decidedOnly > 0 { parts.append(tr("{n} decided", ["n": decidedOnly])) }
        if c.failed > 0 { parts.append(tr("{n} failed", ["n": c.failed])) }
        if c.waiting > 0 { parts.append(tr("{n} wait", ["n": c.waiting])) }
        if c.withdrawn > 0 { parts.append(tr("{n} withdrawn", ["n": c.withdrawn])) }
        return parts.joined(separator: " · ")
    }

    /// "undo" while the agent has not started it, "ask" once it runs or is done, nil without a decision.
    static func undoKind(_ c: StackCard) -> String? {
        guard c.decision != nil else { return nil }
        return c.state == "decided" ? "undo" : c.state == "withdrawn" ? nil : "ask"
    }

    /// An optimistic local pick held while `stack-pick` is in flight or before the server's update arrives (web/stack.ts).
    struct PendingPick: Codable, Equatable {
        var option: Int
        var label: String
        var note: String?
        var skip: [Int]?
        var rev: Int
        var at: Double
    }

    /// Applies pending local picks onto a stack's cards so a quick next pick or stale load never bounces back.
    static func applyPendingPicks(_ cards: [StackCard], pending: [String: PendingPick]) -> [StackCard] {
        guard !pending.isEmpty else { return cards }
        var changed = false
        let out = cards.map { c -> StackCard in
            guard let p = pending[c.id], waiting(c), c.rev == p.rev else { return c }
            changed = true
            var copy = c
            copy.state = "decided"
            copy.decision = StackDecision(option: p.option, label: p.label, reply: p.label, note: p.note, skip: p.skip, by: nil, at: p.at, sent: false)
            return copy
        }
        return changed ? out : cards
    }

    /// Applies optimistic local picks per stack id onto a chat's events (ChatModel.compute).
    static func applyingPendingPicks(_ events: [ChatEvent], pending: [String: [String: PendingPick]]) -> [ChatEvent] {
        guard !pending.isEmpty else { return events }
        return events.map { e in
            guard e.kind == "stack", let map = pending[e.id], !map.isEmpty, let cards = e.cards else { return e }
            let next = applyPendingPicks(cards, pending: map)
            guard next != cards else { return e }
            var copy = e
            copy.cards = next
            return copy
        }
    }

    /// Drops pending local picks that the server has caught up with (left waiting, disappeared, or rev changed).
    static func prunePendingPicks(_ cards: [StackCard], pending: [String: PendingPick]) -> [String: PendingPick] {
        guard !pending.isEmpty else { return pending }
        var byId: [String: StackCard] = [:]
        for c in cards { byId[c.id] = c }
        var out: [String: PendingPick] = [:]
        for (id, p) in pending {
            if let c = byId[id], waiting(c), c.rev == p.rev { out[id] = p }
        }
        return out
    }

    /// Processing phase of a card (web/stack.ts `decisionPhase`): saving, queued, sent, running, done, failed, or nil.
    static func decisionPhase(_ c: StackCard, inFlight: Set<String> = []) -> String? {
        if inFlight.contains(c.id) { return "saving" }
        if c.state == "running" || c.state == "done" || c.state == "failed" { return c.state }
        if c.state == "decided" { return c.decision?.sent == true ? "sent" : "queued" }
        return nil
    }

    /// Reconciles an HTTP 409 conflict on `stack-pick` given the authoritative server card (web/stack.ts `resolvePickConflict`).
    static func resolvePickConflict(_ serverCard: StackCard, attemptedOption: Int, actorId: String? = nil) -> String {
        if serverCard.state == "withdrawn" { return "withdrawn" }
        if waiting(serverCard) { return "changed" }
        if let d = serverCard.decision {
            let sameActor = d.by == nil || actorId == nil || d.by == actorId
            if sameActor && d.option == attemptedOption { return "same" }
        }
        return "other"
    }
}

/// Outcome of a `stack-pick` call after reconciling authoritative 200/409 server snapshots.
enum StackPickOutcome: Equatable {
    case ok
    case reconciledSame
    case withdrawn(String)
    case decidedOther(String)
    case changed(String)
}

/// What the chat's reply box writes to while a card points it at itself (web cardtarget.ts): "Question or
/// instructions" on a card, an option's "?", or "Question on the stack" once every card is decided. The reply box
/// shows `label` as a chip above the text and sends the typed text with `send` instead of as a message; a pick on the
/// card takes the waiting text along as its note. One per chat, kept in memory only (ChatModel.cardTarget).
struct CardTarget {
    /// What the chip says: "Question or instructions · D-3", "Question on option 2 · Merge now".
    let label: String
    /// "<stack>:<card>" (or "<stack>:" for the whole stack), so another card on screen drops the target.
    let card: String
    /// A form's field the text goes to (a question card's `fields`, CardForm in Dock.swift).
    var field: Int? = nil
    /// What the reply box held when the form first pointed it at a field: the person's own message, never a field's
    /// value (web/cardtarget.ts `had`). Set by `carried`, not by the card.
    var had: String? = nil
    /// This target: a send that points the box at the next field must not lose the new target (the reply box only
    /// takes away the one it sent to).
    var token = UUID()
    /// Sends the typed text: `.kept` keeps it in the reply box (the card shows why); `.message`: the card takes nothing,
    /// the text goes out as a plain message (a done card's question or instructions with no step ticked; web
    /// cardtarget.ts `"message"`).
    let send: @MainActor (String) async -> CardSent

    /// This target as the reply box takes it: a form's field remembers what the box held when the form first pointed
    /// it at a field (`prev`: the target until now; its next field keeps what is known).
    func carried(from prev: CardTarget?, box: String) -> CardTarget {
        guard field != nil, had == nil else { return self }
        var t = self
        t.had = prev?.card == card && prev?.field != nil ? prev?.had : box.trimmingCharacters(in: .whitespacesAndNewlines)
        return t
    }

    /// The box's text as the value of this target's field: what was typed for it, never the message that waited there
    /// before the form came in. Nil: nothing for the field (web/cardtarget.ts `fieldText`).
    func fieldText(_ box: String) -> String? {
        let text = box.trimmingCharacters(in: .whitespacesAndNewlines)
        return field != nil && !text.isEmpty && text != had ? text : nil
    }

    /// The box holds the person's own message while a form points it at a field: Send sends it as a message.
    func holdsMessage(_ box: String) -> Bool {
        field != nil && !box.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && fieldText(box) == nil
    }
}

/// What a card did with the reply box's text (CardTarget.send).
enum CardSent: Equatable {
    /// Refused: the text stays in the box.
    case kept
    /// The card took it.
    case taken
    /// The card took nothing: the reply box sends it as a normal message.
    case message
}

/// The stack's card that waits now, the last thing in the chat (web Stack.tsx StackDock). One look for every card: the
/// question and its context, the options (each with its "?"), then centred: "Question or instructions" and Skip, the
/// tiles of every card between ← and →, and one line of status. Every text goes into the chat's reply box (CardTarget),
/// never into a field on the card. `pick` sends the pick (with its note and the items left out) and returns the
/// reconciled outcome (200 or self-healed 409) or throws; `undo` takes a decision back or asks the agent to.
struct StackDockCard: View {
    let event: ChatEvent
    let pick: (StackCard, Int, String?, [Int]) async throws -> StackPickOutcome
    let undo: (StackCard) async throws -> String
    /// A question on a card (the text; the option's index, nil for the whole card): the agent answers into the card.
    /// True: the server read the text as instructions and decided the card with it (like a pick).
    let ask: (StackCard, String, Int?) async throws -> Bool
    /// Flush queued picks inside the 5 s grace window immediately (`stack-flush`).
    var flush: () async throws -> Void = {}
    /// Close the stack without deciding the rest (optimistic: leaves the dock at once, rolls back on refusal).
    let close: () -> Void
    /// Hardware keyboard 1–9 pick trigger from `TaskChat` (iPad).
    var keyPickSeq: Int = 0
    var keyPickIndex: Int? = nil
    /// The reply box's target now (CardTarget.card), nil without one.
    var target: String? = nil
    /// Points the reply box at a card (and gives it the keyboard).
    var setTarget: (CardTarget) -> Void = { _ in }
    /// Takes the target away (a card key: only while it is still that one's).
    var clearTarget: (String?) -> Void = { _ in }
    /// The reply box's text, taken out of it (a pick's note).
    var takeDraft: () -> String = { "" }
    /// A pick that failed gives its note back to the reply box.
    var restoreDraft: (String) -> Void = { _ in }
    /// A pick went through: the toast with its text and Undo (web Stack.tsx `record`).
    var picked: (String, @escaping () -> Void) -> Void = { _, _ in }

    /// False in the virtualized chat list (TestFlight): there UIKit resizes the card's host or the row's cell in one
    /// step, and a SwiftUI spring inside it fought that resize frame by frame (switching cards stuttered). True in the
    /// plain chat, where the card lays itself out (`chatRowAnimatesLocally`, .claude/rules/mobile-smooth.md).
    @Environment(\.chatRowAnimatesLocally) private var animateLocally
    private var motion: Animation? { animateLocally ? Motion.tap : nil }

    @State private var at: String?
    /// The card on screen stays there while the stack changes under it (an answer brings another card back to its
    /// place in the queue): the waiting card shown last, until the person moves on.
    @State private var pin: String?
    /// Notice shown on the next card (e.g. after asking a question or a card being withdrawn).
    @State private var info: (card: String, text: String)?
    @State private var flushing = false
    @State private var leftOut: [Int] = []
    @State private var error: String?
    /// The card a failed pick returns to (Stacks.shownReset): its unticked items and the error stay.
    @State private var retry: Stacks.Shown?
    /// Optimistic local picks held while `stack-pick` is in flight so rapid sequential taps never bounce back.
    @State private var pending: [String: Stacks.PendingPick] = [:]
    @State private var inFlight: Set<String> = []
    @State private var undoing: String?

    private var rawCards: [StackCard] { event.cards ?? [] }
    private var cards: [StackCard] { Stacks.applyPendingPicks(rawCards, pending: pending) }
    private var allDecided: Bool { !cards.contains(where: Stacks.waiting) }
    private var monitorMode: Bool { allDecided && at == nil }
    private var unsent: [StackCard] { Stacks.unsent(cards) }
    private var dueAt: Double? { Stacks.graceDueAt(cards) }
    private var pinned: String? { pin.flatMap { p in (cards.contains { $0.id == p && Stacks.waiting($0) }) ? p : nil } }
    private var card: StackCard? { Stacks.current(cards, skipped: [], at: at ?? pinned) }
    /// The card on screen (nil while every card is decided and none is opened).
    private var shownId: String? { monitorMode ? nil : card?.id }
    private var decidedView: Bool {
        guard let c = card, !monitorMode else { return false }
        return !Stacks.waiting(c)
    }
    /// The reply box's target key of a card ("<stack>:<card>"), or of the whole stack ("<stack>:").
    private func key(_ id: String?) -> String { event.id + ":" + (id ?? "") }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            header
            if monitorMode || card == nil {
                if let error { banner(error, Palette.dangerSoft) }
                Text(tr("Every card is decided. The agent works on them; a tile shows each card with its answer."))
                    .font(.callout).foregroundStyle(Palette.inkMuted)
            } else if let c = card {
                cardBody(c)
            }
            foot
        }
        .padding(14)
        .background(Palette.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(Palette.line, lineWidth: 0.5))
        .gesture(DragGesture(minimumDistance: 30).onEnded { v in
            guard Stacks.shown(cards).count > 1 else { return }
            guard abs(v.translation.width) > abs(v.translation.height) * 1.4 else { return }
            if v.translation.width < -60 { navigate(1) } else if v.translation.width > 60 { navigate(-1) }
        })
        .onChange(of: Stacks.Shown(id: card?.id, rev: card?.rev ?? 0)) { old, now in
            let reset = Stacks.shownReset(seen: retry ?? old, now: now)
            retry = nil
            if reset != .none { leftOut = [] }
            if reset == .all { error = nil }
            if old.id != now.id { pinShown() }
        }
        // A target in the reply box belongs to the card it was set on: another card on screen takes it away.
        .onChange(of: shownId) { _, id in
            if let t = target, t.hasPrefix(event.id + ":"), t != key(id) { clearTarget(t) }
        }
        .onChange(of: rawCards) { _, updated in
            let pruned = Stacks.prunePendingPicks(updated, pending: pending)
            if pruned != pending { pending = pruned }
        }
        .onChange(of: keyPickSeq) { _, _ in
            guard !monitorMode, let idx = keyPickIndex, let c = card, Stacks.waiting(c), c.options.indices.contains(idx) else { return }
            choose(c, idx)
        }
        .onAppear { pinShown() }
    }

    /// The title, and in the corner where the person is ("4 / 14"; the full status is its VoiceOver label) or, while
    /// decisions wait to go out, when they go with Send now; then ×.
    private var header: some View {
        HStack(spacing: 8) {
            Text(event.title ?? tr("Decisions")).font(.subheadline.weight(.semibold)).lineLimit(2)
                .frame(maxWidth: .infinity, alignment: .leading)
            corner
            if inFlight.isEmpty {
                Button { close() } label: {
                    Image(systemName: "xmark")
                }
                .buttonStyle(IconButtonStyle(tint: Palette.inkFaint))
                .accessibilityLabel(tr("Close decision stack"))
            }
        }
    }

    private func phaseText(_ phase: String?) -> String? {
        switch phase {
        case "saving": return tr("Saving your answer…")
        case "queued": return tr("Queued for the agent · Undo is instant")
        case "sent": return tr("Sent to the agent · processing")
        case "running": return tr("Agent is working on this")
        default: return nil
        }
    }

    @ViewBuilder private func cardBody(_ c: StackCard) -> some View {
        let waits = Stacks.waiting(c)
        let phase = Stacks.decisionPhase(c, inFlight: inFlight)
        let isBusy = inFlight.contains(c.id)
        if !waits { StackStateTag(state: c.state) }
        if c.state == "back", let n = c.note { banner("↩ " + tr("Came back") + ": " + n, Palette.warn.opacity(0.14)) }
        if waits, let ch = c.changed { banner("↻ " + tr("Changed by the agent") + (ch.why.map { ": " + $0 } ?? ""), Palette.infoSoft) }
        let blocked = Stacks.waitsFor(cards, c)
        if !blocked.isEmpty { banner("⏸ " + tr("Waits for {ids}. You can still decide it now.", ["ids": blocked.joined(separator: ", ")]), Palette.surfaceHover) }
        if Stacks.asking(c) { banner(tr("Waiting for the agent’s reply. You can decide the other cards now."), Palette.infoSoft) }
        if let info, info.card != c.id { banner(info.text, Palette.surfaceHover) }
        if let error { banner(error, Palette.dangerSoft) }
        Markdown(text: c.question).font(.callout.weight(.semibold))
        let text = Stacks.cardText(c)
        if !text.isEmpty { Markdown(text: text).font(.callout).foregroundStyle(Palette.inkMuted) }
        if let media = c.media, !media.isEmpty { MediaList(paths: media, captions: c.captions) }
        if let links = c.links, !links.isEmpty { LinkChips(links: links) }
        QuestionThread(qa: c.qa, option: nil)
        if let items = c.items, !items.isEmpty {
            let skippedItems = waits ? leftOut : (c.decision?.skip ?? [])
            VStack(alignment: .leading, spacing: 6) {
                ForEach(Array(items.enumerated()), id: \.offset) { i, it in
                    HStack {
                        Button {
                            if leftOut.contains(i) { leftOut.removeAll { $0 == i } } else { leftOut.append(i) }
                        } label: {
                            Label { Text(it.label) } icon: { Checkbox(on: !skippedItems.contains(i), style: .callout) }.font(.callout)
                        }
                        .disabled(!waits).foregroundStyle(Palette.ink)
                        if let raw = it.url, let url = URL(string: raw), ["https", "http"].contains(url.scheme?.lowercased() ?? ""), url.host != nil {
                            Spacer()
                            Link(destination: url) {
                                Image(systemName: "arrow.up.right.square").frame(width: 44, height: 44)
                            }.accessibilityLabel(tr("Open") + " " + it.label)
                        }
                    }
                }
            }
        }
        if waits {
            VStack(spacing: 0) {
                ForEach(Array(c.options.enumerated()), id: \.offset) { k, o in
                    let recTag = (k == 0 && o.label.range(of: "recommend", options: .caseInsensitive) == nil) ? tr("Recommended") : nil
                    HStack(spacing: 4) {
                        DockOption(label: o.label, description: o.description, primary: k == 0, tag: recTag) {
                            choose(c, k)
                        }
                        .disabled(isBusy)
                        // "?": the reply box asks about this option (CardTarget), no field of its own.
                        ExplainButton(onDark: k == 0, asked: !CardQA.questions(c.qa, option: k).isEmpty) {
                            openTarget(k)
                        }
                    }
                    .background(k == 0 ? Palette.ink : Color.clear)
                    QuestionThread(qa: c.qa, option: k)
                    if k < c.options.count - 1 { Divider() }
                }
            }
            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Palette.line, lineWidth: 0.5))
        } else {
            VStack(alignment: .leading, spacing: 6) {
                let answerText = c.decision.map { d in
                    tr("Your answer: {label}", ["label": d.label]) + ((d.note?.isEmpty == false) ? " · " + (d.note ?? "") : "")
                } ?? tr(Stacks.word(c.state))
                Text(answerText).font(.callout)
                if let pt = phaseText(phase) {
                    Text(pt).font(.caption).foregroundStyle(Palette.inkMuted).shimmer(phase == "saving")
                }
                if let n = c.note { Text(n).font(.caption).foregroundStyle(Palette.inkMuted) }
                if let l = c.link { LinkChips(links: [l]) }
            }
        }
    }

    /// Centred under the card: the actions, the tiles between ← and →, and one line of status.
    private var foot: some View {
        VStack(spacing: 10) {
            CardFootGrid(line: false) {
                Button { openTarget(nil) } label: { CardFootLabel(monitorMode ? tr("Question on the stack") : tr("Question or instructions")) }
                    .cardFoot()
                    .accessibilityAddTraits(target == key(shownId) ? .isSelected : [])
                    .accessibilityHint(tr("Type it in the reply box; an option or Skip takes it along"))
                if !monitorMode, let c = card, Stacks.waiting(c) {
                    Button { skip() } label: { CardFootLabel(tr("Skip")) }
                        .cardFoot()
                        .disabled(inFlight.contains(c.id))
                }
                if decidedView, let c = card, let kind = Stacks.undoKind(c) {
                    Button { Task { _ = await takeBack(c) } } label: { CardFootLabel(kind == "undo" ? tr("Change answer") : tr("Ask to undo")) }
                        .cardFoot()
                        .disabled(undoing == c.id || Stacks.decisionPhase(c, inFlight: inFlight) == "saving")
                }
            }
            HStack(spacing: 4) {
                navButton("chevron.left", label: tr("Previous card")) { navigate(-1) }
                tiles
                navButton("chevron.right", label: tr("Next card")) { navigate(1) }
            }
        }
        .frame(maxWidth: .infinity)
    }

    private func navButton(_ icon: String, label: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: icon).font(.body.weight(.semibold))
                .frame(width: 36, height: 36)
                .contentShape(Rectangle())
        }
        .buttonStyle(PressableStyle())
        .foregroundStyle(Palette.inkMuted)
        .accessibilityLabel(label)
    }

    /// One tile per card, in the stack's order: a number while it waits, its state after, the card on screen framed.
    /// A tap shows that card. Many cards scroll sideways; the one on screen stays in view.
    private var tiles: some View {
        let shown = Stacks.shown(cards)
        let current = shownId
        let row = HStack(spacing: 4) {
            ForEach(Array(shown.enumerated()), id: \.element.id) { i, c in
                tile(c, number: i + 1, current: current)
            }
        }
        .padding(.vertical, 2)
        return ScrollViewReader { proxy in
            ViewThatFits(in: .horizontal) {
                row
                ScrollView(.horizontal, showsIndicators: true) { row.padding(.horizontal, 2).padding(.bottom, 6) }
            }
            .onAppear { if let current { proxy.scrollTo(current, anchor: .center) } }
            .onChange(of: current) { _, id in
                guard let id else { return }
                withAnimation(Motion.tap) { proxy.scrollTo(id, anchor: .center) }
            }
        }
    }

    private func tile(_ c: StackCard, number: Int, current: String?) -> some View {
        let phase = Stacks.decisionPhase(c, inFlight: inFlight)
        let waits = Stacks.waiting(c)
        let busy = c.state == "running" || phase == "sent"
        let mark = c.state == "done" ? "✓" : c.state == "failed" ? "!" : busy ? "…" : waits ? String(number) : ""
        let fill: Color = c.state == "done" ? Palette.live.opacity(0.18)
            : c.state == "failed" ? Palette.dangerSoft
            : busy ? Palette.warn.opacity(0.22)
            : waits ? Palette.surface : Palette.surfaceStrong
        let fg: Color = c.state == "done" ? Palette.live : c.state == "failed" ? Palette.danger : Palette.ink
        let isCur = c.id == current
        let blue = c.state == "back" || Stacks.asking(c)
        let edge: Color = isCur ? Palette.ink : blue ? Palette.info : Palette.line
        let word = phase == "saving" ? tr("Saving…") : phase == "sent" ? tr("Sent to the agent") : tr(Stacks.word(c.state))
        let shape = RoundedRectangle(cornerRadius: 6, style: .continuous)
        return Button { withAnimation(motion) { go(c.id) } } label: {
            Text(mark).font(.caption.weight(.semibold).monospacedDigit()).foregroundStyle(fg)
                .frame(width: 28, height: 28)
                .background(fill, in: shape)
                .overlay(shape.strokeBorder(edge, lineWidth: isCur ? 2 : blue ? 1.5 : 1))
                .contentShape(shape)
        }
        .buttonStyle(PressableStyle())
        .id(c.id)
        .accessibilityLabel(c.id + ": " + word + (c.decision.map { " · " + $0.label } ?? ""))
        .accessibilityAddTraits(isCur ? .isSelected : [])
    }

    /// One line under the tiles: where the person is, and what the agent does with the rest.
    private var statusLine: String {
        let n = Stacks.counts(cards)
        var parts: [String] = []
        if monitorMode {
            parts.append(tr("All decided"))
        } else if let c = card {
            let p = Stacks.position(cards, c.id)
            parts.append(tr("Card {n} of {of}", ["n": p.n, "of": p.of]))
        }
        if !monitorMode && n.waiting > 0 { parts.append(tr("{n} wait", ["n": n.waiting])) }
        if n.running > 0 { parts.append(tr("{n} running", ["n": n.running])) }
        if n.done > 0 { parts.append(tr("{n} done", ["n": n.done])) }
        if n.failed > 0 { parts.append(tr("{n} failed", ["n": n.failed])) }
        return parts.joined(separator: " · ")
    }

    /// The head's corner: "4 / 14" (or All decided), its VoiceOver label the full status line; while decisions wait out
    /// their 5 s, when they go and Send now instead.
    @ViewBuilder private var corner: some View {
        let busy = flushing || !inFlight.isEmpty
        if !unsent.isEmpty {
            StackStatusRow(line: "", dueAt: dueAt, sending: true, flushing: flushing, busy: busy, sendNow: { flushNow() })
                .fixedSize()
        } else {
            Text(countText).font(.caption.monospacedDigit()).foregroundStyle(Palette.inkFaint)
                .lineLimit(1).fixedSize()
                .accessibilityLabel(statusLine)
        }
    }

    /// "4 / 14", or All decided.
    private var countText: String {
        if monitorMode { return tr("All decided") }
        guard let c = card else { return "" }
        let p = Stacks.position(cards, c.id)
        return "\(p.n) / \(p.of)"
    }

    private func flushNow() {
        guard !flushing, inFlight.isEmpty, !unsent.isEmpty else { return }
        flushing = true
        error = nil
        Task {
            defer { flushing = false }
            do {
                try await flush()
            } catch {
                Haptics.error()
                self.error = error.localizedDescription
            }
        }
    }

    private func banner(_ text: String, _ fill: Color) -> some View {
        Text(text).font(.footnote).padding(.horizontal, 10).padding(.vertical, 6)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(fill, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
    }

    private func go(_ id: String?) {
        error = nil
        info = nil
        at = id
        if id == nil { pin = nil }
    }
    private func advanceTo(_ nextId: String?) {
        error = nil
        at = nil
        pin = nextId
    }
    /// Keeps the waiting card on screen as the pinned one (web Stack.tsx `pin`).
    private func pinShown() {
        if let c = card, Stacks.waiting(c), c.id != pin { pin = c.id }
    }

    /// Points the chat's reply box at this card (`k`: one of its options), or at the whole stack once every card is
    /// decided: the text typed there goes to the agent as a question or instructions.
    private func openTarget(_ k: Int?) {
        if monitorMode {
            let all = cards
            setTarget(CardTarget(label: tr("Question on the stack · {title}", ["title": event.title ?? ""]), card: key(nil)) { text in
                guard let last = all.last(where: { $0.state != "withdrawn" }) else { return .kept }
                return await askNow(last, text, nil) ? .taken : .kept
            })
            return
        }
        guard let c = card else { return }
        let label: String
        if let k, let o = c.options[safe: k] {
            label = tr("Question on option {n} · {label}", ["n": k + 1, "label": o.label])
        } else {
            label = tr("Question or instructions · {card}", ["card": c.id])
        }
        setTarget(CardTarget(label: label, card: key(c.id)) { text in await askNow(c, text, k) ? .taken : .kept })
    }

    /// A question or instructions on the card or one of its options: it goes to the agent, and the person goes on with
    /// the next card; this one comes back with the answer (Stacks.queue). False keeps the text in the reply box.
    private func askNow(_ c: StackCard, _ text: String, _ index: Int?) async -> Bool {
        let wasWaiting = Stacks.waiting(c)
        let askedId = c.id
        let askedOut = leftOut
        error = nil
        // The next card shows at once, before the server answers (it may first let a small model read the text, up to
        // 8 s; web Stack.tsx `ask`). Text on the whole card without a "?" most likely decides it (Skip with the text as
        // its note): it shows as decided (saving) meanwhile, like a pick.
        let whole = wasWaiting && index == nil && card?.id == askedId && !inFlight.contains(askedId)
        let likelyDecides = whole && !PastAnswer.asksSomething(text)
        var ahead = pending
        if likelyDecides {
            ahead[askedId] = Stacks.PendingPick(option: Stacks.skip, label: tr("Instructions only"), note: text, skip: nil, rev: c.rev, at: Date().timeIntervalSince1970 * 1000)
        }
        let next = whole ? Stacks.next(Stacks.applyPendingPicks(rawCards, pending: ahead), skipped: [], from: askedId) : nil
        let moved = whole && (likelyDecides || (next != nil && next != askedId))
        if moved {
            withAnimation(motion) {
                if likelyDecides {
                    pending = ahead
                    inFlight.insert(askedId)
                }
                info = likelyDecides ? nil : (askedId, tr("The agent’s reply will appear on the card."))
                advanceTo(next)
            }
        }
        defer { if likelyDecides { inFlight.remove(askedId) } }
        do {
            let decided = try await ask(c, text, index)
            if likelyDecides { pending.removeValue(forKey: askedId) }
            if moved {
                // A question after all: the card waits again and gets the agent's answer. A "?" read as a decision: no note.
                if !decided && likelyDecides { info = (askedId, tr("The agent’s reply will appear on the card.")) }
                if decided && info?.card == askedId { info = nil }
                return true
            }
            guard card?.id == askedId else { return true }
            if decided {
                info = nil
                withAnimation(motion) { advanceTo(Stacks.next(cards, skipped: [], from: askedId)) }
                return true
            }
            let next = wasWaiting ? Stacks.next(cards, skipped: [], from: askedId) : nil
            if let next, next != askedId {
                info = (askedId, tr("The agent’s reply will appear on the card."))
                withAnimation(motion) { advanceTo(next) }
            } else {
                info = nil
            }
            return true
        } catch {
            Haptics.error()
            if likelyDecides { pending.removeValue(forKey: askedId) }
            if moved {
                // Back to the card, and the reply box points at it again: the caller puts the text back there.
                info = nil
                withAnimation(motion) { returnTo(c, askedOut) }
                setTarget(CardTarget(label: tr("Question or instructions · {card}", ["card": askedId]), card: key(askedId)) { t in await askNow(c, t, nil) ? .taken : .kept })
            }
            if moved || card?.id == askedId { self.error = error.localizedDescription }
            return false
        }
    }
    private func skip() {
        guard let c = card, Stacks.waiting(c) else { return }
        choose(c, Stacks.skip)
    }
    /// Both arrows only move along the tiles (wrapping); nothing is decided or deferred.
    private func navigate(_ direction: Int) {
        let order = Stacks.shown(cards).map(\.id)
        guard !order.isEmpty else { return }
        let from: Int
        if let id = shownId, let i = order.firstIndex(of: id) { from = i } else { from = direction == 1 ? -1 : 0 }
        let next = order[(from + direction + order.count) % order.count]
        withAnimation(motion) { go(next) }
    }

    /// An option, or Stacks.skip: the card is done for the person without an option. Text that waits in the reply box
    /// for this card goes with it as its note (with Skip it is the whole answer); a failed pick gives it back.
    private func choose(_ c: StackCard, _ k: Int) {
        guard Stacks.waiting(c), !inFlight.contains(c.id) else { return }
        let mine = target == key(c.id)
        let n = mine ? takeDraft() : ""
        if mine { clearTarget(key(c.id)) }
        let out = leftOut
        let label = k == Stacks.skip ? (n.isEmpty ? tr("Skipped") : tr("Instructions only")) : (c.options[safe: k]?.label ?? "")
        let entry = Stacks.PendingPick(option: k, label: label, note: n.isEmpty ? nil : n, skip: out.isEmpty ? nil : out, rev: c.rev, at: Date().timeIntervalSince1970 * 1000)
        var nextPending = pending
        nextPending[c.id] = entry
        let nextCards = Stacks.applyPendingPicks(rawCards, pending: nextPending)
        let next = Stacks.next(nextCards, skipped: [], from: c.id)
        Haptics.decide()
        withAnimation(motion) {
            pending = nextPending
            inFlight.insert(c.id)
            info = nil
            advanceTo(next)
        }
        Task {
            defer { inFlight.remove(c.id) }
            do {
                let outcome = try await pick(c, k, n.isEmpty ? nil : n, out)
                pending.removeValue(forKey: c.id)
                switch outcome {
                case .ok:
                    // Undo takes the decision back (stack-undo) and shows the card again.
                    let text = k == Stacks.skip && n.isEmpty ? tr("Skipped {card}", ["card": c.id]) : tr("Decided {card}: {label}", ["card": c.id, "label": label])
                    picked(text) { Task { _ = await takeBack(c) } }
                case .reconciledSame:
                    // Same person, same option already decided: reconcile silently, never bounce back.
                    break
                case let .withdrawn(msg):
                    info = (c.id, msg)
                case let .decidedOther(msg):
                    at = c.id
                    info = ("", msg)
                case let .changed(msg):
                    Haptics.error()
                    back(c, n, out, msg)
                }
            } catch {
                Haptics.error()
                pending.removeValue(forKey: c.id)
                back(c, n, out, error.localizedDescription)
            }
        }
    }

    /// Back to a card as a retry with the items it had left out (not the next card's); the error is set next.
    private func returnTo(_ c: StackCard, _ out: [Int]) {
        retry = Stacks.Shown(id: c.id, rev: c.rev)
        at = c.id
        leftOut = out
    }

    /// A pick the agent's change or an error refused: back to its card as a retry, the typed note back into the reply box.
    private func back(_ c: StackCard, _ note: String, _ out: [Int], _ message: String) {
        returnTo(c, out)
        restoreDraft(note)
        error = message
    }

    @discardableResult
    private func takeBack(_ c: StackCard) async -> String? {
        guard undoing != c.id, !inFlight.contains(c.id) else { return nil }
        undoing = c.id
        error = nil
        defer { if undoing == c.id { undoing = nil } }
        do {
            let kind = try await undo(c)
            pending.removeValue(forKey: c.id)
            if kind != "ask" {
                withAnimation(motion) { advanceTo(c.id) }
            }
            return kind
        } catch {
            Haptics.error()
            self.error = error.localizedDescription
            return nil
        }
    }
}

/// A decision stack's status line with the grace countdown ("… · Sends in 4 s", Send now). Its own view with its own
/// clock: the clock in the card ticked the whole card (its Markdown, options and tiles) 4 times a second for the 5 s
/// after every pick, the moment the next card comes in. Here it ticks once a second, and only this line draws again.
struct StackStatusRow: View {
    let line: String
    let dueAt: Double?
    let sending: Bool
    let flushing: Bool
    let busy: Bool
    let sendNow: () -> Void

    @State private var now = Date().timeIntervalSince1970 * 1000

    var body: some View {
        let sec = Stacks.graceCountdownSec(dueAt, now: now)
        HStack(spacing: 6) {
            Text([line, sending && !(flushing || sec <= 0) ? tr("Sends in {s} s", ["s": sec]) : ""].filter { !$0.isEmpty }.joined(separator: " · "))
                .multilineTextAlignment(.center)
            if sending && (flushing || sec <= 0) {
                ShimmerText(tr("Sending to the agent…"), font: .caption)
            }
            if sending {
                Button(tr("Send now")) { sendNow() }
                    .buttonStyle(.bordered).controlSize(.small)
                    .disabled(busy)
            }
        }
        .font(.caption).foregroundStyle(Palette.inkMuted)
        .accessibilityElement(children: .contain)
        .task(id: dueAt) {
            guard let dueAt else { return }
            now = Date().timeIntervalSince1970 * 1000
            // Once at each whole second before dueAt.
            while !Task.isCancelled {
                let rem = dueAt - Date().timeIntervalSince1970 * 1000
                if rem <= 0 { break }
                let toNext = rem.truncatingRemainder(dividingBy: 1000)
                try? await Task.sleep(for: .milliseconds(Int(max(toNext, 20)) + 5))
                if Task.isCancelled { break }
                now = Date().timeIntervalSince1970 * 1000
            }
        }
    }
}

struct StackStateTag: View {
    let state: String
    var body: some View {
        Badge(tr(Stacks.word(state)), tone: StackStateTag.tone(state), size: .sm)
    }

    /// The badge tone of a card's state: done ok, failed bad, back warn, running now, the rest neutral.
    static func tone(_ state: String) -> BadgeTone {
        switch state {
        case "done": .ok
        case "failed": .bad
        case "back": .warn
        case "running": .now
        default: .neutral
        }
    }
}

/// Every card of a past stack with its state and answer (StackRow): a tap shows the card in full.
struct StackOverview: View {
    let cards: [StackCard]
    var onGo: ((String) -> Void)? = nil
    var allowWithdrawn: Bool = false

    var body: some View {
        let rows = allowWithdrawn ? cards : Stacks.shown(cards)
        VStack(alignment: .leading, spacing: 0) {
            ForEach(rows) { c in
                Button { onGo?(c.id) } label: {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        StackStateTag(state: c.state)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(c.question).font(.callout).multilineTextAlignment(.leading).foregroundStyle(Palette.ink)
                            if let n = c.note { Text(n).font(.caption).foregroundStyle(Palette.inkMuted) }
                        }
                        Spacer(minLength: 4)
                        if let d = c.decision {
                            VStack(alignment: .trailing, spacing: 2) {
                                Text(d.label).font(.caption.weight(.semibold)).foregroundStyle(Palette.inkMuted)
                                if let n = d.note, !n.isEmpty {
                                    Text(n).font(.caption2).foregroundStyle(Palette.inkFaint).multilineTextAlignment(.trailing)
                                }
                            }
                        }
                    }
                    .padding(.vertical, 7).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(onGo == nil)
                Divider()
            }
        }
    }
}

/// One card of a past decision stack, opened read-only from StackRow so every detail stays inspectable afterwards.
private struct PastStackCard: View {
    let cards: [StackCard]
    let card: StackCard
    let onBack: () -> Void
    let onGo: (String) -> Void
    @Environment(\.chatRowAnimatesLocally) private var animateLocally
    private var motion: Animation? { animateLocally ? Motion.tap : nil }

    private var index: Int { cards.firstIndex { $0.id == card.id } ?? 0 }
    private func step(_ dir: Int) {
        guard cards.count > 1 else { return }
        onGo(cards[(index + dir + cards.count) % cards.count].id)
    }

    var body: some View {
        let skipped = Set(card.decision?.skip ?? [])
        VStack(alignment: .leading, spacing: 10) {
            Divider()
            HStack(spacing: 8) {
                Button { withAnimation(motion) { onBack() } } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "chevron.left").font(.caption2.weight(.semibold))
                        Text(tr("Overview")).font(.caption.weight(.semibold))
                    }
                    .foregroundStyle(Palette.inkMuted)
                }
                .buttonStyle(.plain)
                Spacer(minLength: 4)
                Text(tr("{n} of {of}", ["n": index + 1, "of": cards.count])).font(.caption).foregroundStyle(Palette.inkFaint)
                if cards.count > 1 {
                    Button { withAnimation(motion) { step(-1) } } label: {
                        Image(systemName: "chevron.left").font(.caption.weight(.semibold)).frame(width: 28, height: 28)
                    }.buttonStyle(.plain).foregroundStyle(Palette.inkMuted).accessibilityLabel(tr("Previous card"))
                    Button { withAnimation(motion) { step(1) } } label: {
                        Image(systemName: "chevron.right").font(.caption.weight(.semibold)).frame(width: 28, height: 28)
                    }.buttonStyle(.plain).foregroundStyle(Palette.inkMuted).accessibilityLabel(tr("Next card"))
                }
            }
            HStack(spacing: 6) {
                Text(card.id).font(.caption.monospaced()).foregroundStyle(Palette.inkFaint)
                StackStateTag(state: card.state)
            }
            Markdown(text: card.question).font(.callout.weight(.semibold))
            let text = Stacks.cardText(card)
            if !text.isEmpty { Markdown(text: text).font(.callout).foregroundStyle(Palette.inkMuted) }
            if let media = card.media, !media.isEmpty { MediaList(paths: media, captions: card.captions) }
            if let links = card.links, !links.isEmpty { LinkChips(links: links) }
            QuestionThread(qa: card.qa, option: nil)
            if let items = card.items, !items.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    ForEach(Array(items.enumerated()), id: \.offset) { i, it in
                        let leftOut = skipped.contains(i)
                        HStack(spacing: 8) {
                            Image(systemName: leftOut ? "circle.fill" : "checkmark").font(.system(size: leftOut ? 5 : 11, weight: .bold))
                                .frame(width: 14).foregroundStyle(leftOut ? Palette.line : Palette.ink)
                            Text(it.label).font(.subheadline).strikethrough(leftOut).foregroundStyle(leftOut ? Palette.inkFaint : Palette.ink)
                        }
                    }
                }
            }
            if !card.options.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(Array(card.options.enumerated()), id: \.offset) { k, o in
                        let picked = card.decision?.option == k
                        HStack(spacing: 8) {
                            Image(systemName: picked ? "checkmark" : "circle.fill").font(.system(size: picked ? 11 : 5, weight: .bold))
                                .frame(width: 14).foregroundStyle(picked ? Palette.ink : Palette.line)
                            Text(o.label + (o.description.map { $0.isEmpty ? "" : " · " + $0 } ?? ""))
                                .font(.subheadline.weight(picked ? .semibold : .regular)).foregroundStyle(picked ? Palette.ink : Palette.inkFaint)
                        }
                        QuestionThread(qa: card.qa, option: k)
                    }
                }
            }
            if card.decision?.option == Stacks.skip || !(card.decision?.note ?? "").isEmpty || !(card.note ?? "").isEmpty || card.link != nil {
                VStack(alignment: .leading, spacing: 4) {
                    if let d = card.decision, d.option == Stacks.skip {
                        Text(tr("Your answer: {label}", ["label": d.label])).font(.subheadline.weight(.medium)).foregroundStyle(Palette.ink)
                    }
                    if let dn = card.decision?.note, !dn.isEmpty {
                        Text(dn).font(.subheadline).foregroundStyle(Palette.inkMuted)
                            .padding(.leading, 10).overlay(alignment: .leading) { Rectangle().fill(Palette.line).frame(width: 2) }
                    }
                    if let n = card.note, !n.isEmpty { Text(n).font(.caption).foregroundStyle(Palette.inkMuted) }
                    if let l = card.link { LinkChips(links: [l]) }
                }
            }
        }
    }
}

/// Where the stack stays in the chat once finished or closed: one FoldRow with the counts; a tap shows every card and
/// lets the person inspect each card in full.
struct StackRow: View {
    let event: ChatEvent
    @State private var open = false
    @State private var selectedId: String? = nil
    @Environment(\.chatRowAnimatesLocally) private var animateLocally
    private var motion: Animation? { animateLocally ? Motion.tap : nil }
    private var cards: [StackCard] { event.cards ?? [] }
    private var selected: StackCard? { selectedId.flatMap { id in cards.first { $0.id == id } } }
    private var countsLine: String {
        Stacks.shownLine(cards) + ((event.closed ?? "").isEmpty ? "" : " · " + (event.closed ?? ""))
    }

    var body: some View {
        if open {
            VStack(alignment: .leading, spacing: 8) {
                Button {
                    withAnimation(motion) { selectedId = nil; open = false }
                } label: {
                    HStack(spacing: 8) {
                        Text(tr("Decisions") + " · " + (event.title ?? "")).font(.subheadline.weight(.semibold)).lineLimit(1)
                        Spacer(minLength: 4)
                        Text(countsLine).font(.caption).foregroundStyle(Palette.inkFaint).lineLimit(1)
                        Image(systemName: "chevron.up").font(.caption2.weight(.semibold)).foregroundStyle(Palette.inkFaint)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain).foregroundStyle(Palette.ink)
                .accessibilityLabel(tr("Fold the card"))
                if let card = selected {
                    PastStackCard(cards: cards, card: card, onBack: { selectedId = nil }, onGo: { selectedId = $0 })
                } else {
                    StackOverview(cards: cards, onGo: { id in withAnimation(motion) { selectedId = id } }, allowWithdrawn: true)
                }
            }
            .padding(.horizontal, 12).padding(.vertical, 9)
            .background(Palette.surface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Palette.line, lineWidth: 0.5))
        } else {
            // Folded: the one row of every folded card (FoldRow), the stack's list icon, its title and the counts.
            FoldRow(icon: .symbol("list.bullet"), title: tr("Decisions") + " · " + (event.title ?? ""), answer: countsLine) {
                withAnimation(motion) { open = true }
            }
        }
    }
}

/// Above the reply box while a card's target is set (CardTarget, like the quote above it): where the text goes, and x
/// to write a normal message again.
struct CardTargetChip: View {
    let label: String
    let onRemove: () -> Void

    var body: some View {
        HStack(alignment: .center, spacing: 0) {
            HStack(spacing: 8) {
                RoundedRectangle(cornerRadius: 1.5).fill(Palette.inkFaint).frame(width: 3)
                Image(systemName: "arrowshape.turn.up.left").font(.caption.weight(.semibold)).foregroundStyle(Palette.inkMuted)
                Text(label).font(.caption.weight(.semibold)).foregroundStyle(Palette.inkMuted).lineLimit(2)
                    .padding(.vertical, 7)
                Spacer(minLength: 0)
            }
            .fixedSize(horizontal: false, vertical: true)
            Button(action: onRemove) { Image(systemName: "xmark") }
                .buttonStyle(IconButtonStyle())
                .accessibilityLabel(tr("Write a normal message"))
        }
        .padding(.leading, 6).padding(.trailing, 2)
        .background(Palette.surfaceStrong.opacity(0.55), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        .accessibilityElement(children: .contain)
    }
}
