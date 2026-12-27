package dev.taskdesk.mobile.vault

import android.app.Application
import dev.taskdesk.mobile.Pairing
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
import dev.taskdesk.mobile.tr
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

/** One request that waits for the person's approval, for the popup and a task's card (ios PendingApproval). */
sealed class Pending(val id: String, val taskId: String?) {
    class Mac(val g: MacGrant) : Pending("m:" + g.id, g.taskId)
    class Login(val g: LoginGrant, val page: LoginsPage) : Pending("l:" + g.id, g.taskId)
    class Connector(val g: VaultGrant, val page: VaultPage) : Pending("c:" + g.id, g.taskId)
    class Sms(val r: SmsRequest) : Pending("s:" + r.id, r.taskId)

    val path: String get() = when (this) {
        is Mac -> "/api/vault/mac/${g.id}"
        is Login -> "/api/vault/logins/${g.id}"
        is Connector -> "/api/vault/grants/${g.id}"
        is Sms -> "/api/vault/sms/${r.id}"
    }
    // SMS and computer requests stay open on failure. A login or connector must be reopened
    // by the server, which tells us explicitly if it allows a retry.
    fun canRetry(note: Note) = !note.ok && (this is Sms || this is Mac || note.retryable)

    val title: String get() = when (this) {
        is Mac -> tr("Your computer?")
        is Login -> when (g.kind) { "change" -> tr("Change in 1Password?"); "card" -> tr("Pay on {sites}?", "sites" to g.sites.joinToString(", ")); "secret" -> tr("Use {sites}?", "sites" to g.sites.joinToString(", ")); else -> tr("Login for {sites}?", "sites" to g.sites.joinToString(", ")) }
        is Connector -> tr("Protected account?")
        is Sms -> tr("SMS code for {site}?", "site" to r.site)
    }
}

/**
 * The state of the Protected pages and the approval popup (ios VaultView, MacView, WebLoginsSections, SMSSections,
 * ApprovalCenter): GET /api/vault every few seconds while the app is in front, and the actions behind their buttons.
 */
class VaultModel(private val app: Application, private val scope: CoroutineScope, private val pairing: MutableStateFlow<Pairing?>) {
    val page = MutableStateFlow<VaultPage?>(null)
    val mac = MutableStateFlow<MacPage?>(null)
    val error = MutableStateFlow<String?>(null)
    val busy = MutableStateFlow<String?>(null)
    val note = MutableStateFlow<Note?>(null)
    /** The code of a pairing in progress (both screens show it). */
    val pairCode = MutableStateFlow<String?>(null)
    /** Paired: the computer's logins key and the code, until the person says the computer showed that code. */
    val confirmLogins = MutableStateFlow<Pair<String, String>?>(null)
    private val prefs = app.getSharedPreferences("protected", 0)
    /** How long one approval of the computer lasts (this phone's setting, minutes; 0 = every time). */
    val window = MutableStateFlow(prefs.getInt("macWindow", 120).takeIf { w -> Signed.windows.any { it.first == w } } ?: 120)
    /** The popup: requests put off with Later, and the last decision for a moment. */
    val later = MutableStateFlow<Set<String>>(emptySet())
    val result = MutableStateFlow<Pair<String, Note>?>(null)
    /** The decision under way: set the moment the fingerprint, face or screen lock passed (or Deny was tapped), until
     *  its outcome shows, so the popup says at once that it is being approved (ios ApprovalCenter.working). */
    val working = MutableStateFlow<Working?>(null)
    data class Working(val id: String, val denying: Boolean, val sms: Boolean)
    /** A request a task's card or a push asked to bring to the front. */
    val front = MutableStateFlow<String?>(null)
    /** "Link <computer> again" from its notification (the security switch, routes/passwords.ts switch-phone): Your
     *  computer starts linking at once once it has loaded. */
    val relinkNow = MutableStateFlow(false)
    /** A computer waits to be linked again: MainActivity opens Your computer by itself (at most every 10 minutes). */
    val askRelink = MutableStateFlow(false)
    private var relinkAskedAt = 0L
    /** Settings shows the Protected or Your computer page (they read /api/mac too, and more often). */
    var onPage = false
    private var poller: Job? = null
    private var triedAdd = false

    private val api: Api? get() = pairing.value?.let(::Api)

    /** A plain call of the Settings pages on this model (Your computer, Passwords and keys): the same routes as the web
     *  (/api/settings/personal, /api/chromebridge, /api/import-computer, /api/passwords). */
    suspend fun raw(path: String, method: String = "GET", body: Map<String, Any?>? = null, long: Boolean = false): String =
        (api ?: throw IllegalStateException(tr("Not connected"))).call(path, method, body, long)

    /** The Mac guard key's public half, when this phone has one (to tell whether the computer's paired phone is this one). */
    val myGuardKey = MutableStateFlow(GuardKey.existingPublicKey())

    fun start() {
        if (poller?.isActive == true) return
        poller = scope.launch {
            while (isActive) {
                load(quiet = true)
                delay(if (onPage) 3_000 else 6_000)
            }
        }
    }

    fun stop() { poller?.cancel(); poller = null }

    fun addMacLoginsLater(k: String) { scope.launch { addMacLogins(k) } }

    fun setWindow(m: Int) { window.value = m; prefs.edit().putInt("macWindow", m).apply() }

    /** The Mac's logins key the last pairing's code covered, kept on this phone (never taken from the server later). */
    private var pairedLoginsKey: String?
        get() = prefs.getString("pairedLoginsKey", null)
        set(v) { prefs.edit().apply { if (v == null) remove("pairedLoginsKey") else putString("pairedLoginsKey", v) }.apply() }

