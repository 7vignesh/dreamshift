package dev.taskdesk.mobile.vault

import dev.taskdesk.mobile.api.Api
import dev.taskdesk.mobile.api.json
import dev.taskdesk.mobile.secure.Crypto
import dev.taskdesk.mobile.secure.Sealed
import dev.taskdesk.mobile.tr
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.FormBody
import okhttp3.OkHttpClient
import okhttp3.Request
import java.net.URL
import java.util.concurrent.TimeUnit

/** A sealed connector's sign-in in a login request (server/sitelogins.ts `mintAskOf`, electron/connmint.cjs). */
@Serializable
data class LoginMintMoveTo(val vault: String, val item: String, val keep: Sealed)

@Serializable
data class LoginMint(
    val vault: String,
    val item: String,
    val box: Sealed,
    val keep: Sealed,
    val name: String = "",
    val moveTo: LoginMintMoveTo? = null,
    val reveal: Boolean? = null,
)

/** One answer of the token endpoint: its status, its body and its Retry-After (TokenRetry). */
data class MintAnswer(val status: Int, val text: String, val retryAfter: String? = null)

typealias MintFetch = suspend (url: String, form: Map<String, String>) -> MintAnswer

/**
 * The phone's half of a sealed connector's approval (docs/security-model.md "Connector sign-ins: the device mints the
 * access token", port of electron/connmint.cjs): opens the sealed sign-in with the vault's key (from this phone's
 * `keep` box), refreshes it at the provider itself and hands the server only the short-lived access token. Pure JVM
 * code so unit tests exercise every step without the Android Keystore or the network.
 */
object ConnMint {
    data class RefreshResult(
        val accessToken: String,
        val expiresAt: Long,
        val scope: String? = null,
        val refreshToken: String? = null,
    )

    data class Target(val vault: String, val item: String, val publicKey: String)

    /** Memory-only state kept while an approval runs so a later `remint` refreshes without asking again. */
    /** `clear`: an older server ([clearRotate]), a rotated refresh token also goes into the sign-in's files. */
    class Held(val person: String, var bundle: JsonObject, val target: Target, var moved: Boolean, val clear: Boolean = false)

    data class MintOutcome(val answer: Map<String, Any?>, val held: Held?)

