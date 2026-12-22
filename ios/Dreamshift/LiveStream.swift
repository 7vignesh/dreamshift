import Foundation

/// One Server-Sent Events parser (the push stream, server/mobilestream.ts). Fed line by line (without the newline);
/// an empty line ends an event. Comments (`: hb`, the heartbeat) and other fields (`retry:`, `id:`) give nothing.
struct SSEParser {
    struct Event: Equatable {
        var event: String
        var data: String
    }

    private var event = ""
    private var data: [String] = []

    mutating func line(_ raw: String) -> Event? {
        var l = Substring(raw)
        if l.hasSuffix("\r") { l = l.dropLast() }
        if l.isEmpty {
            defer { event = ""; data = [] }
            guard !event.isEmpty || !data.isEmpty else { return nil }
            return Event(event: event.isEmpty ? "message" : event, data: data.joined(separator: "\n"))
        }
        if l.hasPrefix(":") { return nil }
        var field = l
        var value: Substring = ""
        if let i = l.firstIndex(of: ":") {
            field = l[..<i]
            value = l[l.index(after: i)...]
            if value.hasPrefix(" ") { value = value.dropFirst() }
        }
        switch field {
        case "event": event = String(value)
        case "data": data.append(String(value))
        default: break
        }
        return nil
    }

    /// The task id of an `event: task` (`{"id":"…"}`).
    static func taskId(_ data: String) -> String? { object(data)?["id"] as? String }

    /// An `event: delta` (`{"id":…,"at":n,"text":…}`): the open chat's agent text, `text` at UTF-16 offset `at`.
    static func delta(_ data: String) -> (id: String, at: Int, text: String)? {
        guard let o = object(data), let id = o["id"] as? String, let at = (o["at"] as? NSNumber)?.intValue, at >= 0,
              let text = o["text"] as? String else { return nil }
        return (id, at, text)
    }

    /// Whether an `event: restart` (`{"update":true|false}`) says an update installs.
    static func update(_ data: String) -> Bool { (object(data)?["update"] as? Bool) == true }

    /// The server's heartbeat in seconds from its `hello` (`{"hb":<ms>}`).
    static func heartbeat(_ data: String) -> TimeInterval? {
        guard let ms = (object(data)?["hb"] as? NSNumber)?.doubleValue, ms > 0 else { return nil }
        return ms / 1000
    }

    private static func object(_ data: String) -> [String: Any]? {
        guard let d = data.data(using: .utf8) else { return nil }
        return (try? JSONSerialization.jsonObject(with: d)) as? [String: Any]
    }
}

/// One event of the push stream, its data already read (off the main actor, `LiveStream.read`). nil from `parse`: an
/// event this app does not know (a newer server's), or data it cannot read.
enum StreamEvent: Equatable {
    case hello(heartbeat: TimeInterval?)
    /// The list changed; with the change itself when the stream knows the list the app has (`?list=`).
    case tasks(ListChange?)
    case task(String)
    case delta(id: String, at: Int, text: String)
    case deltaEnd(String)
    case replaced
    /// The service stops in a moment: an update installs (`update`) or it restarts (`RestartNotice`).
    case restart(update: Bool)

    static func parse(_ ev: SSEParser.Event) -> StreamEvent? {
        switch ev.event {
        case "hello": return .hello(heartbeat: SSEParser.heartbeat(ev.data))
        case "tasks": return .tasks(ListChange.parse(ev.data))
        case "task": return SSEParser.taskId(ev.data).map { .task($0) }
        case "delta": return SSEParser.delta(ev.data).map { .delta(id: $0.id, at: $0.at, text: $0.text) }
        case "delta-end": return SSEParser.taskId(ev.data).map { .deltaEnd($0) }
        case "replaced": return .replaced
        case "restart": return .restart(update: SSEParser.update(ev.data))
        default: return nil // newer kinds are for a newer app
        }
    }
}

/// The agent text's pieces from the stream, joined while they wait to be applied (`LiveStream`: at most once per
/// `deltaFrame` per task, not once per piece). A piece that goes on where the waiting one of its task ends joins it;
/// one at 0 (a new text, or the whole text again after a reconnect) replaces it; any other goes out the waiting one
/// first. Applying what comes out, in order, gives `DeltaMerge` the same text as applying every piece. Pure, tested.
struct DeltaQueue: Equatable {
    struct Piece: Equatable {
        var id: String
        var at: Int
        var text: String
        /// `text`'s length in UTF-16 units (the server's offsets).
        var units: Int
    }

    private(set) var waiting: [Piece] = []

