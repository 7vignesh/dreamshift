package dev.taskdesk.mobile

import dev.taskdesk.mobile.api.json
import dev.taskdesk.mobile.secure.Crypto
import dev.taskdesk.mobile.secure.Sealed
import dev.taskdesk.mobile.vault.ConnMint
import dev.taskdesk.mobile.vault.LoginMint
import dev.taskdesk.mobile.vault.LoginMintMoveTo
import dev.taskdesk.mobile.vault.MintAnswer
import dev.taskdesk.mobile.vault.MintFetch
import dev.taskdesk.mobile.vault.MintHolder
import dev.taskdesk.mobile.vault.TokenRetry
import dev.taskdesk.mobile.vault.PwKeys
import dev.taskdesk.mobile.vault.VaultPage
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.security.KeyPairGenerator
import java.security.interfaces.ECPrivateKey
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import java.util.Base64

class ConnMintTest {
    private val b64url = Base64.getUrlEncoder().withoutPadding()

    private fun makeVault(person: String, slug: String): Triple<String, ByteArray, String> {
        val kp = KeyPairGenerator.getInstance("EC").apply { initialize(ECGenParameterSpec("secp256r1")) }.generateKeyPair()
        val raw = (kp.private as ECPrivateKey).s.toByteArray().dropWhile { it == 0.toByte() }.toByteArray()
        val priv = ByteArray(32 - raw.size) + raw
        val pub = Crypto.b64(Crypto.x963(kp.public as ECPublicKey))
        val payload = JsonObject(mapOf("p" to JsonPrimitive(person), "v" to JsonPrimitive(slug), "k" to JsonPrimitive(b64url.encodeToString(priv)))).toString()
        val token = "tdv_" + b64url.encodeToString(payload.toByteArray())
        return Triple(token, priv, pub)
    }

    private val dummyKeep = Sealed(2, "AAAA", "BBBB", "0000-0000-0000-0000")

    // web/connmint.cases.json (the test resources include web/): the same cases as electron/connmint.test.cjs and the
    // iPhone's ConnMintTests.
    private val cases = json.parseToJsonElement(javaClass.classLoader!!.getResource("connmint.cases.json")!!.readText()).jsonObject
    private fun list(k: String) = cases[k]!!.jsonArray.map { it.jsonObject }
    private fun asJson(b: JsonObject) = JsonObject(b + ("files" to JsonArray((b["files"] as? JsonArray ?: JsonArray(emptyList())).map { f ->
        val o = f.jsonObject
        JsonObject(o + ("content" to json.parseToJsonElement(o["content"]!!.jsonPrimitive.content)))
    })))

    @Test
    fun casesCompatDateAndClearRotate() {
        assertEquals(java.time.Instant.parse(cases["compatUntil"]!!.jsonPrimitive.content).toEpochMilli(), ConnMint.CLAIM_MINT_COMPAT_UNTIL)
        for (c in list("clearRotate")) {
            val at = java.time.Instant.parse(c["at"]!!.jsonPrimitive.content).toEpochMilli()
            assertEquals(c["name"]!!.jsonPrimitive.content, c["expect"]!!.jsonPrimitive.booleanOrNull, ConnMint.clearRotate(c["oldServer"]!!.jsonPrimitive.booleanOrNull!!, at))
        }
    }

    @Test
    fun casesRotate() {
        for (c in list("rotate")) {
            val next = ConnMint.rotate(c["bundle"]!!.jsonObject, ConnMint.RefreshResult("AT", 1, null, c["refreshToken"]!!.jsonPrimitive.content), c["clear"]!!.jsonPrimitive.booleanOrNull!!)
            assertEquals(c["name"]!!.jsonPrimitive.content, asJson(c["expect"]!!.jsonObject), asJson(next))
        }
    }

