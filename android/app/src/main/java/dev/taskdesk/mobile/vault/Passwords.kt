package dev.taskdesk.mobile.vault

import android.content.Context
import dev.taskdesk.mobile.Pairing
import dev.taskdesk.mobile.api.Api
import dev.taskdesk.mobile.api.json
import dev.taskdesk.mobile.secure.Auth
import dev.taskdesk.mobile.secure.Crypto
import dev.taskdesk.mobile.secure.LoginsKey
import dev.taskdesk.mobile.secure.SealPurpose
import dev.taskdesk.mobile.secure.Sealed
import dev.taskdesk.mobile.tr
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import java.io.File
import java.math.BigInteger
import java.security.KeyFactory
import java.security.spec.ECPrivateKeySpec
import java.util.Base64
import javax.crypto.KeyAgreement
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

// Dreamshift's own password manager on the phone (docs/passwords.md, "On the phone"): the person's vaults on their
// Dreamshift server (server/pwstore.ts), read over the phone listener (GET /api/vault/passwords, server/mobile.ts). Every
// secret field comes still sealed to its vault's key; the phone holds its own `keep` copy of each vault's key, sealed
// to this phone's website-logins key in the Keystore (secure/Keys.kt LoginsKey). Opening a vault = the person's
// fingerprint, face or screen lock, then that copy opens; the key stays in memory only (the Passwords page while it is
// open, at most 5 minutes; one fill elsewhere), never on disk. The list and the sealed fields are cached on the phone
// (no-backup folder) so autofill answers at once and works while the server is out of reach.

@Serializable data class PwFrom(val vault: String = "", val sync: Boolean = false, val at: Double? = null, val error: String? = null, val count: Int? = null)

/** A vault as the app shows it (made from GET /api/vault/passwords by [Passwords.parse]). `keep`: this phone's copy
 *  of its key, null when it was sealed to another phone's key. */
@Serializable
data class PwVault(
    val slug: String,
    val name: String,
    val level: String = "free",
    val logins: Int = 0,
    val cards: Int = 0,
    val passkeys: Int = 0,
    val notes: Int = 0,
    val archived: Int = 0,
    val onPhone: Boolean = false,
    val from: PwFrom? = null,
    val createdAt: Double = 0.0,
    val publicKey: String = "",
    val keep: Sealed? = null,
)

@Serializable data class PwList(val available: Boolean = false, val person: String = "", val phone: String? = null, val vaults: List<PwVault> = emptyList())

/** An item of GET /api/vault/passwords (pwstore.ts phoneVaultsOf): the list's fields in the clear, `fields` sealed. */
@Serializable
data class PwItem(
    val id: String,
    val kind: String = "login",
    val title: String = "",
    val urls: List<String> = emptyList(),
    val hosts: List<String> = emptyList(),
    val folder: String? = null,
    val last4: String? = null,
    val exp: String? = null,
    val has: List<String> = emptyList(),
    val updatedAt: Double = 0.0,
    /** A free vault's username (the server reads those anyway); null for protected vaults until the phone opens them. */
    val user: String? = null,
    val archived: Boolean = false,
    /** Earlier versions the server keeps of it (pwstore.ts history). */
    val versions: Int = 0,
    val fields: Map<String, Sealed> = emptyMap(),
)

/** GET /api/vault/passwords as the server sends it (pwstore.ts phoneVaultsOf, the same answer the iPhone reads). */
@Serializable data class PwPageVault(
    val slug: String,
    val name: String = "",
    val level: String = "free",
    val publicKey: String = "",
    val keep: Sealed? = null,
    val from: PwFrom? = null,
    val items: List<PwItem> = emptyList(),
)
@Serializable data class PwPage(val person: String = "", val vaults: List<PwPageVault> = emptyList())

@Serializable data class PwVaultHead(val slug: String, val name: String = "", val level: String = "free", val publicKey: String = "")
@Serializable data class PwItems(val vault: PwVaultHead, val items: List<PwItem> = emptyList())
@Serializable data class PwCard(val name: String? = null, val number: String = "", val expMonth: String? = null, val expYear: String? = null, val cvc: String? = null, val zip: String? = null)

/** A free vault's item that looks like banking, shopping or cards (pwsplit.ts SplitSuggestion). */
@Serializable data class PwSplit(val id: String, val title: String = "", val host: String? = null, val category: String = "")
@Serializable data class PwSplits(val suggestions: List<PwSplit> = emptyList())
/** POST /api/passwords/move-many's answer. */
@Serializable data class PwMoved(val moved: Int = 0, val missing: Int = 0, val to: String = "", val vault: PwVaultHead? = null)

/** An item's opened fields (only in memory). */
data class PwSecrets(val username: String? = null, val password: String? = null, val otp: String? = null, val notes: String? = null, val card: PwCard? = null)

/** The levels (pwstore.ts `Level`), lowest protection first. */
object PwLevel {
    val all = listOf("free", "approval", "never")
    fun rank(l: String) = all.indexOf(l).coerceAtLeast(0)
    fun label(l: String) = when (l) { "free" -> tr("Fills at once"); "approval" -> tr("Asks you"); else -> tr("Never for agents") }
    fun about(l: String) = when (l) {
        "free" -> tr("Agents fill these logins without asking. The server keeps the vault's key.")
        "approval" -> tr("Agents get a login only after your approval here (or on your computer), for that chat and site.")
        else -> tr("Agents never get these logins. Only your own devices open the vault; agents can still save new logins into it.")
    }
}

/**
 * The vault key and the sealed fields (pwstore.ts keyOfToken, fieldAad, openField), in plain JVM code: tested on the
 * computer against a vault the real pwstore.ts made (PasswordsTest, server/pwstore.cases.json).
 */
object PwKeys {
    /** A vault's key from its token `tdv_<base64url JSON {p, v, k}>`: the person, the vault and the 32-byte P-256 key. */
    class VaultKey(val person: String, val vault: String, val token: String, internal val priv: ByteArray)

