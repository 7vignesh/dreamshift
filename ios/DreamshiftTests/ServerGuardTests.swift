import XCTest
@testable import Dreamshift

/// GET /api/server-security's answer (server/securityguard.ts `guardOverview`) and the words of Server security in
/// Settings › Maintenance (ServerGuard): the same cases as Android's SecurityRulesTest.
final class ServerGuardTests: XCTestCase {
    private let now = 1_800_000_000_000.0

    private var answer: String {
        """
        {"installed": true, "guard": {
          "installed": true,
          "settings": {"mode": "full", "delayDays": 3, "rebootWindow": "04:00-06:00", "emergency": true, "pausedUntil": 0, "chosenAt": 1, "chosenBy": "td-alice"},
          "scan": {"at": \(now - 12 * 60_000), "ok": true, "errors": [], "counts": {"act": 2, "watch": 14, "info": 30, "kev": 1, "exposed": 1},
            "host": {"kernel": "6.8.0-1", "rebootRequired": false, "aptSecurity": 0, "aptOther": 4},
            "ports": [{"proto": "tcp", "port": 443, "exposure": "public", "what": "caddy"}],
            "stale": false,
            "findings": [
              {"id": "a", "kind": "host", "target": "host", "pkg": "openssl", "installed": "3.0.2", "fixed": ["3.0.3"], "severity": "CRITICAL", "cves": ["CVE-2099-1"], "cveCount": 1, "kev": ["CVE-2099-1"], "exposed": true, "why": "Public listener", "level": "act"},
              {"id": "b", "kind": "image", "target": "web", "image": "nginx:1.25", "owners": ["td-alice"], "pkg": "libxml2", "installed": "2.9", "fixed": [], "severity": "HIGH", "cves": [], "cveCount": 3, "kev": [], "exposed": false, "why": "", "level": "act", "ignored": "not used"},
              {"id": "c", "kind": "host", "target": "host", "pkg": "curl", "installed": "8", "fixed": [], "severity": "MEDIUM", "cves": [], "cveCount": 1, "kev": [], "exposed": false, "why": "", "level": "watch"}
            ]},
          "updates": {"at": 1, "on": true, "days": 3, "now": 2, "waiting": [{"pkg": "nodejs", "from": "22.1", "to": "22.2", "until": \(now)}]},
          "actions": [{"id": "x", "at": 1, "ok": true, "action": "rescan", "by": "person", "message": "Scan started"}, {"id": "y", "at": 2, "ok": false, "message": "Not allowed"}],
          "bot": {"taskId": "t-123"}
        }}
        """
    }

    private func decode(_ s: String) throws -> ServerSecurity {
        try JSONDecoder().decode(ServerSecurity.self, from: Data(s.utf8))
    }

    func testParsesTheAnswer() throws {
        let s = try decode(answer)
        let g = try XCTUnwrap(s.guardInfo)
        XCTAssertEqual(s.installed, true)
        XCTAssertTrue(g.installed)
        XCTAssertEqual(g.settings.mode, "full")
        XCTAssertEqual(g.settings.delayDays, 3)
        XCTAssertEqual(g.scan?.counts.act, 2)
        XCTAssertEqual(g.scan?.ports?.first?.port, 443)
        XCTAssertEqual(g.scan?.findings[1].ignored, "not used")
        XCTAssertEqual(g.updates?.waiting.count, 1)
        XCTAssertEqual(g.updates?.now, 2)
        XCTAssertEqual(g.bot?.taskId, "t-123")
        XCTAssertEqual(g.actions?.count, 2)
    }

    func testAServerWithoutTheRootSide() throws {
        let s = try decode(#"{"installed": false, "guard": {"installed": false, "settings": {"mode": "off"}, "scan": null, "updates": null, "actions": [], "bot": null}}"#)
        let g = try XCTUnwrap(s.guardInfo)
        XCTAssertFalse(g.installed)
        XCTAssertNil(g.scan)
        XCTAssertEqual(g.settings.delayDays, 3)
        XCTAssertEqual(g.settings.pausedUntil, 0)
    }

    func testWords() throws {
        let g = try XCTUnwrap(try decode(answer).guardInfo)
        XCTAssertEqual(ServerGuard.status(g, now: now), "Dreamshift takes care of it")
        var off = g
        off.settings.mode = "off"
        off.settings.pausedUntil = now + 1
        XCTAssertEqual(ServerGuard.status(off, now: now), "Off")
        var paused = g
        paused.settings.pausedUntil = now + 1
        XCTAssertEqual(ServerGuard.status(paused, now: now, time: { _ in "T" }), "Paused until T")
        XCTAssertEqual(ServerGuard.scanLine(g.scan, now: now), "Checked 12 min ago · 2 need action · 14 to watch")
        let late = ServerSecurity.Scan(at: now, ok: true, errors: [], counts: .init(act: 0, watch: 0), stale: true, findings: [])
        XCTAssertEqual(ServerGuard.scanLine(late, now: now), "Checked just now · nothing needs action · Scan is late")
        XCTAssertEqual(ServerGuard.scanLine(nil, now: now), "Not checked yet")
        let act = ServerGuard.actFindings(g.scan)
        XCTAssertEqual(act.map(\.id), ["a", "b"])
        XCTAssertEqual(ServerGuard.findingTitle(act[0]), "openssl · Critical · known exploited")
        XCTAssertEqual(ServerGuard.findingTitle(act[1]), "libxml2 · High")
        XCTAssertEqual(ServerGuard.findingWhere(act[1]), "web · nginx:1.25")
        XCTAssertEqual(ServerGuard.findingWhere(ServerSecurity.Finding(id: "c", kind: "image", target: "web", image: "nginx:1", images: ["nginx:1", "web:prod"], pkg: "p", severity: "HIGH", why: "", level: "act")), "web · nginx:1, web:prod")
        XCTAssertEqual(ServerGuard.waitingLine(g.updates), "1 update waits for the safety delay")
        XCTAssertEqual(ServerGuard.waitingRows(g.updates, day: { _ in "D" }), ["nodejs until D"])
        XCTAssertNil(ServerGuard.waitingLine(ServerSecurity.Updates(at: 0, on: true, now: 0, waiting: [])))
        XCTAssertEqual(ServerGuard.lastActions(g).map(ServerGuard.actionState), ["Done", "Refused"])
        let many = (0..<12).map { ServerSecurity.Finding(id: "\($0)", kind: "host", target: "host", pkg: "p", severity: "HIGH", why: "", level: "act") }
        let scan = ServerSecurity.Scan(at: now, ok: true, errors: [], counts: .init(act: 12, watch: 0), stale: false, findings: many)
        XCTAssertEqual(ServerGuard.actFindings(scan).count, 10)
        XCTAssertEqual(ServerGuard.delayLabel(1), "1 day")
        XCTAssertEqual(ServerGuard.delayLabel(7), "7 days")
    }
}
