import XCTest
@testable import Dreamshift

/// The demo (Demo.swift): every answer decodes as the app's models, and a reply comes back as a done card.
final class DemoTests: XCTestCase {
    override func setUp() { Demo.reset() }

    private func get(_ path: String) throws -> Data { try Demo.handle(path: path, method: "GET", body: nil) }
    private func post(_ path: String, _ body: [String: Any]) throws {
        _ = try Demo.handle(path: path, method: "POST", body: try JSONSerialization.data(withJSONObject: body))
    }

    func testAnswersDecode() throws {
        let tasks = try JSONDecoder().decode([TaskItem].self, from: get("/api/tasks"))
        XCTAssertGreaterThanOrEqual(tasks.count, 8)
        for t in tasks { _ = try JSONDecoder().decode([ChatEvent].self, from: get("/api/tasks/\(t.id)/events")) }
        let me = try JSONDecoder().decode(Me.self, from: get("/api/me"))
        XCTAssertEqual(me.caps?.vault, true)
        _ = try JSONDecoder().decode(TodosPage.self, from: get("/api/todos"))
        _ = try JSONDecoder().decode(IssueList.self, from: get("/api/issues"))
        _ = try JSONDecoder().decode([Folder].self, from: get("/api/folders"))
        _ = try JSONDecoder().decode([PlaceItem].self, from: get("/api/places"))
        _ = try JSONDecoder().decode(UsageSummary.self, from: get("/api/usage?days=7"))
        _ = try JSONDecoder().decode([AccountUsage].self, from: get("/api/accounts"))
        XCTAssertThrowsError(try get("/api/vault/requests"))
    }

    /// The demo shows exactly the sample tasks, to-dos and issues of web/demo.json (the file every app shares), and every
    /// relative time of it (`ago`, `remindInDays`, `dueInDays`, …) is resolved: none of its keys reach an answer.
    func testSameAsSharedFile() throws {
        let url = try XCTUnwrap(Bundle(for: DemoTests.self).url(forResource: "demo", withExtension: "json"))
        let shared = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
        func pairs(_ list: Any?, _ title: String) -> [String] {
            ((list as? [[String: Any]]) ?? []).map { "\($0["id"] as? String ?? "")|\($0[title] as? String ?? "")" }
        }
        let tasks = try JSONSerialization.jsonObject(with: get("/api/tasks")) as? [[String: Any]] ?? []
        let todos = try JSONSerialization.jsonObject(with: get("/api/todos")) as? [String: Any] ?? [:]
        let issues = try JSONSerialization.jsonObject(with: get("/api/issues")) as? [String: Any] ?? [:]
        XCTAssertFalse(tasks.isEmpty)
        XCTAssertEqual(pairs(tasks, "title"), pairs(shared["tasks"], "title"))
        XCTAssertEqual(pairs(todos["todos"], "text"), pairs(shared["todos"], "text"))
        XCTAssertEqual(pairs(todos["groups"], "name"), pairs(shared["todoGroups"], "name"))
        XCTAssertEqual(pairs(issues["issues"], "text"), pairs(shared["issues"], "text"))
        XCTAssertEqual(pairs(issues["groups"], "name"), pairs(shared["issueGroups"], "name"))

        let relative: Set<String> = ["ago", "remindInDays", "pinnedAgo", "dueInDays", "dueTime", "doneAgo", "folder"]
        for row in tasks + (todos["todos"] as? [[String: Any]] ?? []) + (issues["issues"] as? [[String: Any]] ?? []) {
            XCTAssertTrue(relative.isDisjoint(with: row.keys), "\(row["id"] ?? "") still has \(relative.intersection(row.keys))")
        }
        // Each relative time became a real one: tasks have their folder and time, Later and pins are set.
        let now = Date().timeIntervalSince1970 * 1000
        for t in try JSONDecoder().decode([TaskItem].self, from: get("/api/tasks")) {
            XCTAssertTrue(t.cwd.hasPrefix(shared["dir"] as? String ?? "-"), t.id)
            XCTAssertLessThanOrEqual(t.updatedAt, now)
        }
        let t7 = tasks.first { $0["id"] as? String == "t7" }
        XCTAssertGreaterThan(t7?["remindAt"] as? Double ?? 0, now, "remindInDays puts it in Later")
        XCTAssertNotNil((tasks.first { $0["id"] as? String == "t6" })?["pins"] as? [String: Double])
        let page = try JSONDecoder().decode(TodosPage.self, from: get("/api/todos"))
        XCTAssertEqual(page.todos.first { $0.id == "o1" }?.due, TodoRules.dayString(Date()) + "T17:00")
        XCTAssertEqual(page.todos.first { $0.id == "o3" }?.due?.count, 10, "a day without a time")
        XCTAssertNotNil(page.todos.first { $0.id == "o4" }?.doneAt)
        let list = try JSONDecoder().decode(IssueList.self, from: get("/api/issues"))
        XCTAssertEqual(list.issues.first { $0.key == "CO-9" }?.due, TodoRules.dayString(Date()))
        XCTAssertNotNil(list.issues.first { $0.key == "CO-8" }?.doneAt)
        // The tasks that work at the start come back with the shared done card.
        XCTAssertEqual(Set(((shared["working"] as? [String: Any]) ?? [:]).keys), Set(tasks.filter { $0["busy"] as? Bool == true }.compactMap { $0["id"] as? String }))
    }