    fun parse(token: String): VaultKey {
        val t = token.trim()
        require(t.startsWith("tdv_")) { tr("Not a Dreamshift vault key.") }
        val o = json.parseToJsonElement(String(Base64.getUrlDecoder().decode(t.removePrefix("tdv_")))).jsonObject
        val p = o["p"]?.jsonPrimitive?.content ?: error("Not a Dreamshift vault key.")
        val v = o["v"]?.jsonPrimitive?.content ?: error("Not a Dreamshift vault key.")
        var k = Base64.getUrlDecoder().decode(o["k"]?.jsonPrimitive?.content ?: error("Not a Dreamshift vault key."))
        // Keys made before pwstore.ts padded them may have lost a leading zero byte.
        if (k.size in 28..31) k = ByteArray(32 - k.size) + k
        require(k.size == 32) { tr("Not a Dreamshift vault key.") }
        return VaultKey(p, v, t, k)
    }

    /** "taskdesk-pw/v1\n<person>\n<vault>\n<item>\n<field>" (pwstore.ts fieldAad): a field opens only as itself. */
    fun fieldAad(person: String, vault: String, item: String, field: String): ByteArray {
        require(listOf(person, vault, item).none { s -> s.any { it == '\n' || it == '\r' } }) { "A line break in a field name." }
        return "taskdesk-pw/v1\n$person\n$vault\n$item\n$field".toByteArray()
    }

    fun openField(key: VaultKey, publicKey: String, item: String, field: String, s: Sealed): String {
        val priv = KeyFactory.getInstance("EC").generatePrivate(ECPrivateKeySpec(BigInteger(1, key.priv), Crypto.p256))
        val plain = Crypto.openAad(s, publicKey, fieldAad(key.person, key.vault, item, field)) { epk ->
            KeyAgreement.getInstance("ECDH").apply { init(priv); doPhase(epk, true) }.generateSecret()
        }
        return String(plain).also { plain.fill(0) }
    }

    /** Seals one field to the vault's public key (what the server stores, pwstore.ts putSealedItem): no key needed. */
    fun sealField(publicKey: String, person: String, vault: String, item: String, field: String, plain: String): Sealed =
        Crypto.sealAad(plain, publicKey, fieldAad(person, vault, item, field))

    fun secrets(key: VaultKey, publicKey: String, item: PwItem): PwSecrets {
        fun f(name: String) = item.fields[name]?.let { openField(key, publicKey, item.id, name, it) }
        return PwSecrets(f("username"), f("password"), f("otp"), f("notes"), f("card")?.let { json.decodeFromString(PwCard.serializer(), it) })
    }
}

/** One-time codes (RFC 6238) from a stored secret: base32, or an otpauth:// link with its digits, period and algorithm. */
object Totp {
    private fun base32(s: String): ByteArray {
        val abc = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"
        val clean = s.uppercase().filter { it != ' ' && it != '=' && it != '-' }
        val out = java.io.ByteArrayOutputStream()
        var buf = 0; var bits = 0
        for (c in clean) {
            val v = abc.indexOf(c)
            require(v >= 0) { tr("Not a one-time-code secret.") }
            buf = (buf shl 5) or v; bits += 5
            if (bits >= 8) { out.write((buf shr (bits - 8)) and 0xff); bits -= 8 }
        }
        return out.toByteArray()
    }

    data class Spec(val secret: ByteArray, val digits: Int = 6, val period: Int = 30, val algorithm: String = "HmacSHA1")

    fun spec(stored: String): Spec {
        val s = stored.trim()
        if (!s.startsWith("otpauth://", ignoreCase = true)) return Spec(base32(s))
        val q = s.substringAfter('?', "").split('&').mapNotNull { p -> p.split('=', limit = 2).takeIf { it.size == 2 }?.let { it[0].lowercase() to java.net.URLDecoder.decode(it[1], "UTF-8") } }.toMap()
        val alg = when (q["algorithm"]?.uppercase()) { "SHA256" -> "HmacSHA256"; "SHA512" -> "HmacSHA512"; else -> "HmacSHA1" }
        return Spec(base32(q["secret"] ?: error("No secret in the link.")), q["digits"]?.toIntOrNull()?.coerceIn(6, 10) ?: 6, q["period"]?.toIntOrNull()?.coerceIn(10, 300) ?: 30, alg)
    }

    fun code(stored: String, now: Long = System.currentTimeMillis()): String {
        val sp = spec(stored)
        val counter = now / 1000 / sp.period
        val mac = Mac.getInstance(sp.algorithm).apply { init(SecretKeySpec(sp.secret, sp.algorithm)) }
        val h = mac.doFinal(java.nio.ByteBuffer.allocate(8).putLong(counter).array())
        val o = h.last().toInt() and 0x0f
        val bin = ((h[o].toInt() and 0x7f) shl 24) or ((h[o + 1].toInt() and 0xff) shl 16) or ((h[o + 2].toInt() and 0xff) shl 8) or (h[o + 3].toInt() and 0xff)
        var mod = 1L; repeat(sp.digits) { mod *= 10 }
        return (bin.toLong() % mod).toString().padStart(sp.digits, '0')
    }

    fun secondsLeft(stored: String, now: Long = System.currentTimeMillis()): Int = runCatching { spec(stored).period }.getOrDefault(30).let { p -> p - ((now / 1000) % p).toInt() }
}

/**
 * Which items fit the app or page being filled (autofill and Credential Manager). The same host rule as the server's
 * login_fill (loginflow.ts: the same host, a subdomain, then the same registrable domain).
 * - A web page's address is trusted only from a known browser: any other app could name any site in its views.
 * - An app fits only an item that names it as `androidapp://<package>` (how Bitwarden, 1Password and Google store
 *   app logins; kept by the importers). Everything else is the person's own pick in the list, which names the app.
 */