    @Test
    fun casesClaimed() {
        for (c in list("claimed")) {
            val name = c["name"]!!.jsonPrimitive.content
            val shown = json.decodeFromJsonElement(LoginMint.serializer(), c["shown"]!!)
            val fresh = c["fresh"]?.takeIf { it !is kotlinx.serialization.json.JsonNull }?.let { json.decodeFromJsonElement(LoginMint.serializer(), it) }
            val e = c["expect"]?.takeIf { it !is kotlinx.serialization.json.JsonNull }?.jsonObject
            if (e == null) {
                try {
                    ConnMint.claimed(shown, fresh)
                    fail(name)
                } catch (_: IllegalStateException) {}
            } else {
                val (mint, moved) = ConnMint.claimed(shown, fresh)
                assertEquals(name, e["vault"]!!.jsonPrimitive.content, mint.vault)
                assertEquals(name, e["item"]!!.jsonPrimitive.content, mint.item)
                assertEquals(name, e["moved"]!!.jsonPrimitive.booleanOrNull, moved)
            }
        }
    }

    @Test
    fun publicKeyFromPrivateMatchesKeyPairGenerator() {
        val (_, priv, expectedPub) = makeVault("alice", "connector-sign-ins")
        assertEquals(expectedPub, Crypto.publicKeyFromPrivate(priv))
    }

    @Test
    fun httpsUrlRejectsInsecureAndCredentials() {
        assertNotNull(ConnMint.httpsUrl("https://oauth2.googleapis.com/token"))
        assertNull(ConnMint.httpsUrl("http://oauth2.googleapis.com/token"))
        assertNull(ConnMint.httpsUrl("https://user:pass@example.com/token"))
        assertNull(ConnMint.httpsUrl("ftp://example.com/token"))
    }

    @Test
    fun olderServerWritesTheTokenFileTooAndKeepsItOnRemint() = runBlocking {
        val (token, _, pub) = makeVault("alice", "connector-sign-ins")
        val item = "aaaaaaaaaaaaaaaaaaaaaaaaaa"
        val file = JsonPrimitive("""{"refresh_token":"RT-1","token":"OLD"}""")
        val bundle = json.parseToJsonElement(
            """{"v":1,"files":[{"env":"WORKSPACE_MCP_CREDENTIALS_DIR","content":$file}],"mint":{"kind":"oauth","tokenUrl":"https://login.provider.example/token","clientId":"cid-1","refreshToken":"RT-1"}}""",
        ).jsonObject
        val box = PwKeys.sealField(pub, "alice", "connector-sign-ins", item, "value", bundle.toString())
        val mint = LoginMint("connector-sign-ins", item, box, dummyKeep, "Google (alice)")
        var n = 0
        // The provider rotates the refresh token at every refresh.
        val fetch: MintFetch = { _, _ -> n++; MintAnswer(200, """{"access_token":"AT-$n","expires_in":3600,"refresh_token":"RT-${n + 1}"}""") }
        fun opened(a: Map<String, Any?>): JsonObject {
            @Suppress("UNCHECKED_CAST")
            val r = a["resealed"] as Map<String, Any?>
            val s = Sealed((r["v"] as Number).toInt(), r["epk"] as String, r["box"] as String, r["kid"] as String)
            return json.parseToJsonElement(PwKeys.openField(PwKeys.parse(token), pub, item, "value", s)).jsonObject
        }
        fun fileRt(b: JsonObject) = json.parseToJsonElement(b["files"]!!.jsonArray[0].jsonObject["content"]!!.jsonPrimitive.content).jsonObject["refresh_token"]?.jsonPrimitive?.content
        // The claim brought no sign-in (an older server), before CLAIM_MINT_COMPAT_UNTIL.
        val clear = ConnMint.clearRotate(true, 1_798_761_600_000L)
        assertTrue(clear)
        val res = ConnMint.mintFromAsk("alice", mint, token, clear = clear, fetch = fetch, now = 1_000_000L)
        val first = opened(res.answer)
        assertEquals("RT-2", first["mint"]!!.jsonObject["refreshToken"]!!.jsonPrimitive.content)
        assertEquals("RT-2", fileRt(first))
        val held = res.held!!
        assertTrue(held.clear)
        val second = opened(ConnMint.mintHeld(held, fetch = fetch, now = 2_000_000L))
        assertEquals("RT-3", second["mint"]!!.jsonObject["refreshToken"]!!.jsonPrimitive.content)
        assertEquals("the remint makes the same choice", "RT-3", fileRt(second))
    }