    func testReplyWorksThenNewTask() throws {
        try post("/api/tasks/t1/reply", ["text": "EU", "askId": "a3", "mode": "continue"])
        let t = try JSONDecoder().decode([TaskItem].self, from: get("/api/tasks")).first { $0.id == "t1" }
        XCTAssertEqual(t?.busy, true)
        let events = try JSONDecoder().decode([ChatEvent].self, from: get("/api/tasks/t1/events"))
        XCTAssertEqual(events.first { $0.id == "a3" }?.answered, true)
        XCTAssertEqual(events.last?.text, "EU")

        let made = try JSONDecoder().decode(TaskItem.self, from: Demo.handle(path: "/api/tasks", method: "POST",
            body: JSONSerialization.data(withJSONObject: ["prompt": "Write the changelog", "cwd": "/home/alice/Source/docs"])))
        XCTAssertEqual(made.title, "Write the changelog")
        try post("/api/tasks/\(made.id)/archive", [:])
        let all = try JSONDecoder().decode([TaskItem].self, from: get("/api/tasks"))
        XCTAssertEqual(all.first { $0.id == made.id }?.status, "archived")
    }

    /// `-demoTeam 1` (the shots of Bot settings and the takeover card): a shared server whose Bots decode, a takeover
    /// card shown only to Alice, and Take it over makes the Bot hers.
    func testTeamFlavour() throws {
        UserDefaults.standard.set(true, forKey: "demoTeam")
        defer { UserDefaults.standard.removeObject(forKey: "demoTeam"); Demo.reset() }
        Demo.reset()
        let me = try JSONDecoder().decode(Me.self, from: get("/api/me"))
        XCTAssertTrue(me.multiplayer)
        XCTAssertEqual(try JSONDecoder().decode([PersonItem].self, from: get("/api/people")).count, 3)
        let bots = try JSONDecoder().decode([BotStats].self, from: get("/api/bots"))
        XCTAssertEqual(bots.first { $0.id == "b1" }?.bot.unit, "Engineering / Platform")
        XCTAssertEqual(bots.first { $0.id == "b1" }?.bot.team, ["bob"])
        let b2 = try JSONDecoder().decode([TaskItem].self, from: get("/api/tasks")).first { $0.id == "b2" }
        XCTAssertEqual(b2?.ownerOffer?.to, "demo")
        let card = try JSONDecoder().decode([ChatEvent].self, from: get("/api/tasks/b2/events")).first { $0.proposal?.kind == "takeover" }
        XCTAssertTrue(Takeover.shown(card?.proposal, me: "demo"))
        XCTAssertFalse(Takeover.shown(card?.proposal, me: "bob"))
        try post("/api/tasks/b2/reply", ["text": Takeover.yes, "askId": card?.id ?? "", "mode": "continue"])
        let after = try JSONDecoder().decode([TaskItem].self, from: get("/api/tasks")).first { $0.id == "b2" }
        XCTAssertEqual(after?.owner, "demo")
        XCTAssertNil(after?.ownerOffer)
        XCTAssertEqual(try JSONDecoder().decode([ChatEvent].self, from: get("/api/tasks/b2/events")).first { $0.id == card?.id }?.answered, true)
    }

    /// #1813: the card payment of "Renew the domain" (t12) shows through /api/vault, like Android's demo, and
    /// approving or denying it answers the task like a real card_fill would.
    func testCardPaymentApproval() throws {
        // Reading the chat (ChatCache.prefetch does that for the newest chats at launch) asks nothing yet.
        _ = try get("/api/tasks/t12/events")
        XCTAssertEqual(try JSONDecoder().decode(LoginsEnvelope.self, from: get("/api/vault")).logins?.grants.isEmpty, true)
        try post("/api/tasks/t12/seen", ["unread": false]) // opening the chat asks, as login_fill/card_fill would
        let logins = try JSONDecoder().decode(LoginsEnvelope.self, from: get("/api/vault")).logins
        let grant = logins?.grants.first { $0.id == "demo-pay" }
        XCTAssertEqual(grant?.taskId, "t12")
        XCTAssertEqual(grant?.state, "pending")
        XCTAssertEqual(grant?.kind, "card")
        XCTAssertEqual(grant?.amount, "$12.00")
        XCTAssertNotNil(grant?.shown, "the signed text decodes (v2, same id and rev)")

        try post("/api/vault/logins/demo-pay/approve", [:])
        let after = try JSONDecoder().decode(LoginsEnvelope.self, from: get("/api/vault")).logins
        XCTAssertEqual(after?.grants.first { $0.id == "demo-pay" }?.state, "active")
        let t = try JSONDecoder().decode([TaskItem].self, from: get("/api/tasks")).first { $0.id == "t12" }
        XCTAssertEqual(t?.pending, "done")
        let events = try JSONDecoder().decode([ChatEvent].self, from: get("/api/tasks/t12/events"))
        XCTAssertTrue(events.contains { $0.text?.contains("Paid $12.00") == true })
    }