object PwMatch {
    val BROWSERS = setOf(
        "com.android.chrome", "com.chrome.beta", "com.chrome.dev", "com.chrome.canary", "org.chromium.chrome",
        "org.mozilla.firefox", "org.mozilla.firefox_beta", "org.mozilla.fenix", "org.mozilla.fennec_fdroid", "org.mozilla.focus", "org.mozilla.klar",
        "com.sec.android.app.sbrowser", "com.sec.android.app.sbrowser.beta", "com.microsoft.emmx", "com.microsoft.emmx.beta",
        "com.brave.browser", "com.brave.browser_beta", "com.opera.browser", "com.opera.browser.beta", "com.opera.mini.native", "com.opera.gx",
        "com.vivaldi.browser", "com.duckduckgo.mobile.android", "com.kiwibrowser.browser", "app.vanadium.browser", "com.ecosia.android",
        "org.torproject.torbrowser", "com.mi.globalbrowser", "com.huawei.browser", "com.yandex.browser",
    )

    private val SECOND = setOf("co", "com", "net", "org", "gov", "edu", "ac", "or", "ne", "go", "gob", "mil", "nom", "ltd", "plc", "gv", "sch")

    fun cleanHost(h: String): String = h.trim().lowercase().removePrefix("www.").trimEnd('.')

    /** The registrable domain, close to the Public Suffix List for the common cases (example.co.uk, example.com). */
    fun registrable(host: String): String {
        val h = cleanHost(host)
        if (h.all { it.isDigit() || it == '.' } || h.contains(':')) return h
        val l = h.split('.')
        if (l.size <= 2) return h
        val n = if (l.last().length == 2 && l[l.size - 2] in SECOND) 3 else 2
        return l.takeLast(n).joinToString(".")
    }

    /** 3: the same host, 2: one is a subdomain of the other, 1: the same registrable domain, 0: no. */
    fun hostScore(page: String, item: String): Int {
        val p = cleanHost(page); val i = cleanHost(item)
        if (p.isEmpty() || i.isEmpty()) return 0
        return when {
            p == i -> 3
            p.endsWith(".$i") || i.endsWith(".$p") -> if (registrable(p) == registrable(i)) 2 else 0
            registrable(p) == registrable(i) -> 1
            else -> 0
        }
    }

    fun appOf(urls: List<String>): List<String> = urls.mapNotNull { u -> u.trim().takeIf { it.startsWith("androidapp://", ignoreCase = true) }?.substring(13)?.substringBefore('/')?.lowercase() }

    /** How well an item fits: a page in a known browser by its hosts, an app only by its own package. */
    fun score(item: PwItem, pkg: String?, webDomain: String?): Int {
        if (item.kind != "login") return 0
        if (pkg != null && pkg in BROWSERS && !webDomain.isNullOrBlank()) return item.hosts.maxOfOrNull { hostScore(webDomain, it) } ?: 0
        if (pkg != null && pkg !in BROWSERS && appOf(item.urls).contains(pkg.lowercase())) return 3
        return 0
    }

    private fun certKey(c: String) = c.replace(":", "").trim().uppercase()

    /** The privileged browsers list (res/raw/privileged_browsers.json, as Credential Manager reads it): each package's
     *  signing certificates (SHA-256). */
    fun browserCerts(allowlist: String): Map<String, Set<String>> {
        val apps = runCatching { kotlinx.serialization.json.Json.parseToJsonElement(allowlist).jsonObject["apps"]?.jsonArray }.getOrNull() ?: return emptyMap()
        return apps.mapNotNull { a ->
            val info = (a as? JsonObject)?.get("info") as? JsonObject ?: return@mapNotNull null
            val pkg = (info["package_name"] as? JsonPrimitive)?.content ?: return@mapNotNull null
            pkg to (info["signatures"] as? JsonArray).orEmpty().mapNotNull { s -> ((s as? JsonObject)?.get("cert_fingerprint_sha256") as? JsonPrimitive)?.content?.let(::certKey) }.toSet()
        }.groupBy({ it.first }, { it.second }).mapValues { (_, v) -> v.flatten().toSet() }
    }

    /**
     * A known browser that really is that browser: its package is in BROWSERS and it is signed with a key the
     * privileged browsers list names for it. A package name alone proves nothing (any app can take the name of a
     * browser that is not installed); without this the page's address is not trusted (TaskdeskAutofill).
     */
    fun signedBrowser(pkg: String?, certs: Collection<String>, allowlist: Map<String, Set<String>>): Boolean {
        if (pkg == null || pkg !in BROWSERS) return false
        val known = allowlist[pkg].orEmpty()
        return certs.any { certKey(it) in known }
    }

    /** The page's host when it can be trusted (a known browser), else null. */
    fun trustedDomain(pkg: String?, webDomain: String?): String? = if (pkg != null && pkg in BROWSERS) webDomain?.let(::cleanHost)?.takeIf { it.isNotEmpty() } else null
}

/** An item with its vault, for the lists and the fills. */
data class PwRef(val vault: PwVault, val item: PwItem, val score: Int = 0)

/** The phone's copy of the vaults (list and sealed items) and the vault keys opened now. */
object Passwords {
    /** `users`: each login's username ("vault/item"), kept from the last time the phone opened the vault, so lists and
     *  AutoFill tell accounts of one site apart (several Google logins) while the vault is shut. Not a secret: the
     *  same names Android shows in its fill suggestions. */
    @Serializable private data class Cache(val list: PwList, val items: Map<String, PwItems> = emptyMap(), val at: Long = 0, val users: Map<String, String> = emptyMap())

