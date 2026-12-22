import XCTest
@testable import Dreamshift

/// The push stream's parser (LiveStream.swift, server/mobilestream.ts): the events the server sends, line by line.
final class LiveStreamTests: XCTestCase {
    private func feed(_ text: String) -> [SSEParser.Event] {
        var p = SSEParser()
        return text.components(separatedBy: "\n").compactMap { p.line($0) }
    }

    func testHelloTasksAndTask() {
        let got = feed("retry: 2000\nevent: hello\ndata: {\"hb\":20000}\n\nevent: tasks\ndata: {}\n\nevent: task\ndata: {\"id\":\"0a1b2c3d\"}\n\n")
        XCTAssertEqual(got.map(\.event), ["hello", "tasks", "task"])
        XCTAssertEqual(SSEParser.taskId(got[2].data), "0a1b2c3d")
    }

    func testHeartbeatCommentsGiveNothing() {
        XCTAssertEqual(feed(": hb\n\n: hb\n\n"), [])
    }

    func testCarriageReturnsAndDataWithoutSpace() {
        XCTAssertEqual(feed("event: task\r\ndata:{\"id\":\"x\"}\r\n\r\n"), [SSEParser.Event(event: "task", data: "{\"id\":\"x\"}")])
    }

    func testDataWithoutEventIsAMessage() {
        XCTAssertEqual(feed("data: a\ndata: b\n\n"), [SSEParser.Event(event: "message", data: "a\nb")])
    }

    func testTaskIdOfBadDataIsNil() {
        XCTAssertNil(SSEParser.taskId("nope"))
        XCTAssertNil(SSEParser.taskId("{\"v\":1}"))
    }

    func testHeartbeatFromHello() {
        XCTAssertEqual(SSEParser.heartbeat("{\"hb\":20000}"), 20)
        XCTAssertNil(SSEParser.heartbeat("{}"))
        XCTAssertNil(SSEParser.heartbeat("{\"hb\":0}"))
    }

    func testIdleWaitIsTwoAndAHalfHeartbeatsAtLeast45s() {
        XCTAssertEqual(LiveStream.idleWait(heartbeat: 20), 50)
        XCTAssertEqual(LiveStream.idleWait(heartbeat: 5), 45)
    }

    func testReplacedIsAnEvent() {
        XCTAssertEqual(feed("event: replaced\ndata: {}\n\n").map(\.event), ["replaced"])
    }

    func testRestartEventSaysWhetherAnUpdateInstalls() {
        let got = feed("event: restart\ndata: {\"update\":true}\n\nevent: restart\ndata: {\"update\":false}\n\n")
        XCTAssertEqual(got.compactMap(StreamEvent.parse), [.restart(update: true), .restart(update: false)])
    }

    /// The same rule as the web (web/restartnotice.test.ts): calm only for an outage that starts with the notice, for
    /// three minutes at most; no notice, the plain offline note.
    func testRestartNoticeCalmsAnOutageThatStartsWithIt() {
        let at = Date(timeIntervalSince1970: 1_000_000)
        let update = RestartNotice.Notice(at: at, update: true)
        let restart = RestartNotice.Notice(at: at, update: false)
        XCTAssertEqual(RestartNotice.calm(notice: update, since: at.addingTimeInterval(12), now: at.addingTimeInterval(30)), .update)
        XCTAssertEqual(RestartNotice.calm(notice: restart, since: at.addingTimeInterval(12), now: at.addingTimeInterval(30)), .restart)
        // Not known yet when it began: it begins now.
        XCTAssertEqual(RestartNotice.calm(notice: update, since: nil, now: at.addingTimeInterval(20)), .update)
        // Down longer than three minutes: the plain note says what really is.
        XCTAssertNil(RestartNotice.calm(notice: update, since: at.addingTimeInterval(12), now: at.addingTimeInterval(12 + 180)))
        // An outage long after the notice, or one from before it, is not this restart.
        XCTAssertNil(RestartNotice.calm(notice: update, since: at.addingTimeInterval(121), now: at.addingTimeInterval(130)))
        XCTAssertNil(RestartNotice.calm(notice: update, since: at.addingTimeInterval(-5), now: at.addingTimeInterval(10)))
        XCTAssertNil(RestartNotice.calm(notice: nil, since: at, now: at.addingTimeInterval(5)))
    }

    func testBackoffEndsAtTenSeconds() {
        XCTAssertEqual(LiveStream.backoff, [1, 2, 5, 10])
    }

