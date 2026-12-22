import Foundation
import SwiftUI
import os

private let log = Logger(subsystem: "dev.taskdesk.mobile", category: "outbox")

/// The outbox rule of every app (docs/mesh.md "The outbox", web/outbox.ts, Android OutboxRules.kt): a message that did not
/// get through stays "Not sent" in the chat, is kept on this phone across an app restart, and goes out again by itself
/// once the connection is back. Pure; `OutboxRulesTests` runs every case of web/outbox.cases.json (change them together).
enum OutboxRules {
    /// A message older than this goes out again only by the person's Retry.
    static let autoResendMs: Double = 24 * 60 * 60 * 1000

    /// What the rule reads of a kept message.
    struct Msg: Equatable, Decodable {
        /// The text as it shows in the chat (with a picked option's note).
        var text: String
        /// Its author in a team task (`person` of the chat's events); nil: one person on this service.
        var person: String?
        /// The time of the newest event the chat had when it was sent (the service's clock); -1: none.
        var after: Double
    }

    /// The part of a chat event the rule reads.
    struct Event: Equatable, Decodable {
        var kind: String
        var by: String?
        var text: String?
        var at: Double
        var person: String?

        init(kind: String, by: String? = nil, text: String? = nil, at: Double, person: String? = nil) {
            self.kind = kind
            self.by = by
            self.text = text
            self.at = at
            self.person = person
        }

        init(_ e: ChatEvent) { self.init(kind: e.kind, by: e.by, text: e.text, at: e.at, person: e.person) }
    }

    enum State: String, Codable { case sending, failed, sent }

    /// Where the connection stands for one kept message.
    struct Ctx: Equatable {
        var now: Double
        /// The connection to the service is open.
        var online: Bool
        /// The task's chat was loaded after the connection came back (a copy that arrived has settled the message).
        var loadedSince: Bool
        /// A try of this message ran on this connection: an automatic one, or a send that failed on it (it goes again only
        /// after the next reconnect).
        var triedSince: Bool
    }

    /// The service's copy of a kept message.
    static func isEcho(_ m: Msg, _ e: Event) -> Bool {
        if e.kind != "user" || e.by != "person" || e.at <= m.after { return false }
        if let p = m.person, e.person != p { return false }
        let t = m.text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty else { return false }
        let text = e.text ?? ""
        if text.trimmingCharacters(in: .whitespacesAndNewlines) == t { return true }
        // Only a whole head counts: a sentence that starts with the same words is a new message.
        return [Attachments.marker, PickedBlock.head, PickedBlock.oldHead].contains { text.hasPrefix("\(t)\n\n\($0)\n") }
    }

    /// The kept messages the chat does not show yet (their indexes, in order): each copy settles one, oldest first.
    static func stillKept(_ msgs: [Msg], _ events: [Event]) -> [Int] {
        var used = Set<Int>()
        var left: [Int] = []
        for (i, m) in msgs.enumerated() {
            if let at = events.indices.first(where: { !used.contains($0) && isEcho(m, events[$0]) }) { used.insert(at) } else { left.append(i) }
        }
        return left
    }

    /// Send this kept message again now, by itself. `at`: when it was first sent (this phone's clock).
    static func resendNow(at: Double, state: State, _ c: Ctx) -> Bool {
        state == .failed && c.online && c.loadedSince && !c.triedSince && c.now - at <= autoResendMs
    }

    /// The call ended without an answer of the service (the request rule's whole budget, `API.perform`): it goes into
    /// the outbox. Any answer of the service (a refusal too) is not this.
    static func noAnswer(_ error: Error) -> Bool {
        if case APIError.offline = error { return true }
        return false
    }
}

/// Text replies that did not get through (web/outbox.ts): kept as "Not sent" in the chat with Retry and Edit, saved on
/// this phone (also across an app restart), each for the saved server it was written for, and sent again by themselves
/// once the connection is back (`OutboxRules.resendNow`), always with the same Idempotency-Key, so the service never
/// takes one twice. Voice messages have their own outbox (VoiceOutbox.swift); its failed ones go out again here too.
/// - A reply goes in when it is sent (state sending). The chat's own bubble shows it while the first send runs
///   (`ChatOutgoing`, the same id after `ChatModel.localPrefix`); it leaves at once when the service took it.
/// - It settles (leaves) when the task's chat shows its copy (`settle`, on every load of the chat).
@MainActor
final class MessageOutbox: ObservableObject {
    static let shared = MessageOutbox(file: MessageOutbox.defaultFile)
    /// The local chat event of an item; "local-" like every unsent message.
    nonisolated static let prefix = "local-out-"
    /// A reply the service took on an automatic try or a Retry: its bubble stays until the chat shows the copy, at most so long.
    static let sentKeep: TimeInterval = 60

