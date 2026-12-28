package dev.taskdesk.mobile.vault

import android.content.Context
import dev.taskdesk.mobile.api.Api
import dev.taskdesk.mobile.api.json
import dev.taskdesk.mobile.secure.Auth
import dev.taskdesk.mobile.secure.Cancelled
import dev.taskdesk.mobile.secure.Crypto
import dev.taskdesk.mobile.secure.GuardKey
import dev.taskdesk.mobile.secure.LoginsKey
import dev.taskdesk.mobile.secure.SealPurpose
import dev.taskdesk.mobile.secure.SecretStore
import dev.taskdesk.mobile.secure.Signed
import dev.taskdesk.mobile.plural
import dev.taskdesk.mobile.tr
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import java.text.DateFormat
import java.util.Date

/** What to tell the person after a decision. */
data class Note(val ok: Boolean, val text: String, val retryable: Boolean = false, val denied: Boolean = false)

/**
 * What each kind of approval does on Approve and Deny, in one place (ios ApproveActions.swift): the approval popup
 * and the Protected and Your computer pages call the same code. Every approve returns what to tell the person, or null
 * when the person cancelled the prompt (nothing happened). `authed` runs the moment the fingerprint, face or screen lock
 * passed, before the calls to Dreamshift: the popup then shows that it is being approved.
 */
object Approve {
    /** The end of an approval made now: "9:30" today, else with its day ("tomorrow 9:30", "Wed 9:30", "8 Dec 9:30"). Your
     *  computer can be opened for up to 24 h, and "until 9:30" for tomorrow morning read as an approval that was already
     *  over (web/approval.ts clock, iOS ApproveActions.untilText). */
    private fun time(minutesFromNow: Int): String {
        val now = System.currentTimeMillis()
        val end = now + minutesFromNow * 60_000L
        return if (dev.taskdesk.mobile.RemindTimes.isToday(end, now)) DateFormat.getTimeInstance(DateFormat.SHORT, dev.taskdesk.mobile.I18n.locale).format(Date(end))
        else dev.taskdesk.mobile.RemindTimes.text(end, now)
    }
    private fun obj(text: String): JsonObject = runCatching { json.parseToJsonElement(text).jsonObject }.getOrDefault(JsonObject(emptyMap()))

    // Protected connectors (server/vault.ts)