    // The reader parses off the main actor and hands each event over once, read.
    func testEventsAreReadBeforeTheyReachTheMainActor() {
        let got = feed("event: hello\ndata: {\"hb\":20000}\n\nevent: task\ndata: {\"id\":\"t1\"}\n\nevent: delta\ndata: {\"id\":\"t1\",\"at\":0,\"text\":\"Hi\"}\n\nevent: delta-end\ndata: {\"id\":\"t1\"}\n\nevent: replaced\ndata: {}\n\nevent: tasks\ndata: {}\n\nevent: future\ndata: {}\n\n")
        XCTAssertEqual(got.compactMap(StreamEvent.parse), [
            .hello(heartbeat: 20), .task("t1"), .delta(id: "t1", at: 0, text: "Hi"), .deltaEnd("t1"), .replaced, .tasks(nil),
        ], "an unknown kind and unreadable data give nothing")
        XCTAssertNil(StreamEvent.parse(SSEParser.Event(event: "task", data: "nope")))
    }

    /// Applying what the queue lets out, in order, gives the same text as applying every piece.
    private func merged(_ pieces: [(String, Int, String)], queued: Bool) -> [String: String] {
        var texts: [String: DeltaMerge] = [:]
        func apply(_ id: String, _ at: Int, _ text: String) { texts[id, default: DeltaMerge()].apply(at: at, piece: text) }
        if queued {
            var q = DeltaQueue()
            for (id, at, text) in pieces { for p in q.add(id, at: at, text: text) { apply(p.id, p.at, p.text) } }
            for p in q.take() { apply(p.id, p.at, p.text) }
            XCTAssertEqual(q.waiting, [])
        } else {
            for (id, at, text) in pieces { apply(id, at, text) }
        }
        return texts.mapValues(\.text)
    }

    func testQueuedPiecesJoinAndGiveTheSameText() {
        var q = DeltaQueue()
        XCTAssertEqual(q.add("t", at: 0, text: "Hel"), [])
        XCTAssertEqual(q.add("t", at: 3, text: "lo \u{1F600}"), [])
        XCTAssertEqual(q.add("t", at: 8, text: "!"), [], "UTF-16 offsets: the emoji is two units")
        XCTAssertEqual(q.take(), [DeltaQueue.Piece(id: "t", at: 0, text: "Hello \u{1F600}!", units: 9)])

        let cases: [[(String, Int, String)]] = [
            [("t", 0, "a"), ("t", 1, "b"), ("t", 2, "c")],
            [("t", 0, "old"), ("t", 3, " text"), ("t", 0, "new"), ("t", 3, "er")],
            [("t", 0, "abc"), ("t", 9, "missed"), ("t", 3, "d")],
            [("a", 0, "one"), ("b", 0, "two"), ("a", 3, "!"), ("b", 3, "?")],
            [("t", 5, "late"), ("t", 0, "start")],
        ]
        for c in cases { XCTAssertEqual(merged(c, queued: true), merged(c, queued: false), "\(c)") }
    }

    func testAPieceThatCannotJoinSendsTheWaitingOneFirst() {
        var q = DeltaQueue()
        _ = q.add("t", at: 0, text: "abc")
        XCTAssertEqual(q.add("t", at: 9, text: "x"), [DeltaQueue.Piece(id: "t", at: 0, text: "abc", units: 3)])
        XCTAssertEqual(q.take(), [DeltaQueue.Piece(id: "t", at: 9, text: "x", units: 1)])
    }

    // `tasks` with the change inline (`?list=`, server/mobilestream.ts): read off the main actor, taken only onto the
    // list it starts from.
    func testTasksCarryTheChangeInline() throws {
        let data = #"{"etag":"W/\"b\"","from":"W/\"a\"","changed":[{"id":"t1","title":"T","cwd":"/tmp","status":"input","busy":false,"pending":null,"updatedAt":2}],"gone":["t2"]}"#
        let change = try XCTUnwrap(ListChange.parse(data))
        XCTAssertEqual(change.etag, #"W/"b""#)
        XCTAssertEqual(change.changed.map(\.id), ["t1"])
        XCTAssertEqual(change.gone, ["t2"])
        XCTAssertEqual(StreamEvent.parse(SSEParser.Event(event: "tasks", data: data)), .tasks(change))
        XCTAssertEqual(StreamEvent.parse(SSEParser.Event(event: "tasks", data: "{}")), .tasks(nil), "the plain signal")
        XCTAssertEqual(StreamEvent.parse(SSEParser.Event(event: "tasks", data: #"{"etag":1}"#)), .tasks(nil), "unreadable: the list loads")
        XCTAssertTrue(Store.takesChange(change, etag: #"W/"a""#, loading: false))
        XCTAssertTrue(Store.takesChange(change, etag: #""a""#, loading: false), "weak and strong forms of one tag")
        XCTAssertFalse(Store.takesChange(change, etag: #"W/"c""#, loading: false), "another list: it loads")
        XCTAssertFalse(Store.takesChange(change, etag: #"W/"a""#, loading: true), "a load on its way")
        XCTAssertEqual(LiveStream.path(watching: nil, list: nil), "/api/stream")
        XCTAssertEqual(LiveStream.path(watching: "t-1", list: #"W/"a""#), "/api/stream?task=t%2D1&list=W%2F%22a%22")
    }
}