    /// Adds a piece. Returns the pieces to apply now, before the rest waits (a waiting piece this one cannot join).
    mutating func add(_ id: String, at: Int, text: String) -> [Piece] {
        let piece = Piece(id: id, at: at, text: text, units: text.utf16.count)
        guard let i = waiting.firstIndex(where: { $0.id == id }) else {
            waiting.append(piece)
            return []
        }
        let w = waiting[i]
        if at == 0 {
            waiting[i] = piece
            return []
        }
        if at == w.at + w.units {
            waiting[i].text += text
            waiting[i].units += piece.units
            return []
        }
        waiting[i] = piece
        return [w]
    }

    /// Everything waiting, in order (the queue is empty after).
    mutating func take() -> [Piece] {
        defer { waiting = [] }
        return waiting
    }
}

/// The push stream (GET /api/stream on the phone listener, server/mobilestream.ts): the server says when the list or a
/// chat changed, and the app loads it then (with its ETags) instead of polling every few seconds. While it is
/// connected the polls only run as a fallback (`Store.listFallback`, `ChatModel.chatFallback`); while it is down they
/// run as before. It goes through the same connection as every request (`API.request`, `ready`, `fresh`: the bearer
/// token, the Dreamshift network's node and secret), on a session of its own without the 12 s wait of the requests.
/// Pauses (`paused`, the polls run meanwhile): an older server without the route (404) or a token it refuses (401) for
/// an hour, `replaced` (a newer stream of the same person took its place) for 5 minutes; coming back to the front
/// ends a pause. It runs only while the app is in front (`Store.start` / `stop`).
/// The open chat's task goes along as `?task=` (`watch`): the server then sends that chat's agent text as it writes it
/// (`delta`, `delta-end`, into `AgentText`). Another chat opening starts a new stream for it.
@MainActor
final class LiveStream {
    /// An `event: task`: the task's chat changed (object: its id), or the stream (re)connected (object: nil, every open
    /// chat loads, it may have missed changes while it was down). `ChatModel` listens.
    nonisolated static let taskChanged = Notification.Name("LiveStream.taskChanged")

    /// Connected now (the server's `hello` came, the stream did not break since).
    private(set) var connected = false
    /// The task list changed (with the change when the server sent it inline), or the stream connected (nil: a change
    /// may have been missed while it was down).
    var onList: (ListChange?) -> Void = { _ in }
    /// The ETag of the list the app has: it goes along as `?list=`, so `tasks` events carry what changed since.
    var listEtag: () -> String? = { nil }

    private var task: Task<Void, Never>?
    /// Counts up with every start: a stopped stream's loop that ends later changes nothing of the new one's.
    private var gen = 0
    /// No stream for this pairing until then (the polls run as before).
    private var paused: (pairing: Pairing, until: Date)?
    /// The server's heartbeat (its `hello`), for the next connection's idle wait.
    private var heartbeat: TimeInterval = 20
    /// The open chat (`?task=`): its agent's text comes on this stream.
    private(set) var watching: String?
    /// The current connection's `hello` came (it counts as a stream that lived, not a failed try).
    private var said = false

    /// The agent text's pieces not applied yet (`DeltaQueue`), and whether a flush is on its way.
    private var deltas = DeltaQueue()
    private var flushing = false
    private var flushedAt = Date.distantPast
    /// The agent text goes into `AgentText` at most this often per task (pieces in between are joined).
    nonisolated static let deltaFrame: TimeInterval = 0.016

    /// Waits before the next try after a break: 1, 2, 5, then every 10 s.
    nonisolated static let backoff: [Double] = [1, 2, 5, 10]
    /// A stream that lived this long starts its waits from 1 s again after it broke (a shorter one keeps backing off).
    nonisolated static let livedLong: TimeInterval = 30
    nonisolated static let pauseUnsupported: TimeInterval = 3600
    nonisolated static let pauseReplaced: TimeInterval = 300
    /// The stream's address: the open chat (`?task=`) and the ETag of the list the app has (`?list=`).
    nonisolated static func path(watching: String?, list: String?) -> String {
        let q = [watching.flatMap { $0.addingPercentEncoding(withAllowedCharacters: .alphanumerics) }.map { "task=\($0)" },
                 list.flatMap { $0.addingPercentEncoding(withAllowedCharacters: .alphanumerics) }.map { "list=\($0)" }].compactMap { $0 }
        return q.isEmpty ? "/api/stream" : "/api/stream?" + q.joined(separator: "&")
    }
    /// The longest quiet on the stream before it counts as dead: 2.5 heartbeats, at least 45 s.
    nonisolated static func idleWait(heartbeat: TimeInterval) -> TimeInterval { max(45, heartbeat * 2.5) }