    val list = MutableStateFlow<PwList?>(null)
    val items = MutableStateFlow<Map<String, PwItems>>(emptyMap())
    /** Each vault's archive (slug → its archived items), for the vault page's Archive: from the last refresh, in memory
     *  only (autofill and the cache never see archived items). */
    val archive = MutableStateFlow<Map<String, List<PwItem>>>(emptyMap())
    val error = MutableStateFlow<String?>(null)
    /** The vaults open now (their keys in memory), for the page to show. */
    val open = MutableStateFlow<Set<String>>(emptySet())
    private val keys = mutableMapOf<String, Pair<PwKeys.VaultKey, Long>>()
    private val lock = Mutex()
    private var loaded = false
    /** Counts server switches ([reset]): a refresh that started for the server before drops its answer. */
    @Volatile private var switches = 0
    private var users: Map<String, String> = emptyMap()
    private var appCtx: Context? = null

    /** The Passwords page holds an opened vault at most this long. */
    const val HOLD_MS = 5 * 60_000L

    private fun file(ctx: Context) = File(File(ctx.noBackupFilesDir, "passwords").apply { mkdirs() }, "vaults.json")

    /** The phone can open vaults: Android 12+ (key agreement in the Keystore) and its website-logins key exists. */
    fun usable(): Boolean = LoginsKey.supported && LoginsKey.existing() != null

    /** The cached copy (once per process). */
    fun load(ctx: Context) {
        appCtx = ctx.applicationContext
        if (loaded) return
        loaded = true
        runCatching {
            val c = json.decodeFromString(Cache.serializer(), file(ctx).readText())
            users = c.users
            list.value = c.list
            items.value = withUsers(c.items)
        }
    }

    private fun save(ctx: Context) {
        val l = list.value ?: return
        runCatching { file(ctx).writeText(json.encodeToString(Cache.serializer(), Cache(l, items.value, System.currentTimeMillis(), users))) }
    }

    /** The server's username where it has one (free vaults), else the one kept here. */
    internal fun withUsers(all: Map<String, PwItems>): Map<String, PwItems> = all.mapValues { (slug, v) ->
        v.copy(items = v.items.map { it.copy(user = it.user?.takeIf { u -> u.isNotEmpty() } ?: users["$slug/${it.id}"]) })
    }

    /** After an unlock: keep the usernames of the opened vaults (see Cache.users). */
    private fun rememberUsers(opened: Map<String, PwKeys.VaultKey>) {
        val got = users.toMutableMap()
        for ((slug, k) in opened) {
            val v = vault(slug) ?: continue
            for (it in items.value[slug]?.items.orEmpty()) {
                val s = it.fields["username"] ?: continue
                runCatching { PwKeys.openField(k, v.publicKey, it.id, "username", s) }.getOrNull()?.takeIf { u -> u.isNotEmpty() }?.let { u -> got["$slug/${it.id}"] = u }
            }
        }
        if (got == users) return
        users = got
        items.value = withUsers(items.value)
        appCtx?.let { save(it) }
    }

    /**
     * The server's answer as the app keeps it: the vaults with their counts, and the live items of each (archived ones
     * stay off the phone). `keep` only when it is sealed to this phone's key (`mine`, its key code); another phone's
     * copy cannot open here. `has`: which fields an item holds (shown before the vault opens).
     */
    fun parse(page: PwPage, mine: String?): Pair<PwList, Map<String, PwItems>> {
        val vaults = page.vaults.map { v ->
            val live = v.items.filter { !it.archived }
            PwVault(
                slug = v.slug, name = v.name, level = v.level,
                logins = live.count { it.kind == "login" }, cards = live.count { it.kind == "card" }, passkeys = live.count { it.kind == "passkey" }, notes = live.count { it.kind == "note" },
                archived = v.items.size - live.size, from = v.from, publicKey = v.publicKey,
                keep = v.keep?.takeIf { mine != null && it.kid == mine },
            )
        }
        val items = page.vaults.associate { v ->
            v.slug to PwItems(
                PwVaultHead(v.slug, v.name, v.level, v.publicKey),
                v.items.filter { !it.archived }.map { it.copy(has = it.fields.keys.sorted()) }.sortedBy { it.title.lowercase() },
            )
        }
        return PwList(available = true, person = page.person, vaults = vaults) to items
    }

    /** The archived items of each vault (the web's Archive (n)), sorted like the items. */
    fun archivedOf(page: PwPage): Map<String, List<PwItem>> = page.vaults.associate { v ->
        v.slug to v.items.filter { it.archived }.map { it.copy(has = it.fields.keys.sorted()) }.sortedBy { it.title.lowercase() }
    }

    private fun mine(): String? = if (LoginsKey.supported) LoginsKey.existing()?.let { LoginsKey.code(it) } else null

    /** The vaults and all their items from the server; the cache follows. Vaults the server no longer has go. */
    suspend fun refresh(ctx: Context, api: Api) = lock.withLock {
        val started = switches
        load(ctx)
        // Logins saved from other apps while the server was out of reach go first (sealed, see PwSave).
        runCatching { flushPending(ctx, api) }
        try {
            val page = json.decodeFromString(PwPage.serializer(), api.call("/api/vault/passwords"))
            if (started != switches) return@withLock // another server is current now: its list and cache stay
            val (l, got) = parse(page, mine())
            list.value = l
            items.value = withUsers(got)
            archive.value = archivedOf(page)
            error.value = null
            withContext(Dispatchers.IO) { save(ctx) }
        } catch (e: Exception) {
            error.value = e.message
            throw e
        }
    }

    /** The vaults again before a fill (a changed password must not fill the old one). */
    @Suppress("UNUSED_PARAMETER")
    suspend fun refreshVault(ctx: Context, api: Api, slug: String) = refresh(ctx, api)

    fun vault(slug: String): PwVault? = list.value?.vaults?.firstOrNull { it.slug == slug }
    fun item(slug: String, id: String): PwItem? = items.value[slug]?.items?.firstOrNull { it.id == id }

    /** Every login of the vaults this phone can open, the best fits first (then by title). */
    fun logins(pkg: String?, webDomain: String?): List<PwRef> {
        val vaults = list.value?.vaults.orEmpty().filter { it.keep != null }
        return vaults.flatMap { v -> items.value[v.slug]?.items.orEmpty().filter { it.kind == "login" }.map { PwRef(v, it, PwMatch.score(it, pkg, webDomain)) } }
            .sortedWith(compareByDescending<PwRef> { it.score }.thenBy { it.item.title.lowercase() })
    }

