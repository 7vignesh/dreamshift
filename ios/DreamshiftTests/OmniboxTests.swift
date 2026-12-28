import XCTest
@testable import Dreamshift

/// What an address bar opens: every case of web/omnibox.cases.json, the same cases web/omnibox.test.ts runs.
final class OmniboxTests: XCTestCase {
    struct Cases: Decodable {
        struct Case: Decodable {
            var typed: String
            var opens: String?
            init(from decoder: Decoder) throws {
                var c = try decoder.unkeyedContainer()
                typed = try c.decode(String.self)
                opens = try c.decodeIfPresent(String.self)
            }
        }
        var cases: [Case]
    }

    func testCases() throws {
        let url = try XCTUnwrap(Bundle(for: OmniboxTests.self).url(forResource: "omnibox.cases", withExtension: "json"))
        let c = try JSONDecoder().decode(Cases.self, from: Data(contentsOf: url))
        XCTAssertGreaterThan(c.cases.count, 20)
        for k in c.cases { XCTAssertEqual(Omnibox.addressOrSearch(k.typed), k.opens, k.typed) }
    }
}
