import XCTest
@testable import Dreamshift

/// The chat's rows in order (ChatModel.compute `rows`): every case of web/chatrows.cases.json, the same cases
/// web/chatitems.test.ts (toItems) and Android's ChatRowsTest (chatRows) run. An answered card shows right above the
/// message that answered it.
final class ChatRowsTests: XCTestCase {
    /// A chat event of a case; `hidden` ones are left out, as the phone listener leaves out rewound events.
    struct Event: Decodable {
        var event: ChatEvent
        var hidden: String?
        init(from decoder: Decoder) throws {
            event = try ChatEvent(from: decoder)
            hidden = try decoder.container(keyedBy: Key.self).decodeIfPresent(String.self, forKey: .hidden)
        }
        enum Key: String, CodingKey { case hidden }
    }
    struct Cases: Decodable { var cases: [Case] }
    struct Case: Decodable { var name: String; var rows: [String]; var events: [Event] }

    private func ids(_ rows: [ChatRow]) -> [String] {
        rows.flatMap { r -> [String] in
            switch r {
            case let .event(e): return [e.id]
            case let .tools(list): return list.map(\.id)
            case let .fileOverlaps(list): return list.map(\.id)
            case let .turn(_, inner, _, _, _): return ids(inner)
            }
        }
    }

    func testSharedCases() throws {
        let url = try XCTUnwrap(Bundle(for: ChatRowsTests.self).url(forResource: "chatrows.cases", withExtension: "json"))
        let cases = try JSONDecoder().decode(Cases.self, from: Data(contentsOf: url)).cases
        XCTAssertGreaterThanOrEqual(cases.count, 8)
        for c in cases {
            let events = c.events.filter { $0.hidden == nil }.map(\.event)
            let d = ChatModel.compute(events, ChatInput(), quotable: [:]).d
            XCTAssertEqual(ids(d.rows), c.rows, c.name)
        }
    }
}
