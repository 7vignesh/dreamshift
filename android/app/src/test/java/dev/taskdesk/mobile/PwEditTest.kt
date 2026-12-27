package dev.taskdesk.mobile

import dev.taskdesk.mobile.vault.PwEdit
import dev.taskdesk.mobile.vault.PwItem
import dev.taskdesk.mobile.vault.PwSecrets
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** New login and Edit on the phone: only changed fields go, sealed; null deletes; urls only when changed. */
class PwEditTest {
    private val seal: (String, String) -> Map<String, Any?> = { f, v -> mapOf("sealed" to "$f=$v") }

    @Test fun newLogin() {
        val b = PwEdit.body("v1", "id1", null, " GitHub ", "https://github.com", emptyMap(),
            mapOf("username" to "alice", "password" to "pw", "otp" to "", "notes" to ""), seal)
        assertEquals("v1", b["vault"])
        assertEquals("id1", b["id"])
        assertEquals("GitHub", b["title"])
        assertEquals("login", b["kind"])
        assertEquals(listOf("https://github.com"), b["urls"])
        assertEquals(mapOf("username" to mapOf("sealed" to "username=alice"), "password" to mapOf("sealed" to "password=pw")), b["fields"])
    }

    @Test fun editSendsOnlyChanges() {
        val item = PwItem(id = "id1", title = "GitHub", urls = listOf("https://github.com"))
        val was = PwEdit.values(PwSecrets(username = "alice", password = "old", notes = "n"))
        val b = PwEdit.body("v1", "id1", item, "GitHub", "https://github.com", was,
            mapOf("username" to "alice", "password" to "new", "otp" to "", "notes" to ""), seal)
        assertEquals(mapOf("password" to mapOf("sealed" to "password=new"), "notes" to null), b["fields"])
        assertFalse("no kind on a change", b.containsKey("kind"))
        assertFalse("urls only when the website changed", b.containsKey("urls"))
        val moved = PwEdit.body("v1", "id1", item, "GitHub", "", was, was, seal)
        assertEquals(emptyList<String>(), moved["urls"])
        assertEquals(emptyMap<String, Any?>(), moved["fields"])
    }

    @Test fun editPreservesSecondaryUrls() {
        val item = PwItem(id = "id1", title = "Example", urls = listOf("https://a.example", "https://auth.a.example", "androidapp://com.a"))
        val edited = PwEdit.body("v1", "id1", item, "Example", "https://login.a.example", emptyMap(), emptyMap(), seal)
        assertEquals(listOf("https://login.a.example", "https://auth.a.example", "androidapp://com.a"), edited["urls"])
    }

    @Test fun generate() {
        repeat(200) {
            val s = PwEdit.generate()
            assertEquals(24, s.length)
            assertTrue(s.any { it in "abcdefghijkmnopqrstuvwxyz" } && s.any { it in "ABCDEFGHJKLMNPQRSTUVWXYZ" } && s.any { it in "23456789" } && s.any { it in "-_.!@#%+=" })
            assertFalse("no look-alikes", s.any { it in "lIO01" })
        }
    }

    @Test fun title() {
        assertEquals("Mine", PwEdit.title(" Mine ", "https://x.com", "a"))
        assertEquals("github.com", PwEdit.title("", "https://www.github.com/login", "a"))
        assertEquals("alice", PwEdit.title("", "", "alice"))
    }

    @Test fun cardLikeTheServer() {
        val c = PwEdit.cardOf("4242 4242 4242 4242", " Alice ", "3/30", "12a3", "10115")!!
        assertEquals(dev.taskdesk.mobile.vault.PwCard(name = "Alice", number = "4242424242424242", expMonth = "03", expYear = "2030", cvc = "123", zip = "10115"), c)
        assertEquals("""{"number":"4242424242424242","name":"Alice","expMonth":"03","expYear":"2030","cvc":"123","zip":"10115"}""", PwEdit.cardJson(c))
        assertEquals("03/2030", PwEdit.expOf(c))
        assertEquals("03/30", PwEdit.expText(c))
        assertEquals(null, PwEdit.cardOf("", "x", "", "", ""))
        assertTrue(runCatching { PwEdit.cardOf("4242", "", "", "", "") }.isFailure)
        val noExp = PwEdit.cardOf("4242424242424242", "", "", "", "")!!
        assertEquals(null, noExp.expMonth)
        assertEquals("""{"number":"4242424242424242"}""", PwEdit.cardJson(noExp))
        // An expiry it cannot read is asked for again, not saved half ("13/30" kept only the year before).
        assertEquals(
            "Type the expiry as MM/YY too: the card is saved as a whole.",
            runCatching { PwEdit.cardOf("4242424242424242", "", "13/30", "", "") }.exceptionOrNull()?.message,
        )
    }

