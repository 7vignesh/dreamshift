import XCTest

/// The outbox (MessageOutbox, Outbox.swift) against a real Dreamshift in server mode with a real outage: the harness
/// (`SHOTS_ONLY=outbox-live scripts/ios-shots.sh`) freezes the server (SIGSTOP) and lets it go again (SIGCONT) on
/// `TEST_RUNNER_CTRL/stop` and `/cont`. A reply sent during the outage turns "Not sent", the app is closed and opened
/// again while the server is still away, and once it is back the reply goes out by itself: the server has it exactly
/// once (the first try's request may still reach it when it wakes up; the resend carries the same Idempotency-Key).
final class OutboxLiveUITests: XCTestCase {
    private let task = "demo-remind-done"
    private var ctrl: String?

    override func setUp() {
        continueAfterFailure = false
    }

    override func tearDown() {
        // Never leave the server frozen for the next test or the shots after this one.
        if let ctrl { _ = try? get("\(ctrl)/cont") }
        super.tearDown()
    }

    private func harness() throws -> (pair: String, api: String, token: String, ctrl: String) {
        let env = ProcessInfo.processInfo.environment
        guard let pair = env["PAIR"], !pair.isEmpty, let api = env["API"], !api.isEmpty,
              let token = env["TOKEN"], !token.isEmpty, let ctrl = env["CTRL"], !ctrl.isEmpty else {
            throw XCTSkip("Requires TEST_RUNNER_PAIR, _API, _TOKEN and _CTRL (run via SHOTS_ONLY=outbox-live scripts/ios-shots.sh).")
        }
        return (pair, api, token, ctrl)
    }