    /** The passkeys for a site (the relying party `rpId`, exactly) in the vaults this phone can open. */
    fun passkeys(rpId: String): List<PwRef> {
        val rp = rpId.lowercase()
        return list.value?.vaults.orEmpty().filter { it.keep != null }.flatMap { v ->
            items.value[v.slug]?.items.orEmpty().filter { it.kind == "passkey" && it.fields["passkey"] != null && it.hosts.any { h -> h.lowercase() == rp } }.map { PwRef(v, it, 3) }
        }
    }

    /** A new item (a passkey made here) into the phone's copy at once, before the server has it: it signs in now. */
    fun addLocal(ctx: Context, body: Map<String, Any?>) {
        val slug = body["vault"] as? String ?: return
        val id = body["id"] as? String ?: return
        val got = items.value[slug] ?: return
        @Suppress("UNCHECKED_CAST")
        val fields = (body["fields"] as? Map<String, Map<String, Any?>>).orEmpty().mapValues { (_, m) -> Sealed(v = (m["v"] as Number).toInt(), epk = m["epk"] as String, box = m["box"] as String, kid = m["kid"] as String) }
        @Suppress("UNCHECKED_CAST")
        val urls = body["urls"] as? List<String> ?: emptyList()
        val item = PwItem(id = id, kind = body["kind"] as? String ?: "login", title = body["title"] as? String ?: "", urls = urls, hosts = urls.map { it.substringAfter("://").substringBefore('/').lowercase() },
            has = fields.keys.sorted(), updatedAt = System.currentTimeMillis().toDouble(), fields = fields)
        items.value = items.value + (slug to got.copy(items = (got.items.filter { it.id != id } + item).sortedBy { it.title.lowercase() }))
        save(ctx)
    }

    /** Only the items that fit (the suggestions). */
    fun matches(pkg: String?, webDomain: String?, max: Int = 5): List<PwRef> = logins(pkg, webDomain).filter { it.score > 0 }.take(max)

    /** The key of an open vault, while it is held. */
    fun key(slug: String): PwKeys.VaultKey? {
        val k = keys[slug] ?: return null
        if (System.currentTimeMillis() > k.second) { keys.remove(slug); open.value = keys.keys.toSet(); return null }
        return k.first
    }

    /**
     * Opens vaults with the person's approval: one prompt, then this phone's keep copy of each key. `holdMs`: how long
     * the keys stay in memory (0: only for this call's result). Needs an activity in front (Auth.attach).
     */
    suspend fun unlock(slugs: List<String>, title: String, subtitle: String, holdMs: Long = HOLD_MS): Map<String, PwKeys.VaultKey> {
        val l = list.value ?: throw IllegalStateException(tr("The vaults are not loaded yet."))
        check(LoginsKey.supported) { tr("Passwords on this phone need Android 12 or newer.") }
        val want = slugs.distinct().map { s -> l.vaults.firstOrNull { it.slug == s } ?: throw IllegalStateException(tr("No such vault.")) }
        want.firstOrNull { it.keep == null }?.let { throw IllegalStateException(notHere(it.name)) }
        Auth.confirm(title, subtitle)
        val out = want.associate { v ->
            val token = LoginsKey.open(v.keep!!, SealPurpose.KEEP, l.person, v.slug, v.name)
            val k = PwKeys.parse(token)
            check(k.person == l.person && k.vault == v.slug) { tr("This key belongs to another vault.") }
            v.slug to k
        }
        runCatching { rememberUsers(out) }
        if (holdMs > 0) {
            val until = System.currentTimeMillis() + holdMs
            out.forEach { (s, k) -> keys[s] = k to until }
            open.value = keys.keys.toSet()
        }
        return out
    }

    fun secrets(slug: String, item: PwItem, key: PwKeys.VaultKey? = key(slug)): PwSecrets {
        val k = key ?: throw IllegalStateException(tr("Open the vault first."))
        val v = vault(slug) ?: throw IllegalStateException(tr("No such vault."))
        return PwKeys.secrets(k, v.publicKey, item)
    }

    /** Closes every open vault (leaving the page, the app going to the background). */
    fun lock() { keys.clear(); open.value = emptySet() }

    /**
     * A new level. More protection needs nothing from the phone; less needs the vault's key, which only this phone
     * holds: it is opened (with the approval) and handed to the server for this change (pwstore.ts setLevel).
     */
    suspend fun setLevel(api: Api, v: PwVault, to: String) {
        val down = PwLevel.rank(to) < PwLevel.rank(v.level)
        val token = if (down) (key(v.slug) ?: unlock(listOf(v.slug), tr("Less protection for {name}?", "name" to v.name), "${PwLevel.label(v.level)} → ${PwLevel.label(to)}", holdMs = 0)[v.slug])!!.token else null
        api.call("/api/vault/passwords/level", "POST", mapOf("vault" to v.slug, "level" to to, "token" to token))
    }

    // ---------- saving logins from other apps (autofill's save, Credential Manager's create) ----------

    private fun pendingFile(ctx: Context) = File(File(ctx.noBackupFilesDir, "passwords").apply { mkdirs() }, "pending.json")
    private val pendingLock = Mutex()

    /** Saves waiting for the server (sealed bodies of POST /api/vault/passwords/item; nothing in the clear). */
    fun pending(ctx: Context): List<kotlinx.serialization.json.JsonObject> =
        runCatching { json.parseToJsonElement(pendingFile(ctx).readText()) as kotlinx.serialization.json.JsonArray }.getOrNull()?.map { it.jsonObject }.orEmpty()

    private fun writePending(ctx: Context, all: List<kotlinx.serialization.json.JsonObject>) {
        val f = pendingFile(ctx)
        if (all.isEmpty()) f.delete() else f.writeText(kotlinx.serialization.json.JsonArray(all).toString())
    }

