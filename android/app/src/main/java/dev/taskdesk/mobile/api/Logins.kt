package dev.taskdesk.mobile.api

import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.jsonObject
import dev.taskdesk.mobile.firstChar
import dev.taskdesk.mobile.tr

/** Someone on a shared server (GET /api/people): names, colors and profile pictures (`avatar`, server/avatars.ts: its
 *  address, when the person has one; else the initial shows) for owners and authors. Single-user: nobody. */
@Serializable data class PersonItem(val id: String = "", val name: String = "", val color: String? = null, val avatar: String? = null) {
    val initial: String get() = firstChar(name).uppercase()
}

/**
 * Connectors (multiplayer, server/logins.ts; the iPhone's LoginsPage): my connector logins and stored keys on the
 * server, names and states only, never a value.
 */
@Serializable data class LoginsPage(
    val available: Boolean = false,
    val connectors: List<LoginConnector> = emptyList(),
    val secrets: List<LoginSecret> = emptyList(),
    val broken: List<LoginBroken> = emptyList(),
    val at: String? = null,
)

@Serializable data class LoginConnector(
    val name: String = "",
    val kind: String = "",
    val state: String = "",
    val error: String? = null,
    val errorAt: String? = null,
    val expiresAt: String? = null,
    val refreshedAt: String? = null,
    val canLogin: Boolean = false,
    /** How it signs in: login, key, account, protected, server (server/logins.ts `groupOf`). */
    val group: String = "",
    /** The stored keys it uses, as secret ids (`service/name`). */
    val keys: List<String>? = null,
    val email: String? = null,
    /** Its account name (linear-work → work), and whether Rename gives it another one (every connector but GitHub's
     *  one sign-in and a sign-in still on the phone; server/logins.ts). */
    val account: String? = null,
    val canRename: Boolean = false,
    /** "Sign in again on the server" goes with a code the server gets (a Microsoft account; POST /api/logins/device). */
    val codeLogin: Boolean = false,
    /** Its level (free, approval, never) and the levels it can have today (server/logins.ts `levelOf`). */
    val level: String? = null,
    val levels: List<String>? = null,
    /** At "Asks you" with its sign-in sealed to the person's devices; on its way back to "Fills at once"; why "Asks you"
     *  is not open to it (no device yet). server/connseal.ts, web/Logins.tsx. */
    val sealed: Boolean? = null,
    val unsealing: Boolean? = null,
    val levelWhy: String? = null,
) {
    val ok: Boolean get() = state == "ok"
    val levelNow: String get() = level ?: if (group == "protected") "approval" else "free"
    val levelChoices: List<String> get() = levels ?: listOf("free", "never")
}

/** `GET /api/logins/device/<id>` (server/msdevice.ts): a Microsoft sign-in's code and Microsoft's page, then done. */
@Serializable data class CodeSignIn(val code: String? = null, val url: String = "", val done: Boolean = false, val ok: Boolean = false, val error: String? = null)

@Serializable data class LoginSecret(val service: String = "", val name: String = "", val updatedAt: String? = null, val check: Check? = null, val checkable: Boolean? = null, val level: String? = null) {
    @Serializable data class Check(val ok: Boolean? = null, val at: String = "", val detail: String? = null)
    val id: String get() = "$service/$name"
    val label: String get() = if (service == "taskdesk") name else "$service / $name"
}

@Serializable data class LoginBroken(val kind: String = "", val id: String = "", val name: String = "", val reason: String = "")
@Serializable data class LoginCheck(val ok: Boolean? = null, val error: String? = null, val detail: String? = null)
@Serializable data class LoginStart(val url: String = "", val callbackScheme: String? = null)

// The calls of these pages, through the phone listener (server/mobile.ts allows them, as for the iPhone). Long ones
// (a connector's check, a key's check) wait up to a few minutes.

suspend fun Api.people(): List<PersonItem> = json.decodeFromString(ListSerializer(PersonItem.serializer()), call("/api/people"))

/** The brief of the task that connects one entry of the catalog (GET /api/connectors/prompt, server/connectprompt.ts;
 *  Do it for me), the same text on every app. `id`: any catalog id (built-in, team, registry, a pasted address);
 *  `name`: an existing connector to finish; `failed`: why the sign-in did not start. An error answer is thrown. */