    struct Item: Codable, Identifiable, Equatable {
        let id: String
        let taskId: String
        /// The text as the chat shows it (with a picked option's note).
        let text: String
        /// The request: its text (without the note), mode, the card it answers and the note.
        let reply: String
        let mode: String
        let askId: String?
        let note: String?
        /// Its own Idempotency-Key, the same on every try (server/idempotency.ts).
        let key: String
        /// First sent (this phone's clock, ms).
        let at: Double
        /// The newest event the task's chat had when it was sent (the service's clock); -1: none.
        let after: Double
        /// Me in a team task, else nil.
        let person: String?
        /// The saved server it was written for (Servers.swift): it goes only there.
        var sid: String?
        var state: OutboxRules.State
        /// When the newest try began (the first send, Retry or an automatic one), ms.
        var tried: Double?
        /// When it became "Not sent" last, ms. One that failed on this connection waits for the next one.
        var failedAt: Double?
        /// Why the last try failed, when the service said so (a refusal): then only the person's Retry sends it.
        var refused: String?
        /// The screenshots' sample: never sent, never saved.
        var demo: Bool?

        var event: ChatEvent {
            ChatEvent(id: MessageOutbox.prefix + id, at: at, kind: "user", text: text, by: "person", mode: mode, person: person)
        }
        var msg: OutboxRules.Msg { OutboxRules.Msg(text: text, person: person, after: after) }
        /// Goes out again by itself (`OutboxRules.resendNow`) once the connection is back.
        var auto: Bool { refused == nil && demo != true }
    }

    @Published private(set) var items: [Item] = [] {
        didSet { if items != oldValue { save() } }
    }

    private let file: URL
    /// When the connection came back last (ms); nil: not since the app started.
    private(set) var backAt: Double?
    /// When the newest load of each task's chat began that got the service's chat (ms).
    private var loadedAt: [String: Double] = [:]
    private var catching = false
    private var catchAgain = false
    private var watching = false

    /// Application Support, not tmp: iOS may empty tmp while the app is closed, and an unsent message must stay.
    static let defaultFile: URL = {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        let d = base.appendingPathComponent("MessageOutbox", isDirectory: true)
        try? FileManager.default.createDirectory(at: d, withIntermediateDirectories: true)
        return d.appendingPathComponent("outbox.json")
    }()

    /// A message kept longer than this goes (its task deleted, or never opened again; web optimistic.ts `OUTBOX_DAYS`).
    static let keepMs: Double = 7 * 24 * 60 * 60 * 1000

    init(file: URL, now: Double = Date().timeIntervalSince1970 * 1000) {
        self.file = file
        guard let data = try? Data(contentsOf: file), var list = try? JSONDecoder().decode([Item].self, from: data) else { return }
        // The app closed while some were on their way: "Not sent", kept (the next connection sends them, same key).
        list.removeAll { $0.state == .sent || now - $0.at > Self.keepMs }
        for i in list.indices where list[i].state == .sending { list[i].state = .failed }
        items = list
    }

    private func save() {
        let kept = items.filter { $0.demo != true }
        do { try JSONEncoder().encode(kept).write(to: file, options: .atomic) } catch { log.error("Outbox not saved: \(error.localizedDescription, privacy: .public)") }
    }

    // MARK: Items

    /// The saved server the app is on now.
    private var currentSid: String? { Store.live?.pairing?.id }

    private func here(_ it: Item, sid: String?) -> Bool { it.sid == nil || it.sid == sid }

    /// This task's items for the server the app is on now (the chat shows them).
    func items(for taskId: String) -> [Item] {
        let sid = currentSid
        return items.filter { $0.taskId == taskId && here($0, sid: sid) }
    }

    func item(_ id: String) -> Item? { items.first { $0.id == id } }

    /// The line under "Not sent": the service's refusal, or that it goes out by itself (web Chat.tsx `resendsLater`);
    /// empty for one older than a day (only Retry sends it).
    nonisolated static func line(_ it: Item, now: Double = Date().timeIntervalSince1970 * 1000) -> String {
        if let r = it.refused { return r }
        return now - it.at <= OutboxRules.autoResendMs ? tr("Sends when you are back online") : ""
    }