    /** The approval reads the sign-in; it mints an access token at the provider (read only, or with writing). */
    suspend fun connector(api: Api, ctx: Context, g: VaultGrant, page: VaultPage, authed: () -> Unit = {}): Note? {
        val path = "/api/vault/grants/${g.id}"
        val acc = page.accounts.firstOrNull { it.id == g.account }
        // A connector whose key or sign-in stays on the server: the lock screen, then the approval alone (nothing to mint).
        if (acc != null && acc.isServerConnector) {
            val name = acc.connector ?: g.account
            return try {
                val ok = Auth.confirm(if (g.mode == "write") tr("Read and write access to {name}", "name" to name) else tr("Read access to {name}", "name" to name), tr("{n} min for {task}: {reason}", "n" to g.minutes, "task" to g.taskTitle, "reason" to g.reason))
                if (!ok) return null
                authed()
                api.call("$path/approve", "POST", emptyMap<String, Any?>())
                Note(true, tr("Approved until {time}.", "time" to time(g.minutes)))
            } catch (e: Cancelled) {
                null
            } catch (e: Exception) {
                failed(api, path, e.message ?: tr("Failed."))
            }
        }
        val p = acc?.let { a -> page.providers.firstOrNull { it.id == a.provider } }
        // The server knows the account, but not as a sign-in this app can open (a kind of connector newer than this
        // build): say to update the app, not that the account is missing.
        if (acc == null) return failed(api, path, tr("This account is not set up on this phone."))
        if (p == null) return failed(api, path, tr("This request needs a newer Dreamshift app. Update the app and try again."))
        val write = g.mode == "write"
        return try {
            Auth.confirm(if (write) tr("Read and write access to {name}", "name" to (acc.connector ?: acc.email)) else tr("Read access to {name}", "name" to (acc.connector ?: acc.email)), tr("{n} min for {task}: {reason}", "n" to g.minutes, "task" to g.taskTitle, "reason" to g.reason))
            authed()
            val refresh = SecretStore.read(ctx, acc.secretName) ?: throw IllegalStateException(tr("The sign-in is not on this phone. Remove the account and add it again."))
            // A read approval asks for this app's own read scopes, never the server's, and refuses a token with more.
            val scope = if (write) p.access?.get("write") ?: p.accessScope["read"].orEmpty() else OAuth.readScopes(p.id).joinToString(" ")
            val t = try {
                OAuth.token(p, mapOf("grant_type" to "refresh_token", "refresh_token" to refresh, "scope" to scope))
            } catch (e: Exception) {
                // Writing may fall back to the sign-in's scopes (a provider that cannot narrow); reading never does.
                if (p.id == "microsoft" || !write) throw e
                OAuth.token(p, mapOf("grant_type" to "refresh_token", "refresh_token" to refresh))
            }
            if (!write && !OAuth.onlyReads(p.id, t.scope)) throw IllegalStateException(OAuth.moreThanRead(p))
            // A provider that rotates the refresh token: keep the new one (still inside the approval's few seconds).
            t.refresh_token?.takeIf { it != refresh }?.let { runCatching { SecretStore.save(ctx, acc.secretName, it) } }
            val access = t.access_token ?: throw IllegalStateException(tr("The provider gave no access token."))
            api.call("$path/approve", "POST", mapOf("accessToken" to access, "expiresIn" to (t.expires_in ?: 3600), "scope" to (t.scope ?: scope)))
            Note(true, tr("Approved until {time}.", "time" to time(g.minutes)))
        } catch (e: Cancelled) {
            null
        } catch (e: Exception) {
            failed(api, path, e.message ?: tr("Failed."))
        }
    }

    // Website logins, cards and 1Password changes (server/sitelogins.ts, server/itemlogins.ts)

    /** A signed change as lines, old → new (server/itemlogins.ts changeLines; never a secret). */
    fun changeLines(s: Shown): List<String>? {
        val c = runCatching { json.parseToJsonElement(s.change ?: return null).jsonObject }.getOrNull() ?: return null
        val op = c["op"]?.jsonPrimitive?.contentOrNull ?: return null
        val vault = c["vault"]?.jsonPrimitive?.contentOrNull ?: return null
        val f = (c["fields"] as? JsonObject) ?: JsonObject(emptyMap())
        fun str(k: String) = (f[k] as? JsonPrimitive)?.takeIf { it.isString }?.content
        val pw = when {
            (f["generate"] as? JsonPrimitive)?.booleanOrNull == true -> tr("a new generated password")
            f["passwordSha256"] != null || f["password"] != null -> tr("the password the agent gives")
            else -> null
        }
        val otp = f["otpSha256"] != null || f["otp"] != null
        val notes = f["notes"] != null
        val dash = { v: String -> v.ifEmpty { "–" } }
        fun row(label: String, now: String?, was: String? = null): String? {
            now ?: return null
            if (was != null && was != now) return "$label: ${dash(was)} → ${dash(now)}"
            return "$label: ${dash(now)}"
        }
        if (op == "create") return listOfNotNull(tr("New login in {vault}", "vault" to s.vaultName(vault)), row(tr("Title"), str("title")), row(tr("Website"), str("url")), row(tr("Username"), str("username")), pw?.let { tr("Password: {what}", "what" to it) }, if (otp) tr("One-time code: set") else null, if (notes) tr("Notes: set") else null)
        val item = c["item"]?.jsonPrimitive?.contentOrNull ?: return null
        val name = s.before?.let { "“${it.title}”" } ?: item
        return when (op) {
            "delete" -> {
                val archive = (c["archive"] as? JsonPrimitive)?.booleanOrNull ?: true
                listOf(if (archive) tr("Archive {name} in {vault} (it can be restored from the archive)", "name" to name, "vault" to s.vaultName(vault)) else tr("Delete {name} in {vault} (30 days in Recently Deleted)", "name" to name, "vault" to s.vaultName(vault)))
            }
            "move" -> listOf(tr("Move {name} from {vault} to {to}", "name" to name, "vault" to s.vaultName(vault), "to" to s.vaultName(c["to"]?.jsonPrimitive?.contentOrNull ?: return null)))
            "edit" -> listOfNotNull(tr("Change {name} in {vault}", "name" to name, "vault" to s.vaultName(vault)), row(tr("Title"), str("title"), s.before?.title), row(tr("Website"), str("url"), s.before?.url), row(tr("Username"), str("username"), s.before?.username), pw?.let { tr("Password: {what}", "what" to it) }, if (otp) tr("One-time code: new") else null, if (notes) tr("Notes: new") else null)
            else -> null
        }
    }

