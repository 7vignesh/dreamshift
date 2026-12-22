import XCTest
@testable import Dreamshift

/// The code inside an SMS (SMSCodes.swift): the number after Code/TAN wins over dates, amounts and phone numbers.
final class SMSCodeTests: XCTestCase {
    func testCodes() {
        let cases: [(String, String?)] = [
            ("Ihre smsTAN für die Anmeldung bei der TK lautet: 482913", "482913"),
            ("Your verification code is 123 456. Do not share it.", "123456"),
            ("TAN: 7731-0042 für Überweisung von 120,50 EUR an Max", "77310042"),
            ("Am 01.12.2026 um 18:30: Ihr Bestätigungscode 5512", "5512"),
            ("G-839201 is your Google verification code.", "839201"),
            ("Kontostand: 1250,00 EUR. Ihre smsTAN lautet 482913", "482913"),
            ("Shipping order #123456: your verification code is 998877", "998877"),
            ("Ruf uns an unter +49 30 0000 0000", nil), // private-scan: allow fake number
            ("Betrag 1250,00 EUR wurde gebucht", nil),
            ("Hallo, wie geht's?", nil),
        ]
        for (text, want) in cases { XCTAssertEqual(SMSCode.extract(text), want, text) }
    }

    func testInboxKeepsTenMinutes() {
        let old = KeptCode(code: "111111", sender: "TK", at: Date().addingTimeInterval(-11 * 60))
        XCTAssertFalse(Date().timeIntervalSince(old.at) < SMSInbox.keep)
    }
}