    /// A reply goes out (TaskDetailView.send): kept as "sending" until the service has it, so an app that closes meanwhile
    /// keeps it. `after`: the time of the newest event the chat has now.
    @discardableResult
    func add(taskId: String, text: String, reply: String, mode: String, askId: String?, note: String?, after: Double,
             person: String?, sid: String?, now: Double = Date().timeIntervalSince1970 * 1000) -> Item {
        let item = Item(id: UUID().uuidString, taskId: taskId, text: text, reply: reply, mode: mode, askId: askId, note: note,
                        key: "ios-" + UUID().uuidString.lowercased(), at: now, after: after, person: person, sid: sid,
                        state: .sending, tried: now)
        items.append(item)
        return item
    }

    func remove(_ id: String) {
        if items.contains(where: { $0.id == id }) { items.removeAll { $0.id == id } }
    }

    /// The try ended without an answer (`refused` nil) or with the service's refusal (its words).
    func failed(_ id: String, refused: String? = nil) {
        update(id) {
            $0.state = .failed
            $0.failedAt = Date().timeIntervalSince1970 * 1000
            $0.refused = refused
        }
    }

    /// Edit: the item leaves; its text goes back into the reply box (the caller puts it there).
    func edit(_ id: String) -> String? {
        guard let it = item(id) else { return nil }
        remove(id)
        return it.text
    }

    /// The person's Retry: the same call again, with the same key.
    func retry(_ id: String, store: Store) {
        guard let it = item(id), it.state == .failed else { return }
        send(it.id, store: store)
    }

    private func update(_ id: String, _ change: (inout Item) -> Void) {
        guard let i = items.firstIndex(where: { $0.id == id }) else { return }
        change(&items[i])
    }

    // MARK: Settle and send again

    /// The chat from the service is in: the messages it shows leave the outbox (`OutboxRules.stillKept`).
    func settle(taskId: String, events: [ChatEvent]) {
        let mine = items(for: taskId)
        guard !mine.isEmpty else { return }
        let ev = events.filter { $0.kind == "user" }.map { OutboxRules.Event($0) }
        let left = Set(OutboxRules.stillKept(mine.map(\.msg), ev).map { mine[$0].id })
        let gone = Set(mine.map(\.id)).subtracting(left)
        // Only when one went: `items` is @Published, and the chat calls this on every poll.
        if !gone.isEmpty { items.removeAll { gone.contains($0.id) } }
    }

    /// A load of the task's chat that began at `started` got the service's chat (settled before): what is due goes now.
    func loaded(taskId: String, started: Date) {
        let at = started.timeIntervalSince1970 * 1000
        loadedAt[taskId] = max(loadedAt[taskId] ?? 0, at)
        guard let store = Store.live else { return }
        let online = !store.offline && store.api != nil
        let now = Date().timeIntervalSince1970 * 1000
        for id in Self.due(items(for: taskId), now: now, online: online, backAt: backAt, loadedAt: loadedAt[taskId]) { send(id, store: store) }
        VoiceOutbox.shared.resendDue(taskId: taskId, now: now, online: online, backAt: backAt, loadedAt: loadedAt[taskId], store: store)
    }

    /// The items that go out again by themselves now (`OutboxRules.resendNow`), in the order they were written. Pure.
    nonisolated static func due(_ items: [Item], now: Double, online: Bool, backAt: Double?, loadedAt: Double?) -> [String] {
        guard let backAt else { return [] }
        let loadedSince = (loadedAt ?? -1) >= backAt
        return items.filter { it in
            it.auto && OutboxRules.resendNow(at: it.at, state: it.state,
                                             OutboxRules.Ctx(now: now, online: online, loadedSince: loadedSince, triedSince: Self.triedSince(it.tried, it.failedAt, backAt: backAt)))
        }.map(\.id)
    }

    /// The read of a kept message's chat before it goes again was refused with 404: the task is gone. Pure, tested
    /// (Android TextOutbox.chatGone).
    nonisolated static func chatGone(_ error: Error) -> Bool {
        if case APIError.http(404, _) = error { return true }
        return false
    }

    /// A try ran on this connection: one began after it came back, or the message became "Not sent" after that
    /// (web optimistic.ts: `max(autoAt, failedAt) >= onlineSince`). Pure.
    nonisolated static func triedSince(_ tried: Double?, _ failedAt: Double?, backAt: Double) -> Bool {
        max(tried ?? -1, failedAt ?? -1) >= backAt
    }