    suspend fun load(quiet: Boolean = false) {
        val server = pairing.value ?: return
        val asked = round
        val a = Api(server)
        try {
            val text = a.call("/api/vault?platform=android")
            if (asked != round || pairing.value != server) return
            val p = json.decodeFromString(VaultPage.serializer(), text)
            p.logins?.let { l ->
                ItemVaults.add(app, l.person, l.vaults.filter { it.tier == "item" }.map { it.slug } + l.listTokens.orEmpty().keys + l.grants.flatMap { it.itemTokens.orEmpty().keys })
                // Sealed connector approvals held on this phone: answer any remint ask and drop ended ones.
                MintHolder.prune(MintHolder.activeIds(l.grants, p.grants))
                l.grants.filter { it.remint == true }.forEach { g -> scope.launch(kotlinx.coroutines.Dispatchers.IO) { MintHolder.remint(g.id, a) } }
            }
            source = server
            page.value = p
            if (onPage) mac.value = runCatching { json.decodeFromString(MacPage.serializer(), a.call("/api/mac")) }.getOrNull() ?: mac.value
            error.value = null
            myGuardKey.value = GuardKey.existingPublicKey()
            val ids = pending().map { it.id }.toSet()
            later.value = later.value intersect ids
            // Paired, but the computer's logins key is not added yet: ask once per visit.
            val g = p.mac
            val k = pairedLoginsKey
            // The security switch's last step: opened from its notification, linking starts at once; else the phone
            // opens Your computer by itself, so nobody has to find the page.
            if (p.logins?.relink != null) {
                if (onPage && relinkNow.value && busy.value == null && g != null && g.connected) {
                    relinkNow.value = false
                    pair()
                    return
                }
                if (!onPage && System.currentTimeMillis() - relinkAskedAt > 600_000) {
                    relinkAskedAt = System.currentTimeMillis()
                    askRelink.value = true
                }
            }
            if (onPage && !triedAdd && busy.value == null && confirmLogins.value == null && g != null && pairedHere(g) && k != null && g.loginsMac != k && p.logins?.macToAdd != null) {
                triedAdd = true
                scope.launch { addMacLogins(k) }
            }
        } catch (e: Exception) {
            if (!quiet) error.value = e.message
        }
    }

    fun refresh() { scope.launch { load() } }
    fun openPage(on: Boolean) { onPage = on; if (on) { triedAdd = false; refresh() } }

    /** Every open request, oldest kind first (the popup shows the first one not put off). */
    fun pending(p: VaultPage? = page.value): List<Pending> {
        p ?: return emptyList()
        return buildList {
            // Only the paired phone can sign a grant the computer takes: others would only see it fail.
            p.mac?.takeIf(::pairedHere)?.grants.orEmpty().filter { it.state == "pending" }.forEach { add(Pending.Mac(it)) }
            p.logins?.let { l -> l.grants.filter { it.state == "pending" }.forEach { add(Pending.Login(it, l)) } }
            // A connector's sign-in lives on the phone that added it: another phone of the person could only fail. One
            // whose key or sign-in is on the server (level "Asks you") any of the person's phones approves.
            p.grants.filter { g -> g.state == "pending" && p.accounts.any { it.id == g.account && (it.isServerConnector || hasSignIn(it)) } }
                .forEach { add(Pending.Connector(it, p)) }
            p.sms.filter { it.state == "pending" }.forEach { add(Pending.Sms(it)) }
        }
    }

    fun putOff(id: String) { later.value = later.value + id }
    fun show(id: String) { later.value = later.value - id; front.value = id }
    /** A notification's request (its bare id): in front of the popup once it is loaded. */
    fun showGrant(grant: String) {
        // A computer asking to be paired (push.ts `grant: pair-<id>`) is no approval request: its page shows it.
        if (grant.startsWith("pair-")) return
        // "Link <computer> again": no request either; Your computer links at once.
        if (grant.startsWith("relink-")) { relinkNow.value = true; return }
        later.value = later.value.filterNot { it.substringAfter(':') == grant }.toSet(); front.value = grant
    }

    private var failed: Pending? = null
    private var source: Pairing? = null
    private var round = 0

    fun dismissResult() {
        failed = null
        result.value = null
    }

    private fun finish(id: String, n: Note?, retry: Pending? = null) {
        if (working.value?.id == id) working.value = null
        if (n != null) {
            note.value = n
            failed = retry
            val outcome = id to n
            result.value = outcome
            if (retry == null) scope.launch {
                delay(if (n.ok) 1_400 else 3_500)
                if (result.value === outcome) dismissResult()
            }
        }
        if (front.value == id) front.value = null
        refresh()
    }

    // Decisions (the same for the popup and the pages)

    fun approve(item: Pending, code: String? = null, typed: Boolean = true, sender: String? = null) {
        val server = pairing.value ?: return
        if (source != server || busy.value != null) return
        val a = Api(server)
        val asked = round
        busy.value = item.id
        val authed = { working.value = Working(item.id, denying = false, sms = item is Pending.Sms) }
        scope.launch {
            try {
                val n = when (item) {
                    is Pending.Mac -> Approve.mac(a, item.g, window.value, authed)
                    is Pending.Login -> Approve.login(a, app, item.g, item.page, authed)
                    is Pending.Connector -> Approve.connector(a, app, item.g, item.page, authed)
                    is Pending.Sms -> Approve.sms(a, item.r, SmsCode.clean(code.orEmpty()), typed, sender, authed)
                }
                if (asked != round || pairing.value != server) return@launch
                finish(item.id, n, if (n != null && item.canRetry(n)) item else null)
            } finally {
                busy.value = null
                if (working.value?.id == item.id) working.value = null
            }
        }
    }

    fun deny(item: Pending) {
        val server = pairing.value ?: return
        if (server != source || busy.value != null || pending().none { it.id == item.id }) return
        val asked = round
        busy.value = item.id
        working.value = Working(item.id, denying = true, sms = item is Pending.Sms)
        scope.launch {
            try {
                val error = Approve.deny(Api(server), item.path)
                if (asked == round && pairing.value == server) {
                    if (error == null) later.value = later.value + item.id
                    finish(item.id, error ?: Note(true, tr("The agent is told."), denied = true))
                }
            } finally {
                busy.value = null
                if (working.value?.id == item.id) working.value = null
            }
        }
    }