    private val http: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .connectTimeout(20, TimeUnit.SECONDS)
            .readTimeout(20, TimeUnit.SECONDS)
            .writeTimeout(20, TimeUnit.SECONDS)
            .build()
    }

    val defaultFetch: MintFetch = { url, form ->
        withContext(Dispatchers.IO) {
            val body = FormBody.Builder().apply { form.forEach { (k, v) -> add(k, v) } }.build()
            val req = Request.Builder().url(url).header("Accept", "application/json").post(body).build()
            http.newCall(req).execute().use { r -> MintAnswer(r.code, r.body?.string().orEmpty(), r.header("Retry-After")) }
        }
    }

    /** Only https URLs with no embedded credentials (the server cannot point a refresh token anywhere else). */
    fun httpsUrl(u: String): String? = runCatching {
        val parsed = URL(u)
        if (parsed.protocol.equals("https", ignoreCase = true) && !parsed.host.isNullOrEmpty() && parsed.userInfo == null) parsed.toString() else null
    }.getOrNull()

    private fun str(o: JsonObject, key: String): String? = (o[key] as? JsonPrimitive)?.takeIf { it.isString }?.content

    /** The sign-in's mint part, checked (a bundle without one cannot be approved on a device: sign in again). */
    fun mintPart(bundle: JsonObject): JsonObject {
        val m = bundle["mint"] as? JsonObject
            ?: throw IllegalStateException(tr("This sign-in has nothing to refresh with: sign the connector in again (Settings › Connectors)."))
        val kind = str(m, "kind")
        if (kind == "static") {
            if (str(m, "accessToken").isNullOrEmpty()) {
                throw IllegalStateException(tr("This sign-in has no token: sign the connector in again (Settings › Connectors)."))
            }
            return m
        }
        if (kind != "oauth" || str(m, "refreshToken").isNullOrEmpty() || str(m, "clientId").isNullOrEmpty()) {
            throw IllegalStateException(tr("This sign-in has nothing to refresh with: sign the connector in again (Settings › Connectors)."))
        }
        if (httpsUrl(str(m, "tokenUrl").orEmpty()) == null) {
            throw IllegalStateException(tr("The sign-in names a token endpoint that is not an https address."))
        }
        return m
    }

    private const val GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token"

    private fun nonEmpty(o: JsonObject, key: String): String? = str(o, key)?.takeIf { it.isNotEmpty() }

    /**
     * The mint part of a sign-in sealed before it carried one (port of electron/connmint.cjs `mintOfBundle`, which
     * mirrors kit/lib/credseal.mjs `mintOf`): from its OAuth entry, a Google token file or a Microsoft token cache.
     * null when it has nothing a device could refresh with.
     */
    fun mintOfBundle(bundle: JsonObject): JsonObject? {
        (bundle["logins"] as? JsonObject)?.let { l ->
            val rt = nonEmpty(l, "refreshToken")
            val cid = nonEmpty(l, "clientId")
            val ep = str(l, "tokenEndpoint")
            if (rt != null && cid != null && ep != null) {
                val m = linkedMapOf<String, JsonElement>("kind" to JsonPrimitive("oauth"), "tokenUrl" to JsonPrimitive(ep), "clientId" to JsonPrimitive(cid), "refreshToken" to JsonPrimitive(rt))
                nonEmpty(l, "clientSecret")?.let { m["clientSecret"] = JsonPrimitive(it) }
                nonEmpty(l, "resource")?.let { m["resource"] = JsonPrimitive(it) }
                return JsonObject(m)
            }
            val at = nonEmpty(l, "accessToken")
            if (at != null && rt == null) {
                val m = linkedMapOf<String, JsonElement>("kind" to JsonPrimitive("static"), "accessToken" to JsonPrimitive(at))
                (l["expiresAt"] as? JsonPrimitive)?.doubleOrNull?.takeIf { it > 0 }?.let { m["expiresAt"] = JsonPrimitive(it) }
                return JsonObject(m)
            }
            return null
        }
        for (f in (bundle["files"] as? JsonArray).orEmpty()) {
            val fo = f as? JsonObject ?: continue
            val env = str(fo, "env") ?: continue
            val j = runCatching { json.parseToJsonElement(str(fo, "content").orEmpty()).jsonObject }.getOrNull() ?: continue
            if (env == "WORKSPACE_MCP_CREDENTIALS_DIR") {
                val rt = nonEmpty(j, "refresh_token") ?: continue
                val cid = nonEmpty(j, "client_id") ?: continue
                val m = linkedMapOf<String, JsonElement>("kind" to JsonPrimitive("oauth"), "tokenUrl" to JsonPrimitive(nonEmpty(j, "token_uri") ?: GOOGLE_TOKEN_URL), "clientId" to JsonPrimitive(cid), "refreshToken" to JsonPrimitive(rt))
                nonEmpty(j, "client_secret")?.let { m["clientSecret"] = JsonPrimitive(it) }
                val scopes = (j["scopes"] as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }?.joinToString(" ") ?: nonEmpty(j, "scopes")
                scopes?.takeIf { it.isNotEmpty() }?.let { m["scope"] = JsonPrimitive(it) }
                nonEmpty(fo, "name")?.let { m["account"] = JsonPrimitive(it.removeSuffix(".json")) }
                return JsonObject(m)
            }
            if (env == "MS365_MCP_TOKEN_CACHE_PATH") {
                val rts = j["RefreshToken"] as? JsonObject ?: continue
                val rt = rts.values.mapNotNull { it as? JsonObject }.firstOrNull { nonEmpty(it, "secret") != null && nonEmpty(it, "client_id") != null } ?: continue
                val ats = (j["AccessToken"] as? JsonObject)?.values?.mapNotNull { it as? JsonObject }.orEmpty()
                val realm = ats.firstNotNullOfOrNull { nonEmpty(it, "realm") } ?: "common"
                val tenant = realm.filter { it.isLetterOrDigit() || it == '.' || it == '-' }.ifEmpty { "common" }
                val scopes = ats.mapNotNull { str(it, "target") }.flatMap { it.split(Regex("\\s+")) }
                    .filter { it.isNotEmpty() && it.lowercase() !in setOf("openid", "profile", "offline_access", "email") }.distinct()
                val m = linkedMapOf<String, JsonElement>(
                    "kind" to JsonPrimitive("oauth"),
                    "tokenUrl" to JsonPrimitive("https://login.microsoftonline.com/$tenant/oauth2/v2.0/token"),
                    "clientId" to JsonPrimitive(str(rt, "client_id").orEmpty()),
                    "refreshToken" to JsonPrimitive(str(rt, "secret").orEmpty()),
                    "scope" to JsonPrimitive((scopes + "offline_access").joinToString(" ")),
                )
                (j["Account"] as? JsonObject)?.values?.mapNotNull { it as? JsonObject }?.firstNotNullOfOrNull { nonEmpty(it, "username") }?.let { m["account"] = JsonPrimitive(it) }
                return JsonObject(m)
            }
        }
        return null
    }

    /**
     * A sign-in sealed before it carried its mint part gets one from what it holds and is sealed again with it
     * (`moved`), so the earlier seal migrates on its first approval instead of failing for good.
     */
    fun withMintPart(held: Held) {
        if (held.bundle["mint"] is JsonObject) return
        val m = mintOfBundle(held.bundle) ?: return
        held.bundle = JsonObject(held.bundle + ("mint" to m))
        held.moved = true
    }

    /** Refreshes at the provider; a static sign-in hands over its token as it is. */
    suspend fun refresh(
        mint: JsonObject,
        fetch: MintFetch = defaultFetch,
        now: Long = System.currentTimeMillis(),
        sleep: suspend (Long) -> Unit = { kotlinx.coroutines.delay(it) },
    ): RefreshResult {
        if (str(mint, "kind") == "static") {
            val tok = str(mint, "accessToken").orEmpty()
            val exp = (mint["expiresAt"] as? JsonPrimitive)?.doubleOrNull?.toLong() ?: 0L
            return RefreshResult(tok, if (exp > now) exp else now + 24 * 3600_000L)
        }
        val url = httpsUrl(str(mint, "tokenUrl").orEmpty())
            ?: throw IllegalStateException(tr("The sign-in names a token endpoint that is not an https address."))
        val oldRt = str(mint, "refreshToken").orEmpty()
        val form = linkedMapOf(
            "grant_type" to "refresh_token",
            "refresh_token" to oldRt,
            "client_id" to str(mint, "clientId").orEmpty(),
        )
        str(mint, "clientSecret")?.takeIf { it.isNotEmpty() }?.let { form["client_secret"] = it }
        str(mint, "scope")?.takeIf { it.isNotEmpty() }?.let { form["scope"] = it }
        str(mint, "resource")?.takeIf { it.isNotEmpty() }?.let { form["resource"] = it }

        // A provider's own blip (a 5xx, `internal_failure`, no answer) is tried again first (TokenRetry).
        val got = TokenRetry.run(sleep = sleep) {
            val a = fetch(url, form)
            val o = runCatching { json.parseToJsonElement(a.text).jsonObject }.getOrDefault(JsonObject(emptyMap()))
            if (a.status in 200..299 && !str(o, "access_token").isNullOrEmpty()) TokenRetry.Outcome.Ok(o)
            else TokenRetry.Outcome.Failed(TokenRetry.Failure(status = a.status, error = str(o, "error"), retryAfter = a.retryAfter))
        }
        val j = when (got) {
            is TokenRetry.Outcome.Ok -> got.value
            is TokenRetry.Outcome.Failed -> {
                // The provider's own words, never the request (it holds the refresh token).
                val f = got.failure
                val why = if (f.network) "no answer" else f.error?.take(60) ?: (f.status ?: 0).toString()
                throw IllegalStateException(TokenRetry.text(got.kind, why))
            }
        }
        val access = str(j, "access_token").orEmpty()
        val rawLife = (j["expires_in"] as? JsonPrimitive)?.doubleOrNull ?: 0.0
        val lifeSec = if (rawLife > 0) minOf(rawLife, 24.0 * 3600.0).toLong() else 3600L
        val scope = str(j, "scope")?.take(4000)
        val newRt = str(j, "refresh_token")?.takeIf { it.isNotEmpty() && it != oldRt }
        return RefreshResult(access, now + lifeSec * 1000L, scope, newRt)
    }

    /** Until then a phone whose claim brought no sign-in (a server from before it sent one) also writes a rotated
     *  refresh token into the sign-in's files; with a newer server only into the mint part, and the kit writes the
     *  files (kit/lib/credseal.mjs importCred). The same date as electron/connmint.cjs and web/connmint.cases.json. */
    const val CLAIM_MINT_COMPAT_UNTIL = 1_814_313_600_000L // 2027-06-30T00:00:00Z
    fun clearRotate(oldServer: Boolean, now: Long = System.currentTimeMillis()): Boolean = oldServer && now < CLAIM_MINT_COMPAT_UNTIL

    /** The bundle with the new refresh token in its mint part. `clear` (an older server, [clearRotate]): also in place of
     *  the old one wherever it holds it in the clear, the OAuth entry, a Google token file, the one entry of a plain
     *  Microsoft cache that had it (a second account's stays). Port of electron/connmint.cjs rotate. */
    fun rotate(bundle: JsonObject, got: RefreshResult, clear: Boolean = false): JsonObject {
        val rt = got.refreshToken ?: return bundle
        val oldMint = bundle["mint"] as? JsonObject
        val old = oldMint?.let { str(it, "refreshToken") }
        val next = bundle.toMutableMap()
        next["mint"] = JsonObject(oldMint.orEmpty() + ("refreshToken" to JsonPrimitive(rt)))
        if (!clear || old == null) return JsonObject(next)
        (bundle["logins"] as? JsonObject)?.let { l -> if (str(l, "refreshToken") == old) next["logins"] = JsonObject(l + ("refreshToken" to JsonPrimitive(rt))) }
        (bundle["files"] as? JsonArray)?.let { files ->
            next["files"] = JsonArray(files.map { el ->
                val f = el as? JsonObject ?: return@map el
                val j = runCatching { json.parseToJsonElement(str(f, "content") ?: return@map el).jsonObject }.getOrNull() ?: return@map el
                var hit = false
                val jm = j.toMutableMap()
                if (str(j, "refresh_token") == old) { jm["refresh_token"] = JsonPrimitive(rt); hit = true }
                (j["RefreshToken"] as? JsonObject)?.let { rts ->
                    jm["RefreshToken"] = JsonObject(rts.mapValues { (_, v) ->
                        val e = v as? JsonObject
                        if (e != null && str(e, "secret") == old) { hit = true; JsonObject(e + ("secret" to JsonPrimitive(rt))) } else v
                    })
                }
                if (hit) JsonObject(f + ("content" to JsonPrimitive(JsonObject(jm).toString()))) else el
            })
        }
        return JsonObject(next)
    }

    /** The sign-in in a claim's answer (server sitelogins.ts claimMint): null from a server before it sent one; one that
     *  does not read fails like on the computer (electron/connmint.cjs claimedMint). */
    fun claimAnswer(answer: JsonObject): LoginMint? {
        val el = answer["mint"]?.takeIf { it !is JsonNull } ?: return null
        return runCatching { json.decodeFromJsonElement(LoginMint.serializer(), el) }.getOrElse { throw IllegalStateException(tr("The sign-in changed since it was shown. Look at it again.")) }
    }

    /** The sign-in to open after the claim (#3887, electron/connmint.cjs claimedMint): the claim's answer brings it as
     *  it is now, since an approval of the same sign-in just before may have rotated its refresh token. It must be the
     *  request shown: the same item (and move), or the item it moved to since, and the same reveal. `moved`: it is in
     *  the vault of the shown `moveTo` now. No fresh one (an older server): the one shown. */
    fun claimed(shown: LoginMint, fresh: LoginMint?): Pair<LoginMint, Boolean> {
        val f = fresh ?: return shown to false
        val same = f.vault == shown.vault && f.item == shown.item
        val ok = (f.reveal == true) == (shown.reveal == true) && if (same) {
            (f.moveTo == null && shown.moveTo == null) || (f.moveTo != null && f.moveTo.vault == shown.moveTo?.vault && f.moveTo.item == shown.moveTo.item)
        } else {
            shown.moveTo != null && f.vault == shown.moveTo.vault && f.item == shown.moveTo.item && f.moveTo == null
        }
        if (!ok) throw IllegalStateException(tr("The sign-in changed since it was shown. Look at it again."))
        return f to !same
    }

    /** Opens the sign-in with the vault key from this phone's `keep` box, refreshes it and returns the answer for the
     *  server plus the in-memory [Held] state for later refreshes in the same approval. */
    suspend fun mintFromAsk(
        person: String,
        mint: LoginMint,
        vaultToken: String,
        targetToken: String? = null,
        clear: Boolean = false,
        fetch: MintFetch = defaultFetch,
        now: Long = System.currentTimeMillis(),
    ): MintOutcome {
        val k = PwKeys.parse(vaultToken)
        if (k.person != person || k.vault != mint.vault) {
            throw IllegalStateException(tr("The vault key does not fit this request."))
        }
        val pub = Crypto.publicKeyFromPrivate(k.priv)
        val plain = PwKeys.openField(k, pub, mint.item, "value", mint.box)
        val bundle = json.parseToJsonElement(plain).jsonObject
        if (mint.reveal == true) {
            return MintOutcome(mapOf("revealed" to bundle.toString()), null)
        }
        var target = Target(mint.vault, mint.item, pub)
        if (mint.moveTo != null) {
            val tt = targetToken ?: throw IllegalStateException(tr("The target vault key does not fit this request."))
            val t = PwKeys.parse(tt)
            if (t.person != person || t.vault != mint.moveTo.vault) {
                throw IllegalStateException(tr("The target vault key does not fit this request."))
            }
            target = Target(mint.moveTo.vault, mint.moveTo.item, Crypto.publicKeyFromPrivate(t.priv))
        }
        val held = Held(person, bundle, target, mint.moveTo != null, clear)
        return MintOutcome(mintHeld(held, fetch, now), held)
    }

    /** A refresh with what this phone holds in memory (the first one, and each later one in the same approval). */
    suspend fun mintHeld(held: Held, fetch: MintFetch = defaultFetch, now: Long = System.currentTimeMillis()): Map<String, Any?> {
        withMintPart(held)
        val m = mintPart(held.bundle)
        val got = refresh(m, fetch, now)
        var resealed: Map<String, Any?>? = null
        if (got.refreshToken != null || held.moved) {
            if (got.refreshToken != null) held.bundle = rotate(held.bundle, got, held.clear)
            resealed = PwKeys.sealField(held.target.publicKey, held.person, held.target.vault, held.target.item, "value", held.bundle.toString()).toMap()
            held.moved = false
        }
        val minted = linkedMapOf<String, Any?>(
            "accessToken" to got.accessToken,
            "expiresAt" to got.expiresAt,
        )
        (got.scope ?: str(m, "scope"))?.let { minted["scope"] = it }
        str(m, "account")?.let { minted["account"] = it.take(200) }
        val ans = linkedMapOf<String, Any?>("minted" to minted)
        str(held.bundle, "def")?.let { ans["def"] = it }
        if (resealed != null) ans["resealed"] = resealed
        return ans
    }
}