    @Test
    fun mintRefreshRotationAndRemint() = runBlocking {
        val (token, _, pub) = makeVault("alice", "connector-sign-ins")
        val item = "aaaaaaaaaaaaaaaaaaaaaaaaaa"
        val bundle = JsonObject(
            mapOf(
                "v" to JsonPrimitive(1),
                "def" to JsonPrimitive("abcd1234"),
                "logins" to JsonObject(mapOf("refreshToken" to JsonPrimitive("RT-1"), "accessToken" to JsonPrimitive("OLD"))),
                "files" to JsonArray(
                    listOf(
                        JsonObject(
                            mapOf(
                                "env" to JsonPrimitive("WORKSPACE_MCP_CREDENTIALS_DIR"),
                                "content" to JsonPrimitive("""{"refresh_token":"RT-1","token":"OLD"}"""),
                            ),
                        ),
                    ),
                ),
                "mint" to JsonObject(
                    mapOf(
                        "kind" to JsonPrimitive("oauth"),
                        "tokenUrl" to JsonPrimitive("https://login.provider.example/token"),
                        "clientId" to JsonPrimitive("cid-1"),
                        "refreshToken" to JsonPrimitive("RT-1"),
                        "scope" to JsonPrimitive("mail.read"),
                        "account" to JsonPrimitive("alice@example.com"),
                    ),
                ),
            ),
        )
        val box = PwKeys.sealField(pub, "alice", "connector-sign-ins", item, "value", bundle.toString())
        val mint = LoginMint("connector-sign-ins", item, box, dummyKeep, "Google (alice)")

        val seenRts = mutableListOf<String>()
        val fetch: MintFetch = { _, form ->
            seenRts += form["refresh_token"].orEmpty()
            if (seenRts.size == 1) MintAnswer(200, """{"access_token":"AT-1","expires_in":3600,"refresh_token":"RT-2"}""")
            else MintAnswer(200, """{"access_token":"AT-2","expires_in":1800}""")
        }

        val res = ConnMint.mintFromAsk("alice", mint, token, fetch = fetch, now = 1_000_000L)
        @Suppress("UNCHECKED_CAST")
        val minted = res.answer["minted"] as Map<String, Any?>
        assertEquals("AT-1", minted["accessToken"])
        assertEquals("alice@example.com", minted["account"])
        assertEquals("abcd1234", res.answer["def"])
        assertEquals(listOf("RT-1"), seenRts)

        // Resealed box opens with the vault key and carries the rotated refresh token.
        @Suppress("UNCHECKED_CAST")
        val resealedMap = res.answer["resealed"] as Map<String, Any?>
        val resealed = Sealed(
            (resealedMap["v"] as Number).toInt(),
            resealedMap["epk"] as String,
            resealedMap["box"] as String,
            resealedMap["kid"] as String,
        )
        val again = json.parseToJsonElement(PwKeys.openField(PwKeys.parse(token), pub, item, "value", resealed)).jsonObject
        assertEquals("RT-2", again["mint"]?.jsonObject?.get("refreshToken")?.jsonPrimitive?.content)
        // A newer server: only the mint part changes, the kit writes the sign-in when it goes back in the clear.
        assertEquals("RT-1", again["logins"]?.jsonObject?.get("refreshToken")?.jsonPrimitive?.content)

        // Remint uses the rotated refresh token and does not reseal when provider doesn't rotate again.
        val held = res.held!!
        val re = ConnMint.mintHeld(held, fetch = fetch, now = 2_000_000L)
        @Suppress("UNCHECKED_CAST")
        assertEquals("AT-2", (re["minted"] as Map<String, Any?>)["accessToken"])
        assertNull(re["resealed"])
        assertEquals(listOf("RT-1", "RT-2"), seenRts)
    }