    fun canRetry(id: String) = failed?.id == id && source == pairing.value

    /** Login and connector failures ended the request. SMS and computer requests stay open.
     * Always show the request for a fresh approval, never replay the previous decision. */
    fun retryApproval() {
        val item = failed ?: return
        val server = pairing.value ?: return
        if (!canRetry(item.id) || busy.value != null) return
        val asked = round
        busy.value = item.id
        scope.launch {
            try {
                val id = when (item) {
                    is Pending.Mac, is Pending.Sms -> item.id
                    else -> {
                        val response = Approve.retry(Api(server), item.path)
                        if (asked != round || pairing.value != server) return@launch
                        val newId = response.getOrElse {
                            dismissResult()
                            finish(item.id, Note(false, it.message ?: tr("Failed.")))
                            return@launch
                        }
                        if (item is Pending.Connector) "c:$newId" else "l:$newId"
                    }
                }
                dismissResult()
                show(id)
                refresh()
            } finally { busy.value = null }
        }
    }

    /** End now: a connector, a website login, or (signed) the computer's access. */
    fun end(path: String) {
        val a = api ?: return
        scope.launch {
            runCatching { a.call("$path/end", "POST", emptyMap()) }.onFailure { note.value = Note(false, it.message ?: tr("Failed.")) }
            refresh()
        }
    }

    fun endMac(g: MacGrant) {
        val a = api ?: return
        scope.launch {
            try {
                val text = Signed.revoke(g.id, g.mac)
                val signature = GuardKey.sign(text, tr("End the computer access now"), g.reason)
                a.call("/api/vault/mac/${g.id}/end", "POST", mapOf("text" to text, "signature" to signature), long = true)
            } catch (_: Cancelled) {
            } catch (e: Exception) { note.value = Note(false, e.message ?: tr("Failed.")) }
            refresh()
        }
    }

    // Protected connectors


    fun removeAccount(acc: VaultAccount) {
        val a = api ?: return
        SecretStore.delete(app, acc.secretName)
        scope.launch {
            runCatching { a.call("/api/vault/accounts/remove", "POST", mapOf("id" to acc.id)) }.onFailure { note.value = Note(false, it.message ?: tr("Failed.")) }
            load()
        }
    }

    fun hasSignIn(acc: VaultAccount) = SecretStore.has(app, acc.secretName)

    // Your computer: the Mac guard

    fun pairedHere(g: VaultMac) = g.paired && g.phone != null && g.phone == myGuardKey.value
    val loginsKeyToAdd: String? get() = pairedLoginsKey

    /** The guard's computer's platform (/api/vault's `mac`, else /api/mac `macs`; older servers: a Mac). */
    val computerPlatform: String get() {
        page.value?.mac?.platform?.let { return it }
        val list = mac.value?.macs.orEmpty()
        val id = page.value?.mac?.id
        return (list.firstOrNull { it.id == id } ?: list.firstOrNull())?.platform ?: "mac"
    }
    /** How that computer approves (Touch ID, Windows Hello or the desktop app's confirmation), from the logins page. */
    val computerCheck: String get() {
        val pl = computerPlatform
        val l = page.value?.logins
        val c = l?.computers?.firstOrNull { (it.platform ?: "mac") == pl } ?: l?.mac?.takeIf { (it.platform ?: "mac") == pl }
        return ComputerCheck.name(pl, c?.presence)
    }

    fun setMacAuto(on: Boolean) {
        val a = api ?: return
        val before = mac.value
        mac.value = before?.copy(auto = MacPage.Switch(on))
        scope.launch {
            runCatching { a.call("/api/mac/auto", "POST", mapOf("on" to on)) }.onFailure { mac.value = before; note.value = Note(false, it.message ?: tr("Failed.")) }
        }
    }

    /** Settings › Your computer › Keep awake (POST /api/mac/awake): toggles keep awake on a paired computer. */
    fun setMacAwake(c: MacPage.Paired, on: Boolean) {
        val a = api ?: return
        val key = "awake-${c.id}"
        if (busy.value == key) return
        val before = mac.value
        val ready = c.info?.awake?.ready ?: (c.platform != "mac")
        mac.value = before?.copy(macs = before.macs.map { m -> if (m.id == c.id) m.copy(info = (m.info ?: MacPage.Paired.Info()).copy(awake = MacPage.Paired.Awake(on, ready))) else m })
        busy.value = key
        scope.launch {
            try {
                val r = json.parseToJsonElement(a.call("/api/mac/awake", "POST", mapOf("on" to on, "mac" to c.id))).jsonObject
                val aw = r["awake"]?.jsonObject
                val updated = MacPage.Paired.Awake(
                    on = aw?.get("on")?.jsonPrimitive?.booleanOrNull ?: on,
                    ready = aw?.get("ready")?.jsonPrimitive?.booleanOrNull ?: ready,
                )
                mac.value = mac.value?.let { cur -> cur.copy(macs = cur.macs.map { m -> if (m.id == c.id) m.copy(info = (m.info ?: MacPage.Paired.Info()).copy(awake = updated)) else m }) }
            } catch (e: Exception) {
                mac.value = before
                note.value = Note(false, e.message ?: tr("Failed."))
            } finally {
                if (busy.value == key) busy.value = null
            }
        }
    }

    /**
     * "I'm closing my computer" (server/closing.ts, POST /api/mac/closing): every task there moves to the server; the
     * answer says how many move and how many of them were working (the iPhone's Your computer page does the same).
     */
    fun closing() {
        val a = api ?: return
        if (busy.value == "closing") return
        busy.value = "closing"
        scope.launch {
            try {
                val r = json.parseToJsonElement(a.call("/api/mac/closing", "POST", emptyMap<String, Any?>(), long = true)).jsonObject
                val moving = r["moving"]?.jsonPrimitive?.intOrNull ?: 0
                val working = r["working"]?.jsonPrimitive?.intOrNull ?: 0
                note.value = Note(true, closingText(moving, working))
            } catch (e: Exception) {
                note.value = Note(false, e.message ?: tr("Failed."))
            } finally {
                if (busy.value == "closing") busy.value = null
            }
        }
    }