    private static let session: URLSession = {
        let c = URLSessionConfiguration.default
        // Each request sets its own idle wait (`idleWait`); this only bounds it.
        c.timeoutIntervalForRequest = 600
        c.timeoutIntervalForResource = 24 * 3600
        c.waitsForConnectivity = false
        c.requestCachePolicy = .reloadIgnoringLocalCacheData
        c.urlCache = nil
        return URLSession(configuration: c)
    }()

    /// Starts the stream for this pairing (nothing when it already runs, for a demo, or while paused). `front`: the app
    /// just came to the front, which ends a pause.
    func start(_ api: API?, front: Bool = false) {
        guard task == nil, let api, !api.pairing.isDemo else { return }
        if let p = paused {
            if front || p.pairing != api.pairing || Date() >= p.until { paused = nil } else { return }
        }
        gen += 1
        let g = gen
        task = Task { [weak self] in await self?.run(api, g) }
    }

    func stop() {
        gen += 1
        task?.cancel()
        task = nil
        // Pieces of the old stream: a new one starts its texts from 0 again.
        deltas = DeltaQueue()
        if connected { connected = false }
    }

    /// A chat opened: a running stream starts again for it (a stopped or paused one takes it along when it starts).
    /// The same chat again, or going back to the list, changes nothing (no new connection for that).
    func watch(_ taskId: String, api: API?) {
        guard taskId != watching else { return }
        watching = taskId
        if task != nil { restart(api) }
    }

    /// A new network (MeshNet.changed) or a new pairing: the old connection may be dead; a new one at once.
    func restart(_ api: API?) {
        stop()
        start(api)
    }

    private func run(_ api: API, _ g: Int) async {
        var tries = 0
        while !Task.isCancelled, g == gen {
            let began = Date()
            let end = await once(api, g)
            guard !Task.isCancelled, g == gen else { return }
            if connected { connected = false }
            let pause: TimeInterval?
            switch end {
            case .unsupported, .refused: pause = LiveStream.pauseUnsupported
            case .replaced: pause = LiveStream.pauseReplaced
            case .said:
                pause = nil
                if Date().timeIntervalSince(began) >= LiveStream.livedLong { tries = 0 }
            case .failed: pause = nil
            }
            if let pause {
                paused = (api.pairing, Date().addingTimeInterval(pause))
                task = nil
                return
            }
            let wait = LiveStream.backoff[min(tries, LiveStream.backoff.count - 1)]
            tries += 1
            try? await Task.sleep(for: .seconds(wait))
        }
    }

    private enum End { case unsupported, refused, replaced, said, failed }

    /// How the reading of one connection ended.
    private enum ReadEnd { case ended, replaced, stale }

    /// Reads the stream byte by byte and parses it, off the main actor (a long agent text is thousands of bytes a
    /// second, and the main thread must stay free for the keys the person types). `take` gets each event the app knows,
    /// on the main actor; false: this stream is no longer the current one. Throws when the connection breaks; returns
    /// at its end, on `replaced`, a stale stream, or a line longer than 64 KB.
    nonisolated private static func read(_ bytes: URLSession.AsyncBytes, take: @escaping @Sendable (StreamEvent) async -> Bool) async throws -> ReadEnd {
        var parser = SSEParser()
        var line: [UInt8] = []
        // By hand, not `bytes.lines`: that drops the empty lines that end each event.
        for try await b in bytes {
            if b != 10 {
                line.append(b)
                if line.count > 64 * 1024 { return .ended }
                continue
            }
            let text = String(decoding: line, as: UTF8.self)
            line.removeAll(keepingCapacity: true)
            guard let raw = parser.line(text), let ev = StreamEvent.parse(raw) else { continue }
            guard await take(ev) else { return .stale }
            if case .replaced = ev { return .replaced }
        }
        return .ended
    }

    /// One event of the stream, on the main actor. False: a newer stream started (this one ends).
    private func take(_ ev: StreamEvent, _ g: Int) -> Bool {
        guard g == gen else { return false }
        if case let .delta(id, at, text) = ev {
            queue(id, at: at, text: text)
            return true
        }
        // Everything else comes after the text before it (an end after its last piece).
        flushDeltas()
        switch ev {
        case let .hello(hb):
            said = true
            connected = true
            if let hb { heartbeat = hb }
            onList(nil)
            AgentText.staleAll()
            NotificationCenter.default.post(name: LiveStream.taskChanged, object: nil)
        case let .tasks(change):
            onList(change)
        case let .task(id):
            NotificationCenter.default.post(name: LiveStream.taskChanged, object: id)
        case let .deltaEnd(id):
            AgentText.end(id)
        case let .restart(update):
            RestartNotice.note(update: update)
        case .replaced, .delta:
            break
        }
        return true
    }