    @Test
    fun signInSealedWithoutMintBuildsItFromTheTokenFileAndResealsIt() = runBlocking {
        // As seals before the device minted left it: no `mint`, only the kit's Google token file with its client.
        val (token, _, pub) = makeVault("alice", "connector-sign-ins")
        val item = "cccccccccccccccccccccccccc"
        val file = """{"token":"OLD","refresh_token":"RT-old","token_uri":"https://login.provider.example/token","client_id":"cid-g","client_secret":"cs-g","scopes":["mail.read","mail.send"]}"""
        val bundle = JsonObject(
            mapOf(
                "v" to JsonPrimitive(1),
                "def" to JsonPrimitive("abcd1234"),
                "files" to JsonArray(
                    listOf(
                        JsonObject(
                            mapOf(
                                "env" to JsonPrimitive("WORKSPACE_MCP_CREDENTIALS_DIR"),
                                "name" to JsonPrimitive("alice@example.com.json"),
                                "content" to JsonPrimitive(file),
                            ),
                        ),
                    ),
                ),
            ),
        )
        val box = PwKeys.sealField(pub, "alice", "connector-sign-ins", item, "value", bundle.toString())
        val mint = LoginMint("connector-sign-ins", item, box, dummyKeep, "Google (alice)")

        var seenUrl = ""
        var seenForm: Map<String, String> = emptyMap()
        val fetch: MintFetch = { url, form ->
            seenUrl = url
            seenForm = form
            MintAnswer(200, """{"access_token":"AT-1","expires_in":3600}""")
        }
        val res = ConnMint.mintFromAsk("alice", mint, token, fetch = fetch, now = 1_000_000L)
        @Suppress("UNCHECKED_CAST")
        val minted = res.answer["minted"] as Map<String, Any?>
        assertEquals("AT-1", minted["accessToken"])
        assertEquals("alice@example.com", minted["account"])
        assertEquals("https://login.provider.example/token", seenUrl)
        assertEquals("RT-old", seenForm["refresh_token"])
        assertEquals("cid-g", seenForm["client_id"])
        assertEquals("cs-g", seenForm["client_secret"])

        // Sealed again with its new mint part, so the next approval does not need the fallback.
        @Suppress("UNCHECKED_CAST")
        val resealedMap = res.answer["resealed"] as Map<String, Any?>
        val resealed = Sealed(
            (resealedMap["v"] as Number).toInt(),
            resealedMap["epk"] as String,
            resealedMap["box"] as String,
            resealedMap["kid"] as String,
        )
        val again = json.parseToJsonElement(PwKeys.openField(PwKeys.parse(token), pub, item, "value", resealed)).jsonObject
        val m = again["mint"]!!.jsonObject
        assertEquals("oauth", m["kind"]?.jsonPrimitive?.content)
        assertEquals("RT-old", m["refreshToken"]?.jsonPrimitive?.content)
        assertEquals("mail.read mail.send", m["scope"]?.jsonPrimitive?.content)

        // A bundle with nothing to refresh with still says so.
        val bare = JsonObject(mapOf("files" to JsonArray(listOf(JsonObject(mapOf("env" to JsonPrimitive("WORKSPACE_MCP_CREDENTIALS_DIR"), "content" to JsonPrimitive("""{"token":"x"}""")))))))
        assertNull(ConnMint.mintOfBundle(bare))
    }

    @Test
    fun moveToResealsIntoTargetVaultAndRevealReturnsBundle() = runBlocking {
        val (oldToken, _, oldPub) = makeVault("alice", "keys-asks-you")
        val (newToken, _, newPub) = makeVault("alice", "connector-sign-ins")
        val oldItem = "aaaaaaaaaaaaaaaaaaaaaaaaaa"
        val newItem = "bbbbbbbbbbbbbbbbbbbbbbbbbb"
        val bundle = JsonObject(
            mapOf(
                "v" to JsonPrimitive(1),
                "def" to JsonPrimitive("def1"),
                "mint" to JsonObject(mapOf("kind" to JsonPrimitive("static"), "accessToken" to JsonPrimitive("STATIC-1"))),
            ),
        )
        val box = PwKeys.sealField(oldPub, "alice", "keys-asks-you", oldItem, "value", bundle.toString())

        val moveMint = LoginMint("keys-asks-you", oldItem, box, dummyKeep, "Slack", LoginMintMoveTo("connector-sign-ins", newItem, dummyKeep))
        val moved = ConnMint.mintFromAsk("alice", moveMint, oldToken, newToken, now = 1_000_000L)
        @Suppress("UNCHECKED_CAST")
        assertEquals("STATIC-1", (moved.answer["minted"] as Map<String, Any?>)["accessToken"])
        @Suppress("UNCHECKED_CAST")
        val resealedMap = moved.answer["resealed"] as Map<String, Any?>
        val resealed = Sealed((resealedMap["v"] as Number).toInt(), resealedMap["epk"] as String, resealedMap["box"] as String, resealedMap["kid"] as String)
        val opened = json.parseToJsonElement(PwKeys.openField(PwKeys.parse(newToken), newPub, newItem, "value", resealed)).jsonObject
        assertEquals("def1", opened["def"]?.jsonPrimitive?.content)

        val revealMint = LoginMint("keys-asks-you", oldItem, box, dummyKeep, "Slack", reveal = true)
        val rev = ConnMint.mintFromAsk("alice", revealMint, oldToken, now = 1_000_000L)
        assertNull(rev.held)
        assertTrue((rev.answer["revealed"] as String).contains("STATIC-1"))
    }