    /** A computer that asks to be paired: allow it (also a refused one) or refuse it (it stops asking). POST /api/mac/pairing. */
    fun pairing(id: String, allow: Boolean) = macCall("/api/mac/pairing", mapOf("allow" to allow, "mac" to id))

    /** A refused computer may ask again. */
    fun forgetRefused(id: String) = macCall("/api/mac/refused/forget", mapOf("mac" to id))

    /** Several computers: the default one (run_on_mac without a name, "my-mac"). POST /api/mac/primary. */
    fun makeDefault(c: MacPage.Paired) = macCall("/api/mac/primary", mapOf("mac" to c.id), Note(true, tr("{name} is the default now: agents use it when they name no computer.", "name" to c.label)))

    /** Forget a paired computer, after this phone's own approval (fingerprint, face or screen lock). POST /api/mac/unpair. */
    fun forgetComputer(c: MacPage.Paired) {
        scope.launch {
            try {
                Auth.confirm(tr("Forget {name}?", "name" to c.label), tr("Agents can no longer run anything on it"))
            } catch (_: Cancelled) {
                return@launch
            } catch (e: Exception) {
                note.value = Note(false, e.message ?: tr("Failed."))
                return@launch
            }
            macCall("/api/mac/unpair", mapOf("mac" to c.id), Note(true, tr("Forgot {name}. It asks again the next time it connects.", "name" to c.label)))
        }
    }

    /**
     * Approve commands first from this phone (the web's Turn on / Turn off): it only asks the computer, which decides with
     * its own Touch ID (server/macguard.ts setMacGuard). The phone that approves turns it off with its own signed message
     * instead ([unpair] without keep): never unsigned.
     */
    fun switchGuard(on: Boolean) = guardCall(if (on) "guard-on" else "guard-off", "/api/mac/guard", mapOf("on" to on), if (on) tr("Computer guard is on.") else tr("Computer guard is off."))

    /** Asks the computer to forget its paired phone (Touch ID there, server/macguard.ts forgetMacPhone). */
    fun forgetPhone() = guardCall("guard-forget", "/api/mac/guard/forget", emptyMap(), tr("Your computer forgot the phone. Requests now ask on the computer."))

    private fun guardCall(what: String, path: String, body: Map<String, Any?>, done: String) {
        val a = api ?: return
        if (busy.value != null) return
        busy.value = what
        scope.launch {
            try {
                a.call(path, "POST", body, long = true)
                note.value = Note(true, done)
            } catch (e: Exception) {
                note.value = Note(false, e.message ?: tr("Failed."))
            } finally { if (busy.value == what) busy.value = null }
            load()
        }
    }

    private fun macCall(path: String, body: Map<String, Any>, done: Note? = null) {
        val a = api ?: return
        scope.launch {
            runCatching { a.call(path, "POST", body) }.onSuccess { if (done != null) note.value = done }.onFailure { note.value = Note(false, it.message ?: tr("Failed.")) }
            mac.value = runCatching { json.decodeFromString(MacPage.serializer(), a.call("/api/mac")) }.getOrNull() ?: mac.value
        }
    }

    /** One pairing for everything (commit, then reveal; server/macguardsig.ts pairCode). */
    fun pair() {
        val a = api ?: return
        busy.value = "pair"
        confirmLogins.value = null
        scope.launch {
            try {
                val key = GuardKey.publicKey()
                myGuardKey.value = key
                val nonce = Crypto.nonce()
                val b = json.parseToJsonElement(a.call("/api/vault/mac/pair/begin", "POST", mapOf("commit" to Crypto.pairCommit(key, nonce)), long = true)).jsonObject
                val macNonce = b["macNonce"]?.jsonPrimitive?.contentOrNull
                if ((b["ok"] as? JsonPrimitive)?.booleanOrNull != true || macNonce == null) throw IllegalStateException(b["error"]?.jsonPrimitive?.contentOrNull ?: tr("The computer did not answer. Update Dreamshift on the computer."))
                val loginsKey = b["loginsKey"]?.jsonPrimitive?.contentOrNull
                pairedLoginsKey = null
                val code = Crypto.pairCode(key, loginsKey, nonce, macNonce)
                pairCode.value = code
                val o = json.parseToJsonElement(a.call("/api/vault/mac/pair", "POST", mapOf("publicKey" to key, "nonce" to nonce), long = true)).jsonObject
                pairCode.value = null
                if ((o["ok"] as? JsonPrimitive)?.booleanOrNull == true) {
                    if (loginsKey != null) {
                        confirmLogins.value = loginsKey to code
                        note.value = Note(true, tr("Your computer says yes. Confirm the code below."))
                    } else note.value = Note(true, if (ComputerCheck.hasGuard(computerPlatform)) tr("Computer guard is on, if your computer showed {code} and you clicked Trust. Your computer now asks here before it runs anything for the server.", "code" to code) else tr("Linked, if your computer showed {code} and you clicked Trust.", "code" to code))
                } else note.value = Note(false, o["error"]?.jsonPrimitive?.contentOrNull ?: tr("The computer did not confirm."))
            } catch (e: Exception) {
                pairCode.value = null
                note.value = Note(false, e.message ?: tr("Failed."))
            } finally { busy.value = null }
            load()
        }
    }

    /** The person saw the same code on the computer (yes) or not (no). */
    fun confirmPairing(same: Boolean) {
        val c = confirmLogins.value ?: return
        confirmLogins.value = null
        if (!same) {
            note.value = Note(false, tr("Then something between your phone and your computer is wrong: nothing was sealed. Stop approvals on this phone below and turn them on again."))
            return
        }
        pairedLoginsKey = c.first
        triedAdd = true
        scope.launch { addMacLogins(c.first, c.second) }
    }

