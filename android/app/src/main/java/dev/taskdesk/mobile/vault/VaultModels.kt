package dev.taskdesk.mobile.vault

import dev.taskdesk.mobile.api.json
import dev.taskdesk.mobile.secure.Sealed
import dev.taskdesk.mobile.tr
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.intOrNull

/** GET /api/vault on the phone listener (server/mobile.ts vaultRoute): everything the Protected pages show. */
@Serializable
data class VaultPage(
    val providers: List<VaultProvider> = emptyList(),
    val accounts: List<VaultAccount> = emptyList(),
    val grants: List<VaultGrant> = emptyList(),
    val mac: VaultMac? = null,
    val sms: List<SmsRequest> = emptyList(),
    val logins: LoginsPage? = null,
) {
    fun name(account: String) = accounts.firstOrNull { it.id == account }?.let { it.connector ?: it.email } ?: tr("Removed connector")
}

/** A provider to sign in with (server/vault.ts ProviderConfig): a public client with PKCE, no secret anywhere. */
@Serializable
data class VaultProvider(
    val id: String,
    val name: String,
    val clientId: String,
    val authorizeUrl: String,
    val tokenUrl: String,
    val redirectUri: String,
    val signInScope: String = "",
    val accessScope: Map<String, String> = emptyMap(),
    val signIn: Map<String, String>? = null,
    val access: Map<String, String>? = null,
    val authorizeExtra: Map<String, String> = emptyMap(),
)

@Serializable
data class VaultAccount(val id: String, val provider: String, val email: String, val connector: String? = null, val write: Boolean? = null, val off: Boolean? = null, val kind: String? = null) {
    /** A connector at "Asks you" whose key or sign-in stays on the server: approving needs no sign-in on this phone. */
    val isServerConnector: Boolean get() = kind == "connector"
    /** Where its refresh token is kept on this phone (the same key as the iPhone's Keychain item). */
    val secretName: String get() = "$provider:$email"
}

@Serializable
data class VaultCall(val at: Double = 0.0, val tool: String? = null, val path: String? = null, val status: JsonElement? = null) {
    val name: String get() = tool ?: path ?: "?"
    /** Lenient: an older server sends an HTTP status number. */
    val state: String get() {
        val s = status as? JsonPrimitive ?: return "ok"
        if (s.isString) return s.content
        val n = s.intOrNull ?: return "ok"
        return if (n in 200..299) "ok" else "error"
    }
}

@Serializable
data class VaultGrant(
    val id: String,
    val taskId: String = "",
    val taskTitle: String = "",
    val account: String = "",
    val reason: String = "",
    val minutes: Int = 0,
    val mode: String? = null,
    val state: String = "",
    val until: Double? = null,
    val calls: List<VaultCall> = emptyList(),
)

@Serializable
data class MacGrant(
    val id: String,
    val taskId: String = "",
    val taskTitle: String = "",
    val mac: String = "",
    val scopes: List<String> = emptyList(),
    val minutes: Int = 0,
    val reason: String = "",
    val state: String = "",
    val until: Double? = null,
    val allTasks: Boolean? = null,
    val once: Boolean? = null,
) {
    val scopeText: String get() = scopes.joinToString(", ") { when (it) { "shell" -> tr("commands and files"); "session" -> tr("a whole chat"); "tools" -> tr("tools (Cua Driver)"); else -> it } }
}

/** The Mac part of /api/vault (ios VaultMac). */
@Serializable
data class VaultMac(
    val connected: Boolean = false,
    val paired: Boolean = false,
    val on: Boolean? = null,
    val phone: String? = null,
    val unpairQueued: Boolean? = null,
    val setOnMac: Boolean? = null,
    val id: String? = null,
    val grants: List<MacGrant> = emptyList(),
    val pair2: Boolean? = null,
    val loginsMac: String? = null,
    /** The computer the phone pairs with: mac, windows or linux (older servers: missing, a Mac). */
    val platform: String? = null,
)

