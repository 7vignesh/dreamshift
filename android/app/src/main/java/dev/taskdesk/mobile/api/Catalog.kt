package dev.taskdesk.mobile.api

import kotlinx.serialization.Serializable

/**
 * The one connector catalog (docs/connectors-catalog.md, server/routes/connectorcatalog.ts): every built-in, team and
 * MCP Registry connector with its source, sign-in kind and what connecting it asks for. Settings › Connectors' Connect a
 * service shows it (ui/ConnectorCatalog.kt), the same as the web and the iPhone.
 */
@Serializable data class CatalogPublisher(val name: String? = null, val domain: String? = null)

/** A key the connector signs in with: its name in the vault, the field's label, a help line and the service's key page. */
@Serializable data class CatalogKey(val name: String = "", val label: String? = null, val help: String? = null, val url: String? = null)

/** A value the server needs that is not a key (a workspace, a region). */
@Serializable data class CatalogVar(val name: String = "", val label: String? = null, val help: String? = null, val required: Boolean = false, val default: String? = null)

/** How it signs in: none, oauth, cimd, oauth-app, key, account (`provider` for an account). */
@Serializable data class CatalogAuth(val kind: String = "none", val keys: List<CatalogKey> = emptyList(), val provider: String? = null)

/** Where it runs (the server's `Runs`): `remote` with the server's host, or `local` with a ready package string such as
 *  "npm @example/maps-mcp@1.2.0", run on the Dreamshift side. */
@Serializable data class CatalogRuns(val where: String = "", val host: String? = null, @kotlinx.serialization.SerialName("package") val pkg: String? = null)

@Serializable data class CatalogItem(
    /** What Connect takes: the manifest id (built-in, team) or the registry name (registry). */
    val id: String = "",
    /** The connector's default name. */
    val name: String = "",
    val title: String = "",
    val about: String = "",
    val publisher: CatalogPublisher? = null,
    /** `/connectors/<file>` or `/connector-icons/<hash>.<ext>` on the same server, or null. */
    val icon: String? = null,
    val category: String = "other",
    /** dreamshift, team, github (GitHub's MCP Registry), registry (the official MCP Registry), url. */
    val source: String = "",
    /** GitHub stars, where known. */
    val stars: Int? = null,
    val auth: CatalogAuth = CatalogAuth(),
    val vars: List<CatalogVar> = emptyList(),
    val accounts: Boolean = false,
    val tools: Int? = null,
    /** The person's connectors made from it. */
    val connected: List<String> = emptyList(),
    val registryName: String? = null,
    val note: String? = null,
    val runs: CatalogRuns? = null,
)

@Serializable data class CatalogFacets(
    val source: Map<String, Int> = emptyMap(),
    val kind: Map<String, Int> = emptyMap(),
    val category: Map<String, Int> = emptyMap(),
)

/** One page of `GET /api/connectors/catalog`: the total, the counts per filter, 50 entries and the cursor of the next page; `indexing` while the server has no index of the registry yet. */
@Serializable data class CatalogAnswer(
    val total: Int = 0,
    val facets: CatalogFacets = CatalogFacets(),
    val entries: List<CatalogItem> = emptyList(),
    val next: String? = null,
    val indexing: Boolean = false,
    val warning: String? = null,
)

/** The filters of the catalog: a search and, per facet, the values picked (sent as comma lists). */
data class CatalogQuery(
    val q: String = "",
    val source: Set<String> = emptySet(),
    val kind: Set<String> = emptySet(),
    val category: Set<String> = emptySet(),
) {
    val filtered: Boolean get() = q.isNotBlank() || source.isNotEmpty() || kind.isNotEmpty() || category.isNotEmpty()

    /** The address of one page (`cursor`: the previous page's `next`). */
    fun path(cursor: String? = null): String {
        fun enc(s: String) = java.net.URLEncoder.encode(s, "UTF-8")
        val params = listOfNotNull(
            q.trim().takeIf { it.isNotEmpty() }?.let { "q=" + enc(it) },
            source.takeIf { it.isNotEmpty() }?.let { "source=" + enc(it.sorted().joinToString(",")) },
            // "Sign-in" (oauth) also asks for sign-in through the server's own client document (cimd): one chip.
            kind.takeIf { it.isNotEmpty() }?.let { k -> "kind=" + enc((if ("oauth" in k) k + "cimd" else k).sorted().joinToString(",")) },
            category.takeIf { it.isNotEmpty() }?.let { "category=" + enc(it.sorted().joinToString(",")) },
            cursor?.takeIf { it.isNotEmpty() }?.let { "cursor=" + enc(it) },
        )
        return "/api/connectors/catalog" + if (params.isEmpty()) "" else "?" + params.joinToString("&")
    }
}

