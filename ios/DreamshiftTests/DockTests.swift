import XCTest
@testable import Dreamshift

/// The open done card (web/dock.ts `movesOn`): a voice message in which nothing was said moves nothing on, while a
/// voice message on its way does. The same rule as web/dock.test.ts and Android's DockTest.
final class DockTests: XCTestCase {
    private func event(_ json: String) throws -> ChatEvent {
        try JSONDecoder().decode(ChatEvent.self, from: Data(json.utf8))
    }

    func testEmptyVoiceMovesNothingOn() throws {
        let empty = try event(#"{"id":"v","at":2,"kind":"user","text":"","by":"person","mode":"continue","voice":{"id":"w","seconds":1,"state":"empty"}}"#)
        XCTAssertFalse(DockRules.movesOn(empty))
        // A voice message on its way moves the work on, as for a question card.
        let pending = try event(#"{"id":"p","at":2,"kind":"user","text":"","by":"person","mode":"continue","voice":{"id":"w","seconds":1,"state":"pending"}}"#)
        XCTAssertTrue(DockRules.movesOn(pending))
        // A plain message moves on; a question only, an Explain and the agent's message do not; Dreamshift's merge note does.
        XCTAssertTrue(DockRules.movesOn(try event(#"{"id":"m","at":2,"kind":"user","text":"more","by":"person","mode":"continue"}"#)))
        XCTAssertFalse(DockRules.movesOn(try event(#"{"id":"q","at":2,"kind":"user","text":"why?","by":"person","mode":"wait"}"#)))
        XCTAssertFalse(DockRules.movesOn(try event(#"{"id":"e","at":2,"kind":"user","text":"Explain","by":"person","mode":"continue","explain":true}"#)))
        XCTAssertFalse(DockRules.movesOn(try event(#"{"id":"s","at":2,"kind":"user","text":"note","by":"system","mode":"continue"}"#)))
        XCTAssertTrue(DockRules.movesOn(try event(#"{"id":"h","at":2,"kind":"user","text":"merged","by":"system","mode":"continue","handover":true}"#)))
    }

    /// Back to Bots closes the open done card on the server (`closed`): the app reads it from the card, so the dock
    /// (ChatModel `dockDone`) no longer shows it with its Back to Bots button.
    func testDoneCardClosedByBackToBotsDecodes() throws {
        let done = try event(#"{"id":"d","at":1,"kind":"done","summary":"Done.","links":[],"closed":"Back to Bots"}"#)
        XCTAssertEqual(done.closed, "Back to Bots")
        XCTAssertNil(done.chosen)
    }

    @MainActor func testNoMarksKeepsInlineCodeSigns() {
        XCTAssertEqual("Fixed `__init__.py` and `**kwargs`".noMarks, "Fixed __init__.py and **kwargs")
        XCTAssertEqual("a `b\nc `__init__.py` _x_".noMarks, "a b\nc __init__.py x")
        XCTAssertEqual(DoneCard.headline("Moved `__main__.py` into `src/`. Then more."), "Moved __main__.py into src/.")
        // A link reads as its text, outside inline code (web/headline.test.ts).
        XCTAssertEqual(FoldedCard.plainLine("Merge [the PR](https://example.com/pull/1) now?"), "Merge the PR now?")
        XCTAssertEqual("See [**the docs**](https://example.com/d) and `[x](y)`".noMarks, "See the docs and [x](y)")
        XCTAssertEqual(DoneCard.headline("Renamed [`user_id`](https://example.com/a) and ![logo](a.png). More."), "Renamed user_id and logo.")
        XCTAssertEqual("[Rust](https://w.org/Rust_(lang)) and [`**kwargs`](u)".noMarks, "Rust and **kwargs")
        XCTAssertEqual("Check [draft\nSee [the PR](u)".noMarks, "Check [draft\nSee the PR")
    }
}