/** GET /api/mac (the channel to the person's computer, ios MacPage). */
@Serializable
data class MacPage(
    val side: String = "",
    val paired: Node? = null,
    val online: Boolean? = null,
    val host: String? = null,
    /** The connected computer's display name (the only name shown; ComputerName.kt). */
    val label: String? = null,
    val auto: Switch? = null,
    /** Computers that wait for the person's OK to be paired, and the ones the person refused. */
    val pendingList: List<Asking> = emptyList(),
    val refused: List<Asking> = emptyList(),
    /** Every paired computer with its `platform` (mac, windows, linux; missing: a Mac): the Computer guard is a Mac's alone. */
    val macs: List<Paired> = emptyList(),
    /** Command history: what ran on the computer, newest first (server/macchannel.ts, the web's MacLogEntry). */
    val log: List<LogEntry> = emptyList(),
) {
    @Serializable data class LogEntry(
        val at: Double = 0.0,
        val taskTitle: String? = null,
        val command: String = "",
        val mac: String? = null,
        val approvedBy: String = "",
        val exitCode: Int? = null,
        val ms: Double = 0.0,
        val error: String? = null,
    )
    /** `primary`: the default computer (agents use it when they name none); `host`: its name while it is connected. */
    @Serializable data class Paired(
        val id: String = "",
        val platform: String? = null,
        val name: String? = null,
        val hostName: String? = null,
        val host: String? = null,
        val online: Boolean? = null,
        val primary: Boolean? = null,
        /** Its caps and its own install's update channel (a Mac's service, the desktop app on Windows and Linux). */
        val info: Info? = null,
        /** Connected since (ms), while it is online. */
        val since: Double? = null,
        /** Its display name (`label` on the wire): the only name shown. */
        @SerialName("label") val displayName: String? = null,
        /** Its Dreamshift version, while it is online (Settings › Maintenance › Your computers). */
        val version: String? = null,
    ) {
        @Serializable data class Awake(val on: Boolean = true, val ready: Boolean = true)
        /** `update`: the step of an update of its own install that runs there (server/computerupdate.ts); `available`: a
         *  newer version of its channel is out (null: it cannot say). */
        @Serializable data class Info(val caps: List<String>? = null, val channel: String? = null, val update: dev.taskdesk.mobile.UpdateFeed? = null, val available: Boolean? = null, val cpuPct: Double? = null, val awake: Awake? = null)
        val label: String get() = dev.taskdesk.mobile.ComputerName.label(displayName, host, hostName, name)
        /** Your computer › Keep awake: only a connected computer whose Dreamshift knows the call. */
        val canSwitchAwake: Boolean get() = online == true && info?.caps?.contains("awake") == true
        /** Your computers › Update now: a connected computer whose Dreamshift updates itself from here. */
        val canUpdate: Boolean get() = online == true && info?.caps?.contains("update-now") == true
    }
    @Serializable data class Node(val name: String = "", val label: String? = null)
    /** The computer's name as shown: its display name, else its hostname made readable. */
    val shownName: String get() = dev.taskdesk.mobile.ComputerName.label(label ?: paired?.label, host, paired?.name)
    @Serializable data class Switch(val on: Boolean = false)
    @Serializable data class Asking(val id: String = "", val name: String = "", val hostName: String? = null, @SerialName("label") val displayName: String? = null) {
        val label: String get() = dev.taskdesk.mobile.ComputerName.label(displayName, hostName, name)
    }
}

@Serializable
data class SmsRequest(
    val id: String,
    val taskId: String = "",
    val taskTitle: String = "",
    val reason: String = "",
    val site: String = "",
    val host: String = "",
    val from: String? = null,
    val state: String = "",
    val createdAt: Double = 0.0,
    val decidedAt: Double? = null,
    val sender: String? = null,
    val until: Double = 0.0,
)

// Website logins (server/sitelogins.ts phoneView, ios WebLogins.swift).

@Serializable data class SignedItem(val vault: String, val id: String, val title: String, val host: String = "", val itemHost: String? = null, val last4: String? = null) {
    val label: String get() = if (last4 != null) "$title •••• $last4" else title
}
@Serializable data class ShownVault(val name: String, val account: String = "")
@Serializable data class ShownCard(val amount: String = "", val submit: Boolean = false)
@Serializable data class ShownBefore(val title: String, val url: String? = null, val username: String? = null)

/** The text the phone signs (server/itemlogins.ts releaseText / changeText, v2): the card is drawn from it alone. */
@Serializable
data class Shown(
    val v: Int,
    val kind: String,
    val id: String,
    val rev: Int,
    val person: String,
    val task: String,
    val reason: String,
    val minutes: Int? = null,
    val sites: List<String>? = null,
    val vaults: Map<String, ShownVault> = emptyMap(),
    val items: List<SignedItem>? = null,
    val card: ShownCard? = null,
    val change: String? = null,
    val before: ShownBefore? = null,
) {
    fun vaultName(slug: String) = vaults[slug]?.name ?: slug
}

@Serializable data class LoginFill(val at: Double = 0.0, val item: String = "", val site: String = "", val kind: String = "", val status: String = "", val taskTitle: String? = null)
@Serializable data class LoginItemRef(val vault: String = "", val id: String? = null, val title: String = "", val host: String = "")

@Serializable
data class LoginGrant(
    val id: String,
    val taskId: String? = null,
    val taskTitle: String = "",
    val reason: String = "",
    val sites: List<String> = emptyList(),
    val items: List<LoginItemRef> = emptyList(),
    val vaults: List<String> = emptyList(),
    val vaultNames: Map<String, String>? = null,
    val minutes: Int = 0,
    val state: String = "",
    val rev: Int? = null,
    val until: Double? = null,
    val error: String? = null,
    val fills: List<LoginFill> = emptyList(),
    val sealed: Map<String, Sealed?>? = null,
    val kind: String? = null,
    val amount: String? = null,
    val submit: Boolean? = null,
    val itemTokens: Map<String, Sealed>? = null,
    val changeSecrets: Map<String, String>? = null,
    val signText: String? = null,
    val lines: List<String>? = null,
    /** A sealed connector's sign-in (ConnMint.kt): this phone refreshes it itself and hands over only the access token. */
    val mint: LoginMint? = null,
    /** Later in the approval: the server asks this phone to refresh again without asking again. */
    val remint: Boolean? = null,
) {
    /** The signed text, read here (v2, this request only): the only source of what the card shows for it. */
    val shown: Shown? get() {
        val t = signText ?: return null
        val s = runCatching { json.decodeFromString(Shown.serializer(), t) }.getOrNull() ?: return null
        return if (s.v == 2 && s.id == id && s.rev == (rev ?: 1)) s else null
    }

    /** The vaults whose whole token this approval opens, named only when the name fits the slug the box is bound to. */
    val opens: List<String> get() = (sealed ?: emptyMap()).keys.sorted().map { slug ->
        val n = vaultNames?.get(slug)
        if (n != null && Slug.of(n) == slug) n else slug
    }
}

