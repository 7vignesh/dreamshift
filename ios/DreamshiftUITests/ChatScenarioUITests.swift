import XCTest

/// Phase 3 of the chat test matrix (docs/chat-canary.md, #1058): drives the real iOS app in the simulator against a
/// real local Dreamshift server (`scripts/ios-shots.sh`, `TEST_RUNNER_PAIR`, `TEST_RUNNER_API`, `TEST_RUNNER_TOKEN`)
/// through every scenario in `scripts/chat-canary.scenarios.json` with real taps, verifies the server recorded every
/// interaction, and attaches a screenshot of every card type.
final class ChatScenarioUITests: XCTestCase {
    private struct Catalog: Decodable {
        struct Scenario: Decodable {
            let id: String
            let title: String
        }
        let scenarios: [Scenario]
    }

    private static let coveredIds: Set<String> = [
        "text",
        "image-in",
        "file-in",
        "ask-single",
        "ask-multi",
        "ask-input",
        "ask-explain",
        "ask-fields",
        "ask-commands",
        "decisions-stack",
        "done-next",
        "media-out",
        "handover",
    ]

    override func setUpWithError() throws {
        continueAfterFailure = false
    }

    private func harness() throws -> (pair: String, api: String, token: String) {
        let env = ProcessInfo.processInfo.environment
        guard let pair = env["PAIR"], !pair.isEmpty,
              let api = env["API"], !api.isEmpty,
              let token = env["TOKEN"], !token.isEmpty else {
            throw XCTSkip("Requires TEST_RUNNER_PAIR, TEST_RUNNER_API, TEST_RUNNER_TOKEN (run via scripts/ios-shots.sh).")
        }
        return (pair, api, token)
    }