    // The approval popup's text (ios ApprovalFace): the site first, the rest small.

    /** Does a login's title only repeat its site ("Salesforce" for salesforce.com)? Then the popup leaves it out. */
    fun repeatsSite(title: String, hosts: List<String>): Boolean {
        val t = title.lowercase().filter { it.isLetterOrDigit() }
        if (t.isEmpty()) return true
        return hosts.any { h ->
            val host = h.lowercase().removePrefix("www.")
            val whole = host.filter { it.isLetterOrDigit() }
            val parts = host.split('.')
            val name = (if (parts.size > 1) parts[parts.size - 2] else host).filter { it.isLetterOrDigit() }
            t == whole || t == name
        }
    }

    /** "Work · 1Password": each vault once, with its password manager when known. */
    fun source(vaults: List<Pair<String, String?>>): String? {
        val parts = vaults.map { (name, m) -> listOfNotNull(name, managerName(m)).joinToString(" · ") }.distinct()
        return parts.takeIf { it.isNotEmpty() }?.joinToString(", ")
    }

    fun managerName(m: String?): String? = when (m) {
        "onepassword" -> "1Password" // i18n-ignore: a product name
        "bitwarden" -> "Bitwarden" // i18n-ignore: a product name
        "keepassxc" -> "KeePassXC" // i18n-ignore: a product name
        "taskdesk" -> "Dreamshift" // i18n-ignore: a product name
        else -> null
    }

    /** A change is approved only from its signed text; one the server sends without one cannot be shown truly. */
    fun loginCannotShow(g: LoginGrant): Boolean = g.kind == "change" && g.shown.let { it == null || (if (it.kind == "logins-change") changeLines(it) else null) == null }

    /** The text the prompt shows for a login request. */
    fun loginReason(g: LoginGrant): String {
        val s = g.shown
        if (s != null) {
            if (s.kind == "logins-change") return "${changeLines(s)?.firstOrNull() ?: tr("Change in 1Password")}: ${s.reason}"
            s.card?.let { c -> return tr("Pay on {sites} with {card}: {reason}", "sites" to s.sites.orEmpty().joinToString(", ") + (if (c.amount.isEmpty()) "" else " (${c.amount})"), "card" to (s.items?.firstOrNull()?.label ?: tr("a card")), "reason" to s.reason) }
            return tr("Login for {sites} ({vaults}): {reason}", "sites" to s.sites.orEmpty().joinToString(", "), "vaults" to s.items.orEmpty().map { s.vaultName(it.vault) }.toSortedSet().joinToString(", ") + (if (g.opens.isEmpty()) "" else "; " + tr("opens {vaults}", "vaults" to g.opens.joinToString(", "))), "reason" to s.reason)
        }
        g.mint?.let { m ->
            if (m.reveal == true) return tr("Hand {name} back to the server?", "name" to m.name) + " " + tr("Its sign-in goes back to the server, readable by it.")
            return tr("Use {sites}?", "sites" to g.sites.joinToString(", ")) + " " + g.reason
        }
        if (g.kind == "secret") return tr("Use {sites}?", "sites" to g.sites.joinToString(", ")) + " " + g.reason
        return if (g.kind == "card") tr("Pay on {sites} with {card}: {reason}", "sites" to g.sites.joinToString(", ") + (g.amount?.let { " ($it)" } ?: ""), "card" to (g.items.firstOrNull()?.title ?: tr("a card")), "reason" to g.reason)
        else tr("Login for {sites} ({vaults}): {reason}", "sites" to g.sites.joinToString(", "), "vaults" to tr("opens {vaults}", "vaults" to g.opens.joinToString(", ")), "reason" to g.reason)
    }

