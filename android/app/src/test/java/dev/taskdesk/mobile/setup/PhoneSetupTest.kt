package dev.taskdesk.mobile.setup

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/** The pure parts of the phone's server setup (PhoneSetupRules, Checklist, Onboarding; docs/phone-setup.md). */
class PhoneSetupTest {
    private fun obj(text: String) = Json.parseToJsonElement(text) as JsonObject

    @Test fun engineTextsGoOutAsKeyAndValues() {
        val m = obj("""{"busy":"Reading your Hetzner account…","busyKey":"Reading your {provider} account…","busyVars":{"provider":"Hetzner"},
            "error":"Paste the whole API token.","errorKey":"Paste the whole API token.","errorVars":{}}""")
        val (key, vars) = PhoneSetupRules.engineKey(m, "busy")
        assertEquals("Reading your {provider} account…", key)
        assertEquals(listOf("provider" to "Hetzner"), vars.toList())
        val german = mapOf("Reading your {provider} account…" to "Dein {provider}-Konto wird gelesen…")
        assertEquals("Dein Hetzner-Konto wird gelesen…", dev.taskdesk.mobile.translate(dev.taskdesk.mobile.Lang.DE, key, german, *vars))
        assertEquals("Reading your Hetzner account…", dev.taskdesk.mobile.translate(dev.taskdesk.mobile.Lang.EN, key, german, *vars))
        assertEquals("Paste the whole API token.", PhoneSetupRules.engineKey(m, "error").first)
        // An older engine sends only the English: it is the key, no values.
        val old = obj("""{"busy":"Starting"}""")
        assertEquals("Starting", PhoneSetupRules.engineKey(old, "busy").first)
        assertEquals(0, PhoneSetupRules.engineKey(old, "busy").second.size)
        assertEquals("", PhoneSetupRules.engineKey(old, "error").first)
    }

    @Test fun onlyHttpsLeavesThePhone() {
        assertTrue(PhoneSetupRules.httpsOnly("https://api.hetzner.cloud/v1/servers"))
        assertTrue(PhoneSetupRules.httpsOnly("  HTTPS://relay.example.com/s/abc "))
        assertFalse(PhoneSetupRules.httpsOnly("http://api.hetzner.cloud/v1/servers"))
        assertFalse(PhoneSetupRules.httpsOnly("file:///etc/passwd"))
        assertFalse(PhoneSetupRules.httpsOnly("https:///nohost"))
        assertFalse(PhoneSetupRules.httpsOnly("https://user:pw@example.com/"))
        assertFalse(PhoneSetupRules.httpsOnly("javascript:alert(1)"))
        assertFalse(PhoneSetupRules.httpsOnly("not a url"))
        assertTrue(PhoneSetupRules.hasBody("POST"))
        assertFalse(PhoneSetupRules.hasBody("GET"))
        assertFalse(PhoneSetupRules.hasBody("HEAD"))
    }

    private val failed = obj(
        """{"phase":"failed","title":"The setup stopped: Install (10 to 15 minutes)","body":"apt failed",
        "steps":[{"id":"start","label":"The server started","status":"done","text":""},
                 {"id":"install","label":"Install (10 to 15 minutes)","status":"failed","text":"apt failed"},
                 {"id":"join","label":"Your join code","status":"pending","text":""}],
        "server":{"ip":"192.0.2.10","meshHost":"192-0-2-10.sslip.io","providerName":"Hetzner"},
        "log":["one","two","three"],"fix":null,"error":""}""",
    )

    @Test fun aRentRefusedAtThePlanStepIsAFailedRent() {
        fun m(s: String) = Json.parseToJsonElement(s) as JsonObject
        assertTrue(PhoneSetupRules.rentFailed(m("""{"step":"failed","error":"x"}""")))
        assertTrue(PhoneSetupRules.rentFailed(m("""{"step":"plan","error":"Hetzner: Primary IP limit reached."}""")))
        assertFalse(PhoneSetupRules.rentFailed(m("""{"step":"plan","error":""}""")))
        assertFalse(PhoneSetupRules.rentFailed(m("""{"step":"creating","creating":true}""")))
        assertFalse(PhoneSetupRules.rentFailed(m("""{"step":"plan","error":"x","creating":true}""")))
    }

    @Test fun progressAndCopy() {
        assertEquals(1f / 3f, PhoneSetupRules.progress(failed), 0.0001f)
        assertEquals(0f, PhoneSetupRules.progress(obj("""{"steps":[]}""")), 0f)
        assertTrue(PhoneSetupRules.offersCopy(failed))
        assertFalse(PhoneSetupRules.offersCopy(obj("""{"phase":"running","fix":null}""")))
        assertTrue(PhoneSetupRules.offersCopy(obj("""{"phase":"running","fix":{"name":"Hetzner","text":"Open them","ports":"443/tcp"}}""")))
        val text = PhoneSetupRules.agentCopy(failed, tail = 2)
        assertTrue(text, text.startsWith("Dreamshift server setup (phone app): failed"))
        assertTrue(text, text.contains("Failed step: Install (10 to 15 minutes) (apt failed)"))
        assertTrue(text, text.contains("Server: 192.0.2.10 Hetzner"))
        assertTrue(text, text.endsWith("Log:\ntwo\nthree"))
        assertFalse(text, text.contains("one\n"))
        val fixed = PhoneSetupRules.agentCopy(obj("""{"phase":"running","steps":[],"fix":{"name":"Hetzner","text":"Open them.","ports":"443/tcp"},"log":[]}"""))
        assertTrue(fixed, fixed.contains("Firewall (Hetzner): Open them. Ports: 443/tcp"))
    }

    @Test fun checklistAndTour() {
        assertTrue(Checklist.open("todo"))
        assertTrue(Checklist.open("running"))
        assertFalse(Checklist.open("done"))
        assertTrue(Checklist.muted("declined"))
        // The top bar's ring and "3/13" count as the web does: not-applicable and turned-down items left out.
        assertEquals(1 to 3, Checklist.progress(listOf("done", "todo", "skipped", "declined", "na")))
        assertTrue(Checklist.muted("skipped"))
        assertFalse(Checklist.muted("todo"))
        assertFalse(Checklist.shown("na"))
        assertTrue(Checklist.shown("skipped"))
        assertEquals(listOf("hello", "use", "model", "github", "intro"), Onboarding.STEPS)
        // The tour's steps as the wizard's screens: use is part of P1.
        assertEquals("hello", Onboarding.screenOf("use"))
        assertEquals("model", Onboarding.screenOf("model"))
        assertEquals("intro", Onboarding.screenOf("intro"))
        assertEquals(null, Onboarding.screenOf("install"))
        assertEquals(null, Onboarding.screenOf(null))
    }

    @Test fun theBridgeAnswersUnderTheNewAndTheOldName() {
        // DreamshiftAndroid is the name; TaskdeskAndroid stays until 2027-06-30 for a page that still calls it.
        assertEquals(listOf("DreamshiftAndroid", "TaskdeskAndroid"), SETUP_BRIDGES)
        // The bundled page posts to one of them.
        val bundle = listOf(File("src/main/assets/phonesetup.bundle.js"), File("app/src/main/assets/phonesetup.bundle.js")).first { it.isFile }.readText()
        assertTrue(SETUP_BRIDGES.any { "root.$it" in bundle })
    }
}
