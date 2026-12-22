import XCTest
@testable import Dreamshift

/// The chat list's status while it updates: every case of web/liststatus.cases.json, the same cases Android's
/// ListStatusTest runs. And the saved list keeps the ETag it was saved with, so the first load after a start asks
/// only for what changed.
final class ListStatusTests: XCTestCase {
    struct File: Decodable { var syncAfterMs: Double; var staleAfterMs: Double; var cases: [Case] }
    struct Case: Decodable {
        var name: String
        var state: State
        var show: String
        struct State: Decodable { var updating: Bool; var updatingForMs: Double; var listAgeMs: Double?; var offline: Bool; var error: Bool }
    }

    func testCases() throws {
        let url = try XCTUnwrap(Bundle(for: ListStatusTests.self).url(forResource: "liststatus.cases", withExtension: "json"))
        let file = try JSONDecoder().decode(File.self, from: Data(contentsOf: url))
        XCTAssertEqual(ListStatus.syncAfterMs, file.syncAfterMs)
        XCTAssertEqual(ListStatus.staleAfterMs, file.staleAfterMs)
        XCTAssertGreaterThan(file.cases.count, 5)
        for c in file.cases {
            let s = c.state
            let got = ListStatus.show(updating: s.updating, updatingForMs: s.updatingForMs, listAgeMs: s.listAgeMs, offline: s.offline, error: s.error)
            XCTAssertEqual(got.rawValue, c.show, c.name)
        }
    }

    func testSavedListKeepsItsETag() throws {
        let t = try JSONDecoder().decode(TaskItem.self, from: Data(#"{"id":"a","title":"T","cwd":"/tmp","status":"input","busy":false,"pending":null,"updatedAt":1}"#.utf8))
        ListCache.save([t], for: "etag-server", etag: "W/\"abc\"")
        ListCache.flush()
        let saved = try XCTUnwrap(ListCache.load(for: "etag-server"))
        XCTAssertEqual(saved.etag, "W/\"abc\"")
        XCTAssertEqual(saved.tasks.map(\.id), ["a"])
        XCTAssertTrue(ListCache.exists)
        ListCache.clear()
        ListCache.flush()
        XCTAssertFalse(ListCache.exists)
    }

    func testSavedListFromBeforeTheETagStillLoads() throws {
        // A file an older build wrote: no `etag` (the first load then gets the whole list, as before).
        let old = #"{"key":"old-build","at":0,"tasks":[],"me":null}"#
        let url = try XCTUnwrap(FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first).appendingPathComponent("task-list.json")
        try Data(old.utf8).write(to: url)
        let saved = try XCTUnwrap(ListCache.load(for: "old-build"))
        XCTAssertNil(saved.etag)
        ListCache.clear()
        ListCache.flush()
    }
}
