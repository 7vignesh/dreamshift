import XCTest
@testable import Dreamshift

/// Markdown marks out of a line of text (`String.noMarks`): every case of web/headline.cases.json, the same cases
/// web/headline.test.ts and Android's DockTest run.
final class HeadlineTests: XCTestCase {
    struct Case: Decodable { var name: String; var text: String; var want: String }
    struct Cases: Decodable { var noMarks: [Case] }

    func testNoMarksCases() throws {
        let url = try XCTUnwrap(Bundle(for: HeadlineTests.self).url(forResource: "headline.cases", withExtension: "json"))
        let cases = try JSONDecoder().decode(Cases.self, from: Data(contentsOf: url))
        XCTAssertGreaterThanOrEqual(cases.noMarks.count, 10)
        for c in cases.noMarks { XCTAssertEqual(c.text.noMarks, c.want, c.name) }
    }
}