    /** Checks an item read from 1Password here against the signed item (id, title, the login's host or a card's last 4). */
    fun checked(got: JsonObject, item: SignedItem, card: Boolean): JsonObject {
        val meta = got["meta"] as? JsonObject ?: JsonObject(emptyMap())
        val hosts = runCatching { meta["hosts"]!!.jsonArray.map { it.jsonPrimitive.content } }.getOrDefault(emptyList())
        val isCard = got["kind"]?.jsonPrimitive?.contentOrNull == "card"
        val same = if (item.last4 != null) card && isCard && meta["last4"]?.jsonPrimitive?.contentOrNull == item.last4 else !isCard && item.itemHost != null && item.itemHost in hosts
        val secrets = got["secrets"] as? JsonObject
        if (meta["id"]?.jsonPrimitive?.contentOrNull != item.id || item.title.isEmpty() || meta["title"]?.jsonPrimitive?.contentOrNull != item.title || !same || secrets == null) {
            throw IllegalStateException(tr("“{title}” does not match the login in 1Password. Nothing was sent.", "title" to item.title))
        }
        return secrets
    }

    /** One approval, then each sealed token of the request opens here and goes to Dreamshift for this request only. */
    suspend fun login(api: Api, ctx: Context, g: LoginGrant, page: LoginsPage, authed: () -> Unit = {}): Note? {
        val path = "/api/vault/logins/${g.id}"
        val shown = g.shown
        var sig: java.security.Signature? = null
        // A token this phone knows as an item vault's (or its own write token) never goes to Dreamshift, whatever the
        // request says: only on-request tokens are handed over (docs/logins.md).
        g.sealed.orEmpty().keys.firstOrNull { ItemVaults.has(ctx, page.person, it) }?.let { slug ->
            return failed(api, path, tr("This request asks for the token of {vault}, which never leaves this phone. Refused.", "vault" to (g.vaultNames?.get(slug) ?: slug)))
        }
        try {
            sig = if (g.signText != null && !api.demo) GuardKey.prepare() else null
            val title = when {
                g.mint?.reveal == true -> tr("Hand {name} back to the server?", "name" to g.mint.name)
                g.mint != null -> tr("Connector sign-in")
                g.kind == "change" -> tr("Change in 1Password")
                g.kind == "card" -> tr("Pay with a card")
                else -> tr("Website login")
            }
            Auth.confirm(title, loginReason(g), crypto = sig)
        } catch (e: Cancelled) {
            return null
        } catch (e: Exception) {
            return Note(false, e.message ?: tr("Failed."))
        }
        authed()
        // The demo has no vault: the same prompt, then the demo's task goes on (nothing is read or paid).
        if (api.demo) return try {
            api.call("$path/approve", "POST", mapOf("rev" to (g.rev ?: 1)))
            Note(true, if (g.kind == "card") tr("Approved for one payment.") else tr("Approved."))
        } catch (e: Exception) { Note(false, e.message ?: tr("Failed.")) }
        return try {
            val body = mutableMapOf<String, Any?>("rev" to (g.rev ?: 1))
            var afterChange = emptyList<String>()
            var result: JsonObject? = null
            if (g.kind == "change") {
                val text = g.signText
                if (shown == null || changeLines(shown) == null || text == null) throw IllegalStateException(tr("This change has no text to sign: update Dreamshift on the server."))
                // Open what the change needs first (the approval lasts a few seconds), then 1Password.
                val prepared = prepareChange(shown, g, page)
                if (prepared != null) {
                    val mine = OnePassword.change(ctx, prepared.vaults, prepared.change, prepared.secrets, shown.before?.let { mapOf("title" to it.title) })
                    result = mine
                    body["result"] = mine
                    if ((mine["ok"] as? JsonPrimitive)?.booleanOrNull == true) afterChange = listOfNotNull(prepared.change["vault"]?.jsonPrimitive?.contentOrNull, prepared.change["to"]?.jsonPrimitive?.contentOrNull)
                } else {
                    // No token for this vault here: the paired computer checks this signature and runs exactly it.
                    body["text"] = text
                    body["signature"] = GuardKey.finish(sig, Signed.shownBytes(text))
                }
            } else if (g.mint != null) {
                val tokens = mutableMapOf<String, String>()
                for ((slug, s) in g.sealed.orEmpty()) {
                    s ?: throw IllegalStateException(tr("{vault} is not set up for this phone: run the setup on the computer again.", "vault" to (g.vaultNames?.get(slug) ?: slug)))
                    tokens[slug] = LoginsKey.open(s, SealPurpose.RELEASE, page.person, slug, g.vaultNames?.get(slug) ?: slug)
                }
                val vaultToken = LoginsKey.open(g.mint.keep, SealPurpose.KEEP, page.person, g.mint.vault, g.mint.name.ifBlank { g.mint.vault })
                val targetToken = g.mint.moveTo?.let { mv -> LoginsKey.open(mv.keep, SealPurpose.KEEP, page.person, mv.vault, mv.vault) }
                // Claim before refreshing so only one device uses a rotating refresh token. If another device claimed it
                // first, return without calling /fail (which would abort the other device's approval).
                val claim = try {
                    api.call("$path/claim", "POST", mapOf("rev" to (g.rev ?: 1)))
                } catch (e: Exception) {
                    return Note(false, e.message ?: tr("Approved on another device."))
                }
                // The sign-in as it is now: an approval of it just before may have rotated its refresh token.
                val fresh = ConnMint.claimAnswer(obj(claim))
                val (mint, moved) = ConnMint.claimed(g.mint, fresh)
                val minted = ConnMint.mintFromAsk(page.person, mint, if (moved) targetToken ?: "" else vaultToken, if (moved) null else targetToken, ConnMint.clearRotate(fresh == null))
                if (minted.held != null) MintHolder.hold(g.id, minted.held, g.minutes)
                body["tokens"] = tokens
                body["mint"] = minted.answer
            } else {
                val tokens = mutableMapOf<String, String>()
                for ((slug, s) in g.sealed.orEmpty()) {
                    s ?: throw IllegalStateException(tr("{vault} is not set up for this phone: run the setup on the computer again.", "vault" to (g.vaultNames?.get(slug) ?: slug)))
                    tokens[slug] = LoginsKey.open(s, SealPurpose.RELEASE, page.person, slug, g.vaultNames?.get(slug) ?: slug)
                }
                // One item per approval: this phone reads exactly the signed items from 1Password itself.
                val opened = mutableMapOf<String, String>()
                var missing = false
                for (i in shown?.items.orEmpty()) {
                    val st = g.itemTokens?.get(i.vault)
                    if (st == null || shown?.vaults?.get(i.vault) == null) { missing = true; continue }
                    opened.getOrPut(i.vault) { LoginsKey.open(st, SealPurpose.KEEP, page.person, i.vault, shown.vaultName(i.vault)) }
                }
                if (missing && shown != null && g.signText != null) {
                    // Items of a vault this phone has no token for: the paired computer reads them (it checks the signature).
                    body["text"] = g.signText
                    runCatching { GuardKey.finish(sig, Signed.shownBytes(g.signText)) }.getOrNull()?.let { body["signature"] = it }
                }
                val items = mutableMapOf<String, Any?>()
                for (i in shown?.items.orEmpty()) {
                    val token = opened[i.vault] ?: continue
                    val got = OnePassword.read(ctx, token, shown!!.vaultName(i.vault), i.id)
                    items["${i.vault}/${i.id}"] = checked(got, i, shown.card != null)
                }
                opened.clear()
                if (tokens.isEmpty() && items.isEmpty() && body["signature"] == null) throw IllegalStateException(tr("This phone has no token for these logins yet: run the logins setup on the computer."))
                body["tokens"] = tokens
                body["items"] = items
            }
            val data = api.call("$path/approve", "POST", body, long = true)
            body.clear()
            if (afterChange.isNotEmpty()) runCatching { syncLists(api, ctx, page, afterChange, confirmed = true) }
            val state = (obj(data)["grant"] as? JsonObject)?.get("state")?.jsonPrimitive?.contentOrNull
            if (g.kind == "change") {
                result?.let { r -> return if ((r["ok"] as? JsonPrimitive)?.booleanOrNull == true) Note(true, tr("Done in 1Password.")) else Note(false, tr("1Password refused the change: {error}", "error" to (r["error"]?.jsonPrimitive?.contentOrNull ?: tr("unknown")))) }
                return if (state == "approving" || state == "ended") Note(true, tr("Approved. Your computer makes the change.")) else Note(false, tr("The change could not be handed to the computer."))
            }
            if (g.mint?.reveal == true) {
                return if (state == "active" || state == "ended") Note(true, tr("Handed back to the server.")) else Note(false, tr("Could not hand the sign-in back to the server."))
            }
            if (state == "active") Note(true, if (g.kind == "card") tr("Approved for one payment.") else (if (g.minutes < 60) tr("Approved for {n} min.", "n" to g.minutes) else plural("Approved for 1 hour.", "Approved for {n} hours.", g.minutes / 60)))
            else Note(false, if (g.kind == "card") tr("Approved, but the card could not be read.") else tr("Approved, but no login could be fetched."))
        } catch (e: Exception) {
            failed(api, path, e.message ?: tr("Failed."))
        }
    }