    /// One try: in the task's send order (SendOrder), with the item's own key. The service took it: its bubble stays
    /// until the chat shows the copy. No answer: "Not sent" again, and it waits for the next time the connection comes back.
    private func send(_ id: String, store: Store) {
        guard let api = store.api, let it = item(id), it.demo != true else { return }
        if let sid = it.sid, sid != api.pairing.id { return }
        update(id) {
            $0.state = .sending
            $0.tried = Date().timeIntervalSince1970 * 1000
            $0.refused = nil
        }
        Task {
            do {
                try await SendOrder.run(it.taskId) {
                    try await store.mutate(it.taskId, .reply(it.mode)) {
                        try await api.reply(it.taskId, text: it.reply, mode: it.mode, askId: it.askId, note: it.note, key: it.key)
                    }
                }
                update(id) { $0.state = .sent }
                NotificationCenter.default.post(name: LiveStream.taskChanged, object: it.taskId)
                await store.refresh()
                try? await Task.sleep(for: .seconds(Self.sentKeep))
                if item(id)?.state == .sent { remove(id) }
            } catch {
                log.error("Reply not sent again: \(error.localizedDescription, privacy: .public)")
                // Only the service's own answer is a refusal; no answer (or the app offline meanwhile) waits for the next connection.
                if case APIError.http = error { failed(id, refused: error.localizedDescription) } else { failed(id) }
            }
        }
    }

    // MARK: The connection came back

    /// Listens for the stream's `hello` (LiveStream: the stream connected again). Once, from the Store.
    func watch() {
        guard !watching else { return }
        watching = true
        NotificationCenter.default.addObserver(forName: LiveStream.taskChanged, object: nil, queue: .main) { n in
            guard n.object == nil else { return }
            Task { @MainActor in MessageOutbox.shared.connectionBack() }
        }
    }

    /// The connection came back (the Store is online again, the app came to the front, a new network worked, the push
    /// stream said hello): each kept message may go out once more. The chat of each task with one is loaded first (also
    /// when it is not open), so a copy that did arrive settles it before (`loaded`).
    func connectionBack(now: Date = Date()) {
        backAt = now.timeIntervalSince1970 * 1000
        guard !catching else { catchAgain = true; return }
        catching = true
        Task {
            defer { catching = false }
            repeat {
                catchAgain = false
                await catchUp()
            } while catchAgain
        }
    }

    private func catchUp() async {
        guard let store = Store.live, let api = store.api, !store.offline else { return }
        let sid = api.pairing.id
        var tasks: [String] = []
        for it in items where it.state == .failed && it.auto && here(it, sid: sid) && !tasks.contains(it.taskId) { tasks.append(it.taskId) }
        for t in VoiceOutbox.shared.resendTasks(sid: sid) where !tasks.contains(t) { tasks.append(t) }
        for taskId in tasks {
            let started = Date()
            let events: [ChatEvent]
            do {
                events = try await api.events(taskId)
            } catch let error where Self.chatGone(error) {
                // The task is gone (deleted on another device while this phone was away): no copy can come, so its
                // messages go once and the service's refusal ends them (`send`), instead of waiting for a week.
                events = []
            } catch { continue }
            guard store.api?.pairing.id == sid else { continue }
            settle(taskId: taskId, events: events)
            VoiceOutbox.shared.settle(taskId: taskId, events: events)
            loaded(taskId: taskId, started: started)
        }
    }

    // MARK: Screenshots

    #if DEBUG
    /// `-demoOutbox 1` (ios-shots.sh): a reply that did not get through, in the opened chat. Never sent, never saved.
    func seedDemo(taskId: String) {
        guard !items.contains(where: { $0.taskId == taskId && $0.demo == true }) else { return }
        let now = Date().timeIntervalSince1970 * 1000
        // English in every language: a screenshot sample only (the demo's own words are web/demo.json's).
        let text = "Renew staging too, then tell me which hosts still use the old chain."
        items.append(Item(id: UUID().uuidString, taskId: taskId, text: text, reply: text, mode: "continue", askId: nil, note: nil,
                          key: "demo", at: now, after: -1, person: Store.live?.me?.person, sid: nil, state: .failed,
                          tried: now, failedAt: now, demo: true))
    }
    #endif
}
