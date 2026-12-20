import XCTest
@testable import Dreamshift

/// An agent's Settings page for its chat: every case of web/settingsask.cases.json, the same cases web/settingsask.test.ts
/// and the Android app's SettingsAskTest run.
final class SettingsAskTests: XCTestCase {
    struct Spec: Decodable {
        var pages: [Page]
        var open: [Open]
        struct Page: Decodable { var name: String; var url: String; var page: String? }
        struct Open: Decodable { var name: String; var ask: SettingsAsk.Ask?; var me: String?; var seen: Double?; var since: Double; var want: Bool }
    }

    private func spec() throws -> Spec {
        let url = try XCTUnwrap(Bundle(for: SettingsAskTests.self).url(forResource: "settingsask.cases", withExtension: "json"))
        return try JSONDecoder().decode(Spec.self, from: Data(contentsOf: url))
    }

    func testPages() throws {
        let s = try spec()
        XCTAssertGreaterThanOrEqual(s.pages.count, 20)
        for c in s.pages { XCTAssertEqual(SettingsAsk.page(c.url), c.page, c.name) }
    }

    func testOpen() throws {
        for c in try spec().open {
            XCTAssertEqual(SettingsAsk.opens(c.ask, me: c.me, seen: c.seen, since: c.since), c.want, c.name)
        }
    }

    /// The task list reads the ask, and a bad one never fails the task.
    func testTaskDecodes() throws {
        let json = ##"{"id":"t","title":"a","cwd":"/","status":"input","busy":false,"updatedAt":1,"settingsAsk":{"url":"#/settings/memory","at":5,"person":"alice"}}"##
        let t = try JSONDecoder().decode(TaskItem.self, from: Data(json.utf8))
        XCTAssertEqual(t.settingsAsk, SettingsAsk.Ask(url: "#/settings/memory", at: 5, person: "alice"))
        let bad = #"{"id":"t","title":"a","cwd":"/","status":"input","busy":false,"updatedAt":1,"settingsAsk":{"url":7}}"#
        XCTAssertEqual(try JSONDecoder().decode(TaskItem.self, from: Data(bad.utf8)).settingsAsk?.url, "")
    }
}
