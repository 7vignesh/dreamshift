import XCTest
@testable import Dreamshift

/// The chat rows read from the item: every case of shared/items/itemonly.cases.json (written by
/// server/phoneitems.test.ts; the same cases as Android's ItemFieldsTest). Each case is one row in both shapes of the
/// events page: `old` (a server, or a request, without `item=1`) and `wire` (with it: each field once, in the item).
/// Filled from its item (ItemFields.swift), each shape reads as `filled`, so the views draw the same row.
final class ItemFieldsTests: XCTestCase {
    private struct Case: Decodable { var name: String; var old: ChatEvent; var wire: ChatEvent; var filled: ChatEvent }
    private struct Cases: Decodable { var cases: [Case] }

    private func cases() throws -> [Case] {
        let url = try XCTUnwrap(Bundle(for: ItemFieldsTests.self).url(forResource: "itemonly.cases", withExtension: "json"))
        return try JSONDecoder().decode(Cases.self, from: Data(contentsOf: url)).cases
    }

    /// The fields the views read: all but the item and a step list's input (loaded on demand now).
    private func shown(_ e: ChatEvent) -> ChatEvent {
        var x = e
        x.item = nil
        x.args = nil
        return x
    }

    func testBothShapesReadAsTheSameRow() throws {
        let all = try cases()
        XCTAssertGreaterThanOrEqual(all.count, 20)
        for c in all {
            XCTAssertNotNil(c.wire.item, c.name)
            XCTAssertEqual(shown(c.wire.filledFromItem()), shown(c.filled), "\(c.name): item-only")
            XCTAssertEqual(shown(c.old.filledFromItem()), shown(c.filled), "\(c.name): older shape")
        }
    }

    func testAToolStepGoesAsItsItem() throws {
        let all = Dictionary(uniqueKeysWithValues: try cases().map { ($0.name, $0) })
        let bash = try XCTUnwrap(all["a shell command with its output and exit code"])
        XCTAssertNil(bash.wire.label)
        XCTAssertNil(bash.wire.cmd)
        let e = bash.wire.filledFromItem()
        XCTAssertEqual(e.cmd, "pnpm test")
        XCTAssertEqual(e.labelKey, "Ran a command")
        XCTAssertEqual(ToolSteps.exitCode(e), 1)
        XCTAssertTrue((e.result ?? "").hasPrefix("Exit code 1"))
        let edit = try XCTUnwrap(all["an edit with its lines"]).wire.filledFromItem()
        XCTAssertEqual([edit.added, edit.removed], [2, 1])
        let user = try XCTUnwrap(all["a message of the person"])
        XCTAssertNil(user.wire.text)
        XCTAssertEqual(user.wire.filledFromItem().text, "Please fix the login")
    }

    func testAnEventWithoutItemStaysAsItIs() throws {
        let e = try JSONDecoder().decode(ChatEvent.self, from: Data(#"{"id":"f","at":1,"kind":"fold","foldId":"a","count":3}"#.utf8))
        XCTAssertEqual(e.filledFromItem(), e)
    }
}