    private func launch(task id: String, pair: String, extra: [String] = []) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-AppleLanguages", "(en)", "-AppleLocale", "en_US", "-demoPair", pair, "-demoOpen", id] + extra
        app.launch()
        return app
    }

    private func attach(_ app: XCUIApplication, _ name: String) {
        let a = XCTAttachment(screenshot: app.screenshot())
        a.name = name
        a.lifetime = .keepAlways
        add(a)
    }

    private func fetchEvents(api: String, token: String, taskId: String) throws -> [[String: Any]] {
        let url = try XCTUnwrap(URL(string: "\(api)/api/tasks/\(taskId)/events"))
        var req = URLRequest(url: url)
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        let sem = DispatchSemaphore(value: 0)
        var outData: Data?
        var outErr: Error?
        URLSession.shared.dataTask(with: req) { data, _, err in
            outData = data
            outErr = err
            sem.signal()
        }.resume()
        _ = sem.wait(timeout: .now() + 15)
        if let err = outErr { throw err }
        let data = try XCTUnwrap(outData)
        return (try JSONSerialization.jsonObject(with: data) as? [[String: Any]]) ?? []
    }

    private func waitForServerEvent(api: String, token: String, taskId: String, timeout: TimeInterval = 15, note: () -> String = { "" }, match: ([[String: Any]]) -> Bool) throws {
        let deadline = Date().addingTimeInterval(timeout)
        var last: [[String: Any]] = []
        while Date() < deadline {
            last = (try? fetchEvents(api: api, token: token, taskId: taskId)) ?? []
            if match(last) { return }
            Thread.sleep(forTimeInterval: 0.4)
        }
        XCTFail("Expected server state for \(taskId) not reached within \(Int(timeout))s. Last events: \(last.count) \(note())")
    }

    private func findText(_ app: XCUIApplication, containing needle: String) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", needle)).firstMatch
    }

    private func findButton(_ app: XCUIApplication, containing needle: String) -> XCUIElement {
        app.buttons.matching(NSPredicate(format: "label CONTAINS %@", needle)).firstMatch
    }

    /// Waits for the initial server refresh to settle (globe icon appears, developer model strip hides, offline clears)
    /// so SwiftUI layout does not shift mid-tap.
    private func waitUntilSettled(_ app: XCUIApplication) {
        _ = app.buttons["Server browser"].waitForExistence(timeout: 15)
        Thread.sleep(forTimeInterval: 0.5)
    }

    /// Taps a text field, dismisses the simulator's first-run keyboard banner if shown, and types text.
    private func typeInto(_ field: XCUIElement, in app: XCUIApplication, text: String) {
        // A tap on a field that already has the keyboard (a form's first field takes it when the card comes in) opens
        // the edit menu ("AutoFill") over the card, and the first keys then went to closing it.
        if !hasKeyboardFocus(field) { field.tap() }
        let cont = app.buttons["Continue"]
        if cont.waitForExistence(timeout: 2) {
            cont.tap()
            Thread.sleep(forTimeInterval: 0.3)
            field.tap()
        }
        field.typeText(text)
    }

    private func hasKeyboardFocus(_ element: XCUIElement) -> Bool {
        (element.value(forKey: "hasKeyboardFocus") as? Bool) ?? false
    }

    /// Waits until the element stays at the same place for a moment and can be tapped: a tap computed while the chat
    /// still moves lands where the element was, not where it is (a card that grows a Send row moves up).
    private func waitUntilStill(_ element: XCUIElement, timeout: TimeInterval = 5) {
        let end = Date().addingTimeInterval(timeout)
        var last = element.exists ? element.frame : .null
        while Date() < end {
            Thread.sleep(forTimeInterval: 0.3)
            let now = element.exists ? element.frame : .null
            if now == last, !now.isNull, element.isHittable { return }
            last = now
        }
    }

    /// Every scenario in `scripts/chat-canary.scenarios.json` must be covered here.
    func testCatalogCoverage() throws {
        let url = try XCTUnwrap(Bundle(for: ChatScenarioUITests.self).url(forResource: "chat-canary.scenarios", withExtension: "json"))
        let catalog = try JSONDecoder().decode(Catalog.self, from: Data(contentsOf: url))
        let ids = Set(catalog.scenarios.map(\.id))
        let missing = ids.subtracting(Self.coveredIds)
        XCTAssertTrue(missing.isEmpty, "New scenario(s) in scripts/chat-canary.scenarios.json need iOS UI coverage: \(missing.sorted().joined(separator: ", "))")
    }

    /// Scenarios: text, image-in, file-in, handover (rendering Markdown, code, attachments, model switch, done cards).
    func testTextAttachmentsAndHandoverRender() throws {
        let h = try harness()

        // 1. text
        let textApp = launch(task: "canary-text", pair: h.pair)
        XCTAssertTrue(findText(textApp, containing: "CANARY-TEXT-41").waitForExistence(timeout: 20), "text scenario assistant text rendered")
        XCTAssertTrue(findText(textApp, containing: "text ok").waitForExistence(timeout: 10), "text scenario done card rendered")
        attach(textApp, "scenario-text")
        textApp.terminate()

        // 2. image-in + file-in
        let attachApp = launch(task: "canary-attachments", pair: h.pair)
        XCTAssertTrue(findText(attachApp, containing: "ZEBRA-4417").waitForExistence(timeout: 20), "file-in summary rendered")
        XCTAssertTrue(findText(attachApp, containing: "word.txt").waitForExistence(timeout: 10), "attached file chip rendered")
        attach(attachApp, "scenario-attachments")
        attachApp.terminate()

        // 3. handover
        let handoverApp = launch(task: "canary-handover", pair: h.pair)
        XCTAssertTrue(findText(handoverApp, containing: "ORCA-5150").waitForExistence(timeout: 20), "handover code word rendered")
        attach(handoverApp, "scenario-handover")
        handoverApp.terminate()
    }

    /// Scenario: ask-single — tap option "Pear" and verify server receives reply & marks card answered.
    func testAskSingleOptionTap() throws {
        let h = try harness()
        let app = launch(task: "canary-ask-single", pair: h.pair)
        let pear = findButton(app, containing: "Pear")
        XCTAssertTrue(pear.waitForExistence(timeout: 20), "ask-single option Pear visible")
        waitUntilSettled(app)
        attach(app, "scenario-ask-single")
        pear.tap()
        try waitForServerEvent(api: h.api, token: h.token, taskId: "canary-ask-single") { events in
            let answered = events.contains { ($0["id"] as? String) == "cs2" && ($0["answered"] as? Bool) == true }
            let replied = events.contains { ($0["kind"] as? String) == "user" && (($0["text"] as? String) ?? "").contains("Pear") }
            return answered && replied
        }
        app.terminate()
    }

    /// Scenario: ask-multi — tick "Red" and "Blue", tap "Send 2", verify combined reply on server.
    func testAskMultiSelectionAndSend() throws {
        let h = try harness()
        let app = launch(task: "canary-ask-multi", pair: h.pair)
        let red = findButton(app, containing: "Red")
        let blue = findButton(app, containing: "Blue")
        XCTAssertTrue(red.waitForExistence(timeout: 20), "ask-multi Red visible")
        XCTAssertTrue(blue.waitForExistence(timeout: 10), "ask-multi Blue visible")
        waitUntilSettled(app)
        red.tap()
        // The first tick adds the Send row under the options and the chat moves the card up: Blue is tapped only once
        // it stands still, else the tap landed on the new "Send 1" and sent Red alone.
        XCTAssertTrue(findButton(app, containing: "Send 1").waitForExistence(timeout: 10), "ask-multi Send 1 after the first tick")
        waitUntilStill(blue)
        blue.tap()
        let send = findButton(app, containing: "Send 2")
        XCTAssertTrue(send.waitForExistence(timeout: 10), "ask-multi Send 2 button visible")
        attach(app, "scenario-ask-multi")
        send.tap()
        try waitForServerEvent(api: h.api, token: h.token, taskId: "canary-ask-multi") { events in
            let answered = events.contains { ($0["id"] as? String) == "cm2" && ($0["answered"] as? Bool) == true }
            let replied = events.contains { e in
                guard (e["kind"] as? String) == "user", let t = e["text"] as? String else { return false }
                return t.contains("Red") && t.contains("Blue")
            }
            return answered && replied
        }
        app.terminate()
    }

    /// Scenario: ask-input — type a multi-line reply with "TYPED-9931" in reply box, verify the box expands to fit
    /// up to 4 lines (and shrinks back to 1 line after Send), and verify server receives answer.
    func testAskInputTypedAnswer() throws {
        let h = try harness()
        let app = launch(task: "canary-ask-input", pair: h.pair)
        XCTAssertTrue(findText(app, containing: "Canary: type the code").waitForExistence(timeout: 20), "ask-input card visible")
        waitUntilSettled(app)
        attach(app, "scenario-ask-input")
        let box = app.textFields["composer-input"]
        XCTAssertTrue(box.waitForExistence(timeout: 10), "reply box visible")
        XCTAssertEqual(box.placeholderValue, "Code", "ask-input custom placeholder shown")
        let singleHeight = box.frame.height
        let multiline = "TYPED-9931 first line in the reply box\nSecond line in the reply box\nThird line in the reply box\nFourth line in the reply box"
        typeInto(box, in: app, text: multiline)
        Thread.sleep(forTimeInterval: 0.3)
        attach(app, "scenario-composer-multiline")
        XCTAssertGreaterThan(box.frame.height, singleHeight * 2.2, "multi-line reply box expands instead of overflowing its 1-line capsule")
        let send = app.buttons["composer-send"]
        XCTAssertTrue(send.waitForExistence(timeout: 10), "Send button visible")
        XCTAssertLessThanOrEqual(box.frame.maxY, send.frame.maxY + 1, "the typed lines stay inside the reply box's pill")
        send.tap()
        try waitForServerEvent(api: h.api, token: h.token, taskId: "canary-ask-input") { events in
            let answered = events.contains { ($0["id"] as? String) == "ci2" && ($0["answered"] as? Bool) == true }
            let replied = events.contains { ($0["kind"] as? String) == "user" && (($0["text"] as? String) ?? "").contains("TYPED-9931") && (($0["text"] as? String) ?? "").contains("Fourth line") }
            return answered && replied
        }
        Thread.sleep(forTimeInterval: 0.3)
        XCTAssertLessThan(box.frame.height, singleHeight * 1.4, "reply box shrinks back to one line after send")
        app.terminate()
    }

    /// Little room above the keyboard (an iPad in landscape with the keyboard up, large text): four lines typed into the
    /// reply box stay inside its pill. Before, the chat and the bottom bar split the room, the pill shrank to one line
    /// and the four lines ran out of it above (over the model chip) and below (behind the keyboard). The phone app stays
    /// upright, so the largest text size makes the room small here.
    func testComposerMultilineWithLittleRoom() throws {
        let h = try harness()
        let app = launch(task: "canary-ask-input", pair: h.pair,
                         extra: ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"])
        XCTAssertTrue(findText(app, containing: "Canary: type the code").waitForExistence(timeout: 20), "ask-input card visible")
        waitUntilSettled(app)
        let box = app.textFields["composer-input"]
        XCTAssertTrue(box.waitForExistence(timeout: 10), "reply box visible")
        let singleHeight = box.frame.height
        typeInto(box, in: app, text: "One\nTwo\nThree\nFour")
        Thread.sleep(forTimeInterval: 0.5)
        attach(app, "scenario-composer-multiline-large-text")
        let send = app.buttons["composer-send"]
        XCTAssertTrue(send.waitForExistence(timeout: 10), "Send button visible")
        XCTAssertGreaterThan(box.frame.height, singleHeight * 2.2, "the reply box shows several lines")
        // The send button sits at the bottom of the reply row, level with the pill's bottom edge: the text inside the
        // pill ends above it. Text that ran out of a one-line pill ended far below it.
        XCTAssertLessThanOrEqual(box.frame.maxY, send.frame.maxY + 1, "the typed lines stay inside the reply box's pill")
        app.terminate()
    }

    /// Scenario: ask-explain — verify card_answer renders inside open card, tap "?" (the reply box then points at the
    /// option) and send a question from the reply box, confirm card stays open, then pick "Plan A".
    func testAskExplainCardAnswerAndPick() throws {
        let h = try harness()
        let app = launch(task: "canary-ask-explain", pair: h.pair)
        XCTAssertTrue(findText(app, containing: "EXPLAIN-OK-62").waitForExistence(timeout: 20), "card_answer rendered inside open ask card")
        waitUntilSettled(app)
        attach(app, "scenario-ask-explain")

        // Tap "?" on the first option: the reply box asks about it (its chip "Question on option 1 · …"). Send a
        // question from there, verify the card stays open.
        let askBtn = app.buttons["Ask about this option"].firstMatch
        XCTAssertTrue(askBtn.waitForExistence(timeout: 10), "explain ? button visible")
        askBtn.tap()
        XCTAssertTrue(findText(app, containing: "Question on option").waitForExistence(timeout: 10), "reply box points at the option")
        let box = app.textFields["composer-input"]
        XCTAssertTrue(box.waitForExistence(timeout: 10), "reply box visible")
        typeInto(box, in: app, text: "More details?")
        let sendBox = app.buttons["composer-send"]
        XCTAssertTrue(sendBox.waitForExistence(timeout: 10), "reply box Send button visible")
        sendBox.tap()
        try waitForServerEvent(api: h.api, token: h.token, taskId: "canary-ask-explain") { events in
            let hasCardQ = events.contains { ($0["kind"] as? String) == "user" && $0["cardQ"] != nil }
            let stillOpen = events.contains { ($0["id"] as? String) == "ce2" && ($0["answered"] as? Bool) != true }
            return hasCardQ && stillOpen
        }

        // Card is still open: pick Plan A
        Thread.sleep(forTimeInterval: 0.5)
        let planA = findButton(app, containing: "Plan A")
        XCTAssertTrue(planA.waitForExistence(timeout: 10), "Plan A still hittable after explain")
        planA.tap()
        try waitForServerEvent(api: h.api, token: h.token, taskId: "canary-ask-explain") { events in
            let answered = events.contains { ($0["id"] as? String) == "ce2" && ($0["answered"] as? Bool) == true }
            let replied = events.contains { ($0["kind"] as? String) == "user" && $0["cardQ"] == nil && (($0["text"] as? String) ?? "").contains("Plan A") }
            return answered && replied
        }
        app.terminate()
    }

    /// Scenario: ask-fields — each row of the form holds its own text field (with a mic on its right) and the reply box
    /// below writes to the same value ("Field 2 of 2 · Code"), as in the web chat e2e (`uiFillFields`): type "ACME-71"
    /// into the first field itself and press return (it moves on to the second field and points the reply box there),
    /// send "PIN-4092" from the reply box (the last field of a card without options sends the form), verify the server
    /// receives the formatted reply. Since #5713 the rows are no longer buttons that only point the reply box at a field.
    /// The row's `card-field-<i>` identifier sits on a stack, so SwiftUI hands it to the row's children: the text field is
    /// found as `textFields["card-field-<i>"]` (its own `card-field-input-<i>` does not reach the accessibility tree).
    func testAskFieldsFillAndSend() throws {
        let h = try harness()
        let app = launch(task: "canary-ask-fields", pair: h.pair)
        XCTAssertTrue(findText(app, containing: "Canary: fill the form").waitForExistence(timeout: 20), "ask-fields card visible")
        waitUntilSettled(app)
        let field0 = app.textFields["card-field-0"]
        XCTAssertTrue(field0.waitForExistence(timeout: 10), "Workspace field visible")
        XCTAssertTrue(app.textFields["card-field-1"].waitForExistence(timeout: 10), "Code field visible")
        XCTAssertTrue(app.buttons["card-fields-send"].waitForExistence(timeout: 10), "the form's Send row visible")
        XCTAssertTrue(findText(app, containing: "Field 1 of 2").waitForExistence(timeout: 10), "reply box points at the first field")
        typeInto(field0, in: app, text: "ACME-71\n")
        XCTAssertEqual(field0.value as? String, "ACME-71", "the first field keeps what was typed into it")
        XCTAssertTrue(findText(app, containing: "Field 2 of 2").waitForExistence(timeout: 10), "return moved on to the second field")
        let box = app.textFields["composer-input"]
        XCTAssertTrue(box.waitForExistence(timeout: 10), "reply box visible")
        typeInto(box, in: app, text: "PIN-4092")
        attach(app, "scenario-ask-fields")
        app.buttons["composer-send"].tap()
        try waitForServerEvent(api: h.api, token: h.token, taskId: "canary-ask-fields") { events in
            let answered = events.contains { ($0["id"] as? String) == "cf2" && ($0["answered"] as? Bool) == true }
            let replied = events.contains { e in
                guard (e["kind"] as? String) == "user", let t = e["text"] as? String else { return false }
                return t.contains("ACME-71") && t.contains("PIN-4092")
            }
            return answered && replied
        }
        app.terminate()
    }

    /// Scenario: ask-commands — tap Run on card command, verify server executes it (exit 0, output CMD-OK-8412) and answers card.
    func testAskCommandRun() throws {
        let h = try harness()
        let app = launch(task: "canary-ask-commands", pair: h.pair)
        XCTAssertTrue(findText(app, containing: "Echo canary").waitForExistence(timeout: 20), "ask-commands card visible")
        waitUntilSettled(app)
        attach(app, "scenario-ask-commands")
        let runBtn = app.buttons["card-cmd-run-0"]
        XCTAssertTrue(runBtn.waitForExistence(timeout: 10), "card command Run button visible")
        runBtn.tap()
        try waitForServerEvent(api: h.api, token: h.token, taskId: "canary-ask-commands", timeout: 25) { events in
            let ran = events.contains { e in
                guard (e["kind"] as? String) == "command",
                      (e["askId"] as? String) == "cc2",
                      (e["exitCode"] as? Int) == 0,
                      let out = e["output"] as? String else { return false }
                return out.contains("CMD-OK-8412")
            }
            let answered = events.contains { ($0["id"] as? String) == "cc2" && ($0["answered"] as? Bool) == true }
            return ran && answered
        }
        app.terminate()
    }

    /// Scenario: decisions-stack — plain words in the card's text, decide both cards ("Merge" then "Hold"), flush with "Send now",
    /// and verify both decisions are recorded and sent on the server.
    func testDecisionStackPickAndFlush() throws {
        let h = try harness()
        let app = launch(task: "canary-decisions-stack", pair: h.pair)
        XCTAssertTrue(findText(app, containing: "Merge PR #1?").waitForExistence(timeout: 20), "decision stack card 1 visible")
        waitUntilSettled(app)
        attach(app, "scenario-decisions-stack")

        // The card's plain words show inside its text (Stacks.cardText), no button to open them.
        XCTAssertTrue(findText(app, containing: "Small docs fix.").waitForExistence(timeout: 10), "plain words in the card's text")

        let merge1 = findButton(app, containing: "Merge")
        XCTAssertTrue(merge1.waitForExistence(timeout: 10), "pr-1 Merge button visible")
        merge1.tap()

        XCTAssertTrue(findText(app, containing: "Merge PR #2?").waitForExistence(timeout: 15), "decision stack advanced to card 2")
        Thread.sleep(forTimeInterval: 0.3)
        let hold2 = findButton(app, containing: "Hold")
        XCTAssertTrue(hold2.waitForExistence(timeout: 10), "pr-2 Hold button visible")
        hold2.tap()

        Thread.sleep(forTimeInterval: 0.6)
        let sendNow = findButton(app, containing: "Send now")
        if sendNow.waitForExistence(timeout: 4), sendNow.isEnabled {
            sendNow.tap()
        }

        try waitForServerEvent(api: h.api, token: h.token, taskId: "canary-decisions-stack", timeout: 20) { events in
            guard let stack = events.first(where: { ($0["id"] as? String) == "cst2" }),
                  let cards = stack["cards"] as? [[String: Any]],
                  let c1 = cards.first(where: { ($0["id"] as? String) == "pr-1" }),
                  let c2 = cards.first(where: { ($0["id"] as? String) == "pr-2" }),
                  let d1 = c1["decision"] as? [String: Any],
                  let d2 = c2["decision"] as? [String: Any] else { return false }
            return (d1["option"] as? Int) == 0 && (d1["sent"] as? Bool) == true
                && (d2["option"] as? Int) == 1 && (d2["sent"] as? Bool) == true
        }
        app.terminate()
    }

    /// Scenario: done-next — the done card in the decision look (the "Done" tag, the step as a row with its tick box,
    /// the foot's "Start: Send the code", Archive and "Question or instructions"); a tap on the row "Send the code" starts it at
    /// once. Verify the server records the chosen step and its reply.
    func testDoneNextStepTap() throws {
        let h = try harness()
        let app = launch(task: "canary-done-next", pair: h.pair)
        let step = findButton(app, containing: "Send the code")
        XCTAssertTrue(step.waitForExistence(timeout: 20), "done-next step row visible")
        waitUntilSettled(app)
        XCTAssertTrue(app.buttons["done-pick-0"].exists, "the step's tick box")
        XCTAssertTrue(app.buttons["done-start"].label.contains("Start: Send the code"), "the foot's Start names the step")
        XCTAssertTrue(app.buttons["done-instructions"].exists, "the foot's Question or instructions")
        attach(app, "scenario-done-next")
        step.tap()
        try waitForServerEvent(api: h.api, token: h.token, taskId: "canary-done-next") { events in
            let picked = events.contains { ($0["id"] as? String) == "cn2" && ($0["chosen"] as? Int) == 0 }
            let replied = events.contains { ($0["kind"] as? String) == "user" && (($0["text"] as? String) ?? "").contains("NEXT-STEP-5521") }
            return picked && replied
        }
        app.terminate()
    }

    /// Done card: tick both steps, the foot reads "Start 2 steps" and starts both together (one message with both
    /// replies, the card's chosenMany).
    func testDoneStartTickedSteps() throws {
        let h = try harness()
        let app = launch(task: "canary-done-many", pair: h.pair)
        XCTAssertTrue(findButton(app, containing: "Write the notes").waitForExistence(timeout: 20), "done card with two steps visible")
        waitUntilSettled(app)
        app.buttons["done-pick-0"].tap()
        app.buttons["done-pick-1"].tap()
        let start = findButton(app, containing: "Start 2 steps")
        XCTAssertTrue(start.waitForExistence(timeout: 5), "the foot reads Start 2 steps")
        attach(app, "scenario-done-many")
        start.tap()
        try waitForServerEvent(api: h.api, token: h.token, taskId: "canary-done-many") { events in
            let picked = events.contains { ($0["id"] as? String) == "cdm2" && (($0["chosenMany"] as? [Int]) ?? []) == [0, 1] }
            let replied = events.contains { e in
                guard (e["kind"] as? String) == "user", let t = e["text"] as? String else { return false }
                return t.contains("STEP-A-7310") && t.contains("STEP-B-7311")
            }
            return picked && replied
        }
        app.terminate()
    }

    /// Done card: "Question or instructions" with nothing ticked points the reply box at the card ("Question or
    /// instructions · Done"); the text goes out as a plain message and starts no step.
    func testDoneInstructionsPlainMessage() throws {
        let h = try harness()
        let app = launch(task: "canary-done-plain", pair: h.pair)
        XCTAssertTrue(findButton(app, containing: "Ship it").waitForExistence(timeout: 20), "done card visible")
        waitUntilSettled(app)
        app.buttons["done-instructions"].tap()
        XCTAssertTrue(findText(app, containing: "Question or instructions · Done").waitForExistence(timeout: 10), "reply box points at the done card")
        let box = app.textFields["composer-input"]
        XCTAssertTrue(box.waitForExistence(timeout: 10), "reply box visible")
        typeInto(box, in: app, text: "PLAIN-MSG-4471 how is it going?")
        attach(app, "scenario-done-instructions")
        app.buttons["composer-send"].tap()
        // What the phone shows right after Send: whether the text left the box, its bubble is in the chat, the chip
        // is gone and an error shows (in the log when the server never gets it).
        Thread.sleep(forTimeInterval: 1.5)
        let after = "trace=\((app.buttons["composer-send"].value as? String) ?? "-") box=\((box.value as? String) ?? "-") bubble=\(findText(app, containing: "PLAIN-MSG-4471").exists) chip=\(findText(app, containing: "Question or instructions · Done").exists) notSent=\(findText(app, containing: "Not sent").exists)"
        attach(app, "scenario-done-instructions-sent")
        try waitForServerEvent(api: h.api, token: h.token, taskId: "canary-done-plain", note: {
            let texts = app.staticTexts.allElementsBoundByIndex.prefix(80).map(\.label).filter { !$0.isEmpty }.joined(separator: " | ")
            return "after send: \(after); later: box=\((box.value as? String) ?? "-") texts: \(texts)"
        }) { events in
            let sent = events.contains { e in
                (e["kind"] as? String) == "user" && e["cardQ"] == nil && ((e["text"] as? String) ?? "").contains("PLAIN-MSG-4471")
            }
            let noStep = events.contains { ($0["id"] as? String) == "cdp2" && $0["chosen"] == nil }
            return sent && noStep
        }
        app.terminate()
    }

    /// Scenario: media-out — verify image loads from /media, tap to open full-screen MediaViewer, then close.
    func testMediaOutPreviewAndViewer() throws {
        let h = try harness()
        let app = launch(task: "canary-media-out", pair: h.pair)
        XCTAssertTrue(findText(app, containing: "media ok").waitForExistence(timeout: 20), "media-out done card visible")
        let img = app.descendants(matching: .any)["media-image"].firstMatch
        XCTAssertTrue(img.waitForExistence(timeout: 20), "card image loaded from /media")
        waitUntilSettled(app)
        XCTAssertGreaterThan(img.frame.width, 20)
        XCTAssertGreaterThan(img.frame.height, 20)
        attach(app, "scenario-media-out")
        img.tap()
        let close = app.buttons["Close"]
        XCTAssertTrue(close.waitForExistence(timeout: 10), "full-screen MediaViewer opened")
        attach(app, "scenario-media-viewer")
        close.tap()
        app.terminate()
    }
}