    private class PreparedChange(val vaults: Map<String, Map<String, String>>, val change: JsonObject, val secrets: Map<String, String>)

    /** A signed change this phone can make itself (it holds the token of every vault it touches): the change as the
     *  text names it, and the values it names only by hash, checked against those hashes. Null: the computer makes it. */
    private fun prepareChange(s: Shown, g: LoginGrant, page: LoginsPage): PreparedChange? {
        val change = runCatching { json.parseToJsonElement(s.change ?: return null).jsonObject }.getOrNull() ?: return null
        val vault = change["vault"]?.jsonPrimitive?.contentOrNull ?: return null
        val slugs = listOf(vault) + if (change["op"]?.jsonPrimitive?.contentOrNull == "move") listOf(change["to"]?.jsonPrimitive?.contentOrNull.orEmpty()) else emptyList()
        if (slugs.any { g.itemTokens?.get(it) == null || s.vaults[it] == null }) return null
        val vaults = slugs.associateWith { slug -> mapOf("token" to LoginsKey.open(g.itemTokens!![slug]!!, SealPurpose.KEEP, page.person, slug, s.vaultName(slug)), "name" to s.vaultName(slug)) }
        val secrets = mutableMapOf<String, String>()
        var out = change
        (change["fields"] as? JsonObject)?.let { f0 ->
            val f = f0.toMutableMap()
            for ((field, key) in listOf("password" to "passwordSha256", "otp" to "otpSha256")) {
                val want = f[key]?.jsonPrimitive?.contentOrNull ?: continue
                val v = g.changeSecrets?.get(field)
                if (v == null || Crypto.secretHash(field, v) != want) throw IllegalStateException(tr("The change's {field} does not match what was signed. Nothing was changed.", "field" to field))
                secrets[field] = v
                f.remove(key)
            }
            out = JsonObject(change + ("fields" to JsonObject(f)))
        }
        return PreparedChange(vaults, out, secrets)
    }

