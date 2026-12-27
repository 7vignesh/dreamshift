import XCTest
@testable import Dreamshift

/// The open chat in pages: every case of web/chatpaging.cases.json, the same cases the Android app's ChatPagingTest
/// runs. Events are written "id/text".
final class ChatPagingTests: XCTestCase {
    struct File: Decodable { var cases: [Case] }
    struct Case: Decodable {
        var name: String; var fn: String
        var shown: [String]?; var page: [String]; var from: String?; var carried: [String]?
        var want: [String]?
    }

    private func events(_ list: [String]) -> [ChatEvent] {
        list.enumerated().map { i, s in
            let p = s.split(separator: "/", maxSplits: 1).map(String.init)
            return try! JSONDecoder().decode(ChatEvent.self, from: Data(#"{"id":"\#(p[0])","at":\#(i + 1),"kind":"assistant","text":"\#(p[1])"}"#.utf8))
        }
    }
    private func names(_ list: [ChatEvent]) -> [String] { list.map { "\($0.id)/\($0.text ?? "")" } }

    func testCases() throws {
        let url = try XCTUnwrap(Bundle(for: ChatPagingTests.self).url(forResource: "chatpaging.cases", withExtension: "json"))
        let file = try JSONDecoder().decode(File.self, from: Data(contentsOf: url))
        XCTAssertGreaterThanOrEqual(file.cases.count, 13)
        for c in file.cases {
            let page = events(c.page), shown = events(c.shown ?? [])
            let got: [ChatEvent]? = switch c.fn {
            case "join": ChatPaging.join(shown: shown, page: page, from: c.from, carried: Set(c.carried ?? []))
            case "prepend": ChatPaging.prepend(shown: shown, from: c.from, page: page)
            case "carried": ChatPaging.carried(page, from: c.from)
            default: nil
            }
            XCTAssertEqual(got.map(names), c.want, c.name)
        }
    }
}
