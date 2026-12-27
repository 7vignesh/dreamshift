package dev.taskdesk.mobile

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.io.File
import java.net.URI
import java.net.URLDecoder
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Host, port and token of the phone listener (server/mobile.ts), like `Pairing` in ios/Dreamshift/API.swift: on the
 * Dreamshift network (`mesh`) host and port are the server's name there; only the demo has none. Host and
 * port live in the app's preferences; the token only in a file encrypted with an Android Keystore key that never
 * leaves the phone (no backup: data_extraction_rules.xml).
 */
data class Pairing(val host: String, val port: Int, val token: String, val mesh: MeshLink? = null) {
    /** The demo ("Try the demo"): `Api` answers from `Demo`, nothing leaves the phone. */
    val isDemo: Boolean get() = host == Demo.HOST
    /** A pairing of an older build that went straight to host:port (over Tailscale, which Dreamshift no longer uses): it
     *  no longer loads (`SavedServers.pairing`), and the pairing screen says to make a phone code (`OLD_CODE`). */
    val isOld: Boolean get() = mesh == null && !isDemo
    /** On the Dreamshift network the requests go to the local proxy (`MeshNode.base`); this is only the server's name,
     *  for Settings. The demo: its own address, which `Api` answers from `Demo`. */
    val baseUrl: String get() = if (mesh != null) tr("Dreamshift network · {host}", "host" to host) else "http://${if (host.contains(':')) "[$host]" else host}:$port"