    /// A piece of agent text: it waits (joined with the next ones) and goes into `AgentText` at most every `deltaFrame`.
    private func queue(_ id: String, at: Int, text: String) {
        for p in deltas.add(id, at: at, text: text) { AgentText.apply(p.id, at: p.at, piece: p.text) }
        guard !flushing else { return }
        flushing = true
        let wait = max(0, flushedAt.timeIntervalSinceNow + LiveStream.deltaFrame)
        Task { @MainActor [weak self] in
            if wait > 0 { try? await Task.sleep(for: .seconds(wait)) }
            guard let self else { return }
            self.flushing = false
            self.flushDeltas()
        }
    }

    private func flushDeltas() {
        let pieces = deltas.take()
        guard !pieces.isEmpty else { return }
        flushedAt = Date()
        for p in pieces { AgentText.apply(p.id, at: p.at, piece: p.text) }
    }

    private func once(_ api: API, _ g: Int) async -> End {
        said = false
        do {
            try await api.ready()
            let path = LiveStream.path(watching: watching, list: listEtag())
            guard var r = api.request(path) else { return .failed }
            r = api.fresh(r)
            r.timeoutInterval = LiveStream.idleWait(heartbeat: heartbeat)
            r.setValue("text/event-stream", forHTTPHeaderField: "Accept")
            let (bytes, resp) = try await LiveStream.session.bytes(for: r)
            guard let http = resp as? HTTPURLResponse else { return .failed }
            if http.statusCode == 404 { return .unsupported }
            if http.statusCode == 401 { return .refused }
            if http.statusCode == 502, api.pairing.mesh != nil, http.value(forHTTPHeaderField: "X-Taskdesk-Net-Error") == "removed" {
                MeshNet.notifyRemoved(serverId: api.pairing.id)
                return .refused
            }
            guard http.statusCode == 200 else {
                ErrorLog.add("GET /api/stream: \(http.statusCode)") // i18n-ignore: log line
                return .failed
            }
            // The bytes are read and parsed off the main actor (`read`); the main actor gets each event once, parsed.
            let end = try await LiveStream.read(bytes) { [weak self] ev in
                await self?.take(ev, g) ?? false
            }
            switch end {
            case .replaced: return .replaced
            case .stale: return .failed
            case .ended: break
            }
        } catch {
            if case APIError.meshRemoved = error {
                MeshNet.notifyRemoved(serverId: api.pairing.id)
                return .refused
            }
            if !(error is CancellationError), (error as? URLError)?.code != .cancelled, !said {
                ErrorLog.add("GET /api/stream: \(error.localizedDescription)") // i18n-ignore: log line
            }
        }
        return said ? .said : .failed
    }
}

/// The service restarts (an update installs, or someone restarted it): what the app says while it is away. Right before
/// it stops the server says so on the push stream (`event: restart`, server/mobilestream.ts); for a few minutes the
/// offline note then reads "Updating your server…" or "Dreamshift is restarting…" calmly (`OfflineNote`) instead of
/// "Offline · view only". The same rule as the web and desktop app (web/restartnotice.ts `calmState`). Pure but for the
/// remembered notice and the start of the outage (`Store.offline`); tested in LiveStreamTests.
enum RestartNotice {
    enum Calm: Equatable { case update, restart }
    struct Notice: Equatable {
        var at: Date
        var update: Bool
    }

    /// How long an outage reads as a restart; after that the note says "Offline" as it is.
    static let calmFor: TimeInterval = 3 * 60
    /// The service drains its sessions before it stops: an outage that starts within this time of the notice is that
    /// restart.
    static let noticeFor: TimeInterval = 2 * 60

    @MainActor private(set) static var last: Notice?
    @MainActor private(set) static var outageSince: Date?

    @MainActor static func note(update: Bool, at: Date = Date()) { last = Notice(at: at, update: update) }
    /// `Store.offline` changed: the outage starts (the first time it goes offline) or ends.
    @MainActor static func outage(_ offline: Bool, at: Date = Date()) {
        if !offline { outageSince = nil } else if outageSince == nil { outageSince = at }
    }

    /// What the offline note says for an outage that began at `since` (nil: not known yet, now): `.update`,
    /// `.restart` or nil (the plain offline note).
    static func calm(notice: Notice?, since: Date?, now: Date) -> Calm? {
        guard let n = notice else { return nil }
        let since = since ?? now
        guard now.timeIntervalSince(since) < calmFor else { return nil }
        guard since >= n.at.addingTimeInterval(-1), since.timeIntervalSince(n.at) <= noticeFor else { return nil }
        return n.update ? .update : .restart
    }

    @MainActor static func now(_ now: Date = Date()) -> Calm? {
        #if DEBUG
        if UserDefaults.standard.string(forKey: "demoRestart") != nil { return .update }
        #endif
        return calm(notice: last, since: outageSince, now: now)
    }
}
