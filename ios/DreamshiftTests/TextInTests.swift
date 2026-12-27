import XCTest
@testable import Dreamshift

/// Every case of web/textin.cases.json, the same cases web/textin.test.ts and Android's TextInTest run.
final class TextInTests: XCTestCase {
    struct Cases: Decodable {
        var plain: [Plain]
        var number: [Number]
    }
    struct Plain: Decodable { var `in`: String; var out: String; var why: String }
    struct Number: Decodable { var `in`: String; var out: Double? }

    func testCases() throws {
        let url = try XCTUnwrap(Bundle(for: TextInTests.self).url(forResource: "textin.cases", withExtension: "json"))
        let cases = try JSONDecoder().decode(Cases.self, from: Data(contentsOf: url))
        XCTAssertGreaterThan(cases.plain.count, 10)
        for c in cases.plain { XCTAssertEqual(TextIn.plain(c.in), c.out, "\(c.in) (\(c.why))") }
        for c in cases.number { XCTAssertEqual(TextIn.parseNumber(c.in), c.out, c.in) }
    }
}
