import XCTest
@testable import Dreamshift

/// DateText: one day-and-month text in each language the app speaks (the same rules as Android's DateText.kt).
final class DateTextTests: XCTestCase {
    private let en = Locale(identifier: "en_GB"), de = Locale(identifier: "de_DE")
    private let fr = Locale(identifier: "fr_FR"), es = Locale(identifier: "es_ES")

    private func at(_ y: Int, _ m: Int, _ d: Int, _ h: Int = 12, _ mi: Int = 0) -> Date {
        Calendar.current.date(from: DateComponents(year: y, month: m, day: d, hour: h, minute: mi))!
    }

    func testDayAndMonthInEachLanguage() {
        let d = at(2026, 12, 24)
        XCTAssertEqual(DateText.day(d, locale: en), "24 Dec")
        // German writes the day with a dot.
        XCTAssertEqual(DateText.day(d, locale: de), "24. Dez.")
        XCTAssertTrue(DateText.day(d, locale: fr).hasPrefix("24 déc"))
        XCTAssertTrue(DateText.day(d, locale: es).hasPrefix("24 dic"))
        XCTAssertEqual(DateText.day(d, year: true, locale: en), "24 Dec 2026")
        XCTAssertEqual(DateText.day(d, year: true, locale: de), "24. Dez. 2026")
    }

    func testWeekdayAndTime() {
        let d = at(2026, 12, 24, 9, 5)
        XCTAssertEqual(DateText.weekday(d, locale: en), "Thu")
        // The system's German short weekday: "Do" on iOS (Java writes "Do.").
        XCTAssertTrue(DateText.weekday(d, locale: de).hasPrefix("Do"))
        XCTAssertEqual(DateText.time(d), "09:05")
    }

    /// A time weeks away names its date; within six days its weekday; today its time.
    func testStamp() {
        let now = at(2026, 12, 18, 12)
        XCTAssertEqual(DateText.stamp(at(2026, 12, 18, 8), now: now, locale: en), "08:00")
        XCTAssertEqual(DateText.stamp(at(2026, 12, 22, 9), now: now, locale: en), "Tue 09:00")
        XCTAssertEqual(DateText.stamp(at(2026, 11, 27, 9), now: now, locale: en), "27 Nov 09:00")
        XCTAssertEqual(DateText.stamp(at(2027, 1, 8, 9), now: now, locale: en), "8 Jan 2027 09:00")
        XCTAssertEqual(DateText.stamp(at(2026, 11, 27, 9), now: now, locale: de), "27. Nov. 09:00")
    }
}