    companion object {
        const val DEFAULT_PORT = 5272
        val demo = Pairing(Demo.HOST, DEFAULT_PORT, "demo")

        /** What a scanned or pasted old pairing link (`isOldCode`) and an old saved pairing (`Pairing.isOld`) say. */
        val OLD_CODE: String get() = tr("This is an old Tailscale code. Dreamshift now connects through the Dreamshift network: make a phone code in Settings › Environments › Add › Add phone on a device that is in already.")

        /** A `taskdesk://pair?…` link of older servers (a pairing over Tailscale): no longer accepted (`OLD_CODE`). */
        fun isOldCode(link: String): Boolean {
            val u = runCatching { URI(DeepLink.canonical(link).trim()) }.getOrNull() ?: return false
            return u.scheme == "taskdesk" && u.host == "pair"
        }

        /**
         * taskdesk://join?control=https://…&target=<name>:<port>&key=…[&token=…] (docs/mesh.md, docs/phone-setup.md): the
         * server's own network. With `token` (Settings › Environments › Add › Add phone) the target
         * is the phone listener and the pairing is complete. Without it (a computer's join code: a new server's setup
         * code, Add a computer) the target is the web UI (port 80): the phone joins there and asks for its own token
         * (`POST /api/mobile/token`, `Join.needsToken`, Store.join). The key joins this phone's node once; it is never
         * stored. Only an https control URL and a plain host name as the target.
         */
        fun parseJoin(link: String): Join? {
            // A scanned, pasted or opened `dreamshift://join` is the same link (DeepLink).
            val u = runCatching { URI(DeepLink.canonical(link).trim()) }.getOrNull() ?: return null
            if (u.scheme != "taskdesk" || u.host != "join") return null
            val q = query(u.rawQuery ?: return null)
            val control = q["control"] ?: return null
            val target = q["target"] ?: return null
            val key = q["key"]?.takeIf { it.isNotEmpty() && it.length <= 200 && it.all { c -> c.isLetterOrDigit() || c == '-' || c == '_' } } ?: return null
            // No token (or an empty one): a computer's code. A token that is there must be a real one.
            val token = q["token"].orEmpty()
            if (token.isNotEmpty() && token.length < 32) return null
            val cu = runCatching { URI(control) }.getOrNull() ?: return null
            if (cu.scheme != "https" || cu.host.isNullOrEmpty() || !(cu.path.isNullOrEmpty() || cu.path == "/") || cu.rawQuery != null || cu.userInfo != null) return null
            val (name, port) = splitTarget(target) ?: return null
            return Join(Pairing(name, port, token, MeshLink(control.trimEnd('/'), target)), key)
        }

        /**
         * An invite link opened from outside the app (a web page, another app, a preview): the Dreamshift it
         * would connect to, for "Connect to this Dreamshift?" (MainActivity), or null when it is no such link. Such a link
         * never pairs by itself, like the iPhone (`Pairing.label` in ios/Dreamshift/API.swift).
         */
        fun offer(link: String): String? =
            parseJoin(link)?.let { j -> "${URI(j.pairing.mesh!!.control).host} (${tr("Dreamshift network")})" } // as the iPhone shows it

        /** "<name>:<port>" with a plain host name and a port, or null. */
        fun splitTarget(target: String): Pair<String, Int>? {
            val i = target.lastIndexOf(':')
            if (i <= 0) return null
            val name = target.substring(0, i)
            val port = target.substring(i + 1).toIntOrNull()?.takeIf { it in 1..65535 } ?: return null
            if (!Regex("^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$", RegexOption.IGNORE_CASE).matches(name)) return null
            return name to port
        }

        /**
         * The answer of `POST /api/mobile/token` (server/mobile.ts phoneTokenReply) for a join with a computer's code:
         * the final pairing on the same network (`control`), the phone listener's `target` and the phone's own token.
         * Throws with the server's words on a refusal.
         */
        fun fromTokenReply(control: String, status: Int, body: String): Pairing {
            val o = runCatching { kotlinx.serialization.json.Json.parseToJsonElement(body) as? kotlinx.serialization.json.JsonObject }.getOrNull()
            fun field(k: String) = (o?.get(k) as? kotlinx.serialization.json.JsonPrimitive)?.takeIf { it.isString }?.content
            if (status !in 200..299) throw java.io.IOException(field("error") ?: tr("Error {code}", "code" to status))
            val token = field("token")?.takeIf { it.length >= 32 } ?: throw java.io.IOException(tr("The server sent no phone token."))
            val target = field("target").orEmpty()
            val (name, port) = splitTarget(target) ?: throw java.io.IOException(tr("The server sent no phone token."))
            return Pairing(name, port, token, MeshLink(control, target))
        }

        /**
         * A desktop app's "Connect from my phone" QR code (electron/phonejoin.cjs, server/phonejoin.ts):
         * `taskdesk://add-computer?c=<claim token>&k=<public key>&name=<the computer's name>` (also `dreamshift://`). The
         * claim token is `tdc1_<22>_<43>` (the same as a setup without SSH); `k` is the computer's X25519 public key
         * (43 signs of base64url, required: the server seals the invite to it, so seeing the code is not enough to read
         * it); `c` and `k` each exactly once. `name` is optional, shown only in the question before the phone sends the
         * claim (control and format characters removed, at most 60 characters). Anything else: null.
         */
        fun parseAddComputer(text: String): AddComputer? {
            val u = runCatching { URI(DeepLink.canonical(text).trim()) }.getOrNull() ?: return null
            if (!u.scheme.equals("taskdesk", ignoreCase = true) || !u.host.equals("add-computer", ignoreCase = true)) return null
            if (!(u.rawPath.isNullOrEmpty() || u.rawPath == "/") || u.userInfo != null || u.port != -1) return null
            val pairs = (u.rawQuery ?: return null).split('&').map { it.substringBefore('=') to it.substringAfter('=', "") }
            fun one(k: String): String? {
                val all = pairs.filter { it.first == k }
                if (all.size > 1) throw IllegalArgumentException(k)
                return all.firstOrNull()?.let { URLDecoder.decode(it.second, "UTF-8") }
            }
            return runCatching {
                val claim = one("c")?.takeIf { CLAIM.matches(it) } ?: return null
                val key = one("k")?.takeIf { KEY.matches(it) } ?: return null
                AddComputer(claim, key, one("name")?.let(::computerName))
            }.getOrNull()
        }

        /** The claim token of a desktop app's QR code (server/phonejoin.ts TOKEN_RE). */
        private val CLAIM = Regex("^tdc1_[A-Za-z0-9_-]{22}_[A-Za-z0-9_-]{43}$")

        /** The computer's X25519 public key in the QR code: 32 bytes as unpadded base64url (electron/phonejoin.cjs). */
        private val KEY = Regex("^[A-Za-z0-9_-]{43}$")

        /** A computer's name from a scanned code: no control or format characters (no line breaks, no right-to-left
         *  tricks), at most 60 characters (whole code points), trimmed; empty: null. */
        private fun computerName(raw: String): String? {
            val clean = raw.codePoints().filter { c -> !Character.isISOControl(c) && Character.getType(c) != Character.FORMAT.toInt() }
                .toArray().let { String(it, 0, it.size) }.trim()
            val cut = if (clean.codePointCount(0, clean.length) > 60) clean.substring(0, clean.offsetByCodePoints(0, 60)) else clean
            return cut.trim().ifEmpty { null }
        }

        /** Full error text for a `taskdesk://join` link that could not be used (#1358). */
        @Suppress("UNUSED_PARAMETER")
        fun joinLinkError(link: String): String = tr("Not a Dreamshift network invite link.")

        private fun query(raw: String): Map<String, String> = raw.split('&').mapNotNull {
            val i = it.indexOf('=')
            if (i <= 0) null else it.substring(0, i) to URLDecoder.decode(it.substring(i + 1), "UTF-8")
        }.toMap()

        /** The current server (SavedServers), or the demo; null: not connected. */
        fun load(ctx: Context): Pairing? = SavedServers.currentPairing(ctx)
    }
}

