import XCTest
@testable import Dreamshift

final class ChatHistoryTests: XCTestCase {
    private func task(_ id: String, status: String = "working", busy: Bool = false, asking: Bool? = nil,
                      pending: String? = nil, sideOf: String? = nil, createdAt: Double? = nil,
                      provider: String? = nil) throws -> TaskItem {
        var o: [String: Any] = ["id": id, "title": id, "cwd": "/", "status": status, "busy": busy, "updatedAt": 0]
        if let asking { o["asking"] = asking }
        if let pending { o["pending"] = pending }
        if let sideOf { o["sideOf"] = sideOf }
        if let createdAt { o["createdAt"] = createdAt }
        if let provider { o["provider"] = provider }
        return try JSONDecoder().decode(TaskItem.self, from: JSONSerialization.data(withJSONObject: o))
    }

    private func event(_ id: String, kind: String = "user", by: String? = "person",
                       queued: Bool? = nil, uuid: String? = nil) throws -> ChatEvent {
        var o: [String: Any] = ["id": id, "at": 1, "kind": kind]
        if let by { o["by"] = by }
        if let queued { o["queued"] = queued }
        if let uuid { o["uuid"] = uuid }
        return try JSONDecoder().decode(ChatEvent.self, from: JSONSerialization.data(withJSONObject: o))
    }

    func testTabsAndRollUp() throws {
        let main = try task("main", status: "working", busy: true)
        let early = try task("first", status: "input", pending: "done", sideOf: "main", createdAt: 1)
        let latest = try task("later", status: "input", asking: true, sideOf: "main", createdAt: 2)
        let tasks = [latest, main, early]

        XCTAssertEqual(ChatHistory.tabs(latest, tasks).map(\.id), ["main", "first", "later"])

        let rolled = ChatHistory.rollUp(tasks)
        XCTAssertEqual(rolled.map(\.id), ["main"])
        XCTAssertEqual(rolled.first?.asking, true)

        let workingMainWithDoneSide = ChatHistory.rollUp([main, early])
        XCTAssertEqual(workingMainWithDoneSide.map(\.id), ["main"])
        XCTAssertNil(workingMainWithDoneSide.first?.asking)

        let orphan = ChatHistory.rollUp([early])
        XCTAssertEqual(orphan.map(\.id), ["first"])

        let archivedSide = try task("later", status: "archived", sideOf: "main", createdAt: 2)
        XCTAssertEqual(ChatHistory.tabs(main, [main, archivedSide]).map(\.id), ["main"])

        let archivedMain = try task("main", status: "archived")
        XCTAssertEqual(ChatHistory.tabs(archivedMain, [archivedMain, archivedSide]).map(\.id), ["main", "later"])
    }

    func testCommandsMatchAndLocal() {
        let compact = ChatHistory.Command(name: "compact", description: "compact the chat", aliases: ["small"],
                                          argumentHint: nil, run: .init(kind: "command", id: "compact"))
        let review = ChatHistory.Command(name: "review", description: "review a pull request", aliases: nil,
                                         argumentHint: "[PR]", run: .init(kind: "agent", id: nil))
        let all = [compact, review]

        XCTAssertEqual(ChatHistory.matches("/sm", all), [compact])
        XCTAssertEqual(ChatHistory.matches("/request", all), [review])
        XCTAssertEqual(ChatHistory.matches("/", all), all)
        XCTAssertEqual(ChatHistory.matches("／ｓｍ", all), [compact])
        XCTAssertEqual(ChatHistory.matches("・sm", all), [compact])
        XCTAssertEqual(ChatHistory.matches("hello", all), [])
        XCTAssertEqual(ChatHistory.local("/compact", all), compact)
        XCTAssertNil(ChatHistory.local("/compact keep this", all))
        XCTAssertNil(ChatHistory.local("/review", all))
    }

    func testCheckpoints() throws {
        let claude = try task("main")
        let codex = try task("main", provider: "codex")
        let msg = try event("e1", uuid: "u1")
        let queued = try event("e2", queued: true, uuid: "u2")
        let noUuid = try event("e3", uuid: nil)
        let local = try event("local-1", uuid: "u3")

        XCTAssertTrue(ChatHistory.checkpoint(claude, msg))
        XCTAssertFalse(ChatHistory.checkpoint(claude, queued))
        XCTAssertFalse(ChatHistory.checkpoint(claude, noUuid))
        XCTAssertFalse(ChatHistory.checkpoint(claude, local))
        XCTAssertTrue(ChatHistory.checkpoint(codex, noUuid))
    }
}