    /**
     * Sends one save (its fields already sealed on this phone, [PwSave.body]). When the server cannot be reached it
     * waits on the phone and goes with the next refresh; true then. Any other answer (a refused box, a missing vault)
     * is the person's to see.
     */
    suspend fun sendSave(ctx: Context, api: Api?, body: Map<String, Any?>): Boolean {
        if (api != null) {
            try {
                api.call("/api/vault/passwords/item", "POST", body)
                runCatching { refresh(ctx, api) }
                return false
            } catch (e: dev.taskdesk.mobile.api.ApiException) {
                if (e.code != 0) throw e
            }
        }
        pendingLock.withLock { withContext(Dispatchers.IO) { writePending(ctx, pending(ctx) + (dev.taskdesk.mobile.api.encode(body) as kotlinx.serialization.json.JsonObject)) } }
        return true
    }

    /** The saves that waited: each one sent once; a refused one is dropped (it would be refused again). */
    private suspend fun flushPending(ctx: Context, api: Api) = pendingLock.withLock {
        val all = withContext(Dispatchers.IO) { pending(ctx) }
        if (all.isEmpty()) return@withLock
        val left = mutableListOf<kotlinx.serialization.json.JsonObject>()
        for ((n, b) in all.withIndex()) {
            try { api.call("/api/vault/passwords/item", "POST", b) }
            catch (e: dev.taskdesk.mobile.api.ApiException) { if (e.code == 0) { left += all.drop(n); break } }
        }
        withContext(Dispatchers.IO) { writePending(ctx, left) }
    }

    /** Another server is current: the copy in memory goes (its file moved with the server, ServerFiles) and loads again. */
    fun reset() {
        switches++
        lock()
        list.value = null
        items.value = emptyMap()
        archive.value = emptyMap()
        users = emptyMap()
        loaded = false
    }

    /** Unpair: the copy and the keys go. */
    fun forget(ctx: Context) {
        lock()
        list.value = null
        items.value = emptyMap()
        archive.value = emptyMap()
        runCatching { File(ctx.noBackupFilesDir, "passwords").deleteRecursively() }
    }

    fun notHere(name: String) = tr("“{name}” does not open on this phone: its key was handed to another phone. A vault that fills at once moves to this phone by itself; for the others, open them on that phone and lower their level once, then raise it again.", "name" to name)

    /** The API of the paired server (services and the fill screen run without the app's Store). */
    fun api(ctx: Context): Api? = Pairing.load(ctx)?.takeIf { !it.isDemo }?.let(::Api)
}

/**
 * A login saved from another app or a web page (docs/passwords.md, "Saving from other apps"): which vault it goes to,
 * whether it changes a login already there, and the body of POST /api/vault/passwords/item with every secret field
 * sealed here to the vault's public key (pwstore.ts putSealedItem). Plain rules, tested in PasswordsTest.
 */
/**
 * New login and Edit on the phone (the iPhone's PwItemEditor and `PwSession.save`): only the fields that changed go,
 * each sealed here to the vault's key; an emptied field goes as null (the server drops it); `urls` only when the
 * website changed; `kind: "login"` for a new item. Pure apart from `seal`, tested.
 */
object PwEdit {
    /** The fields the editor shows for a login. */
    val FIELDS = listOf("username", "password", "otp", "notes")

    private val SETS = listOf("abcdefghijkmnopqrstuvwxyz", "ABCDEFGHJKLMNPQRSTUVWXYZ", "23456789", "-_.!@#%+=")
    private val random = java.security.SecureRandom()

    /** A strong password like the iPhone's: 24 characters without look-alikes, every kind of character in it. */
    fun generate(length: Int = 24, rnd: java.util.Random = random): String {
        val all = SETS.joinToString("")
        while (true) {
            val s = String(CharArray(length) { all[rnd.nextInt(all.length)] })
            if (SETS.all { set -> s.any { it in set } }) return s
        }
    }

    /** The values an item has now (what Edit starts from). */
    fun values(s: PwSecrets): Map<String, String> = mapOf("username" to (s.username ?: ""), "password" to (s.password ?: ""), "otp" to (s.otp ?: ""), "notes" to (s.notes ?: ""))

    /**
     * POST /api/vault/passwords/item's body. `was`: the item's values before (empty for a new one); `values`: the
     * editor's; `seal(field, plain)` seals one field for item `id`.
     */
    fun body(
        vault: String, id: String, item: PwItem?, title: String, url: String, was: Map<String, String>, values: Map<String, String>,
        seal: (field: String, plain: String) -> Map<String, Any?>,
        /** A new item's kind (login, card, note); a change keeps the item's own. */
        kind: String = "login",
        /** The folder as typed; null leaves it as it is, empty takes it away. */
        folder: String? = null,
        /** A card's values (cardOf); sealed as the `card` field when they differ from `wasCard`. */
        card: PwCard? = null,
        wasCard: PwCard? = null,
    ): Map<String, Any?> {
        val fields = LinkedHashMap<String, Any?>()
        for ((f, v) in values) {
            if (v == (was[f] ?: "")) continue
            fields[f] = if (v.isEmpty()) null else seal(f, v)
        }
        if (card != null && card != wasCard) fields["card"] = seal("card", cardJson(card))
        return buildMap {
            put("vault", vault); put("id", id); put("title", title.trim()); put("fields", fields)
            val u = url.trim()
            // A passkey keeps its site (the relying party): only its title, notes and folder change here.
            if ((item?.kind ?: kind) != "passkey" && (item?.urls?.firstOrNull() ?: "") != u) {
                val rest = item?.urls?.drop(1)?.filter { it != u }.orEmpty()
                put("urls", if (u.isEmpty()) rest else listOf(u) + rest)
            }
            if (item == null) put("kind", kind)
            folder?.trim()?.let { f -> if (f != (item?.folder ?: "")) put("folder", f) }
            // The list shows a card by its last four digits and expiry without opening it (pwstore.ts putSealedItem).
            if (card != null && card != wasCard) {
                put("last4", card.number.takeLast(4))
                expOf(card)?.let { put("exp", it) }
            }
        }
    }