/** A scanned "Connect from my phone" code of a desktop app (Pairing.parseAddComputer): the claim token and the computer's
 *  public key the phone sends to its server (POST /api/mesh/join with kind desktop; the server seals the invite to the
 *  key), and the computer's name, if the code had one. */
data class AddComputer(val claim: String, val key: String, val name: String?)

/**
 * A phone code typed by hand (web/paircode.ts, the same rules and cases: web/paircode.cases.json, PairCodeTest): the
 * server's address and a 12-sign code from Add phone (Settings › Environments › Add › Add phone, ⇧I) for when the
 * camera cannot scan. The phone asks the server's public sign-in address for the invite link behind the code
 * (`GET /pair/<code>`, server/paircodes.ts) and pairs with it like with a scanned one (Store.pair).
 */
object PairCode {
    const val ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
    const val LENGTH = 12
    const val DEFAULT_PORT = 8444

    data class Address(val host: String, val port: Int)

    /** With or without dashes and spaces, any case, O for 0 and I or L for 1, full-width or with the Japanese long vowel
     *  mark as a dash (TextIn): the 12 signs, or null. */
    fun normalize(text: String): String? {
        val s = TextIn.plain(text).uppercase().replace(Regex("[\\s\\-_.·–—]"), "").replace('O', '0').replace('I', '1').replace('L', '1')
        return if (s.length == LENGTH && s.all { it in ALPHABET }) s else null
    }

    fun format(code: String): String = code.chunked(4).joinToString("-")

    private fun isIPv4(s: String): Boolean {
        val p = s.split('.')
        return p.size == 4 && p.all { it.isNotEmpty() && it.length <= 3 && it.all(Char::isDigit) && it.toInt() <= 255 && it.toInt().toString() == it }
    }
    private val HOST = Regex("^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$")

    /** The address as the server shows it: the bare IP for `<ip>.sslip.io`, the port only when it is not 8444. */
    fun displayAddress(host: String, port: Int): String {
        val h = host.lowercase()
        val ip = h.removeSuffix(".sslip.io").takeIf { h.endsWith(".sslip.io") && isIPv4(it) }
        val shown = ip ?: h
        return if (port == DEFAULT_PORT) shown else "$shown:$port"
    }

    /** What the person typed as the server's address (an IPv4 address becomes `<ip>.sslip.io`), or null. */
    fun parseAddress(text: String): Address? {
        var s = text.trim().lowercase().replace(Regex("^https?://"), "")
        s = s.replace(Regex("/.*$"), "").removeSuffix(".")
        var port = DEFAULT_PORT
        Regex("^(.*):(\\d{1,5})$").find(s)?.let { m ->
            port = m.groupValues[2].toInt()
            if (port < 1 || port > 65535) return null
            s = m.groupValues[1]
        }
        if (s.isEmpty() || !HOST.matches(s) || s.contains("..")) return null
        if (s.all { it.isDigit() || it == '.' }) return if (isIPv4(s)) Address("$s.sslip.io", port) else null
        if (!s.contains('.')) return null
        return Address(s, port)
    }

    /** No redirects: the link must come from the typed address itself. */
    private val client by lazy { dev.taskdesk.mobile.api.Api.http.newBuilder().followRedirects(false).followSslRedirects(false).build() }

    fun url(a: Address, code: String): String = "https://${a.host}${if (a.port == 443) "" else ":${a.port}"}/pair/$code"

    /** The invite link behind a typed code, or why there is none in the person's words. */
    sealed class Result {
        data class Link(val link: String) : Result()
        data class Problem(val text: String) : Result()
    }

