import XCTest
@testable import Dreamshift

/// The Dreamshift network (MeshNet.swift, docs/mesh.md): the invite link, the node's answer and where requests go.
final class MeshNetTests: XCTestCase {
    private let token = String(repeating: "t", count: 48)
    private let key = String(repeating: "k", count: 48)

    override func tearDown() { MeshNet.setCurrentForTests(nil); MeshNet.resetWatchForTests(front: true) }

    private func join(_ q: String) -> Pairing? { Pairing.from(url: URL(string: "taskdesk://join?\(q)")!) }

    func testJoinCode() throws {
        // As server/mesh.ts writes it (URLSearchParams: the control URL percent-encoded).
        let p = try XCTUnwrap(join("control=https%3A%2F%2F192.0.2.10.sslip.io&target=taskdesk%3A5272&key=\(key)&token=\(token)"))
        XCTAssertEqual(p.mesh, MeshServer(control: "https://192.0.2.10.sslip.io", target: "taskdesk:5272"))
        XCTAssertEqual(p.host, "taskdesk")
        XCTAssertEqual(p.port, 5272)
        XCTAssertEqual(p.token, token)
        XCTAssertEqual(p.joinKey, key)
        XCTAssertEqual(p.label, "192.0.2.10.sslip.io (Dreamshift network)")
        XCTAssertNotNil(join("control=https://mesh.example.com:8443&target=taskdesk.mesh.internal:5272&key=\(key)&token=\(token)"))
    }

    func testJoinCodeRefused() {
        let ok = "target=taskdesk:5272&key=\(key)&token=\(token)"
        XCTAssertNil(join("control=http://mesh.example.com&\(ok)"), "the control connection must be TLS")
        XCTAssertNil(join("control=https://mesh.example.com/evil&\(ok)"), "no path")
        XCTAssertNil(join("control=https://user@mesh.example.com&\(ok)"))
        XCTAssertNil(join("\(ok)"), "no control")
        XCTAssertNil(join("control=https://mesh.example.com&target=taskdesk&key=\(key)&token=\(token)"), "target needs a port")
        XCTAssertNil(join("control=https://mesh.example.com&target=a/b:5272&key=\(key)&token=\(token)"))
        XCTAssertNil(join("control=https://mesh.example.com&target=taskdesk:5272&token=\(token)"), "no key")
        XCTAssertNil(join("control=https://mesh.example.com&target=taskdesk:5272&key=\(key)&token=short"), "short token")
        XCTAssertNil(Pairing.from(url: URL(string: "https://join?control=https://mesh.example.com&\(ok)")!))
    }

    func testComputerCode() throws {
        // As scripts/server/mesh.sh --join prints it (a new server's setup, sudo taskdesk-join): no token. It pairs the
        // phone too (TAS-291): the join, then the token from POST /api/mobile/token (Store.join).
        let computer = "taskdesk://join?control=https%3A%2F%2F192-0-2-10.sslip.io&target=taskdesk%3A80&key=\(key)"
        let p = try XCTUnwrap(Pairing.from(url: URL(string: computer)!))
        XCTAssertTrue(p.needsToken)
        XCTAssertEqual(p.token, "")
        XCTAssertEqual(p.mesh, MeshServer(control: "https://192-0-2-10.sslip.io", target: "taskdesk:80"))
        XCTAssertEqual(p.port, 80)
        XCTAssertEqual(p.joinKey, key)
        XCTAssertEqual(p.label, "192-0-2-10.sslip.io (Dreamshift network)")
        XCTAssertTrue(try XCTUnwrap(Pairing.from(url: URL(string: computer + "&token=")!)).needsToken, "an empty token is no token")
        XCTAssertNil(Pairing.from(url: URL(string: computer + "&token=short")!), "a short token is refused")
        XCTAssertNil(Pairing.from(url: URL(string: "taskdesk://join?control=https://mesh.example.com&target=taskdesk:80")!), "no key")
        // A phone code still pairs at once, with its own token.
        let phone = try XCTUnwrap(Pairing.from(url: URL(string: computer + "&token=\(token)")!))
        XCTAssertFalse(phone.needsToken)
        XCTAssertEqual(phone.token, token)
        XCTAssertTrue(Pairing.isComputerJoin(URL(string: computer)!))
        XCTAssertTrue(Pairing.isComputerJoin(URL(string: computer + "&token=")!))
        XCTAssertFalse(Pairing.isComputerJoin(URL(string: computer + "&token=\(token)")!), "a phone code")
        XCTAssertFalse(Pairing.isComputerJoin(URL(string: "taskdesk://pair?host=100.64.0.1&token=\(token)")!))
        XCTAssertFalse(Pairing.isComputerJoin(URL(string: "taskdesk://join?control=https://mesh.example.com&target=taskdesk:80")!), "no key")
        XCTAssertFalse(Pairing.isComputerJoin(URL(string: "https://join?control=https://mesh.example.com&target=taskdesk:80&key=\(key)")!))
    }