    /** Reads the lists of the vaults this phone holds a token for and sends them to Dreamshift. `confirmed`: the
     *  approval was given just now; else this asks for it. One line per vault. */
    suspend fun syncLists(api: Api, ctx: Context, page: LoginsPage, only: List<String>?, confirmed: Boolean = false): Note {
        val tokens = page.listTokens ?: return Note(true, "")
        if (!confirmed) Auth.confirm(tr("Read your login lists"), tr("From 1Password, for Dreamshift (no passwords)"))
        // Open every token first (the approval lasts a few seconds), then read.
        val open = tokens.keys.sorted().filter { only?.contains(it) ?: true }.mapNotNull { slug ->
            val v = page.vaults.firstOrNull { it.slug == slug } ?: return@mapNotNull null
            Triple(v, runCatching { LoginsKey.open(tokens[slug]!!, SealPurpose.KEEP, page.person, slug, v.name) }, slug)
        }
        val lines = mutableListOf<String>()
        var ok = true
        for ((v, token, slug) in open) {
            try {
                val (n, failed) = sendList(api, ctx, page.person, slug, v.name, token.getOrThrow())
                // One login says so in the singular, as on the iPhone (ApproveActions.syncLists).
                if (failed != null) {
                    ok = false
                    lines += plural("{vault}: 1 login, some not read yet ({error})", "{vault}: {n} logins, some not read yet ({error})", n, "vault" to v.name, "error" to failed.take(80))
                } else lines += plural("{vault}: 1 login", "{vault}: {n} logins", n, "vault" to v.name)
            } catch (e: Exception) {
                ok = false
                lines += "${v.name}: ${e.message}"
            }
        }
        return Note(ok, lines.joinToString("\n"))
    }