    // When a refresh is tried again (TokenRetry.kt): the cases of shared/oauth/tokenretry.cases.json, the same as
    // kit/test/tokenretry.test.mjs and the iPhone's ConnMintTests.

    private val retryCases = json.parseToJsonElement(javaClass.classLoader!!.getResource("tokenretry.cases.json")!!.readText()).jsonObject

    @Test
    fun tokenRetrySharedCases() {
        for (c in retryCases["failure"]!!.jsonArray.map { it.jsonObject }) {
            val i = c["in"]!!.jsonObject
            val f = TokenRetry.Failure(
                status = (i["status"] as? JsonPrimitive)?.intOrNull,
                error = (i["error"] as? JsonPrimitive)?.contentOrNull,
                network = (i["network"] as? JsonPrimitive)?.booleanOrNull ?: false,
            )
            assertEquals(c["name"]!!.jsonPrimitive.content, c["kind"]!!.jsonPrimitive.content, TokenRetry.kind(f).id)
        }
        for (c in retryCases["wait"]!!.jsonArray.map { it.jsonObject }) {
            val got = TokenRetry.wait(
                c["tries"]!!.jsonPrimitive.intOrNull ?: 0,
                (c["retryAfter"] as? JsonPrimitive)?.contentOrNull,
                (c["elapsedMs"] as? JsonPrimitive)?.longOrNull ?: 0L,
            )
            assertEquals(c["name"]!!.jsonPrimitive.content, (c["ms"] as? JsonPrimitive)?.longOrNull, got)
        }
        for (c in retryCases["text"]!!.jsonArray.map { it.jsonObject }) {
            val kind = TokenRetry.Kind.values().first { it.id == c["kind"]!!.jsonPrimitive.content }
            assertEquals(c["text"]!!.jsonPrimitive.content, TokenRetry.text(kind, c["why"]!!.jsonPrimitive.content))
        }
    }

    private val googleMint = JsonObject(
        mapOf(
            "kind" to JsonPrimitive("oauth"),
            "tokenUrl" to JsonPrimitive("https://oauth2.example.com/token"),
            "clientId" to JsonPrimitive("cid"),
            "refreshToken" to JsonPrimitive("RT-1"),
        ),
    )

    @Test
    fun providerBlipIsTriedAgain() = runBlocking {
        var calls = 0
        val slept = mutableListOf<Long>()
        val fetch: MintFetch = { _, _ ->
            calls++
            if (calls == 1) MintAnswer(500, """{"error":"internal_failure"}""")
            else MintAnswer(200, """{"access_token":"AT-1","expires_in":3600}""")
        }
        val got = ConnMint.refresh(googleMint, fetch = fetch, now = 1000L, sleep = { slept += it })
        assertEquals("AT-1", got.accessToken)
        assertEquals(2, calls)
        assertEquals(listOf(500L), slept)
    }

    @Test
    fun lastingOutageAndRefusals() = runBlocking {
        var calls = 0
        val down: MintFetch = { _, _ -> calls++; MintAnswer(503, """{"error":"temporarily_unavailable"}""") }
        try {
            ConnMint.refresh(googleMint, fetch = down, sleep = {})
            fail("an outage must fail")
        } catch (e: IllegalStateException) {
            assertEquals("The provider had a temporary problem (temporarily_unavailable). Try again in a moment.", e.message)
        }
        assertEquals(3, calls)
        calls = 0
        val gone: MintFetch = { _, _ -> calls++; MintAnswer(400, """{"error":"invalid_grant"}""") }
        try {
            ConnMint.refresh(googleMint, fetch = gone, sleep = {})
            fail("an ended sign-in must fail")
        } catch (e: IllegalStateException) {
            assertTrue(e.message!!.contains("sign the connector in again"))
        }
        assertEquals(1, calls)
    }
}