    /** One approval: signs the computer's logins key with the Mac guard key, opens this phone's copy of each on-request
     *  token and seals it to the computer's key right here. Only the new ciphertexts and the signature leave the phone. */
    suspend fun addMacLogins(macKey: String, code: String? = null) {
        val a = api ?: return
        val logins = page.value?.logins ?: return
        busy.value = "logins"
        try {
            val text = Signed.macKey(macKey)
            // The signature's own prompt is the approval; the logins key opens right after it (its short window).
            val signature = GuardKey.sign(text, tr("Approve website logins on your computer too"), code?.let { tr("Your computer (code {code}) approves too, with {check}", "code" to it, "check" to computerCheck) } ?: tr("Your paired computer approves too, with {check}", "check" to computerCheck))
            val mine = LoginsKey.existing()?.let(Crypto::keyCode)
            val sealed = mutableMapOf<String, Any?>()
            for ((slug, box) in logins.macSeal.orEmpty()) {
                if (box == null || box.kid != mine) continue
                val token = LoginsKey.open(box, SealPurpose.RELEASE, logins.person, slug)
                sealed[slug] = Crypto.seal(token, macKey, SealPurpose.RELEASE, logins.person, slug).toMap()
            }
            // Linking: this phone's own vaults go to the computer too (its keep copies), so both show the same vaults.
            val keep = mutableMapOf<String, Any?>()
            for ((slug, box) in logins.macKeep.orEmpty()) {
                if (box == null || box.kid != mine) continue
                val token = LoginsKey.open(box, SealPurpose.KEEP, logins.person, slug)
                keep[slug] = Crypto.seal(token, macKey, SealPurpose.KEEP, logins.person, slug).toMap()
            }
            a.call("/api/vault/logins/mac/approve", "POST", mapOf("publicKey" to macKey, "text" to text, "signature" to signature, "sealed" to sealed, "keep" to keep))
            note.value = Note(true, tr("Website logins on request can now be approved on your computer too, with {check}.", "check" to computerCheck))
        } catch (_: Cancelled) {
        } catch (e: Exception) {
            note.value = Note(false, e.message ?: tr("Failed."))
        } finally { busy.value = null }
        load()
    }

    /** Unpair (keep: the guard stays as set on the computer) or turn the guard off: signed here, so only this phone can. */
    fun unpair(g: VaultMac, keep: Boolean) {
        val a = api ?: return
        busy.value = "pair"
        scope.launch {
            try {
                var signed: Pair<String, String>? = null
                if (g.id != null && GuardKey.existingPublicKey() != null) {
                    val text = Signed.unpair(g.id, keep)
                    signed = text to GuardKey.sign(text, if (keep) tr("Stop approving your computer's requests on this phone") else tr("Turn the Computer guard off"), if (keep) tr("Your computer forgets this phone") else tr("The server may use your computer without asking again"))
                } else if (!keep) return@launch
                pairedLoginsKey = null
                confirmLogins.value = null
                pairCode.value = null
                var o: JsonObject = JsonObject(emptyMap())
                if (signed != null) o = json.parseToJsonElement(a.call("/api/vault/mac/unpair", "POST", mapOf("text" to signed.first, "signature" to signed.second, "queue" to keep), long = true)).jsonObject
                val ok = (o["ok"] as? JsonPrimitive)?.booleanOrNull == true
                if (!ok) runCatching { a.call("/api/vault/logins/mac/remove", "POST", emptyMap()) }
                note.value = when {
                    ok && (o["queued"] as? JsonPrimitive)?.booleanOrNull == true -> Note(true, tr("Stopped here. Your computer forgets this phone as soon as it is online again."))
                    ok -> Note(true, if (keep) (if (!ComputerCheck.hasGuard(computerPlatform)) tr("This phone no longer approves. Requests now ask on the computer, with {check}.", "check" to computerCheck) else if (g.on == true) tr("This phone no longer approves. Your Computer guard stays as it is: requests now ask on the computer.") else tr("This phone no longer approves. Your Computer guard stays as it is: off.")) else tr("Computer guard is off."))
                    signed == null -> Note(true, tr("Stopped here."))
                    else -> {
                        val why = o["error"]?.jsonPrimitive?.contentOrNull ?: tr("no answer")
                        Note(false, if (ComputerCheck.hasGuard(computerPlatform)) tr("Stopped here, but your computer did not take it ({error}). On the computer: Dreamshift ⇧D › Computer guard › Forget the phone. Turning it on again here also replaces it.", "error" to why) else tr("Stopped here, but your computer did not take it ({error}). Linking this phone again replaces it.", "error" to why))
                    }
                }
            } catch (_: Cancelled) {
            } catch (e: Exception) {
                note.value = Note(false, e.message ?: tr("Failed."))
            } finally { busy.value = null }
            load()
        }
    }

    // Website logins

    /** Makes this phone's logins key and sends its public half, signed with the Mac guard key. */
    fun setUpLogins(replace: Boolean) {
        val a = api ?: return
        val logins = page.value?.logins ?: return
        busy.value = "key"
        scope.launch {
            try {
                if (!LoginsKey.supported) throw IllegalStateException(tr("Website logins on request need Android 12 or newer."))
                GuardKey.publicKey()
                val pub = (if (replace) null else LoginsKey.existing()) ?: LoginsKey.make()
                val text = Signed.loginsKey(pub)
                val signature = GuardKey.sign(text, tr("Set up website logins on this phone"), tr("Only this phone opens your protected vaults"))
                a.call("/api/vault/logins/key", "POST", mapOf("publicKey" to pub, "text" to text, "signature" to signature, "replace" to replace))
                runCatching { Passwords.refresh(app, a) }
                note.value = Note(true, if (logins.paired == true) tr("Key {code} is set. Your computer gives this phone its vaults by itself within a few minutes.", "code" to Crypto.keyCode(pub)) else tr("Key {code} is set. Now add a vault.", "code" to Crypto.keyCode(pub)))
            } catch (_: Cancelled) {
            } catch (e: Exception) {
                note.value = Note(false, e.message ?: tr("Failed."))
            } finally { busy.value = null }
            load()
        }
    }

