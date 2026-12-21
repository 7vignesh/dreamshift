import XCTest
@testable import Dreamshift

final class APIQueryTests: XCTestCase {
    func testQueryEncodingPreservesSpecialCharactersForURLSearchParams() throws {
        XCTAssertEqual(API.queryPart("Work/R&D/C++?a=1#2"), "Work/R%26D/C%2B%2B%3Fa%3D1%232")
        XCTAssertEqual(
            API.queryPath("/api/inbox/search", items: [URLQueryItem(name: "q", value: "alice+work@example.com")]),
            "/api/inbox/search?q=alice%2Bwork@example.com"
        )
        let api = API(pairing: Pairing(host: "127.0.0.1", port: 5272, token: "t"))
        let query = try XCTUnwrap(api.mediaRequest("/home/alice/C++/a&b=1+2#3.png")?.url?.query)
        XCTAssertEqual(query, "path=/home/alice/C%2B%2B/a%26b%3D1%2B2%233.png")
    }
}