    /// `-demoPage` (the shots of the settings lists): every list endpoint decodes cleanly.
    func testListsFlavour() throws {
        UserDefaults.standard.set("logins", forKey: "demoPage")
        defer { UserDefaults.standard.removeObject(forKey: "demoPage"); Demo.reset() }
        Demo.reset()
        XCTAssertFalse(try JSONDecoder().decode(LoginsPage.self, from: get("/api/logins")).connectors.isEmpty)
        XCTAssertEqual(try JSONDecoder().decode(SecretsPage.self, from: get("/api/secrets")).secrets.count, 4)
        XCTAssertEqual(try JSONDecoder().decode(MacPage.self, from: get("/api/mac")).macs?.count, 3)
        XCTAssertEqual(try JSONDecoder().decode(PwOverview.self, from: get("/api/passwords")).computers?.count, 3)
        XCTAssertEqual(try JSONDecoder().decode(PwPage.self, from: get("/api/vault/passwords")).vaults.count, 3)
        _ = try JSONDecoder().decode(VaultPage.self, from: get("/api/vault"))
        XCTAssertEqual(try JSONDecoder().decode(LoginsEnvelope.self, from: get("/api/vault")).logins?.vaults.count, 1)
    }

    func testRequestsToTheDemoHostStayInTheApp() async throws {
        let c = URLSessionConfiguration.ephemeral
        c.protocolClasses = [DemoURLProtocol.self]
        let (data, resp) = try await URLSession(configuration: c).data(for: API(pairing: Demo.pairing).request("/api/tasks")!)
        XCTAssertEqual((resp as? HTTPURLResponse)?.statusCode, 200)
        XCTAssertFalse(try JSONDecoder().decode([TaskItem].self, from: data).isEmpty)
        XCTAssertTrue(Demo.pairing.isDemo)
    }

    func testTodoTagsGroupsAndDeleteWorkLikeTheServer() throws {
        func issues() throws -> IssueList { try JSONDecoder().decode(IssueList.self, from: get("/api/issues")) }
        func postData(_ path: String, _ body: [String: Any]) throws -> Data {
            try Demo.handle(path: path, method: "POST", body: try JSONSerialization.data(withJSONObject: body))
        }
        let tag = try JSONDecoder().decode(IssueLabel.self, from: postData("/api/issues/labels", ["name": "Release  notes "]))
        XCTAssertEqual(tag.name, "Release notes")
        XCTAssertEqual(try JSONDecoder().decode(IssueLabel.self, from: postData("/api/issues/labels", ["name": "release notes"])), tag)
        try post("/api/issues/labels", ["name": "Letters"])
        try post("/api/issues/labels", ["name": "letters", "was": "post"])
        // Onto a tag there already: its own spelling, once.
        XCTAssertEqual(try issues().issues.first { $0.id == "i-CO-9" }?.labels.filter { $0.lowercased() == "letters" }, ["Letters"])
        _ = try Demo.handle(path: "/api/issues/labels/in%20person", method: "DELETE", body: nil)
        XCTAssertTrue(try issues().issues.allSatisfy { !$0.labels.contains("in person") })

        let g = try JSONDecoder().decode(IssueGroup.self, from: postData("/api/issues/groups", ["name": "Side  project"]))
        XCTAssertEqual(g.key, "SP")
        XCTAssertEqual(try JSONDecoder().decode(IssueGroup.self, from: postData("/api/issues/groups", ["name": "side project"])).id, g.id)
        let renamed = try JSONDecoder().decode(IssueGroup.self, from: postData("/api/issues/groups/\(g.id)", ["name": "Side  quests", "color": "#123456"]))
        XCTAssertEqual(renamed.name, "Side quests")
        XCTAssertEqual(renamed.color, "#123456")
        XCTAssertEqual(try JSONDecoder().decode(IssueGroup.self, from: postData("/api/issues/groups", ["name": "Apis"])).key, "API2")
        _ = try Demo.handle(path: "/api/issues/groups/ig2", method: "DELETE", body: nil)
        XCTAssertTrue(try issues().issues.allSatisfy { $0.group != "ig2" })

        _ = try Demo.handle(path: "/api/issues/i-CO-12", method: "DELETE", body: nil)
        XCTAssertTrue(try issues().issues.allSatisfy { $0.id != "i-CO-12" })
        try post("/api/issues/restore", ["issue": ["id": "i-CO-12"]])
        XCTAssertTrue(try issues().issues.contains { $0.id == "i-CO-12" })
    }
}