    fun syncLists() {
        val a = api ?: return
        val logins = page.value?.logins ?: return
        busy.value = "lists"
        scope.launch {
            try { note.value = Approve.syncLists(a, app, logins, null) } catch (_: Cancelled) {
            } catch (e: Exception) { note.value = Note(false, e.message ?: tr("Failed.")) } finally { busy.value = null }
            load()
        }
    }

    fun removeVault(v: LoginVaultInfo) {
        val a = api ?: return
        val person = page.value?.logins?.person.orEmpty()
        scope.launch {
            runCatching { a.call("/api/vault/logins/remove", "POST", mapOf("vault" to v.slug)) }
                .onSuccess {
                    KnownLists.drop(app, person, v.slug)
                    // What is left to do in the password manager itself, as the web says it.
                    note.value = Note(true, when (v.manager ?: "onepassword") {
                        "onepassword" -> tr("{name} removed. Delete its service account in 1Password too.", "name" to v.name)
                        "bitwarden" -> tr("{name} removed. Rotate the API key in Bitwarden too.", "name" to v.name)
                        else -> tr("{name} removed.", "name" to v.name)
                    })
                }
                .onFailure { note.value = Note(false, it.message ?: tr("Failed.")) }
            load()
        }
    }

    /** The vault a service-account token reads (exactly one), checked with the SDK here. */
    suspend fun checkToken(token: String): String {
        val vs = OnePassword.vaults(app, token.trim()).mapNotNull { it["title"]?.jsonPrimitive?.contentOrNull }
        if (vs.size != 1) throw IllegalStateException(if (vs.isEmpty()) tr("This token reads no vault.") else tr("This token reads {n} vaults. Make a service account for one vault only.", "n" to vs.size))
        if (page.value?.logins?.vaults.orEmpty().any { it.slug == Slug.of(vs[0]) }) throw IllegalStateException(tr("{name} is set up already.", "name" to vs[0]))
        return vs[0]
    }

    /** Connect a Bitwarden (or Vaultwarden) or KeePassXC vault that fills at once (the web's siteLoginsAddFreeOther):
     *  `fields` go straight to the server, which makes the manager's token of them, checks that it reads the vault and
     *  keeps it there; nothing of them is stored or logged on the phone. */
    suspend fun siteLoginsAddFreeOther(manager: String, name: String, account: String, fields: Map<String, String>): Note {
        val a = api ?: throw IllegalStateException(tr("Not paired."))
        val r = kotlinx.serialization.json.Json.parseToJsonElement(a.call("/api/site-logins/vault", "POST", mapOf("name" to name, "account" to account, "tier" to "free", "manager" to manager, "fields" to fields), long = true)).jsonObject["vault"]?.jsonObject
        val shown = r?.get("name")?.jsonPrimitive?.contentOrNull ?: name
        load()
        val n = r?.get("items")?.jsonPrimitive?.intOrNull ?: 0
        return Note(true, if (n == 1) tr("{name} added: 1 login agents can use.", "name" to shown) else tr("{name} added: {n} logins agents can use.", "name" to shown, "n" to n))
    }

    /** Adds a vault on this phone (no computer paired): the token sealed to this phone's key; for a free vault also a
     *  second, read-only token the server keeps. */
    suspend fun addVault(name: String, token: String, free: Boolean, readOnly: String): Note {
        val a = api ?: throw IllegalStateException(tr("Not paired."))
        val logins = page.value?.logins ?: throw IllegalStateException(tr("No website logins on this Dreamshift."))
        val mine = LoginsKey.existing() ?: throw IllegalStateException(tr("Set up website logins on this phone first."))
        val t = token.trim()
        val slug = Slug.of(name)
        val sealed = Crypto.seal(t, mine, SealPurpose.KEEP, logins.person, slug)
        // Its token stays here for reading and changes: never handed to Dreamshift (the free tier sends a read-only one).
        ItemVaults.add(app, logins.person, listOf(slug))
        val body = mutableMapOf<String, Any?>("name" to name, "account" to accountOf(t), "tier" to if (free) "free" else "item", "sealed" to sealed.toMap())
        if (free) body["token"] = readOnly.trim()
        a.call("/api/vault/logins/vault", "POST", body, long = true)
        var text = tr("{name} is added.", "name" to name)
        if (!free) {
            val (n, failed) = Approve.sendList(a, app, logins.person, slug, name, t)
            // One login says so in the singular, as on the iPhone (WebLogins' AddVaultSheet).
            text = when {
                failed == null && n == 1 -> tr("{name} is added: 1 login.", "name" to name)
                failed == null -> tr("{name} is added: {n} logins.", "name" to name, "n" to n)
                n == 1 -> tr("{name} is added: 1 login, some not read yet.", "name" to name)
                else -> tr("{name} is added: {n} logins, some not read yet.", "name" to name, "n" to n)
            }
        }
        load()
        return Note(true, text)
    }

    /** The sign-in address inside a service-account token (ops_ + base64 JSON). */
    fun accountOf(token: String): String = runCatching {
        val b = token.removePrefix("ops_").replace('-', '+').replace('_', '/')
        val o = json.parseToJsonElement(String(java.util.Base64.getDecoder().decode(b.padEnd((b.length + 3) / 4 * 4, '=')))).jsonObject
        o["signInAddress"]?.jsonPrimitive?.contentOrNull.orEmpty()
    }.getOrDefault("")

    /** Unpair this phone from Dreamshift: every protected secret and key goes (the Mac guard key too). */
    // Dreamshift's own vaults (vault/Passwords.kt, docs/passwords.md "On the phone")

    /** The vaults and their items again (the Passwords pages, and the copy autofill fills from). */
    fun loadPasswords(quiet: Boolean = true) {
        val a = api ?: return
        scope.launch { runCatching { Passwords.refresh(app, a) }.onFailure { if (!quiet) note.value = Note(false, it.message ?: tr("Failed.")) } }
    }