    private func launch(_ pair: String) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-AppleLanguages", "(en)", "-AppleLocale", "en_US", "-demoPair", pair, "-demoOpen", task]
        app.launch()
        return app
    }

    private func attach(_ app: XCUIApplication, _ name: String) {
        let a = XCTAttachment(screenshot: app.screenshot())
        a.name = name
        a.lifetime = .keepAlways
        add(a)
    }

    private func note(_ name: String, _ text: String) {
        let a = XCTAttachment(string: text)
        a.name = name
        a.lifetime = .keepAlways
        add(a)
    }

    @discardableResult
    private func get(_ url: String, token: String? = nil) throws -> Data {
        var req = URLRequest(url: try XCTUnwrap(URL(string: url)))
        req.timeoutInterval = 10
        if let token { req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        let sem = DispatchSemaphore(value: 0)
        var out: Data?
        var fail: Error?
        URLSession.shared.dataTask(with: req) { data, _, err in out = data; fail = err; sem.signal() }.resume()
        _ = sem.wait(timeout: .now() + 15)
        if let fail { throw fail }
        return try XCTUnwrap(out)
    }

    /// The person's events on the server that carry `marker`.
    private func copies(_ h: (pair: String, api: String, token: String, ctrl: String), _ marker: String) throws -> Int {
        let data = try get("\(h.api)/api/tasks/\(task)/events", token: h.token)
        let events = (try JSONSerialization.jsonObject(with: data) as? [[String: Any]]) ?? []
        return events.filter { ($0["kind"] as? String) == "user" && (($0["text"] as? String) ?? "").contains(marker) }.count
    }

    private func text(_ app: XCUIApplication, _ needle: String) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", needle)).firstMatch
    }

    private func typeInto(_ field: XCUIElement, in app: XCUIApplication, text: String) {
        field.tap()
        let cont = app.buttons["Continue"]
        if cont.waitForExistence(timeout: 2) {
            cont.tap()
            Thread.sleep(forTimeInterval: 0.3)
            field.tap()
        }
        field.typeText(text)
    }

    func testOutageRestartThenBackSendsExactlyOnce() throws {
        let h = try harness()
        ctrl = h.ctrl
        let marker = "OUTBOX-LIVE-\(Int.random(in: 1000...9999))"
        var log: [String] = []
        let t0 = Date()
        func mark(_ s: String) { log.append(String(format: "%6.1fs %@", Date().timeIntervalSince(t0), s)) }
        defer { note("timeline", log.joined(separator: "\n")) }

        var app = launch(h.pair)
        let box = app.textFields["composer-input"]
        XCTAssertTrue(box.waitForExistence(timeout: 30), "reply box visible")
        _ = app.buttons["Server browser"].waitForExistence(timeout: 15)
        Thread.sleep(forTimeInterval: 1)
        XCTAssertEqual(try copies(h, marker), 0)
        typeInto(box, in: app, text: "\(marker) sent while the server is away")

        // The outage starts: the server stops answering (its port still takes connections, like a dead link).
        try get("\(h.ctrl)/stop")
        let down = Date()
        mark("server frozen")
        app.buttons["composer-send"].tap()
        mark("Send tapped")
        attach(app, "1-sending")

        let notSent = text(app, "Not sent")
        XCTAssertTrue(notSent.waitForExistence(timeout: 90), "the reply turns Not sent while the server is away")
        mark("Not sent shown")
        XCTAssertTrue(text(app, "Sends when you are back online").exists, "it says it goes out once the connection is back")
        attach(app, "2-not-sent")

        // Over 30 s into the outage, the app is closed and opened again while the server is still away.
        let wait = 32 - Date().timeIntervalSince(down)
        if wait > 0 { Thread.sleep(forTimeInterval: wait) }
        app.terminate()
        mark("app closed")
        app = launch(h.pair)
        mark("app opened again")
        let keptShown = text(app, "Not sent").waitForExistence(timeout: 25)
        mark("after restart: Not sent \(keptShown ? "shown" : "not shown") (the list is not kept on the phone, so the chat may not open offline)")
        attach(app, "3-restarted-during-outage")
        Thread.sleep(forTimeInterval: 5)
        mark("outage \(Int(Date().timeIntervalSince(down))) s")

        // The server is back.
        try get("\(h.ctrl)/cont")
        mark("server back")
        let deadline = Date().addingTimeInterval(90)
        var n = 0
        while Date() < deadline {
            n = (try? copies(h, marker)) ?? 0
            if n > 0 { break }
            Thread.sleep(forTimeInterval: 0.5)
        }
        mark("server has \(n) copy(ies)")
        XCTAssertEqual(n, 1, "the server has the reply once after the reconnect")

        // The chat settles: no Not sent left, the reply is in the chat.
        let gone = NSPredicate(format: "exists == false")
        let settled = XCTNSPredicateExpectation(predicate: gone, object: text(app, "Not sent"))
        XCTAssertEqual(XCTWaiter.wait(for: [settled], timeout: 60), .completed, "Not sent goes away once it went out")
        XCTAssertTrue(text(app, marker).waitForExistence(timeout: 30), "the reply shows in the chat")
        mark("chat settled")
        attach(app, "4-back-online")

        // Nothing more arrives later (a second resend, the first try's late request).
        Thread.sleep(forTimeInterval: 20)
        let later = try copies(h, marker)
        mark("20 s later the server has \(later) copy(ies)")
        XCTAssertEqual(later, 1, "still exactly one copy 20 s later")

        // One more restart while online: the outbox is empty, nothing goes out again.
        app.terminate()
        app = launch(h.pair)
        XCTAssertTrue(text(app, marker).waitForExistence(timeout: 30), "the reply is in the chat after another restart")
        Thread.sleep(forTimeInterval: 10)
        XCTAssertFalse(text(app, "Not sent").exists, "no Not sent after a restart online")
        let final = try copies(h, marker)
        mark("after a restart online the server has \(final) copy(ies)")
        XCTAssertEqual(final, 1, "still exactly one copy after a restart online")
        attach(app, "5-restart-online")
        app.terminate()
    }
}