    /** Reads a vault's list with the SDK and sends it (no secrets), keeping what it read for next time. */
    suspend fun sendList(api: Api, ctx: Context, person: String, slug: String, name: String, token: String): Pair<Int, String?> {
        val r = OnePassword.listing(ctx, token, name, KnownLists.of(ctx, person, slug))
        val index = runCatching { r["index"]!!.jsonArray }.getOrDefault(kotlinx.serialization.json.JsonArray(emptyList()))
        api.call("/api/vault/logins/list", "POST", mapOf("vault" to slug, "title" to (r["title"]?.jsonPrimitive?.contentOrNull ?: ""), "index" to index, "cards" to (r["cards"] ?: kotlinx.serialization.json.JsonArray(emptyList()))))
        (r["known"] as? JsonObject)?.let { KnownLists.set(ctx, person, slug, it) }
        return index.size to r["failed"]?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotEmpty() }
    }

    // SMS codes (server/smscode.ts)

    suspend fun sms(api: Api, r: SmsRequest, code: String, typed: Boolean, sender: String?, authed: () -> Unit = {}): Note? {
        try {
            Auth.confirm(tr("Send the SMS code to {site}", "site" to r.site), r.reason)
        } catch (e: Cancelled) {
            return null
        } catch (e: Exception) {
            return Note(false, e.message ?: tr("Failed."))
        }
        authed()
        return try {
            api.call("/api/vault/sms/${r.id}/approve", "POST", buildMap { put("code", code); put("via", if (typed) "typed" else "automation"); if (sender != null) put("sender", sender) })
            SmsConsent.remove(code)
            Note(true, tr("Sent. The agent types it into {host}.", "host" to r.host))
        } catch (e: Exception) {
            Note(false, e.message ?: tr("Failed."))
        }
    }

    // Your computer (server/macguard.ts)

    suspend fun mac(api: Api, g: MacGrant, window: Int, authed: () -> Unit = {}): Note? = try {
        val text = Signed.grant(g.id, g.mac, g.reason, g.taskId, g.scopes, window)
        val signature = if (window == 0) GuardKey.sign(text, tr("Let the server use your computer"), tr("{scope}, this step", "scope" to g.scopeText), g.reason)
        else GuardKey.sign(text, tr("Open your computer to the server"), tr("Every kind of access, all chats, for {time}", "time" to Signed.windowText(window)), g.reason)
        authed()
        api.call("/api/vault/mac/${g.id}/approve", "POST", mapOf("text" to text, "signature" to signature), long = true)
        Note(true, if (window == 0) tr("Approved for this step.") else tr("Your computer is open for all chats until {time}.", "time" to time(window)))
    } catch (e: Cancelled) {
        null
    } catch (e: Exception) {
        Note(false, e.message ?: tr("Failed."))
    }

    // Failed (the approval passed, the rest did not)

    /** The approval passed but this phone could not do it: Dreamshift ends the request with why (never a denial) and
     *  returns the text to show (server/vaulterrors.ts). Offline, the phone's own error. */
    suspend fun failed(api: Api, path: String, error: String): Note {
        val o = runCatching { obj(api.call("$path/fail", "POST", mapOf("error" to error))) }.getOrNull() ?: return Note(false, error)
        return Note(false, (o["grant"] as? JsonObject)?.get("error")?.jsonPrimitive?.contentOrNull ?: error,
            retryable = (o["retry"] as? JsonPrimitive)?.booleanOrNull == true)
    }

    /** "Try again" after a failure: Dreamshift opens the same request once more. The new id, or the error. */
    suspend fun retry(api: Api, path: String): Result<String> = runCatching {
        val id = (obj(api.call("$path/retry", "POST", emptyMap()))["grant"] as? JsonObject)?.get("id")?.jsonPrimitive?.contentOrNull
            ?: throw IllegalStateException(tr("Dreamshift did not open the request again."))
        id
    }

    /** Saying no needs no proof: no prompt. */
    suspend fun deny(api: Api, path: String): Note? = try {
        api.call("$path/deny", "POST", emptyMap())
        null
    } catch (e: Exception) {
        Note(false, e.message ?: tr("Failed."))
    }
}

