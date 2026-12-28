import XCTest
@testable import Dreamshift

/// The decision stack: every case of web/stack.cases.json, the same cases web/stack.test.ts and the Android app's
/// StackRuleTest run.
final class StackTests: XCTestCase {
    struct File: Decodable { var stack: StackData; var cases: [Case] }
    struct StackData: Decodable { var title: String; var cards: [StackCard] }
    struct Case: Decodable {
        var name: String; var fn: String; var skipped: [String]?; var at: String?; var from: String?; var card: String?
        /// A case may bring its own stack instead of the shared one.
        var stack: StackData?
        var events: [ChatEvent]?
        var pending: [String: Stacks.PendingPick]?
        var inFlight: [String]?
        var option: Int?
        var actor: String?
        var now: Double?
        var filter: String?
        var seen: Stacks.Shown?
        var shown: Stacks.Shown?
        var want: Want
    }
    /// `want` is a text, a list of texts, a yes or no, null or an object of numbers.
    enum Want: Decodable, Equatable {
        case none, text(String), list([String]), bool(Bool), numbers([String: Int])
        init(from decoder: Decoder) throws {
            let c = try decoder.singleValueContainer()
            if c.decodeNil() { self = .none }
            else if let b = try? c.decode(Bool.self) { self = .bool(b) }
            else if let s = try? c.decode(String.self) { self = .text(s) }
            else if let l = try? c.decode([String].self) { self = .list(l) }
            else { self = .numbers(try c.decode([String: Int].self)) }
        }
    }

    func testCases() throws {
        let url = try XCTUnwrap(Bundle(for: StackTests.self).url(forResource: "stack.cases", withExtension: "json"))
        let file = try JSONDecoder().decode(File.self, from: Data(contentsOf: url))
        XCTAssertGreaterThanOrEqual(file.cases.count, 20)
        let text = { (s: String?) -> Want in s.map(Want.text) ?? .none }
        for c in file.cases {
            let cards = (c.stack ?? file.stack).cards
            let card = cards.first { $0.id == c.card }
            let got: Want
            switch c.fn {
            case "queueOf": got = .list(Stacks.queue(cards, skipped: c.skipped ?? []))
            case "currentOf": got = text(Stacks.current(cards, skipped: c.skipped ?? [], at: c.at)?.id)
            case "nextAfter": got = text(Stacks.next(cards, skipped: c.skipped ?? [], from: c.from))
            case "nextAfterPending":
                let eff = Stacks.applyPendingPicks(cards, pending: c.pending ?? [:])
                got = text(Stacks.next(eff, skipped: c.skipped ?? [], from: c.from))
            case "decisionPhase":
                got = text(Stacks.decisionPhase(try XCTUnwrap(card, c.name), inFlight: Set(c.inFlight ?? [])))
            case "resolvePickConflict":
                got = .text(Stacks.resolvePickConflict(try XCTUnwrap(card, c.name), attemptedOption: c.option ?? 0, actorId: c.actor))
            case "previousOf": got = text(Stacks.previous(cards, from: c.from))
            case "waitsFor": got = .list(Stacks.waitsFor(cards, try XCTUnwrap(card, c.name)))
            case "countsOf":
                let n = Stacks.counts(cards)
                got = .numbers(["total": n.total, "waiting": n.waiting, "decided": n.decided, "running": n.running, "done": n.done, "failed": n.failed, "withdrawn": n.withdrawn])
            case "positionOf":
                let p = Stacks.position(cards, c.card ?? "")
                got = .numbers(["n": p.n, "of": p.of])
            case "stackLine": got = .text(Stacks.line(cards))
            case "askingCard": got = .bool(Stacks.asking(try XCTUnwrap(card, c.name)))
            case "undoKind": got = text(Stacks.undoKind(try XCTUnwrap(card, c.name)))
            case "openStackOf": got = text(Stacks.openStack(c.events ?? [])?.id)
            case "monitorStackOf": got = text(Stacks.monitorStack(c.events ?? [])?.id)
            case "graceInfo":
                let dueAt = Stacks.graceDueAt(cards)
                got = .numbers([
                    "count": Stacks.unsent(cards).count,
                    "dueAt": Int(dueAt ?? 0),
                    "sec": Stacks.graceCountdownSec(dueAt, now: c.now ?? 0),
                ])
            case "filterStackCards":
                got = .list(Stacks.filterCards(cards, filter: c.filter ?? "all").map(\.id))
            case "filterCountsOf":
                let fc = Stacks.filterCounts(cards)
                got = .numbers(["all": fc.all, "open": fc.open, "active": fc.active, "done": fc.done])
            case "shownReset":
                got = .text(Stacks.shownReset(seen: try XCTUnwrap(c.seen, c.name), now: try XCTUnwrap(c.shown, c.name)).rawValue)
            default: XCTFail("unknown fn \(c.fn)"); continue
            }
            XCTAssertEqual(got, c.want, c.name)
        }
    }

    func testNavigate() {
        let cards = ["a", "b", "c"].map { StackCard(id: $0, question: $0, options: [], rev: 1, state: "open") }
        XCTAssertEqual(Stacks.navigate(cards, from: "a", direction: 1), "b")
        XCTAssertEqual(Stacks.navigate(cards, from: "c", direction: 1), "a")
        XCTAssertEqual(Stacks.navigate(cards, from: "a", direction: -1), "c")
        XCTAssertEqual(Stacks.navigate(cards, from: "b", direction: -1), "a")
    }

    func testApplyingClosed() {
        let card = StackCard(id: "a", question: "Merge?", options: [], rev: 1, state: "open")
        let s1 = ChatEvent(id: "s1", at: 1, kind: "stack", cards: [card])
        let s2 = ChatEvent(id: "s2", at: 2, kind: "stack", closed: "Closed by server", cards: [card])
        let ask = ChatEvent(id: "a1", at: 3, kind: "ask", question: "Wait?")

        let patched = Stacks.applyingClosed([s1, s2, ask], closed: ["s1": "Closed by you", "s2": "Override", "a1": "Ignored"])
        XCTAssertEqual(patched[0].closed, "Closed by you")
        XCTAssertEqual(patched[1].closed, "Closed by server")
        XCTAssertNil(patched[2].closed)
        XCTAssertNil(Stacks.openStack(patched))
        // Rollback (removing from closed map) restores the open stack.
        XCTAssertEqual(Stacks.openStack(Stacks.applyingClosed([s1, s2], closed: [:]))?.id, "s1")
    }

    func testAskKeyAndCardExplain() {
        XCTAssertEqual(Stacks.askKey(cardId: "c1", text: "  Why?  ", index: nil), "c1||Why?")
        XCTAssertEqual(Stacks.askKey(cardId: "c1", text: "Why?", index: 0), "c1|0|Why?")
        XCTAssertNotEqual(Stacks.askKey(cardId: "c1", text: "", index: nil), Stacks.askKey(cardId: "c1", text: "", index: 0))
        XCTAssertTrue(Stacks.isCardExplain(text: "", index: nil))
        XCTAssertTrue(Stacks.isCardExplain(text: "   ", index: nil))
        XCTAssertFalse(Stacks.isCardExplain(text: "Why?", index: nil))
        XCTAssertFalse(Stacks.isCardExplain(text: "", index: 0))
    }
}