    /// An old pairing link (straight to a host) no longer pairs; the pairing screen says it is an old code.
    func testOldPairLinkRefused() {
        let old = URL(string: "taskdesk://pair?host=100.64.0.1&port=5272&token=\(token)")!
        XCTAssertNil(Pairing.from(url: old))
        XCTAssertTrue(Pairing.isOldCode(old))
        XCTAssertFalse(Pairing.isOldCode(URL(string: "taskdesk://join?control=https%3A%2F%2Fmesh.example.com&target=taskdesk%3A80&key=k")!))
    }

    func testNodeAnswer() {
        let secret = String(repeating: "ab", count: 32)
        XCTAssertEqual(MeshNet.endpoint(from: #"{"listen":"127.0.0.1:50123","secret":"\#(secret)","ip":"100.64.0.7"}"#),
                       MeshNet.Endpoint(listen: "127.0.0.1:50123", secret: secret, ip: "100.64.0.7"))
        XCTAssertNil(MeshNet.endpoint(from: #"{"listen":"0.0.0.0:50123","secret":"\#(secret)"}"#), "loopback only")
        XCTAssertNil(MeshNet.endpoint(from: #"{"listen":"127.0.0.1:50123","secret":"x"}"#))
        XCTAssertNil(MeshNet.endpoint(from: "not json"))
    }

    func testRequestsGoThroughTheNode() throws {
        let p = try XCTUnwrap(join("control=https://mesh.example.com&target=taskdesk:5272&key=\(key)&token=\(token)"))
        let api = API(pairing: p)
        // Stopped: a placeholder on loopback, no secret.
        let early = try XCTUnwrap(api.mediaRequest("/home/alice/a.png"))
        XCTAssertEqual(early.url?.host, "127.0.0.1")
        XCTAssertNil(early.value(forHTTPHeaderField: MeshNet.header))

        let secret = String(repeating: "cd", count: 32)
        MeshNet.setCurrentForTests(MeshNet.Endpoint(listen: "127.0.0.1:50123", secret: secret, ip: ""))
        let r = try XCTUnwrap(api.request("/api/tasks"))
        XCTAssertEqual(r.url?.absoluteString, "http://127.0.0.1:50123/api/tasks")
        XCTAssertEqual(r.value(forHTTPHeaderField: MeshNet.header), secret)
        XCTAssertEqual(r.value(forHTTPHeaderField: "Authorization"), "Bearer \(token)")
        XCTAssertEqual(api.liveSocketRequest("/live/abc")?.url?.absoluteString, "ws://127.0.0.1:50123/live/abc")
        XCTAssertEqual(api.liveSocketRequest("/live/abc")?.value(forHTTPHeaderField: MeshNet.header), secret)

        // The node started again on another port: a request built before goes to the new one.
        let fresh = api.fresh(early)
        XCTAssertEqual(fresh.url?.host, "127.0.0.1")
        XCTAssertEqual(fresh.url?.port, 50123)
        XCTAssertEqual(fresh.url?.path, "/media")
        XCTAssertTrue(fresh.url?.query?.contains("path=") == true)
        XCTAssertEqual(fresh.value(forHTTPHeaderField: MeshNet.header), secret)
    }

    func testStateFolderPerServer() {
        let a = MeshNet.stateDir(MeshServer(control: "https://a.example.com", target: "taskdesk:5272"))
        let b = MeshNet.stateDir(MeshServer(control: "https://b.example.com:8443", target: "taskdesk:5272"))
        XCTAssertNotEqual(a, b)
        XCTAssertEqual(a.lastPathComponent, "a.example.com")
        XCTAssertTrue(MeshNet.hostname == "ipad" || MeshNet.hostname.hasPrefix("iphone"))
        XCTAssertEqual(MeshNet.hostname(model: "iPhone18,3"), "iphone-18-3")
        XCTAssertEqual(MeshNet.hostname(model: "iPad14,1"), "ipad")
        XCTAssertEqual(MeshNet.hostname(model: "arm64"), "iphone")
    }
    /// A change of the phone's network (Wi-Fi to mobile data) is told to the running node, which keeps running with
    /// the same port and secret; the first report is only remembered, the same network twice changes nothing, a lost
    /// network is told as "" (the node waits), and the app is asked to load at once once there is a network again.
    func testNetworkChangeIsToldToTheRunningNode() {
        MeshNet.resetWatchForTests(front: false)
        var told: [String] = []
        let keep = MeshNet.tell
        MeshNet.tell = { told.append($0) }
        defer { MeshNet.tell = keep }
        let server = MeshServer(control: "https://mesh.example.com", target: "taskdesk:5272")
        let node = MeshNet.Endpoint(listen: "127.0.0.1:50123", secret: String(repeating: "cd", count: 32), ip: "")
        MeshNet.setCurrentForTests(node, server: server)
        let reload = expectation(forNotification: MeshNet.changed, object: nil)
        MeshNet.networkChanged(to: "satisfied|en0/wifi|192.168.1.1", usable: true, primary: "en0")
        MeshNet.networkChanged(to: "satisfied|en0/wifi|192.168.1.1", usable: true, primary: "en0")
        XCTAssertEqual(told, [])
        XCTAssertFalse(MeshNet.settling)
        MeshNet.networkChanged(to: "unsatisfied||", usable: false)
        MeshNet.networkChanged(to: "satisfied|pdp_ip0/cellular|", usable: true, primary: "pdp_ip0")
        XCTAssertEqual(told, ["", "pdp_ip0"])
        XCTAssertEqual(MeshNet.current, node, "the node keeps running")
        XCTAssertTrue(MeshNet.settling)
        wait(for: [reload], timeout: 2)
    }

    /// A change while no node runs (the app was in the background) is still told, so the next node binds to the
    /// phone's current network; it does not count as a change of a running node (no settling, no reload).
    func testNetworkChangeWithoutANodeIsStillTold() {
        MeshNet.resetWatchForTests(front: false)
        var told: [String] = []
        let keep = MeshNet.tell
        MeshNet.tell = { told.append($0) }
        defer { MeshNet.tell = keep }
        MeshNet.setCurrentForTests(nil)
        MeshNet.networkChanged(to: "satisfied|en0/wifi|192.168.1.1", usable: true, primary: "en0")
        MeshNet.networkChanged(to: "satisfied|pdp_ip0/cellular|", usable: true, primary: "pdp_ip0")
        XCTAssertEqual(told, ["pdp_ip0"])
        XCTAssertFalse(MeshNet.settling)
    }

    /// Right after a network change a request without an answer does not start the node again: it is finding its
    /// new path. A forced start still goes.
    func testNoStartAgainWhileTheNodeSettles() {
        MeshNet.resetWatchForTests(front: false)
        let keep = MeshNet.tell
        MeshNet.tell = { _ in }
        defer { MeshNet.tell = keep }
        let server = MeshServer(control: "https://mesh.example.com", target: "taskdesk:5272")
        let node = MeshNet.Endpoint(listen: "127.0.0.1:50123", secret: String(repeating: "cd", count: 32), ip: "")
        MeshNet.setCurrentForTests(node, server: server)
        MeshNet.networkChanged(to: "satisfied|en0/wifi|192.168.1.1", usable: true, primary: "en0")
        MeshNet.networkChanged(to: "satisfied|pdp_ip0/cellular|", usable: true, primary: "pdp_ip0")
        MeshNet.restart(server, reason: "test")
        XCTAssertEqual(MeshNet.current, node)
        MeshNet.restart(server, reason: "test", force: true)
        XCTAssertNil(MeshNet.current)
    }

    /// A request without an answer starts the node again, but not more often than every `retryGap` seconds; a node
    /// of another server is left alone.
    func testFailedRequestStartsTheNodeAgainOnce() {
        MeshNet.resetWatchForTests(front: false)
        let server = MeshServer(control: "https://mesh.example.com", target: "taskdesk:5272")
        let node = MeshNet.Endpoint(listen: "127.0.0.1:50123", secret: String(repeating: "cd", count: 32), ip: "")
        MeshNet.setCurrentForTests(node, server: server)
        MeshNet.restart(MeshServer(control: "https://other.example.com", target: "taskdesk:5272"), reason: "test")
        XCTAssertEqual(MeshNet.current, node)
        MeshNet.restart(server, reason: "test")
        XCTAssertNil(MeshNet.current)
        MeshNet.setCurrentForTests(node, server: server)
        MeshNet.restart(server, reason: "test")
        XCTAssertEqual(MeshNet.current, node, "again within retryGap: left running")
        MeshNet.restart(server, reason: "test", force: true)
        XCTAssertNil(MeshNet.current)
    }

    /// A node that still gets no answer `stuckAfter` seconds after its first failure starts again, also while the
    /// phone keeps reporting network changes (each one would otherwise hold it for `settle` seconds more); an answer
    /// ends that.
    func testStuckNodeStartsAgainWhileTheNetworkKeepsChanging() {
        MeshNet.resetWatchForTests(front: false)
        let keep = MeshNet.tell
        MeshNet.tell = { _ in }
        defer { MeshNet.tell = keep; MeshNet.resetWatchForTests(front: false) }
        let server = MeshServer(control: "https://mesh.example.com", target: "taskdesk:5272")
        let node = MeshNet.Endpoint(listen: "127.0.0.1:50123", secret: String(repeating: "cd", count: 32), ip: "")
        MeshNet.setCurrentForTests(node, server: server)
        MeshNet.networkChanged(to: "satisfied|en0/wifi|192.168.1.1", usable: true, primary: "en0")
        MeshNet.networkChanged(to: "satisfied|pdp_ip0/cellular|", usable: true, primary: "pdp_ip0")
        MeshNet.noAnswer()
        XCTAssertTrue(MeshNet.settling, "failing only for a moment: still settling")
        MeshNet.restart(server, reason: "test")
        XCTAssertEqual(MeshNet.current, node)
        MeshNet.answered()
        MeshNet.noAnswer(at: Date().addingTimeInterval(-MeshNet.stuckAfter - 1))
        MeshNet.networkChanged(to: "satisfied|en0/wifi|192.168.1.1", usable: true, primary: "en0")
        XCTAssertFalse(MeshNet.settling, "stuck: no more waiting for a quiet network")
        MeshNet.restart(server, reason: "test")
        XCTAssertNil(MeshNet.current)
    }

    /// The app goes to the background while a send is on its way: the node ends only once that send is done
    /// (docs/mesh.md "Requests and the connection"); back in front before that, it keeps running.
    func testBackgroundStopWaitsForSendsUnderWay() {
        MeshNet.resetWatchForTests(front: true)
        let keep = MeshNet.tell
        MeshNet.tell = { _ in }
        defer { MeshNet.tell = keep }
        let server = MeshServer(control: "https://mesh.example.com", target: "taskdesk:5272")
        let node = MeshNet.Endpoint(listen: "127.0.0.1:50123", secret: String(repeating: "cd", count: 32), ip: "")
        MeshNet.setCurrentForTests(node, server: server)
        XCTAssertEqual(MeshNet.state, .ready)
        MeshNet.began()
        MeshNet.stop()
        XCTAssertEqual(MeshNet.current, node, "a send is on its way")
        XCTAssertFalse(MeshNet.isInFront)
        MeshNet.ended()
        XCTAssertNil(MeshNet.current, "the last send is done: the node ends")
        XCTAssertEqual(MeshNet.state, .stopped)

        MeshNet.setCurrentForTests(node, server: server)
        MeshNet.began()
        MeshNet.stop()
        MeshNet.cameToFront()
        MeshNet.ended()
        XCTAssertEqual(MeshNet.current, node, "back in front: the node stays")
        XCTAssertTrue(MeshNet.isInFront)

        MeshNet.stop()
        XCTAssertNil(MeshNet.current, "nothing on its way: it ends at once")
    }

    /// Requests that failed a moment ago (or a network change) make the state "recovering"; an answer makes it ready.
    func testStateFollowsAnswers() {
        MeshNet.resetWatchForTests(front: true)
        let server = MeshServer(control: "https://mesh.example.com", target: "taskdesk:5272")
        MeshNet.setCurrentForTests(MeshNet.Endpoint(listen: "127.0.0.1:50123", secret: String(repeating: "cd", count: 32), ip: ""), server: server)
        MeshNet.noAnswer()
        XCTAssertEqual(MeshNet.state, .recovering)
        MeshNet.answered()
        XCTAssertEqual(MeshNet.state, .ready)
    }

    /// `GET /api/mesh` automatically adds `?self=<node IP>` once the node is running so the server marks this phone as
    /// "This device" and Environments never lists the phone twice.
    func testFreshAddsSelfIPOnMeshEndpoint() throws {
        let p = try XCTUnwrap(join("control=https://mesh.example.com&target=taskdesk:5272&key=\(key)&token=\(token)"))
        let api = API(pairing: p)
        let secret = String(repeating: "ef", count: 32)
        MeshNet.setCurrentForTests(MeshNet.Endpoint(listen: "127.0.0.1:50123", secret: secret, ip: "100.64.0.7"), server: p.mesh)

        let meshReq = api.fresh(try XCTUnwrap(api.request("/api/mesh")))
        XCTAssertEqual(meshReq.url?.absoluteString, "http://127.0.0.1:50123/api/mesh?self=100.64.0.7")

        let explicit = api.fresh(try XCTUnwrap(api.request("/api/mesh?self=100.64.0.9")))
        XCTAssertEqual(explicit.url?.absoluteString, "http://127.0.0.1:50123/api/mesh?self=100.64.0.9")

        let other = api.fresh(try XCTUnwrap(api.request("/api/tasks")))
        XCTAssertEqual(other.url?.absoluteString, "http://127.0.0.1:50123/api/tasks")
    }

    /// A 502 with `X-Taskdesk-Net-Error: removed` fails immediately with `.meshRemoved` (no retry) and notifies Store.
    func testRemovedProxyAnswerDoesNotRetry() async throws {
        let p = try XCTUnwrap(join("control=https://mesh.example.com&target=taskdesk:5272&key=\(key)&token=\(token)"))
        let api = API(pairing: p)
        let secret = String(repeating: "ef", count: 32)
        MeshNet.setCurrentForTests(MeshNet.Endpoint(listen: "127.0.0.1:50123", secret: secret, ip: "100.64.0.7"), server: p.mesh)

        XCTAssertTrue(MeshNet.isRemovedError("meshclient: device removed from the network"))
        XCTAssertFalse(MeshNet.isRemovedError("meshclient: joining the mesh: context deadline exceeded"))
        XCTAssertEqual(MeshNet.joinProblem("meshclient: joining the mesh: tsnet.Up: backend: authkey expired"),
                       "the invite link has expired. Make a new one on a device that is already connected")
        XCTAssertEqual(MeshNet.joinProblem("meshclient: joining the mesh: tsnet.Up: backend: AuthKey has already been used"),
                       "the invite link was used already. Make a new one on a device that is already connected")
        XCTAssertEqual(MeshNet.joinProblem("meshclient: joining the mesh: context deadline exceeded"),
                       "meshclient: joining the mesh: context deadline exceeded")

        var tries = 0
        let expect = expectation(description: "removed notification")
        let obs = NotificationCenter.default.addObserver(forName: MeshNet.removed, object: nil, queue: .main) { note in
            if note.userInfo?["serverId"] as? String == p.id { expect.fulfill() }
        }
        defer { NotificationCenter.default.removeObserver(obs) }

        do {
            _ = try await api.perform({ api.request("/api/tasks") }) { req in
                tries += 1
                let http = HTTPURLResponse(url: req.url!, statusCode: 502, httpVersion: "HTTP/1.1", headerFields: ["X-Taskdesk-Net-Error": "removed"])!
                return (Data(), http)
            }
            XCTFail("expected APIError.meshRemoved")
        } catch APIError.meshRemoved {
            XCTAssertEqual(tries, 1, "a removed device must not retry")
        }
        await fulfillment(of: [expect], timeout: 2)
    }

    func testOnlyTheCurrentServerStartsWhileInFront() {
        let a = MeshServer(control: "https://mesh.example.com", target: "taskdesk:5272")
        let b = MeshServer(control: "https://other.example.com", target: "taskdesk:5272")
        // The rule (the same as Android's MeshNode.mayStart).
        XCTAssertTrue(MeshNet.mayStart(a, current: a, inFront: true, takeOver: false))
        XCTAssertFalse(MeshNet.mayStart(b, current: a, inFront: true, takeOver: false), "a request of another saved server must not end the current node")
        XCTAssertTrue(MeshNet.mayStart(b, current: a, inFront: true, takeOver: true), "a join takes over")
        XCTAssertTrue(MeshNet.mayStart(b, current: a, inFront: false, takeOver: false), "a notification's button in the background")
        XCTAssertTrue(MeshNet.mayStart(b, current: nil, inFront: true, takeOver: false))
    }

    func testARequestOfAnotherServerKeepsTheCurrentNode() async throws {
        let a = MeshServer(control: "https://mesh.example.com", target: "taskdesk:5272")
        let b = MeshServer(control: "https://other.example.com", target: "taskdesk:5272")
        let d = UserDefaults.standard
        let before = d.data(forKey: "mesh")
        defer { if let before { d.set(before, forKey: "mesh") } else { d.removeObject(forKey: "mesh") } }
        d.set(try JSONEncoder().encode(a), forKey: "mesh")
        let e = MeshNet.Endpoint(listen: "127.0.0.1:40001", secret: String(repeating: "s", count: 32), ip: "100.64.0.9")
        MeshNet.setCurrentForTests(e, server: a)
        do {
            _ = try await MeshNet.ensure(b)
            XCTFail("a request of another saved server started its node")
        } catch APIError.mesh(let msg) {
            XCTAssertTrue(msg.contains("another server is open"), msg)
        }
        XCTAssertTrue(MeshNet.isRunning(for: a), "the current server's node keeps running")
        let same = try await MeshNet.ensure(a)
        XCTAssertEqual(same, e)
    }
}
