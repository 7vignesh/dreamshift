import XCTest
@testable import Dreamshift

/// The to-do list's due label and heading: every case of web/todos.cases.json (web/todos.test.ts and Android's
/// TodoRulesTest run the same), in the same four zones as the web: the rule counts days with Calendar.current.
final class TodoRulesTests: XCTestCase {
    struct File: Decodable { var cases: [Case] }
    struct Case: Decodable { var name: String; var now: String; var due: String?; var text: String?; var tone: String?; var bucket: String }

    func testCases() throws {
        let url = try XCTUnwrap(Bundle(for: TodoRulesTests.self).url(forResource: "todos.cases", withExtension: "json"))
        let file = try JSONDecoder().decode(File.self, from: Data(contentsOf: url))
        XCTAssertGreaterThan(file.cases.count, 10)
        let was = NSTimeZone.default
        defer { NSTimeZone.default = was }
        for id in ["UTC", "Europe/Berlin", "America/New_York", "Australia/Sydney"] {
            let zone = try XCTUnwrap(TimeZone(identifier: id))
            NSTimeZone.default = zone
            // The rule and DateText read the zone from Calendar.current: make sure it really is this one
            // ("UTC" reads back as "GMT"; TimeZone.current does not follow NSTimeZone.default in tests).
            XCTAssertEqual(Calendar.current.timeZone.identifier, zone.identifier)
            for c in file.cases {
                let name = "\(id): \(c.name)"
                let now = try XCTUnwrap(TodoRules.date(c.now), name)
                XCTAssertEqual(TodoRules.bucket(c.due, now: now), c.bucket, name)
                guard let due = c.due else { continue }
                let l = TodoRules.label(due, now: now)
                XCTAssertEqual(l.text, c.text, name)
                XCTAssertEqual(String(describing: l.tone), c.tone, name)
            }
        }
    }
}
