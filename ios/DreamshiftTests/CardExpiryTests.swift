import XCTest
@testable import Dreamshift

/// A card's typed expiry: every case of web/cardexp.cases.json, the same cases web/pwcard.test.ts and Android's PwEditTest run.
final class CardExpiryTests: XCTestCase {
    struct Cases: Decodable {
        struct Case: Decodable { var exp: String; var saved: String? }
        var cases: [Case]
    }

    func testCases() throws {
        let url = try XCTUnwrap(Bundle(for: CardExpiryTests.self).url(forResource: "cardexp.cases", withExtension: "json"))
        let c = try JSONDecoder().decode(Cases.self, from: Data(contentsOf: url))
        XCTAssertFalse(c.cases.isEmpty)
        for k in c.cases {
            let got = PwCardValue.expiry(k.exp).map { e in e.0.map { "\($0)/\(e.1 ?? "")" } ?? "" }
            XCTAssertEqual(got, k.saved, k.exp)
            let card = try? PwCardValue.of(number: "4111111111111111", name: "", exp: k.exp, cvc: "", zip: "")
            if let saved = k.saved {
                XCTAssertEqual(card?.listExp ?? "", saved, k.exp)
            } else {
                XCTAssertNil(card, k.exp)
                XCTAssertThrowsError(try PwCardValue.of(number: "4111111111111111", name: "", exp: k.exp, cvc: "", zip: "")) { e in
                    XCTAssertEqual(e.localizedDescription, tr("Type the expiry as MM/YY too: the card is saved as a whole."), k.exp)
                }
            }
        }
    }

    func testNoNumberStillSavesNothing() throws {
        XCTAssertNil(try PwCardValue.of(number: "", name: "", exp: "1229", cvc: "", zip: ""))
    }
}