    /** Checks what was typed, asks the server and checks its answer: the invite link must be for the same server. */
    suspend fun fetch(addressText: String, codeText: String): Result = kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) {
        val a = parseAddress(addressText) ?: return@withContext Result.Problem(tr("Not a server address. Type it as shown next to the QR code, for example 192.0.2.10."))
        val code = normalize(codeText) ?: return@withContext Result.Problem(tr("The code has 12 letters and digits, like ABCD-EFGH-JKMN."))
        val req = okhttp3.Request.Builder().url(url(a, code)).header("Accept", "application/json").build()
        val (status, body) = try {
            client.newCall(req).execute().use { it.code to (it.body?.string() ?: "") }
        } catch (e: java.io.IOException) {
            return@withContext Result.Problem(tr("Cannot reach {host}. Check the address and that the phone is online.", "host" to displayAddress(a.host, a.port)))
        }
        answer(a, status, body)
    }

    /** The server's answer to `GET /pair/<code>` (pure, for tests). */
    fun answer(a: Address, status: Int, body: String): Result {
        val o = runCatching { kotlinx.serialization.json.Json.parseToJsonElement(body) as? kotlinx.serialization.json.JsonObject }.getOrNull()
        fun field(k: String) = (o?.get(k) as? kotlinx.serialization.json.JsonPrimitive)?.takeIf { it.isString }?.content
        return when {
            status == 404 && o == null -> Result.Problem(tr("This server cannot take typed codes yet. Scan the QR code or paste the link."))
            status == 404 -> Result.Problem(tr("This code is wrong, used or expired. Make a new one on the computer."))
            status == 429 -> Result.Problem(tr("Too many wrong codes. Wait 10 minutes, then try again."))
            status !in 200..299 -> Result.Problem(field("error") ?: tr("Error {code}", "code" to status))
            else -> {
                val link = field("link").orEmpty()
                val join = Pairing.parseJoin(link)
                val control = join?.pairing?.mesh?.control?.let { runCatching { URI(it).host?.lowercase() }.getOrNull() }
                if (join == null || control != a.host) Result.Problem(tr("The server sent no Dreamshift code.")) else Result.Link(link)
            }
        }
    }
}

/** The Dreamshift network of a pairing: the server's control URL and its name and phone port on the network. */
data class MeshLink(val control: String, val target: String)

/** A scanned invite link: the pairing and the one-time key for this phone's first start. */
data class Join(val pairing: Pairing, val key: String) {
    /** A computer's code: the node joins the web UI (port 80) and asks the server for this phone's token first. */
    val needsToken: Boolean get() = pairing.token.isEmpty()
    override fun toString() = "Join(${pairing.mesh})"
}

/** The servers' tokens (one file each, SavedServers.tokenFile), AES-GCM with one Keystore key (StrongBox when the
 *  phone has one). */
object TokenStore {
    private const val ALIAS = "taskdesk-token"
    /** The single pairing's token of before (SavedServers' migration). */
    const val LEGACY = "token.bin"
    private fun file(ctx: Context, name: String) = File(ctx.noBackupFilesDir, name)

    private fun key(): SecretKey {
        val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (ks.getKey(ALIAS, null) as? SecretKey)?.let { return it }
        fun make(strongBox: Boolean): SecretKey {
            val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
            val spec = KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .setIsStrongBoxBacked(strongBox)
                .build()
            gen.init(spec)
            return gen.generateKey()
        }
        return runCatching { make(true) }.getOrElse { make(false) }
    }

    fun write(ctx: Context, name: String, token: String) {
        val c = Cipher.getInstance("AES/GCM/NoPadding")
        c.init(Cipher.ENCRYPT_MODE, key())
        val out = c.iv + c.doFinal(token.toByteArray())
        file(ctx, name).writeText(Base64.encodeToString(out, Base64.NO_WRAP))
    }

    fun read(ctx: Context, name: String): String? = runCatching {
        val f = file(ctx, name)
        if (!f.exists()) return null
        val raw = Base64.decode(f.readText(), Base64.NO_WRAP)
        val c = Cipher.getInstance("AES/GCM/NoPadding")
        c.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, raw.copyOfRange(0, 12)))
        String(c.doFinal(raw.copyOfRange(12, raw.size)))
    }.getOrNull()

    fun delete(ctx: Context, name: String) { file(ctx, name).delete() }

    /** The last server is gone: the key goes too. */
    fun clearKey() { runCatching { KeyStore.getInstance("AndroidKeyStore").apply { load(null) }.deleteEntry(ALIAS) } }
}
