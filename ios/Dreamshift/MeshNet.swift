import Foundation
import Network
import Security
import DreamshiftNet

/// A server on the Dreamshift network (docs/mesh.md): its control URL (the server's own Headscale) and its name and
/// phone port on the network ("taskdesk:5272"). Pairing with a `taskdesk://join?…` code sets it.
struct MeshServer: Equatable, Codable {
    var control: String
    var target: String

    /// The control URL as server/mesh.ts writes it: https, a host name, an optional port, no path.
    static func validControl(_ s: String) -> Bool {
        s.range(of: #"^https://[A-Za-z0-9.-]+(:[0-9]{1,5})?$"#, options: .regularExpression) != nil
    }

    /// "name:port" with a plain host name (the server's name on the network).
    static func validTarget(_ s: String) -> Bool {
        s.range(of: #"^[A-Za-z0-9.-]+:[0-9]{1,5}$"#, options: .regularExpression) != nil
    }

    var targetHost: String { String(target.split(separator: ":").first ?? "") }
    var targetPort: Int { Int(target.split(separator: ":").last ?? "") ?? 5272 }
    var controlHost: String { URLComponents(string: control)?.host ?? control }
}

/// The Dreamshift network inside the app: mesh/mobile (Go, gomobile, scripts/mesh-ios.sh) runs a userspace node of the
/// server's own network and a proxy on 127.0.0.1 that only answers requests carrying its per-start secret. No VPN
/// profile, no Network Extension, no other VPN app: only the app's own requests go over it.
///
/// The node runs while the app is in front and stops in the background (`DreamshiftApp`), once the sends on their way
/// are done (`began`/`ended`); the next request starts it again (`ensure`, one start shared by every waiting request),
/// also a notification button's in the background. Each start has a new port and secret, so every request is built
/// against `current` right before it goes out (`API.ready`, `API.fresh`). A change of the phone's network does not
/// start it again: the running node is told (`watchNetwork`). How requests wait and go out again: `API.perform` and
/// `ConnectionRules` (docs/mesh.md "Requests and the connection").
enum MeshNet {
    struct Endpoint: Equatable {
        var listen: String // "127.0.0.1:<port>"
        var secret: String
        var ip: String
        var baseURL: URL? { URL(string: "http://\(listen)") }
    }

    /// The header with the per-start secret (meshclient.SecretName).
    static let header = "X-Taskdesk-Net"

    private static let lock = NSLock()
    nonisolated(unsafe) private static var running: Endpoint?
    /// The server the running node belongs to.
    nonisolated(unsafe) private static var runningFor: MeshServer?
    /// Start and Stop block (joining takes seconds): one serial queue, so they never overlap.
    private static let queue = DispatchQueue(label: "dev.taskdesk.mesh")

    /// The running node's proxy, nil while it is stopped.
    static var current: Endpoint? { lock.withLock { running } }

    /// The node runs, and it is this server's (requests of another server's pairing must not go through it).
    static func isRunning(for server: MeshServer) -> Bool { lock.withLock { running != nil && runningFor == server } }

    /// Tests only: a node "running" at this address.
    static func setCurrentForTests(_ e: Endpoint?, server: MeshServer? = nil) { lock.withLock { running = e; runningFor = e == nil ? nil : server } }

    /// mobile.Start's answer: {"listen":"127.0.0.1:<port>","secret":"…","ip":"…"}. The proxy must be on loopback.
    static func endpoint(from json: String) -> Endpoint? {
        guard let o = (try? JSONSerialization.jsonObject(with: Data(json.utf8))) as? [String: Any],
              let listen = o["listen"] as? String, let secret = o["secret"] as? String, secret.count >= 32,
              listen.hasPrefix("127.0.0.1:"), Int(listen.dropFirst("127.0.0.1:".count)) != nil else { return nil }
        return Endpoint(listen: listen, secret: secret, ip: o["ip"] as? String ?? "")
    }

    /// The connection's one state (docs/mesh.md, "Requests and the connection"): what a request finds.
    enum State: Equatable {
        /// No node (the app was in the background, or nothing asked yet): the next request starts it.
        case stopped
        /// One start is under way; every request waits for that same start.
        case starting
        /// The node runs and its requests get answers.
        case ready
        /// The node runs, but the phone's network just changed or its requests get no answer: requests wait and go
        /// out again (ConnectionRules), the node may start again.
        case recovering
    }

    static var state: State {
        lock.withLock {
            if running == nil { return starting != nil ? .starting : .stopped }
            return settlingLocked() || failingSince != nil ? .recovering : .ready
        }
    }

    /// The start under way, shared by every request that waits for the node (one start, never one per request; a start
    /// that failed is not tried again by each waiting request in turn, each up to a minute).
    nonisolated(unsafe) private static var starting: Task<Endpoint, Error>?
    nonisolated(unsafe) private static var startingFor: MeshServer?

    /// The node for this server, started when it is not running; every caller of a start under way waits for the same
    /// one. `within`: wait at most so long (the start goes on for the next request); nil: until it is done.
    /// The join key goes in only until the node is registered (its keys are then in the state folder) and is deleted
    /// after the first start that worked.
    /// While the app is in front only the current server's node starts (`mayStart`): a request of another saved server
    /// (a view or loop that still holds the server the app was on before) fails instead of ending the current node.
    /// `takeOver`: a join with a new server's code, which is not the current one yet.
    static func ensure(_ server: MeshServer, within: TimeInterval? = nil, takeOver: Bool = false) async throws -> Endpoint {
        if let e = lock.withLock({ runningFor == server ? running : nil }) { return e }
        guard mayStart(server, current: currentServer(), inFront: isInFront, takeOver: takeOver) else {
            ErrorLog.add("Dreamshift network: not started for \(server.controlHost), another server is open") // i18n-ignore: log line
            throw APIError.mesh(tr("another server is open in the app"))
        }
        let start: Task<Endpoint, Error> = lock.withLock {
            if let s = starting, startingFor == server { return s }
            let s = Task<Endpoint, Error>.detached { try await startNode(server) }
            starting = s
            startingFor = server
            return s
        }
        guard let within else { return try await start.value }
        return try await withThrowingTaskGroup(of: Endpoint?.self) { g in
            g.addTask { try await start.value }
            g.addTask { try await Task.sleep(nanoseconds: UInt64(max(within, 0.1) * 1_000_000_000)); return nil }
            defer { g.cancelAll() }
            if let first = try await g.next(), let e = first { return e }
            throw APIError.mesh(tr("it is still starting"))
        }
    }

    /// Whether a node for `server` may start now (pure, tested; the same rule as Android's
    /// `MeshNode.mayStart`). One node runs at a time, so a start for one server ends another's. While the app is in
    /// front that must never be the current server's: two servers' requests would end each other's node every few
    /// seconds and neither would ever connect. In the background (a notification's button of another server), with no
    /// current server on the network, or for a join (`takeOver`) a start goes ahead.
    static func mayStart(_ server: MeshServer, current: MeshServer?, inFront: Bool, takeOver: Bool) -> Bool {
        takeOver || !inFront || current == nil || current == server
    }

    /// One start of the node (on the node's queue: start and stop never overlap).
    private static func startNode(_ server: MeshServer) async throws -> Endpoint {
        try await withCheckedThrowingContinuation { c in
            queue.async {
                let done = { (r: Result<Endpoint, Error>) in
                    lock.withLock { if startingFor == server { starting = nil; startingFor = nil } }
                    c.resume(with: r)
                }
                if let e = lock.withLock({ runningFor == server ? running : nil }) { return done(.success(e)) }
                if lock.withLock({ running != nil }) { // another server's node (a new pairing): end it first
                    lock.withLock { running = nil; runningFor = nil }
                    MobileStop()
                }
                // The phone's network is watched from the first start on, before it: the start below names its
                // current interface.
                watchNetwork()
                let key = readKey(server) ?? ""
                let dir = stateDir(server)
                // Without a join key the node can only reconnect with its saved state file (a restored phone whose
                // Application Support folder was not backed up must pair again instead of hanging on login).
                if key.isEmpty && !FileManager.default.fileExists(atPath: dir.appendingPathComponent("tailscaled.state").path) {
                    return done(.failure(APIError.meshRemoved))
                }
                try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
                // The interface the node binds to is the process's (the engine's netmon), not the node's: name the
                // phone's current one, else a node started after a network change in the background binds to the
                // interface that is gone and never reaches its server ("tsnet.Up: context deadline exceeded").
                if let primary = currentPrimary() { MobileNetworkChanged(primary, "") }
                var err: NSError?
                let json = MobileStart(server.control, key, dir.path, hostname, server.target, &err)
                if let err {
                    if isRemovedError(err.localizedDescription) { return done(.failure(APIError.meshRemoved)) }
                    return done(.failure(APIError.mesh(joinProblem(err.localizedDescription))))
                }
                guard let e = endpoint(from: json) else { return done(.failure(APIError.mesh(tr("unexpected answer from the network")))) }
                let stopNow = lock.withLock { () -> Bool in
                    running = e; runningFor = server; failingSince = nil
                    // The app went to the background while it started and nothing waits for it: end it again.
                    let s = stopAfterStart && !inFront && inFlight == 0
                    stopAfterStart = false
                    if s { running = nil; runningFor = nil }
                    return s
                }
                if !key.isEmpty { deleteKey(server) }
                if stopNow { MobileStop() }
                done(.success(e))
            }
        }
    }

    /// Ends the node (the app went to the background). The next request starts it again. Requests still on their way
    /// through it (a send the person made right before leaving the app; `API` keeps the app running for it) finish
    /// first: the node ends when the last one is done (`ended`). A start under way ends right after it.
    static func stop() {
        let now = lock.withLock { () -> Bool in
            inFront = false
            if inFlight > 0 { stopWhenIdle = true; return false }
            if running == nil { if starting != nil { stopAfterStart = true }; failingSince = nil; return false }
            running = nil; runningFor = nil; failingSince = nil
            return true
        }
        if now { queue.async { MobileStop() } }
    }

    /// The app is in front again (the node may start in the background of a network change only while it is). A node
    /// that kept running (a quick switch to another app) is told to look at the phone's network again, as after a
    /// network change: its sockets may have gone stale while the app slept.
    static func cameToFront() {
        let wake = lock.withLock { () -> Bool in
            inFront = true
            stopWhenIdle = false
            stopAfterStart = false
            return running != nil
        }
        if wake { tell(currentPrimary() ?? "") }
    }
    nonisolated(unsafe) private static var inFront = true
    /// The app is in front (`cameToFront`/`stop`).
    static var isInFront: Bool { lock.withLock { inFront } }
    nonisolated(unsafe) private static var stopWhenIdle = false
    nonisolated(unsafe) private static var stopAfterStart = false
    /// Requests on their way through the node (`began`/`ended`, API.perform).
    nonisolated(unsafe) private static var inFlight = 0

    /// A request goes out through the node (`API`); `ended` when it is done.
    static func began() { lock.withLock { inFlight += 1 } }
    static func ended() {
        let stopNow = lock.withLock { () -> Bool in
            inFlight = max(0, inFlight - 1)
            guard inFlight == 0, stopWhenIdle, !inFront else { return false }
            stopWhenIdle = false
            guard running != nil else { return false }
            running = nil; runningFor = nil; failingSince = nil
            return true
        }
        if stopNow { queue.async { MobileStop() } }
    }

    /// Starts the node again: when a request through it got no answer (`API.send`), at most every `retryGap` seconds
    /// (a server that is really down does not make it start again and again), and never within `settle` seconds of a
    /// network change (the running node is finding its new path then; a start would only cut it off for longer),
    /// unless its requests have failed for `stuckAfter` seconds: then the node did not find its path, and the phone may
    /// report one change after another, so waiting for a quiet network would keep the app offline until it goes to the
    /// background. `reason` goes into the error log. Nothing happens when the node is not running for this server.
    static func restart(_ server: MeshServer, reason: String, force: Bool = false, startAgain: Bool = true) {
        let go = lock.withLock { () -> Bool in
            guard runningFor == server, running != nil else { return false }
            if !force, Date().timeIntervalSince(lastRestart) < retryGap { return false }
            if !force, settlingLocked() { return false }
            lastRestart = Date()
            running = nil; runningFor = nil
            return true
        }
        guard go else { return }
        ErrorLog.add("Dreamshift network: started again (\(reason))")
        queue.async { MobileStop() }
        // Right away, so the next request (often the list's refresh) finds it ready. Not in the background.
        if startAgain, lock.withLock({ inFront }) { Task.detached { _ = try? await ensure(server) } }
    }
    static let retryGap: TimeInterval = 15
    static let settle: TimeInterval = 10
    nonisolated(unsafe) private static var lastRestart = Date.distantPast
    nonisolated(unsafe) private static var lastChange = Date.distantPast
    /// Requests through the node have got no answer without a break since then; nil once one got an answer.
    nonisolated(unsafe) private static var failingSince: Date?
    static let stuckAfter: TimeInterval = 20

    /// The phone's network changed within the last `settle` seconds and the node is not stuck: a request that failed
    /// is worth one more try on the same node after a moment (`ConnectionRules`, `API.perform`).
    static var settling: Bool { lock.withLock { settlingLocked() } }

    private static func settlingLocked(now: Date = Date()) -> Bool {
        guard now.timeIntervalSince(lastChange) < settle else { return false }
        if let f = failingSince, now.timeIntervalSince(f) >= stuckAfter { return false }
        return true
    }

    /// A request through the node got an answer from the server (`API.exchange`).
    static func answered() { lock.withLock { failingSince = nil } }
    /// A request through the node got no answer (`API.exchange`). `at`: tests only.
    static func noAnswer(at now: Date = Date()) { lock.withLock { if failingSince == nil { failingSince = now } } }

    /// Posted on the main queue after the node was told of a network change: the list and the open chat load at once
    /// (and a few times more while the new path forms), so the app does not stay "offline" until its next poll.
    static let changed = Notification.Name("dev.taskdesk.mesh.changed")
    /// Posted on the main queue when the server's network says this device was removed (meshclient.ErrRemoved or proxy
    /// 502 `X-Taskdesk-Net-Error: removed`). `userInfo["serverId"]` names the server id to disconnect.
    static let removed = Notification.Name("dev.taskdesk.mesh.removed")

    static func isRemovedError(_ message: String) -> Bool {
        message.localizedCaseInsensitiveContains("device removed from the network")
    }

    /// Why a join failed, for "Cannot connect to the Dreamshift network: …": an invite link that expired or was used
    /// already in plain words (the control server's "authkey expired" means nothing to a person), any other error as it is.
    /// Android: `MeshNode.joinProblem`.
    static func joinProblem(_ message: String) -> String {
        let m = message.lowercased()
        guard m.contains("authkey") else { return message }
        if m.contains("expired") { return tr("the invite link has expired. Make a new one on a device that is already connected") }
        if m.contains("already") && m.contains("used") { return tr("the invite link was used already. Make a new one on a device that is already connected") }
        return message
    }

    static func notifyRemoved(serverId: String) {
        DispatchQueue.main.async {
            NotificationCenter.default.post(name: removed, object: nil, userInfo: ["serverId": serverId])
        }
    }

    /// Watches the phone's network while the app runs (started with the first node). The node itself learns little of
    /// the phone's network from inside the app (Android: nothing), and a node left on a network that is gone hangs:
    /// its relay and control connections and its direct path stay on the old address. So every change is told to the
    /// running node (`MobileNetworkChanged`, told from NWPathMonitor): it binds anew and
    /// finds its paths again while it keeps its proxy, port and secret. Measured with scripts/mesh-netswitch.sh:
    /// requests go on about 2 s after a 2 s gap, against 4 to 6 s untold and 5 s plus the gap for a stop and start.
    /// The first report is only remembered.
    static func watchNetwork() {
        let start = lock.withLock { () -> Bool in
            if monitor != nil { return false }
            monitor = NWPathMonitor()
            return true
        }
        guard start, let m = lock.withLock({ monitor }) else { return }
        m.pathUpdateHandler = { path in
            networkChanged(to: signature(path), usable: path.status == .satisfied, primary: path.availableInterfaces.first?.name ?? "")
        }
        m.start(queue: DispatchQueue(label: "dev.taskdesk.mesh.path"))
    }
    nonisolated(unsafe) private static var monitor: NWPathMonitor?

    /// The interface that carries the phone's traffic now (nil before the first node started the monitor, or
    /// without a usable network).
    private static func currentPrimary() -> String? {
        guard let path = lock.withLock({ monitor })?.currentPath, path.status == .satisfied else { return nil }
        return path.availableInterfaces.first?.name
    }
    nonisolated(unsafe) private static var lastNetwork: String?

    /// What makes two networks the same for the node: usable or not, the interfaces in their order of preference
    /// (the first one carries the traffic) and their gateways (another Wi-Fi on the same interface).
    static func signature(_ path: NWPath) -> String {
        let ifs = path.availableInterfaces.map { "\($0.name)/\($0.type)" }.joined(separator: ",")
        let gws = path.gateways.map { "\($0)" }.sorted().joined(separator: ",")
        return "\(path.status)|\(ifs)|\(gws)"
    }

    /// A report of the phone's network (`signature`; `primary` is the interface that carries the traffic, "" without
    /// a usable network). Tests call it directly.
    static func networkChanged(to network: String, usable: Bool, primary: String = "") {
        let (before, server) = lock.withLock { () -> (String?, MeshServer?) in
            let b = lastNetwork
            lastNetwork = network
            return (b, runningFor)
        }
        guard let before, before != network else { return }
        // No node now (the app is in the background): only remember the interface for the next start.
        guard server != nil else { return tell(usable ? primary : "") }
        lock.withLock { lastChange = Date() }
        ErrorLog.add("Dreamshift network: the phone's network changed (\(usable ? primary.isEmpty ? "usable" : primary : "none"))")
        tell(usable ? primary : "")
        if usable { DispatchQueue.main.async { NotificationCenter.default.post(name: changed, object: nil) } }
    }

    /// Tells the running node (on the node's queue, after a start or stop that is still going on). Tests replace it.
    nonisolated(unsafe) static var tell: (String) -> Void = { primary in queue.async { MobileNetworkChanged(primary, "") } }

    /// Tests only: forget the last network and the last start-again; `front: false` keeps a test from starting a
    /// real node after a start-again.
    static func resetWatchForTests(front: Bool) {
        lock.withLock {
            lastNetwork = nil; lastRestart = .distantPast; lastChange = .distantPast; failingSince = nil; inFront = front
            inFlight = 0; stopWhenIdle = false; stopAfterStart = false
        }
    }

    /// Leaves the server for good (it was removed from the saved servers, or joins again with a new code): the node,
    /// its keys and a join key not used yet. `after`: a last request that must still go out over the node
    /// (Push.unregister), at most 5 s.
    static func forget(_ server: MeshServer, after: Task<Void, Never>? = nil) {
        deleteKey(server)
        end(server, removeState: true, after: after)
    }

    // MARK: Preview listeners (mesh/mobile: PreviewFiles, PreviewShare, PreviewCloseShare, PreviewClose)

    /// The loopback port of the task's files listener (`http://127.0.0.1:<port>/local-browser/…`; the web view loads
    /// from it, PreviewListeners.swift). `bearer`: the person's token for the server, which the listener adds to its
    /// requests; ask again when it changes. The listener keeps its port while the node stops and starts again.
    /// The node must run: the caller waits for `API.ready()` first. The call runs on the node's own queue, in order
    /// with the other preview calls.
    static func previewFiles(bearer: String) async throws -> Int {
        try await withCheckedThrowingContinuation { c in
            queue.async {
                var port = 0
                var err: NSError?
                if !MobilePreviewFiles(bearer, &port, &err) || port <= 0 {
                    c.resume(throwing: APIError.mesh(err?.localizedDescription ?? tr("unexpected answer from the network")))
                } else {
                    c.resume(returning: port)
                }
            }
        }
    }

    /// A share's own listener: its port and the one-time token of the first address (`PreviewListeners.openURL`).
    /// Asking twice for the same share gives the same port and token; after `previewCloseShare` a new token.
    static func previewShare(id: String, bearer: String) async throws -> (port: Int, token: String) {
        try await withCheckedThrowingContinuation { c in
            queue.async {
                var err: NSError?
                let json = MobilePreviewShare(id, bearer, &err)
                if let err { return c.resume(throwing: APIError.mesh(err.localizedDescription)) }
                guard let o = (try? JSONSerialization.jsonObject(with: Data(json.utf8))) as? [String: Any],
                      let port = o["port"] as? Int, let token = o["token"] as? String, port > 0, !token.isEmpty else {
                    return c.resume(throwing: APIError.mesh(tr("unexpected answer from the network")))
                }
                c.resume(returning: (port, token))
            }
        }
    }

    /// Ends a share's listener (nobody shows that share any more).
    static func previewCloseShare(_ id: String) { queue.async { MobilePreviewCloseShare(id) } }

    /// Another saved server became the current one: this server's node ends (its keys stay for a switch back), after
    /// `after` (Push.unregister) went out over it, at most 5 s. Nothing ends when the server is current again by then.
    static func leave(_ server: MeshServer, after: Task<Void, Never>? = nil) {
        end(server, removeState: false, after: after)
    }

    /// Ends the node when it is this server's (another server's node keeps running) and, `removeState`, deletes its
    /// state folder.
    private static func end(_ server: MeshServer, removeState: Bool, after: Task<Void, Never>?) {
        let end = {
            let was = lock.withLock { () -> Bool in
                guard runningFor == server, running != nil else { return false }
                running = nil; runningFor = nil; failingSince = nil
                return true
            }
            queue.async {
                // A start of this server's node that was under way has finished by now (same queue).
                let now = lock.withLock { () -> Bool in
                    guard runningFor == server, running != nil else { return false }
                    running = nil; runningFor = nil; failingSince = nil
                    return true
                }
                if was || now { MobileStop() }
                MobilePreviewClose() // the preview listeners hold the bearer of the server that left
                if removeState { try? FileManager.default.removeItem(at: stateDir(server)) }
            }
        }
        guard let after else { return end() }
        Task {
            _ = await withTaskGroup(of: Void.self) { g in
                g.addTask { await after.value }
                g.addTask { try? await Task.sleep(for: .seconds(5)) }
                await g.next()
                g.cancelAll()
            }
            // The person switched back to this server meanwhile (or joined it again): its node stays.
            if currentServer() != server || (removeState && !Servers.all.contains { $0.id == server.serverId }) { end() }
        }
    }

    /// The server on the Dreamshift network the app is on now (nil: the demo, or none).
    private static func currentServer() -> MeshServer? {
        UserDefaults.standard.data(forKey: "mesh").flatMap { try? JSONDecoder().decode(MeshServer.self, from: $0) }
    }

    /// One state folder per server, in Application Support (not backed up: a restored phone pairs again).
    static func stateDir(_ server: MeshServer) -> URL {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            // The folder keeps its old name: phones that update keep their network state (no new pairing).
            .appendingPathComponent("TaskdeskNet", isDirectory: true)
        try? FileManager.default.createDirectory(at: base, withIntermediateDirectories: true)
        var b = base
        var v = URLResourceValues()
        v.isExcludedFromBackup = true
        try? b.setResourceValues(v)
        let safe = server.controlHost.filter { $0.isLetter || $0.isNumber || $0 == "." || $0 == "-" }
        return base.appendingPathComponent(safe.isEmpty ? "server" : safe, isDirectory: true)
    }

    /// The device's name on the network: "iphone-18-3" for the hardware model iPhone18,3 (the server shows it as
    /// "<name>'s iPhone 17", server/devicename.ts), "ipad"; plain "iphone" when the model is unknown. The server adds a
    /// suffix when the name is taken. From uname's machine, so it needs no main thread; the simulator says what it simulates.
    static let hostname: String = {
        var u = utsname()
        uname(&u)
        let machine = withUnsafeBytes(of: &u.machine) { String(decoding: $0.prefix { $0 != 0 }, as: UTF8.self) }
        return hostname(model: ProcessInfo.processInfo.environment["SIMULATOR_MODEL_IDENTIFIER"] ?? machine)
    }()

    static func hostname(model: String) -> String {
        if model.hasPrefix("iPad") { return "ipad" }
        let digits = model.dropFirst("iPhone".count).split(separator: ",")
        guard model.hasPrefix("iPhone"), digits.count == 2, digits.allSatisfy({ !$0.isEmpty && $0.allSatisfy(\.isNumber) }) else { return "iphone" }
        return "iphone-\(digits[0])-\(digits[1])"
    }

    // The join key until the first start: the Keychain, this device only, one per server (account = its id;
    // older builds kept one item without an account, `adoptLegacyKey`).
    private static let keyService = "dev.taskdesk.mesh.joinkey"

    static func saveKey(_ key: String, for server: MeshServer) {
        deleteKey(server)
        let q: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: keyService,
                                kSecAttrAccount as String: server.serverId,
                                kSecValueData as String: Data(key.utf8),
                                kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly]
        SecItemAdd(q as CFDictionary, nil)
    }

    private static func readKey(_ server: MeshServer) -> String? {
        let q: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: keyService,
                                kSecAttrAccount as String: server.serverId,
                                kSecReturnData as String: true, kSecMatchLimit as String: kSecMatchLimitOne]
        var out: AnyObject?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let d = out as? Data else { return nil }
        return String(data: d, encoding: .utf8)
    }

    private static func deleteKey(_ server: MeshServer) {
        SecItemDelete([kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: keyService,
                       kSecAttrAccount as String: server.serverId] as CFDictionary)
    }

    /// Servers.migrate: the join key of older builds (one item without an account) becomes this server's.
    static func adoptLegacyKey(for server: MeshServer) {
        let q: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: keyService]
        SecItemUpdate(q as CFDictionary, [kSecAttrAccount as String: server.serverId] as CFDictionary)
    }
}
