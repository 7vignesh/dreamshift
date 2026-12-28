import XCTest
@testable import Dreamshift

/// Every case of web/textin.cases.json, the same cases web/textin.test.ts and Android's TextInTest run.
final class TextInTests: XCTestCase {
    struct Cases: Decodable {
        var plain: [Plain]
        var number: [Number]
        var trigger: [Trigger]
        var slash: [Slash]
    }
    struct Plain: Decodable { var `in`: String; var out: String; var why: String }
    struct Number: Decodable { var `in`: String; var out: Double? }
    struct Hit: Decodable, Equatable { var start: Int; var query: String }
    struct Trigger: Decodable { var text: String; var sign: String; var max: Int; var out: Hit?; var why: String }
    struct Slash: Decodable { var `in`: String; var out: String? }

    func testCases() throws {
        let url = try XCTUnwrap(Bundle(for: TextInTests.self).url(forResource: "textin.cases", withExtension: "json"))
        let cases = try JSONDecoder().decode(Cases.self, from: Data(contentsOf: url))
        XCTAssertGreaterThan(cases.plain.count, 10)
        for c in cases.plain { XCTAssertEqual(TextIn.plain(c.in), c.out, "\(c.in) (\(c.why))") }
        for c in cases.number { XCTAssertEqual(TextIn.parseNumber(c.in), c.out, c.in) }
        XCTAssertGreaterThan(cases.trigger.count, 10)
        for c in cases.trigger {
            let got = TextIn.triggerAt(c.text, caret: (c.text as NSString).length, sign: c.sign, max: c.max).map { Hit(start: $0.start, query: $0.query) }
            XCTAssertEqual(got, c.out, "\(c.text) \(c.sign) (\(c.why))")
        }
        for c in cases.slash { XCTAssertEqual(TextIn.slashDraft(c.in), c.out, c.in) }
    }
}