suspend fun Api.connectPrompt(id: String, name: String? = null, failed: String? = null): String {
    fun enc(s: String) = java.net.URLEncoder.encode(s, "UTF-8")
    val path = "/api/connectors/prompt?id=" + enc(id) +
        (name?.takeIf { it.isNotBlank() }?.let { "&name=" + enc(it) } ?: "") +
        (failed?.takeIf { it.isNotBlank() }?.let { "&failed=" + enc(it.take(500)) } ?: "")
    return (json.parseToJsonElement(call(path)).jsonObject["prompt"] as? kotlinx.serialization.json.JsonPrimitive)?.content
        ?: error("No brief for $id")
}

/** Connectors per folder (GET /api/connectors): the rules (the longest matching folder wins), the connectors of every
 *  other folder (null: all) and the connectors there are (`local`: one process per session). */
@Serializable data class FolderRule(val folder: String = "", val servers: List<String> = emptyList())
@Serializable data class FolderServer(val name: String = "", val local: Boolean = false)
@Serializable data class FolderConnectors(val rules: List<FolderRule> = emptyList(), val default: List<String>? = null, val servers: List<FolderServer> = emptyList())

suspend fun Api.folderConnectors(): FolderConnectors = json.decodeFromString(FolderConnectors.serializer(), call("/api/connectors", long = true))

/** Saves the rules and every other folder's connectors (the person only; the route refuses agents). */
suspend fun Api.saveFolderConnectors(rules: List<FolderRule>, default: List<String>?): FolderConnectors =
    json.decodeFromString(FolderConnectors.serializer(), call("/api/connectors", "POST", mapOf("rules" to rules.map { mapOf("folder" to it.folder, "servers" to it.servers) }, "default" to default), long = true))

/** GitHub's own sign-in (one for git, gh and the github connector), by device code: POST /api/github/login starts it,
 *  GET /api/github/login/<id> gives the code and GitHub's page until it is done (server/ghdevice.ts). */
@Serializable data class GithubDevice(val code: String? = null, val url: String = "", val done: Boolean = false, val ok: Boolean = false)

suspend fun Api.githubLogin(): String =
    (json.parseToJsonElement(call("/api/github/login", "POST", mapOf("star" to false), long = true)).jsonObject["terminalId"]
        as? kotlinx.serialization.json.JsonPrimitive)?.content?.takeIf { it.isNotBlank() } ?: error(tr("The sign-in did not finish. Try again."))

suspend fun Api.githubLoginState(id: String): GithubDevice =
    json.decodeFromString(GithubDevice.serializer(), call("/api/github/login/" + java.net.URLEncoder.encode(id, "UTF-8")))

/** GET/POST /api/github/app (server/github.ts `GithubApp`): the GitHub App the person's GitHub sign-in goes through.
 *  `signedOut` after a change: the sign-in belonged to the other app and is gone. */
@Serializable data class GithubAppState(
    val slug: String = "",
    val clientId: String = "",
    val own: Boolean = false,
    val installUrl: String = "",
    val signedIn: Boolean = false,
    val signedOut: Boolean? = null,
)

/** The check of a GitHub App's slug and client ID before it goes out: the same rule and words as kit/lib/githubapp.mjs
 *  `appProblem` (the web's Settings › GitHub and the server use that one; the server checks again). */
object GithubAppRule {
    private val SLUG = Regex("^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,33}$")
    private val CLIENT_ID = Regex("^(?:Iv1\\.[0-9a-f]{16}|Iv23[A-Za-z0-9]{16})$")
    private val CLIENT_START = Regex("^(?:Iv1\\.|Iv23)")

    /** What is wrong with them, in the app's language, or null when both are fine. */
    fun problem(slug: String, clientId: String): String? {
        val s = slug.trim()
        val id = clientId.trim()
        if (s.isEmpty()) return tr("The app's slug is missing (the last part of github.com/apps/<slug>).")
        if (!SLUG.matches(s)) return tr("The slug has only lowercase letters, digits and single dashes, like my-taskdesk-agents (the last part of github.com/apps/<slug>).")
        if (id.isEmpty()) return tr("The client ID is missing (the app's settings page on GitHub shows it).")
        if (!CLIENT_ID.matches(id)) {
            if (CLIENT_START.containsMatchIn(id)) {
                if (id.length < 20) return tr("That client ID is too short: a GitHub App's has 20 characters. Copy it again from the app's settings page on GitHub.")
                if (id.length > 20) return tr("That client ID is too long: a GitHub App's has 20 characters. Copy it again from the app's settings page on GitHub.")
                return tr("That client ID has a character a GitHub App's does not have. Copy it again from the app's settings page on GitHub.")
            }
            return tr("That is not a GitHub App client ID: it starts with Iv1. or Iv23 (the app's settings page on GitHub shows it; not the app ID number).")
        }
        return null
    }
}