/** What Connect sends (`POST /api/connectors/connect`): only what the person filled in. Keys and the client secret go
 *  straight into the vault on the server and never come back. */
data class ConnectRequest(
    val id: String,
    val account: String = "",
    val email: String = "",
    val vars: Map<String, String> = emptyMap(),
    val keys: Map<String, String> = emptyMap(),
    val clientId: String = "",
    val clientSecret: String = "",
    val level: String = "free",
) {
    fun body(): Map<String, Any?> {
        // Inside buildMap `keys` would be the map being built.
        val secrets = keys
        return buildMap {
            put("id", id)
            dev.taskdesk.mobile.CatalogRules.accountName(account).takeIf { it.isNotEmpty() }?.let { put("account", it) }
            email.trim().takeIf { it.isNotEmpty() }?.let { put("email", it) }
            vars.filterValues { it.isNotBlank() }.takeIf { it.isNotEmpty() }?.let { put("vars", it) }
            secrets.filterValues { it.isNotBlank() }.takeIf { it.isNotEmpty() }?.let { put("keys", it) }
            clientId.trim().takeIf { it.isNotEmpty() }?.let { put("clientId", it) }
            clientSecret.takeIf { it.isNotBlank() }?.let { put("clientSecret", it) }
            if (level != "free") put("level", level)
            // A sign-in ends in the app (taskdesk://logins), as Sign in again does.
            put("app", true)
        }
    }
}

/** `account`: the service is connected already as these names; another account needs a name of its own. */
@Serializable data class ConnectMissing(val keys: List<String> = emptyList(), val vars: List<String> = emptyList(), val clientId: Boolean = false, val account: List<String> = emptyList())

/** Connect's answer: `next` done, or signin with the sign-in address (`url`), a device sign-in (`device`: microsoft,
 *  github), the command for a terminal (`command`, a computer for one person) or why it could not start (`error`). */
@Serializable data class ConnectAnswer(
    val name: String = "",
    val next: String = "",
    val url: String? = null,
    val device: String? = null,
    val command: String? = null,
    val error: String? = null,
)

sealed class ConnectResult {
    data class Ok(val answer: ConnectAnswer) : ConnectResult()
    /** 400 with what is still missing: the form marks those fields. */
    data class Missing(val error: String, val missing: ConnectMissing) : ConnectResult()
}

@Serializable private data class MissingBody(val error: String = "", val missing: ConnectMissing? = null)

/** A page of the catalog. */
suspend fun Api.catalog(query: CatalogQuery, cursor: String? = null): CatalogAnswer =
    json.decodeFromString(CatalogAnswer.serializer(), call(query.path(cursor), long = true))

/** Connect an entry of the catalog (or a pasted https address) without an agent. A 400 that names what is missing comes
 *  back as Missing; any other error is thrown. */
suspend fun Api.connect(r: ConnectRequest): ConnectResult = try {
    ConnectResult.Ok(json.decodeFromString(ConnectAnswer.serializer(), call("/api/connectors/connect", "POST", r.body(), long = true)))
} catch (e: ApiException) {
    missingOf(e) ?: throw e
}

/** A 400 of Connect with `missing`, else null. */
fun missingOf(e: ApiException): ConnectResult.Missing? {
    if (e.code != 400) return null
    val b = runCatching { json.decodeFromString(MissingBody.serializer(), e.body ?: "") }.getOrNull() ?: return null
    val m = b.missing ?: return null
    return ConnectResult.Missing(b.error.ifBlank { e.message ?: "" }, m)
}

@Serializable private data class RedirectAnswer(val redirect: String = "")

/** The redirect address an OAuth app of the person's own must name for the connector `name` (GET
 *  /api/logins/redirect, the same address its sign-in comes back to); a 400 is thrown. */
suspend fun Api.loginRedirect(name: String): String =
    json.decodeFromString(RedirectAnswer.serializer(), call("/api/logins/redirect?name=" + java.net.URLEncoder.encode(name, "UTF-8"))).redirect
