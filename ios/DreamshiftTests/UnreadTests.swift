import XCTest
@testable import Dreamshift

/// Unread rules, as web/unread.test.ts.
final class UnreadTests: XCTestCase {
    private func task(seen: [String: Double]? = nil, viewAt: Double? = Unread.from + 1000, updatedAt: Double = 0, status: String = "input") throws -> TaskItem {
        var o: [String: Any] = ["id": "a", "title": "a", "cwd": "/", "status": status, "busy": false, "updatedAt": updatedAt]
        if let viewAt { o["viewAt"] = viewAt }
        if let seen { o["seen"] = seen }
        return try JSONDecoder().decode(TaskItem.self, from: JSONSerialization.data(withJSONObject: o))
    }

    func testRules() throws {
        XCTAssertTrue(Unread.isUnread(try task(), ""))
        XCTAssertFalse(Unread.isUnread(try task(viewAt: Unread.from - 1), ""))
        XCTAssertFalse(Unread.isUnread(try task(seen: ["": Unread.from + 2000]), ""))
        XCTAssertTrue(Unread.isUnread(try task(seen: ["": -1], viewAt: 0), ""))
        XCTAssertFalse(Unread.isUnread(try task(status: "archived"), ""))
    }
}
