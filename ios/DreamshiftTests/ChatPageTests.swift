import XCTest
@testable import Dreamshift

/// The open chat loads its end only (`ChatModel.page`); a Bot's whole chat was 20 MB at every change (server eventsPage).
final class ChatPageTests: XCTestCase {
    func testPathAsksForAPageOfTheFoldedChat() {
        // `item=1`: the server sends each field once, as the item (ItemFields.swift, server/phoneitems.ts).
        XCTAssertEqual(API.eventsPath("t1", folded: true, limit: 300), "/api/tasks/t1/events?folded=1&limit=300&item=1")
        XCTAssertEqual(API.eventsPath("t1", folded: false, limit: 60), "/api/tasks/t1/events?limit=60&item=1")
        XCTAssertEqual(API.eventsPath("t1", folded: true, limit: nil), "/api/tasks/t1/events?folded=1&item=1")
        XCTAssertEqual(API.eventsPath("t1", folded: false, limit: nil), "/api/tasks/t1/events?item=1")
        // The page before an event (ChatModel.loadEarlier); without a limit there is no page to ask before.
        XCTAssertEqual(API.eventsPath("t1", folded: true, limit: 300, before: "a&b"), "/api/tasks/t1/events?folded=1&limit=300&before=a%26b&item=1")
        XCTAssertEqual(API.eventsPath("t1", folded: true, limit: nil, before: "a"), "/api/tasks/t1/events?folded=1&item=1")
    }

    func testDecodesAPageAndAServerFromBeforePages() throws {
        let page = try API.chatPage(Data(#"{"events":[{"id":"a","at":1,"kind":"assistant","text":"hi"}],"older":41,"version":"x.1","from":"a"}"#.utf8))
        XCTAssertEqual(page.events.map(\.id), ["a"])
        XCTAssertEqual(page.older, 41)
        XCTAssertEqual(page.from, "a")
        // An older server answers the whole chat as a plain list: nothing is before it.
        let whole = try API.chatPage(Data(#"[{"id":"a","at":1,"kind":"assistant","text":"hi"}]"#.utf8))
        XCTAssertEqual(whole.events.map(\.id), ["a"])
        XCTAssertEqual(whole.older, 0)
        XCTAssertNil(whole.from)
    }
}
