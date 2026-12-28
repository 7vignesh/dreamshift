import XCTest
@testable import Dreamshift

/// The open card and how past cards were answered: every case of web/dock.cases.json, the same cases web/dock.test.ts
/// and Android's DockTest run; and the open done card (web/dock.ts `movesOn`).
final class DockTests: XCTestCase {
    /// A chat event of a case; `hidden` ones are left out, as the phone listener leaves out rewound events.
    struct Event: Decodable {
        var event: ChatEvent
        var hidden: String?
        init(from decoder: Decoder) throws {
            event = try ChatEvent(from: decoder)
            hidden = try decoder.container(keyedBy: Key.self).decodeIfPresent(String.self, forKey: .hidden)
        }
        enum Key: String, CodingKey { case hidden }
    }
    struct Cases: Decodable {
        var open: [Open]
        var readAnswer: [Read]
        var sideQuestion: [Side]
        var cardAnswers: [Answers]
        var doneAnswers: [Dones]
    }
    struct Open: Decodable { var name: String; var me: String?; var open: String?; var events: [Event] }
    struct Read: Decodable { var name: String; var options: [Option]; var text: String; var picked: [Int]; var note: String }
    struct Side: Decodable { var name: String; var card: ChatEvent; var text: String; var side: Bool }
    struct Answer: Decodable, Equatable { var evId: String; var picked: [Int]?; var note: String }
    struct Answers: Decodable { var name: String; var answers: [String: Answer]; var events: [Event] }
    struct Dones: Decodable { var name: String; var answers: [String: Answer]; var events: [Event] }

    private func cases() throws -> Cases {
        let url = try XCTUnwrap(Bundle(for: DockTests.self).url(forResource: "dock.cases", withExtension: "json"))
        return try JSONDecoder().decode(Cases.self, from: Data(contentsOf: url))
    }

    /// The chat's one pass (ChatModel.compute) over a case's events, as the phone gets them.
    private func derived(_ events: [Event], me: String? = nil) -> ChatDerived {
        ChatModel.compute(events.filter { $0.hidden == nil }.map(\.event), ChatInput(me: me), quotable: [:]).d
    }

    func testOpenCardSharedCases() throws {
        let c = try cases()
        XCTAssertGreaterThanOrEqual(c.open.count, 30)
        for o in c.open {
            XCTAssertEqual(derived(o.events, me: o.me).openCardId, o.open, o.name)
        }
    }

    func testAnswersSharedCases() throws {
        let c = try cases()
        for r in c.readAnswer {
            let got = PastAnswer.read(eventId: "", options: r.options, text: r.text)
            XCTAssertEqual(got.picked, r.picked, r.name)
            XCTAssertEqual(got.note, r.note, r.name)
        }
        for s in c.sideQuestion {
            XCTAssertEqual(PastAnswer.sideQuestion(card: s.card, text: s.text), s.side, s.name)
        }
        for a in c.cardAnswers {
            let got = derived(a.events).askAnswers.mapValues { Answer(evId: $0.eventId, picked: $0.picked, note: $0.note) }
            XCTAssertEqual(got, a.answers, a.name)
        }
        for d in c.doneAnswers {
            let got = derived(d.events).doneAnswers.mapValues { Answer(evId: $0.eventId, picked: nil, note: $0.note) }
            XCTAssertEqual(got, d.answers, d.name)
        }
    }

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

    /// A folded card's one-line question: every line without its marks, joined by spaces.
    @MainActor func testPlainLineJoinsUnmarkedLines() {
        XCTAssertEqual(FoldedCard.plainLine("Merge [the PR](https://example.com/pull/1) now?"), "Merge the PR now?")
        XCTAssertEqual(FoldedCard.plainLine("## Rename `user_id`?\n\n> in #4512"), "Rename user_id? in #4512")
    }

    func testSupersededBugOffersCloseOnDirectReplyOrDoneButStayBehindPlainQuestionAnswer() throws {
        let bug = try event(#"{"id":"b1","at":1,"kind":"ask","question":"Report this error?","options":[{"label":"Not now","reply":"bug-no"}],"proposal":{"kind":"bug","report":"br_1"}}"#)
        let fix = try event(#"{"id":"u1","at":2,"kind":"user","text":"Fix that error directly","by":"person","mode":"continue"}"#)
        let q = try event(#"{"id":"q1","at":3,"kind":"ask","question":"Which draft?","options":[{"label":"A"}],"answered":true}"#)
        let skip = try event(#"{"id":"u2","at":4,"kind":"user","text":"(skipped)","by":"person","mode":"continue"}"#)
        let done = try event(#"{"id":"d1","at":5,"kind":"done","summary":"Fixed.","links":[]}"#)
        let bugAfterDone = try event(#"{"id":"b2","at":6,"kind":"ask","question":"Report this error?","options":[],"proposal":{"kind":"bug","report":"br_2"}}"#)

        XCTAssertEqual(DockRules.supersededBugOffers([bug]), [])
        XCTAssertEqual(DockRules.supersededBugOffers([bug, fix, q, skip]), ["b1"])
        XCTAssertEqual(DockRules.supersededBugOffers([bug, done, bugAfterDone]), ["b1"])
        XCTAssertEqual(DockRules.supersededBugOffers([bug, q, skip]), [])
    }

    /// The reply box and a card's form (CardTarget, web/cardtarget.test.ts, Android CardTargetTest): a value typed for a
    /// field goes with the form, the message that waited in the box before the form came in never does.
    @MainActor func testFormNeverTakesTheMessageThatWaitedInTheBox() {
        func field(_ i: Int) -> CardTarget { CardTarget(label: "Field", card: "form:", field: i) { _ in .taken } }
        let first = field(0).carried(from: nil, box: "Also export March")
        XCTAssertNil(first.fieldText("Also export March"))
        // The next field keeps what the box held when the form came in.
        let second = field(1).carried(from: first, box: "Also export March")
        XCTAssertTrue(second.holdsMessage("Also export March"))
        // Typed for the field since: it is the field's value.
        XCTAssertEqual(second.fieldText(" 553127 "), "553127")
        XCTAssertFalse(second.holdsMessage("553127"))
    }
}