/** Whether GitHub is signed in on the server (GET /api/github/app). */
suspend fun Api.githubSignedIn(): Boolean =
    (json.parseToJsonElement(call("/api/github/app")).jsonObject["signedIn"] as? kotlinx.serialization.json.JsonPrimitive)?.content == "true"

/** Remove a connector from the server (its level and sealed sign-in go with it). */
suspend fun Api.kitRemove(name: String) {
    call("/api/connectors/remove", "POST", mapOf("name" to name), long = true)
}

/** Its account name, the same for every connector: linear → linear-work, "" back to linear (POST /api/connectors/rename).
 *  Its sign-in, keys and level stay. Returns the new name. */
suspend fun Api.kitRename(name: String, account: String): String =
    (json.parseToJsonElement(call("/api/connectors/rename", "POST", mapOf("name" to name, "account" to account), long = true)).jsonObject["name"] as? kotlinx.serialization.json.JsonPrimitive)?.content ?: name

suspend fun Api.logins(): LoginsPage = json.decodeFromString(LoginsPage.serializer(), call("/api/logins", long = true))

/** How many logins or keys are broken (the Settings tab's "!"). */
suspend fun Api.loginsBroken(): Int =
    json.parseToJsonElement(call("/api/logins/summary", long = true)).jsonObject["broken"]?.toString()?.toIntOrNull() ?: 0

/** Sign a connector in again: the provider's page, which ends on taskdesk://logins (`app`: back into the app). */
suspend fun Api.loginAgain(name: String): LoginStart =
    json.decodeFromString(LoginStart.serializer(), call("/api/logins/login", "POST", mapOf("name" to name, "app" to true), long = true))

/** A Microsoft account's sign-in with a code: the server starts it (and moves a phone-held one first); its id. */
suspend fun Api.loginDevice(name: String): String =
    (json.parseToJsonElement(call("/api/logins/device", "POST", mapOf("name" to name), long = true)).jsonObject["terminalId"]
        as? kotlinx.serialization.json.JsonPrimitive)?.content?.takeIf { it.isNotBlank() } ?: error(tr("the sign-in did not finish"))

/** That sign-in's code and Microsoft's page while it waits, then done. */
suspend fun Api.loginDeviceState(id: String): CodeSignIn =
    json.decodeFromString(CodeSignIn.serializer(), call("/api/logins/device/" + java.net.URLEncoder.encode(id, "UTF-8")))

/** Check a connector (`connector`) or a key (`service`, `name`): the result and the page again. */
suspend fun Api.checkLogin(target: Map<String, String>): Pair<LoginCheck?, LoginsPage> {
    val text = call("/api/logins/check", "POST", target, long = true)
    val result = json.parseToJsonElement(text).jsonObject["result"]?.takeIf { it !is kotlinx.serialization.json.JsonNull }
    return result?.let { json.decodeFromJsonElement(LoginCheck.serializer(), it) } to json.decodeFromString(LoginsPage.serializer(), text)
}

/** A connector's level (the person only; the route refuses agents). first: it waits for an approval on a device. */
suspend fun Api.setConnectorLevel(name: String, level: String): Pair<Boolean, LoginsPage> {
    val text = call("/api/logins/level", "POST", mapOf("name" to name, "level" to level), long = true)
    val pending = (json.parseToJsonElement(text).jsonObject["pending"] as? kotlinx.serialization.json.JsonPrimitive)?.content == "true"
    return pending to json.decodeFromString(LoginsPage.serializer(), text)
}

/** A new value for a key: stored on the server and checked; the answer is the page again with the check's result. */
suspend fun Api.replaceSecret(service: String, name: String, value: String): Pair<LoginCheck?, LoginsPage> {
    val text = call("/api/logins/secret", "POST", mapOf("service" to service, "name" to name, "value" to value), long = true)
    val result = json.parseToJsonElement(text).jsonObject["result"]?.takeIf { it !is kotlinx.serialization.json.JsonNull }
    return result?.let { json.decodeFromJsonElement(LoginCheck.serializer(), it) } to json.decodeFromString(LoginsPage.serializer(), text)
}

/** The limit row: put this account first for new tasks (the tasks that wait on a limit go on). */
suspend fun Api.switchAccount(a: AccountUsage) {
    call("/api/accounts/switch", "POST", buildMap { put("email", a.email); put("chrome", false); a.id?.let { put("account", it) } }, long = true)
}