    /**
     * A card from the editor's fields, as the server keeps one (pwstore.ts cleanCard): the number's digits (12 to 19),
     * month MM, year YYYY, the code's digits (up to 4). Null when no number was typed; throws on a number of the
     * wrong length or an expiry it cannot read.
     */
    fun cardOf(number: String, name: String, exp: String, cvc: String, zip: String): PwCard? {
        val n = number.filter { it.isDigit() }
        if (n.isEmpty()) return null
        require(n.length in 12..19) { tr("A card number has 12 to 19 digits.") }
        // An expiry it cannot read ("1229", "13/29") is asked for again instead of being dropped (the web's cardProblem).
        val (m, y) = requireNotNull(expiryOf(exp)) { tr("Type the expiry as MM/YY too: the card is saved as a whole.") }
        return PwCard(
            name = name.trim().take(100).ifEmpty { null }, number = n, expMonth = m, expYear = y,
            cvc = cvc.filter { it.isDigit() }.take(4).ifEmpty { null }, zip = zip.trim().take(20).ifEmpty { null },
        )
    }

    private val EXPIRY = Regex("""(0?[1-9]|1[0-2])\s*[-/\s]\s*([0-9]{2}|[0-9]{4})""")

    /**
     * A typed expiry as the card keeps it: (MM, YYYY), (null, null) when none was typed, null for one it cannot read
     * ("1229", "13/29"). The same rule as web/pwcard.ts cardExp and the iPhone's PwCardValue.expiry (web/cardexp.cases.json).
     */
    fun expiryOf(exp: String): Pair<String?, String?>? {
        val t = exp.trim()
        if (t.isEmpty()) return null to null
        val g = EXPIRY.matchEntire(t)?.groupValues ?: return null
        return g[1].padStart(2, '0') to (if (g[2].length == 2) "20${g[2]}" else g[2])
    }

    /** The card field's JSON in the server's own key order, without empty keys. */
    fun cardJson(c: PwCard): String = kotlinx.serialization.json.buildJsonObject {
        put("number", kotlinx.serialization.json.JsonPrimitive(c.number))
        c.name?.let { put("name", kotlinx.serialization.json.JsonPrimitive(it)) }
        c.expMonth?.let { put("expMonth", kotlinx.serialization.json.JsonPrimitive(it)) }
        c.expYear?.let { put("expYear", kotlinx.serialization.json.JsonPrimitive(it)) }
        c.cvc?.let { put("cvc", kotlinx.serialization.json.JsonPrimitive(it)) }
        c.zip?.let { put("zip", kotlinx.serialization.json.JsonPrimitive(it)) }
    }.toString()

    /** "MM/YYYY" (the list's expiry), null without both. */
    fun expOf(c: PwCard): String? = if (c.expMonth != null && c.expYear != null) "${c.expMonth}/${c.expYear}" else null

    /** The editor's expiry field: "MM/YY". */
    fun expText(c: PwCard?): String = if (c?.expMonth != null && c.expYear != null) "${c.expMonth}/${c.expYear.takeLast(2)}" else ""

    /**
     * Move to another vault, done on this phone (the vault's key opened it): every field the item has, sealed again
     * to the target vault for a new item id (the id and the vault are in each field's AAD). POST /api/vault/passwords/item's
     * body for the target; the source item then goes to its vault's archive, as the web's move does (pwstore.ts moveItem).
     * `plain`: the item's opened fields.
     */
    fun moveBody(to: String, newId: String, item: PwItem, plain: Map<String, String>, seal: (field: String, plain: String) -> Map<String, Any?>): Map<String, Any?> = buildMap {
        put("vault", to); put("id", newId); put("kind", item.kind); put("title", item.title)
        put("urls", item.urls)
        item.folder?.let { put("folder", it) }
        item.last4?.let { put("last4", it) }
        item.exp?.let { put("exp", it) }
        put("fields", plain.filterValues { it.isNotEmpty() }.mapValues { (f, v) -> seal(f, v) })
    }

    /** A title when the person left it empty: a card's last four digits, a note's first line, a login's site or username. */
    fun titleFor(kind: String, title: String, url: String, username: String, card: PwCard?, notes: String): String = when (kind) {
        "card" -> title.trim().ifEmpty { card?.let { "•••• " + it.number.takeLast(4) } ?: "" }
        "note" -> title.trim().ifEmpty { notes.trim().lineSequence().firstOrNull().orEmpty().take(60) }
        else -> title(title, url, username)
    }

    /** A title when the person left it empty: the website's host, else the username. */
    fun title(title: String, url: String, username: String): String =
        title.trim().ifEmpty { url.trim().substringAfter("://").substringBefore('/').removePrefix("www.").ifEmpty { username.trim() } }
}

object PwSave {
    private val random = java.security.SecureRandom()

    /** A new item's id like the server's (26 of a-z0-9): it is part of every field's AAD. */
    fun newId(): String {
        val abc = "abcdefghijklmnopqrstuvwxyz0123456789"
        return String(CharArray(26) { abc[random.nextInt(abc.length)] })
    }

    /**
     * Where the login belongs: a page's address only from a known browser (as for filling), an app as
     * `androidapp://<package>` (how the fill finds it again). Null: a browser that named no page; the person types it.
     */
    fun urlFor(pkg: String?, webDomain: String?): String? {
        PwMatch.trustedDomain(pkg, webDomain)?.let { return "https://$it" }
        return if (pkg != null && pkg !in PwMatch.BROWSERS) "androidapp://$pkg" else null
    }

