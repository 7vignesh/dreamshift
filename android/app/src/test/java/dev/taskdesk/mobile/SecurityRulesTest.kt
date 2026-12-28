package dev.taskdesk.mobile

import dev.taskdesk.mobile.api.ServerSecurity
import dev.taskdesk.mobile.api.json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** GET /api/server-security's answer (server/securityguard.ts `guardStatus`) and the words of Server security in
 *  Settings › Maintenance (SecurityRules). */
class SecurityRulesTest {
    private val now = 1_800_000_000_000.0

    private val answer = """
        {"installed": true, "guard": {
          "installed": true,
          "settings": {"mode": "full", "delayDays": 3, "rebootWindow": "04:00-06:00", "emergency": true, "pausedUntil": 0, "chosenAt": 1, "chosenBy": "td-alice"},
          "scan": {"at": ${now - 12 * 60_000}, "ok": true, "errors": [], "counts": {"act": 2, "watch": 14, "info": 30, "kev": 1, "exposed": 1},
            "host": {"kernel": "6.8.0-1", "rebootRequired": false, "aptSecurity": 0, "aptOther": 4},
            "ports": [{"proto": "tcp", "port": 443, "exposure": "public", "what": "caddy"}],
            "stale": false,
            "findings": [
              {"id": "a", "kind": "host", "target": "host", "pkg": "openssl", "installed": "3.0.2", "fixed": ["3.0.3"], "severity": "CRITICAL", "cves": ["CVE-2099-1"], "cveCount": 1, "kev": ["CVE-2099-1"], "exposed": true, "why": "Public listener", "level": "act"},
              {"id": "b", "kind": "image", "target": "web", "image": "nginx:1.25", "owners": ["td-alice"], "pkg": "libxml2", "installed": "2.9", "fixed": [], "severity": "HIGH", "cves": [], "cveCount": 3, "kev": [], "exposed": false, "why": "", "level": "act", "ignored": "not used"},
              {"id": "c", "kind": "host", "target": "host", "pkg": "curl", "installed": "8", "fixed": [], "severity": "MEDIUM", "cves": [], "cveCount": 1, "kev": [], "exposed": false, "why": "", "level": "watch"}
            ]},
          "updates": {"at": 1, "on": true, "days": 3, "now": 2, "waiting": [{"pkg": "nodejs", "from": "22.1", "to": "22.2", "until": $now}]},
          "actions": [{"id": "x", "at": 1, "ok": true, "action": "rescan", "by": "person", "message": "Scan started"}, {"id": "y", "at": 2, "ok": false, "message": "Not allowed"}],
          "bot": {"taskId": "t-123"}
        }}
    """.trimIndent()

    @Test
    fun parsesTheAnswer() {
        val s = json.decodeFromString(ServerSecurity.serializer(), answer)
        val g = s.guard!!
        assertTrue(s.installed && g.installed)
        assertEquals("full", g.settings.mode)
        assertEquals(2, g.scan!!.counts.act)
        assertEquals(443, g.scan!!.ports.single().port)
        assertEquals("not used", g.scan!!.findings[1].ignored)
        assertEquals(1, g.updates!!.waiting.size)
        assertEquals("t-123", g.bot?.taskId)
        assertEquals(2, g.actions.size)
    }

    @Test
    fun aServerWithoutTheRootSide() {
        val s = json.decodeFromString(ServerSecurity.serializer(), """{"installed": false, "guard": {"installed": false, "settings": {"mode": "off"}, "scan": null, "updates": null, "actions": [], "bot": null}}""")
        assertEquals(false, s.guard!!.installed)
        assertNull(s.guard!!.scan)
    }

    @Test
    fun words() {
        val g = json.decodeFromString(ServerSecurity.serializer(), answer).guard!!
        assertEquals("Dreamshift takes care of it", SecurityRules.status(g, now))
        assertEquals("Off", SecurityRules.status(g.copy(settings = g.settings.copy(mode = "off", pausedUntil = now + 1)), now))
        assertEquals("Paused until T", SecurityRules.status(g.copy(settings = g.settings.copy(pausedUntil = now + 1)), now) { "T" })
        assertEquals("Checked 12 min ago · 2 need action · 14 to watch", SecurityRules.scanLine(g.scan, now))
        assertEquals("Checked just now · nothing needs action · Scan is late", SecurityRules.scanLine(ServerSecurity.Scan(at = now, stale = true), now))
        assertEquals("Not checked yet", SecurityRules.scanLine(null, now))
        val act = SecurityRules.actFindings(g.scan)
        assertEquals(listOf("a", "b"), act.map { it.id })
        assertEquals("openssl · Critical · known exploited", SecurityRules.findingTitle(act[0]))
        assertEquals("libxml2 · High", SecurityRules.findingTitle(act[1]))
        assertEquals("web · nginx:1.25", SecurityRules.findingWhere(act[1]))
        assertEquals("web · nginx:1, web:prod", SecurityRules.findingWhere(ServerSecurity.Finding(target = "web", image = "nginx:1", images = listOf("nginx:1", "web:prod"))))
        assertEquals("1 update waits for the safety delay", SecurityRules.waitingLine(g.updates))
        assertEquals(listOf("nodejs until D"), SecurityRules.waitingRows(g.updates) { "D" })
        assertNull(SecurityRules.waitingLine(ServerSecurity.Updates()))
        assertEquals(listOf("Done", "Refused"), SecurityRules.lastActions(g).map(SecurityRules::actionState))
        assertEquals(10, SecurityRules.actFindings(ServerSecurity.Scan(findings = List(12) { ServerSecurity.Finding(id = "$it", level = "act") })).size)
    }
}