    /** Opens a vault on the Passwords page (the person's approval), held while the page is open. */
    fun openPasswords(v: PwVault) {
        if (busy.value != null) return
        busy.value = "pw:" + v.slug
        scope.launch {
            try { Passwords.unlock(listOf(v.slug), tr("Open {name}", "name" to v.name), tr("Dreamshift passwords on this phone")) }
            catch (_: Cancelled) {}
            catch (e: Exception) { note.value = Note(false, e.message ?: tr("Failed.")) }
            finally { busy.value = null }
        }
    }

    /**
     * Saves a new item (login, card or note) or a change (also a passkey's title, notes and folder: never its key).
     * Secret fields are sealed here, and only changed ones go; a change of secrets needs the vault open (its key reads
     * the old values). `card`: the card fields as typed (number, name, expiry, code, ZIP). `done(true)` when it is saved.
     */
    fun savePassword(v: PwVault, item: PwItem?, kind: String, title: String, url: String, folder: String, values: Map<String, String>, card: List<String>?, done: (Boolean) -> Unit) {
        val a = api ?: return
        if (busy.value != null) return
        busy.value = "pwsave:" + v.slug
        scope.launch {
            try {
                val person = Passwords.list.value?.person ?: throw IllegalStateException(tr("The vaults are not loaded yet."))
                val key = Passwords.key(v.slug)
                if (key == null && (values.any { it.value.isNotEmpty() } || card != null)) throw IllegalStateException(tr("Open the vault first."))
                val id = item?.id ?: PwSave.newId()
                val old = if (item != null && key != null) PwKeys.secrets(key, v.publicKey, item) else null
                val was = old?.let { PwEdit.values(it) } ?: emptyMap()
                val c = card?.let { PwEdit.cardOf(it[0], it[1], it[2], it[3], it[4]) }
                val k = item?.kind ?: kind
                val body = PwEdit.body(
                    v.slug, id, item, PwEdit.titleFor(k, title, url, values["username"].orEmpty(), c, values["notes"].orEmpty()), url, was, values,
                    { f, plain -> PwKeys.sealField(v.publicKey, person, v.slug, id, f, plain).toMap() },
                    kind = kind, folder = folder, card = c, wasCard = old?.card,
                )
                a.call("/api/vault/passwords/item", "POST", body)
                runCatching { Passwords.refresh(app, a) }
                note.value = Note(true, if (item == null) tr("{name} saved.", "name" to (body["title"] as? String).orEmpty().ifEmpty { tr("The item") }) else tr("Saved."))
                done(true)
            } catch (e: Exception) { note.value = Note(false, e.message ?: tr("Failed.")); done(false) }
            finally { busy.value = null }
        }
    }

    /**
     * Move to another vault, on this phone (the source vault is open): every field sealed again to the target, then
     * the item goes to its old vault's archive (as the web's move). A move into a protected vault, or out of one, asks
     * for the fingerprint, face or screen lock first.
     */
    fun movePassword(v: PwVault, item: PwItem, to: PwVault) {
        val a = api ?: return
        if (busy.value != null) return
        busy.value = "pwmove:" + v.slug
        scope.launch {
            try {
                val person = Passwords.list.value?.person ?: throw IllegalStateException(tr("The vaults are not loaded yet."))
                val key = Passwords.key(v.slug) ?: throw IllegalStateException(tr("Open the vault first."))
                if (to.level != "free" || v.level != "free") Auth.confirm(tr("Move {name} to {vault}", "name" to item.title, "vault" to to.name), tr("Dreamshift passwords on this phone"))
                val plain = item.fields.mapValues { (f, sealed) -> PwKeys.openField(key, v.publicKey, item.id, f, sealed) }
                val id = PwSave.newId()
                a.call("/api/vault/passwords/item", "POST", PwEdit.moveBody(to.slug, id, item, plain) { f, p -> PwKeys.sealField(to.publicKey, person, to.slug, id, f, p).toMap() })
                a.call("/api/vault/passwords/delete", "POST", mapOf("vault" to v.slug, "id" to item.id))
                runCatching { Passwords.refresh(app, a) }
                note.value = Note(true, tr("{name} moved.", "name" to item.title.ifEmpty { tr("The item") }))
            } catch (_: Cancelled) {
            } catch (e: Exception) { note.value = Note(false, e.message ?: tr("Failed.")) }
            finally { busy.value = null }
        }
    }

    /** A free vault's items that look like banking, shopping or cards (GET /api/passwords/<slug>/suggestions). */
    suspend fun splitSuggestions(slug: String): List<PwSplit> = runCatching {
        json.decodeFromString(PwSplits.serializer(), raw("/api/passwords/" + java.net.URLEncoder.encode(slug, "UTF-8") + "/suggestions")).suggestions
    }.getOrDefault(emptyList())

    /**
     * Move to a protected vault… (the web's guided split, POST /api/passwords/move-many): the picked items of a free
     * vault into a protected vault (`to`), or into a new one (`newName` + `newLevel`). `done(true)` once moved.
     */
    fun moveMany(from: String, ids: List<String>, to: String?, newName: String, newLevel: String, done: (Boolean) -> Unit) {
        val a = api ?: return
        if (busy.value != null) return
        busy.value = "pwmovemany:" + from
        scope.launch {
            try {
                val body = if (to != null) mapOf("slug" to from, "ids" to ids, "to" to to) else mapOf("slug" to from, "ids" to ids, "newVault" to mapOf("name" to newName.trim(), "level" to newLevel))
                val r = json.decodeFromString(PwMoved.serializer(), a.call("/api/passwords/move-many", "POST", body, long = true))
                runCatching { Passwords.refresh(app, a) }
                val name = r.vault?.name ?: Passwords.list.value?.vaults?.firstOrNull { it.slug == r.to }?.name ?: r.to
                note.value = Note(true, if (r.moved == 1) tr("Moved 1 item to {name}.", "name" to name) else tr("Moved {n} items to {name}.", "n" to r.moved, "name" to name))
                done(true)
            } catch (e: Exception) { note.value = Note(false, e.message ?: tr("Failed.")); done(false) }
            finally { busy.value = null }
        }
    }