    /** Every case of web/cardexp.cases.json (the web's pwcard.test.ts and the iPhone's CardExpiryTests run them too). */
    @Test fun cardExpiryLikeTheWeb() {
        val cases = kotlinx.serialization.json.Json.parseToJsonElement(javaClass.classLoader!!.getResource("cardexp.cases.json")!!.readText())
            .jsonObject["cases"]!!.jsonArray.map { it.jsonObject }
        assertTrue(cases.isNotEmpty())
        for (c in cases) {
            val exp = c["exp"]!!.jsonPrimitive.content
            val saved = c["saved"]!!.jsonPrimitive.contentOrNull
            val got = PwEdit.expiryOf(exp)?.let { (m, y) -> if (m == null) "" else "$m/$y" }
            assertEquals(exp, saved, got)
            val card = runCatching { PwEdit.cardOf("4111111111111111", "", exp, "", "") }
            if (saved == null) assertTrue(exp, card.isFailure)
            else assertEquals(exp, saved, card.getOrThrow()?.let { PwEdit.expOf(it) } ?: "")
        }
    }

    @Test fun newCardAndNoteWithFolder() {
        val c = PwEdit.cardOf("4242424242424242", "", "12/31", "", "")
        val b = PwEdit.body("v1", "id1", null, "Visa", "", emptyMap(), emptyMap(), seal, kind = "card", folder = " Work ", card = c)
        assertEquals("card", b["kind"])
        assertEquals("Work", b["folder"])
        assertEquals("4242", b["last4"])
        assertEquals("12/2031", b["exp"])
        assertFalse(b.containsKey("urls"))
        assertEquals(setOf("card"), (b["fields"] as Map<*, *>).keys)
        // The same card again: nothing sealed, no list fields.
        val same = PwEdit.body("v1", "id1", PwItem(id = "id1", kind = "card", title = "Visa", folder = "Work"), "Visa", "", emptyMap(), emptyMap(), seal, folder = "Work", card = c, wasCard = c)
        assertEquals(emptyMap<String, Any?>(), same["fields"])
        assertFalse(same.containsKey("folder") || same.containsKey("last4"))
        val note = PwEdit.body("v1", "id2", null, PwEdit.titleFor("note", "", "", "", null, "Door code\n1234"), "", emptyMap(), mapOf("notes" to "Door code\n1234"), seal, kind = "note")
        assertEquals("Door code", note["title"])
        assertEquals("note", note["kind"])
        // Taking a folder away sends it empty.
        assertEquals("", PwEdit.body("v1", "id1", PwItem(id = "id1", folder = "Old"), "x", "", emptyMap(), emptyMap(), seal, folder = "")["folder"])
    }

    @Test fun passkeyKeepsItsSiteAndKey() {
        val pk = PwItem(id = "p1", kind = "passkey", title = "GitHub", urls = listOf("https://github.com"))
        val b = PwEdit.body("v1", "p1", pk, "GitHub (work)", "", mapOf("notes" to ""), mapOf("notes" to "2nd key"), seal, folder = "Work")
        assertFalse("a passkey's site never changes here", b.containsKey("urls"))
        assertFalse(b.containsKey("kind"))
        assertEquals(setOf("notes"), (b["fields"] as Map<*, *>).keys)
    }

    @Test fun moveSealsEveryFieldForTheTarget() {
        val it = PwItem(id = "old", kind = "card", title = "Visa", urls = emptyList(), folder = "Bank", last4 = "4242", exp = "12/2031")
        val b = PwEdit.moveBody("protected", "new", it, mapOf("card" to "{}", "notes" to "n", "otp" to "")) { f, v -> mapOf("sealed" to "$f=$v") }
        assertEquals("protected", b["vault"]); assertEquals("new", b["id"]); assertEquals("card", b["kind"])
        assertEquals("Bank", b["folder"]); assertEquals("4242", b["last4"]); assertEquals("12/2031", b["exp"])
        assertEquals(mapOf("card" to mapOf("sealed" to "card={}"), "notes" to mapOf("sealed" to "notes=n")), b["fields"])
    }
}
