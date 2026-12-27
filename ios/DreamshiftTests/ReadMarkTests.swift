import XCTest
@testable import Dreamshift

/// The read mark (TaskPatch.seen): every case of web/readmark.cases.json, the same cases Android's ReadMarkTest runs.
final class ReadMarkTests: XCTestCase {
    struct File: Decodable { var keepMs: Double; var cases: [Case] }
    struct T: Decodable { var status: String?; var updatedAt: Double?; var viewAt: Double?; var seen: [String: Double]? }
    struct Case: Decodable { var name: String; var who: String; var mark: String; var marked: T; var server: T?; var ageMs: Double; var kept: Bool; var rowUnread: Bool? }

    private func task(_ t: T) throws -> TaskItem {
        var o: [String: Any] = ["id": "a", "title": "a", "cwd": "/", "status": t.status ?? "input", "busy": false, "updatedAt": t.updatedAt ?? 0]
        if let v = t.viewAt { o["viewAt"] = v }
        if let s = t.seen { o["seen"] = s }
        return try JSONDecoder().decode(TaskItem.self, from: JSONSerialization.data(withJSONObject: o))
    }

    func testCases() throws {
        let url = try XCTUnwrap(Bundle(for: ReadMarkTests.self).url(forResource: "readmark.cases", withExtension: "json"))
        let file = try JSONDecoder().decode(File.self, from: Data(contentsOf: url))
        XCTAssertEqual(Store.keep * 1000, file.keepMs, "the Store holds a local change as long as the cases say")
        XCTAssertGreaterThan(file.cases.count, 5)
        for c in file.cases {
            let patch = TaskPatch.seen(for: try task(c.marked), who: c.who, unread: c.mark == "unread")
            let server = try c.server.map(task)
            // Store.publish: the change stays while it is younger than `keep` and the server does not show it.
            let kept = c.ageMs < file.keepMs && !patch.shown(in: server)
            XCTAssertEqual(kept, c.kept, "\(c.name): kept")
            var row = server
            if kept, row != nil { patch.apply(&row!) }
            XCTAssertEqual(row.map { Unread.isUnread($0, c.who) }, c.rowUnread, "\(c.name): row")
        }
    }

    func testOtherPeoplesMarksStayAndPatchesCompose() throws {
        let news = Unread.from + 5000
        let read = TaskPatch.seen(for: try task(T(viewAt: news)), who: "alice", unread: false)
        var t = try task(T(viewAt: news, seen: ["bob": -1]))
        read.apply(&t)
        XCTAssertEqual(t.seen?["bob"], -1)
        XCTAssertFalse(Unread.isUnread(t, "alice"))

        // A pin on top of a read mark (or under it) keeps both.
        let pin = TaskPatch(setPins: true, pins: ["alice": news + 1500], pinWho: "alice")
        for both in [read.then(pin), pin.then(read)] {
            XCTAssertEqual(both.seen, news)
            XCTAssertEqual(both.seenWho, "alice")
            XCTAssertTrue(both.setPins)
        }
    }
}