    /** Deletes an item (the server keeps it in the vault's archive). */
    fun deletePassword(v: PwVault, item: PwItem) {
        val a = api ?: return
        if (busy.value != null) return
        busy.value = "pwdel:" + v.slug
        scope.launch {
            try {
                a.call("/api/vault/passwords/delete", "POST", mapOf("vault" to v.slug, "id" to item.id))
                runCatching { Passwords.refresh(app, a) }
                note.value = Note(true, tr("{name} deleted.", "name" to item.title.ifEmpty { tr("The item") }))
            } catch (e: Exception) { note.value = Note(false, e.message ?: tr("Failed.")) }
            finally { busy.value = null }
        }
    }

    /** A vault's new name (POST /api/passwords/rename, as the web's Rename): its slug stays, so agents and autofill keep using it. */
    fun renamePasswordVault(v: PwVault, name: String) {
        val a = api ?: return
        val n = name.trim()
        if (busy.value != null || n.isEmpty() || n == v.name) return
        busy.value = "pwrename:" + v.slug
        scope.launch {
            try {
                a.call("/api/passwords/rename", "POST", mapOf("slug" to v.slug, "name" to n))
                runCatching { Passwords.refresh(app, a) }
                note.value = Note(true, tr("{old} is now {name}.", "old" to v.name, "name" to n))
            } catch (e: Exception) { note.value = Note(false, e.message ?: tr("Failed.")) }
            finally { busy.value = null }
        }
    }

    /**
     * Deletes a vault with every item in it (POST /api/passwords/delete-vault), after the person's fingerprint, face or
     * screen lock: it cannot be undone. `done()` once it is gone (the page goes back to the list).
     */
    fun deletePasswordVault(v: PwVault, done: () -> Unit) {
        val a = api ?: return
        if (busy.value != null) return
        busy.value = "pwdropvault:" + v.slug
        scope.launch {
            try {
                Auth.confirm(tr("Delete {name} and every item in it", "name" to v.name), tr("Dreamshift passwords on this phone"))
                a.call("/api/passwords/delete-vault", "POST", mapOf("slug" to v.slug))
                Passwords.lock()
                runCatching { Passwords.refresh(app, a) }
                note.value = Note(true, tr("{name} deleted.", "name" to v.name))
                done()
            } catch (_: Cancelled) {
            } catch (e: Exception) { note.value = Note(false, e.message ?: tr("Failed.")) }
            finally { busy.value = null }
        }
    }

    /** Archive: brings an item back into its vault. */
    fun restorePassword(v: PwVault, item: PwItem) {
        val a = api ?: return
        if (busy.value != null) return
        busy.value = "pwrestore:" + v.slug
        scope.launch {
            try {
                a.call("/api/vault/passwords/restore", "POST", mapOf("vault" to v.slug, "id" to item.id))
                runCatching { Passwords.refresh(app, a) }
                note.value = Note(true, tr("{name} is back.", "name" to item.title.ifEmpty { tr("The item") }))
            } catch (e: Exception) { note.value = Note(false, e.message ?: tr("Failed.")) }
            finally { busy.value = null }
        }
    }

    /** Archive: deletes an item for good (`archive: false`), after the person's fingerprint, face or screen lock. */
    fun deletePasswordForGood(v: PwVault, item: PwItem) {
        val a = api ?: return
        if (busy.value != null) return
        busy.value = "pwdrop:" + v.slug
        scope.launch {
            try {
                Auth.confirm(tr("Delete {name} for good", "name" to item.title.ifEmpty { tr("this item") }), tr("Dreamshift passwords on this phone"))
                a.call("/api/vault/passwords/delete", "POST", mapOf("vault" to v.slug, "id" to item.id, "archive" to false))
                runCatching { Passwords.refresh(app, a) }
                note.value = Note(true, tr("{name} deleted.", "name" to item.title.ifEmpty { tr("The item") }))
            } catch (_: Cancelled) {
            } catch (e: Exception) { note.value = Note(false, e.message ?: tr("Failed.")) }
            finally { busy.value = null }
        }
    }

    /** A vault's new level (less protection hands the vault's key over once, after the approval). */
    fun setPasswordLevel(v: PwVault, to: String) {
        val a = api ?: return
        if (busy.value != null) return
        busy.value = "pwlevel:" + v.slug
        scope.launch {
            try {
                Passwords.setLevel(a, v, to)
                note.value = Note(true, "${v.name}: ${PwLevel.label(to)}.")
                runCatching { Passwords.refresh(app, a) }
            } catch (_: Cancelled) {
            } catch (e: Exception) { note.value = Note(false, e.message ?: tr("Failed.")) }
            finally { busy.value = null }
        }
    }

    /** Another server is current: what was shown of the last one goes; this one's settings load (ServerFiles moved them). */
    fun switched() {
        Passwords.reset()
        page.value = null
        mac.value = null
        error.value = null
        note.value = null
        pairCode.value = null
        confirmLogins.value = null
        later.value = emptySet()
        round++
        source = null
        dismissResult()
        working.value = null
        front.value = null
        window.value = prefs.getInt("macWindow", 120).takeIf { w -> Signed.windows.any { it.first == w } } ?: 120
    }

    fun forgetAll() {
        Passwords.forget(app)
        SecretStore.clear(app)
        KnownLists.clear(app)
        ItemVaults.clear(app)
        prefs.edit().clear().apply()
        page.value = null
        mac.value = null
    }
}

/** What "I'm closing my computer" started, in the words of the iPhone's Your computer page (MacView.swift `closing`). */
fun closingText(moving: Int, working: Int): String =
    if (moving == 0) tr("No chat runs on your computer: close it whenever you like.")
    else if (working > 0) (if (moving == 1) tr("Moving 1 chat to the server: the working one finishes its step, pushes and goes on there (up to a minute).") else tr("Moving {n} chats to the server: working ones finish their step, push and go on there (up to a minute).", "n" to moving))
    else if (moving == 1) tr("Moving 1 chat to the server.") else tr("Moving {n} chats to the server.", "n" to moving)