    /** The vault offered first: the one that already holds a login for this app or page, else the first one. */
    fun suggestedVault(vaults: List<PwVault>, items: Map<String, PwItems>, pkg: String?, webDomain: String?): PwVault? =
        vaults.firstOrNull { v -> items[v.slug]?.items.orEmpty().any { PwMatch.score(it, pkg, webDomain) > 0 } } ?: vaults.firstOrNull()

    /**
     * The login this save changes: one in the vault that fits the app or page and has the same username (`userOf`
     * opens an item's username; null when the vault is not open). A new password then replaces the old one, which
     * the server keeps in the item's history.
     */
    fun existing(items: List<PwItem>, pkg: String?, webDomain: String?, username: String, userOf: (PwItem) -> String?): PwItem? =
        items.filter { it.kind == "login" && PwMatch.score(it, pkg, webDomain) > 0 }.firstOrNull { (userOf(it) ?: "").trim().equals(username.trim(), ignoreCase = true) }

    /**
     * The request body. A new login: its own id, title, address, username and password. A change of `existing`: only
     * the password (and the address when it is new to the item). Nothing secret in the clear.
     */
    fun body(person: String, vault: PwVault, title: String, url: String?, username: String, password: String, existing: PwItem? = null, id: String = existing?.id ?: newId()): Map<String, Any?> {
        require(password.isNotEmpty()) { tr("No password to save.") }
        fun seal(field: String, v: String) = PwKeys.sealField(vault.publicKey, person, vault.slug, id, field, v).toMap()
        if (existing != null) {
            val urls = if (url == null || existing.urls.any { it.equals(url, ignoreCase = true) }) null else existing.urls + url
            return buildMap {
                put("vault", vault.slug); put("id", id)
                urls?.let { put("urls", it) }
                put("fields", mapOf("password" to seal("password", password)))
            }
        }
        val fields = buildMap<String, Any?> {
            if (username.isNotBlank()) put("username", seal("username", username.trim()))
            put("password", seal("password", password))
        }
        return mapOf("vault" to vault.slug, "id" to id, "kind" to "login", "title" to title.trim().ifEmpty { url?.substringAfter("://") ?: username.trim() }, "urls" to listOfNotNull(url), "fields" to fields)
    }
}

/**
 * A verification code to keep (docs/passwords.md "Verification codes"): an otpauth://totp/<issuer>:<account>?secret=…
 * link from a site's QR code or a tapped link. Dreamshift keeps the whole link as the login's `otp` field, sealed here to
 * the vault's key, and fills the code like a password (FillActivity). Plain rules, tested in PasswordsTest; the
 * iPhone's are PwOtpLink in PasswordShared.swift.
 */
data class PwCode(val uri: String, val issuer: String, val account: String) {
    companion object {
        /** Null for anything but a TOTP link Totp can read (digits 6–10, period 10–300, a secret of 10+ bytes). */
        fun parse(s: String): PwCode? {
            val t = s.trim()
            val u = runCatching { java.net.URI(t) }.getOrNull() ?: return null
            if (!u.scheme.equals("otpauth", true) || !u.host.equals("totp", true)) return null
            val q = (u.rawQuery ?: "").split('&').mapNotNull { p -> p.split('=', limit = 2).takeIf { it.size == 2 }?.let { it[0].lowercase() to java.net.URLDecoder.decode(it[1], "UTF-8") } }.toMap()
            val digits = q["digits"]?.toIntOrNull() ?: 6
            val period = q["period"]?.toIntOrNull() ?: 30
            if (digits !in 6..10 || period !in 10..300) return null
            val sp = runCatching { Totp.spec(t) }.getOrNull() ?: return null
            if (sp.secret.size < 10) return null
            val label = (u.path ?: "").trimStart('/')
            val parts = label.split(':', limit = 2).map { it.trim() }
            val account = if (parts.size == 2) parts[1] else label
            val issuer = q["issuer"]?.takeIf { it.isNotBlank() } ?: if (parts.size == 2) parts[0] else ""
            return PwCode(t, issuer, account)
        }
    }

    /** The logins this code likely belongs to, best first: the issuer in the title or a host, the account as the username. */
    fun ranks(items: List<Triple<PwVault, PwItem, String?>>): List<Triple<PwVault, PwItem, String?>> {
        val iss = issuer.lowercase().filterNot { it.isWhitespace() }
        val acc = account.lowercase()
        fun score(r: Triple<PwVault, PwItem, String?>): Int {
            var s = 0
            if (iss.isNotEmpty()) {
                val t = r.second.title.lowercase().filterNot { it.isWhitespace() }
                if (t.contains(iss) || (t.isNotEmpty() && iss.contains(t))) s += 2
                if (r.second.hosts.any { h -> h.lowercase().replace(".", "").contains(iss) || h.lowercase().split('.').contains(iss) }) s += 2
            }
            if (acc.isNotEmpty() && r.third?.lowercase() == acc) s += 3
            return s
        }
        return items.map { it to score(it) }.filter { it.second > 0 }.sortedByDescending { it.second }.map { it.first }
    }

    /** The body of POST /api/vault/passwords/item: the code into `existing`, or a new login with the account and code. */
    fun body(person: String, vault: PwVault, title: String, existing: PwItem? = null, id: String = existing?.id ?: PwSave.newId()): Map<String, Any?> {
        fun seal(field: String, v: String) = PwKeys.sealField(vault.publicKey, person, vault.slug, id, field, v).toMap()
        if (existing != null) return mapOf("vault" to vault.slug, "id" to id, "fields" to mapOf("otp" to seal("otp", uri)))
        val host = issuer.trim().lowercase()
        val fields = buildMap<String, Any?> {
            if (account.isNotBlank()) put("username", seal("username", account.trim()))
            put("otp", seal("otp", uri))
        }
        return mapOf("vault" to vault.slug, "id" to id, "kind" to "login", "title" to title.trim().ifEmpty { issuer.ifEmpty { "Verification code" } },
            "urls" to listOfNotNull(host.takeIf { it.contains('.') && !it.contains(' ') }?.let { "https://$it" }), "fields" to fields)
    }
}