/**
 * Holds opened connector sign-ins in memory only for the duration of their approval so a silent push (`mintRemint`)
 * or foreground poll (`remint: true`) can refresh an expiring 1h access token without asking again.
 */
object MintHolder {
    private class Entry(val held: ConnMint.Held, val untilMs: Long)

    private val lock = Any()
    private val entries = mutableMapOf<String, Entry>()
    private val inFlight = mutableSetOf<String>()

    fun hold(id: String, held: ConnMint.Held, minutes: Int) {
        val capped = minutes.coerceIn(1, 1440) + 5
        val now = System.currentTimeMillis()
        synchronized(lock) {
            entries[id] = Entry(held, now + capped * 60_000L)
            pruneLocked(now)
        }
    }

    fun forget(id: String) {
        synchronized(lock) { entries.remove(id) }
    }

    /** Drops what the server no longer lists as held (`hold`, server connseal.ts mintHolds). */
    fun prune(keep: Set<String>) {
        val now = System.currentTimeMillis()
        synchronized(lock) {
            pruneLocked(now)
            entries.keys.retainAll(keep)
        }
    }

    private fun pruneLocked(now: Long) {
        val it = entries.entries.iterator()
        while (it.hasNext()) {
            if (it.next().value.untilMs <= now) it.remove()
        }
    }

    /** Answers a server remint ask. If nothing is held (app restarted or approval ended), sends an empty answer so
     *  the server ends the approval at once instead of waiting for its timeout. */
    suspend fun remint(id: String, api: Api) {
        val entry: Entry? = synchronized(lock) {
            pruneLocked(System.currentTimeMillis())
            if (id in inFlight) return
            inFlight += id
            entries[id]
        }
        try {
            if (entry == null) {
                runCatching { api.call("/api/vault/logins/$id/minted", "POST", emptyMap<String, Any?>()) }
                return
            }
            val ans = try {
                ConnMint.mintHeld(entry.held)
            } catch (_: Exception) {
                synchronized(lock) { entries.remove(id) }
                runCatching { api.call("/api/vault/logins/$id/minted", "POST", emptyMap<String, Any?>()) }
                return
            }
            runCatching { api.call("/api/vault/logins/$id/minted", "POST", ans) }
        } finally {
            synchronized(lock) { inFlight -= id }
        }
    }
}
