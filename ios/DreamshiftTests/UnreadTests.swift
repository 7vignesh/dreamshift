import XCTest
@testable import Dreamshift

/// Unread rules: every case of web/unread.cases.json, the same cases web/unread.test.ts and Android's UnreadTest run.
final class UnreadTests: XCTestCase {
    struct File: Decodable { var from: Double; var cases: [Case] }
    struct T: Decodable { var viewAt: Double?; var updatedAt: Double?; var seen: [String: Double]?; var status: String?; var busy: Bool?; var channel: String? }
    struct Case: Decodable { var name: String; var who: String; var task: T; var unread: Bool }

    private func task(_ t: T) throws -> TaskItem {
        var o: [String: Any] = ["id": "a", "title": "a", "cwd": "/", "status": t.status ?? "input", "busy": t.busy ?? false, "updatedAt": t.updatedAt ?? 0]
        if let v = t.viewAt { o["viewAt"] = v }
        if let s = t.seen { o["seen"] = s }
        if let c = t.channel { o["channel"] = c }
        return try JSONDecoder().decode(TaskItem.self, from: JSONSerialization.data(withJSONObject: o))
    }

    func testCases() throws {
        let url = try XCTUnwrap(Bundle(for: UnreadTests.self).url(forResource: "unread.cases", withExtension: "json"))
        let file = try JSONDecoder().decode(File.self, from: Data(contentsOf: url))
        XCTAssertEqual(Unread.from, file.from)
        XCTAssertGreaterThanOrEqual(file.cases.count, 10)
        for c in file.cases {
            XCTAssertEqual(Unread.isUnread(try task(c.task), c.who), c.unread, c.name)
        }
    }
}
