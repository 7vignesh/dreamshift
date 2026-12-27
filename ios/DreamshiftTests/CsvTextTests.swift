import XCTest
@testable import Dreamshift

/// The to-do import's file text: every case of web/csvtext.cases.json with the case's languages, the same cases
/// web/csvtext.test.ts and the Android app's CsvTextTest run.
final class CsvTextTests: XCTestCase {
    struct Cases: Decodable {
        var decode: [Case]
        struct Case: Decodable { var name: String; var hex: String; var languages: [String]?; var text: String }
    }

    func testDecodeCases() throws {
        let url = try XCTUnwrap(Bundle(for: CsvTextTests.self).url(forResource: "csvtext.cases", withExtension: "json"))
        let list = try JSONDecoder().decode(Cases.self, from: Data(contentsOf: url)).decode
        XCTAssertGreaterThanOrEqual(list.count, 8)
        for c in list {
            var bytes: [UInt8] = []
            var i = c.hex.startIndex
            while i < c.hex.endIndex {
                let j = c.hex.index(i, offsetBy: 2)
                bytes.append(try XCTUnwrap(UInt8(c.hex[i..<j], radix: 16)))
                i = j
            }
            XCTAssertEqual(CsvText.decode(Data(bytes), languages: c.languages ?? []), c.text, c.name)
        }
    }
}