/** What this phone kept of each vault's items since its last list (versions, titles, sites; never a secret), so a new
 *  list reads only new or changed items (ios KnownLists). In the app's no-backup folder. */
/** Vaults whose token must never leave this phone (item vaults, and this phone's own write token of a vault it added),
 *  per person: remembered from every page, never forgotten from a page that leaves them out. */
object ItemVaults {
    private fun file(ctx: Context) = java.io.File(ctx.noBackupFilesDir, "item-vaults.json")
    private fun all(ctx: Context): JsonObject = runCatching { json.parseToJsonElement(file(ctx).readText()).jsonObject }.getOrDefault(JsonObject(emptyMap()))
    fun has(ctx: Context, person: String, slug: String): Boolean =
        (all(ctx)[person] as? kotlinx.serialization.json.JsonArray)?.any { it.jsonPrimitive.contentOrNull == slug } == true
    @Synchronized fun add(ctx: Context, person: String, slugs: Collection<String>) {
        if (slugs.isEmpty() || slugs.all { has(ctx, person, it) }) return
        val a = all(ctx).toMutableMap()
        val had = (a[person] as? kotlinx.serialization.json.JsonArray)?.mapNotNull { it.jsonPrimitive.contentOrNull }.orEmpty()
        a[person] = kotlinx.serialization.json.JsonArray((had + slugs).distinct().map { JsonPrimitive(it) })
        file(ctx).writeText(JsonObject(a).toString())
    }
    fun clear(ctx: Context) { file(ctx).delete() }
}

object KnownLists {
    private fun file(ctx: Context) = java.io.File(ctx.noBackupFilesDir, "logins-known.json")
    private fun all(ctx: Context): JsonObject = runCatching { json.parseToJsonElement(file(ctx).readText()).jsonObject }.getOrDefault(JsonObject(emptyMap()))
    fun of(ctx: Context, person: String, slug: String): JsonObject = ((all(ctx)[person] as? JsonObject)?.get(slug) as? JsonObject) ?: JsonObject(emptyMap())
    @Synchronized fun set(ctx: Context, person: String, slug: String, known: JsonObject?) {
        val a = all(ctx).toMutableMap()
        val p = ((a[person] as? JsonObject) ?: JsonObject(emptyMap())).toMutableMap()
        if (known == null) p.remove(slug) else p[slug] = known
        a[person] = JsonObject(p)
        file(ctx).writeText(JsonObject(a).toString())
    }
    fun drop(ctx: Context, person: String, slug: String) = set(ctx, person, slug, null)
    fun clear(ctx: Context) { file(ctx).delete() }
}