@Serializable data class LoginVaultInfo(val slug: String, val name: String, val account: String? = null, val tier: String = "", val manager: String? = null, val items: Int? = null, val indexedAt: Double? = null, val sealedTo: String? = null)
@Serializable data class LoginKeyInfo(val publicKey: String, val code: String = "")
/** A computer set up for passwords: `platform` mac, windows or linux and `presence` touchid, hello or dialog (how it asks,
 *  [ComputerCheck]). Older servers send neither: a Mac with Touch ID. */
@Serializable data class LoginMacInfo(val publicKey: String, val host: String = "", val label: String? = null, val code: String = "", val platform: String? = null, val presence: String? = null)

/** How a computer approves, for the texts (ios ComputerCheck): Touch ID on a Mac, Windows Hello or the desktop app's
 *  confirmation on Windows, the desktop app's confirmation on Linux (no Touch ID equivalent there). Only a Mac has the
 *  Computer guard (its signed Touch ID helper). */
object ComputerCheck {
    fun hasGuard(platform: String?): Boolean = (platform ?: "mac") == "mac"
    /** The computer's word by its platform (web/device.ts computerName): "Mac", "PC", "Linux computer", else "computer". */
    fun word(platform: String?): String = when (platform) {
        "mac" -> tr("Mac")
        "windows" -> tr("PC")
        "linux" -> tr("Linux computer")
        else -> tr("computer")
    }
    fun name(platform: String?, presence: String?): String = when (platform ?: "mac") {
        "windows" -> if (presence == "hello") "Windows Hello" else if (presence == "dialog") tr("a confirmation in the desktop app") else tr("Windows Hello or a confirmation in the desktop app") // i18n-ignore: a product name
        "linux" -> tr("a confirmation in the desktop app")
        else -> "Touch ID" // i18n-ignore: a product name
    }
}
@Serializable data class LoginMacToAdd(val host: String = "", val label: String? = null)
/** A computer with a new, safer key (the security switch, web/bindswitch.ts) that waits for this phone to link it again. */
@Serializable data class LoginRelink(val host: String = "", val label: String? = null, val mac: String? = null)

@Serializable
data class LoginsPage(
    val person: String = "",
    val minutes: Int = 120,
    val key: LoginKeyInfo? = null,
    val mac: LoginMacInfo? = null,
    /** Every computer set up for passwords (several Macs, PCs, Linux desktops); older servers send only `mac`. */
    val computers: List<LoginMacInfo>? = null,
    val macToAdd: LoginMacToAdd? = null,
    /** A computer to link again after its security switch (server sitelogins.ts relinkOf): Your computer asks by itself. */
    val relink: LoginRelink? = null,
    val macSeal: Map<String, Sealed?>? = null,
    /** This phone's keep copy of each Dreamshift vault the linked computer has none of yet: sealed to the computer here,
     *  so both devices show and open the same vaults (server/pwstore.ts macKeepNeeds). */
    val macKeep: Map<String, Sealed?>? = null,
    /** The approvals whose opened connector sign-in this phone keeps for a refresh later (server connseal.ts
     *  mintHolds): MintHolder drops everything else it holds. null from a server before it sent the list. */
    val hold: List<String>? = null,
    val vaults: List<LoginVaultInfo> = emptyList(),
    val grants: List<LoginGrant> = emptyList(),
    val fills: List<LoginFill>? = null,
    val listTokens: Map<String, Sealed>? = null,
    val phoneVaults: List<String>? = null,
    val paired: Boolean? = null,
)

/** A vault's slug from its name (server/onepass.ts slugOf, ios LoginsKey.slugOf): the sealed box's AAD names it. */
object Slug {
    fun of(name: String): String {
        val n = java.text.Normalizer.normalize(name.lowercase(), java.text.Normalizer.Form.NFKD)
        val out = StringBuilder()
        for (ch in n) {
            if (ch in '̀'..'ͯ') continue
            if (ch in 'a'..'z' || ch in '0'..'9') out.append(ch) else if (!out.endsWith("-")) out.append('-')
        }
        val s = out.toString().trim('-').take(40)
        return s.ifEmpty { "vault" }
    }
}

/** A field of a JSON object as a boolean, lenient. */
internal fun JsonElement?.bool(): Boolean? = (this as? JsonPrimitive)?.booleanOrNull
