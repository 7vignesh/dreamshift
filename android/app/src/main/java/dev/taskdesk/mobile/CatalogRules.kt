package dev.taskdesk.mobile

import dev.taskdesk.mobile.api.CatalogAnswer
import dev.taskdesk.mobile.api.CatalogItem
import dev.taskdesk.mobile.api.ConnectAnswer
import dev.taskdesk.mobile.api.ConnectMissing
import dev.taskdesk.mobile.api.json
import java.text.Normalizer

/**
 * The rules of Settings › Connectors' catalog (docs/connectors-catalog.md "The Connectors page"; the web's and the
 * iPhone's page show the same): neutral sources and their notes, the labels of the filters, the groups of the results, the
 * connect form built only from an entry's `auth` and `vars`, and what follows a Connect. Nothing here names a service.
 */
object CatalogRules {
    fun parse(text: String): CatalogAnswer = json.decodeFromString(CatalogAnswer.serializer(), text)

    /** An entry's source, a key of `facets.source`: dreamshift (set up by Dreamshift), team, github (GitHub's MCP
     *  Registry, the main list), registry (the official MCP Registry) or url. Which sources there are comes from the
     *  server; a key the app does not know yet still shows. */
    fun sourceOf(e: CatalogItem): String = e.source.ifBlank { "dreamshift" }

    /** The source whose entries come only with a search, after the others, in a group of their own. */
    const val REGISTRY = "registry"

    /** A group of results: its id (connected, main, registry) and its title. */
    data class Group(val id: String, val title: String, val entries: List<CatalogItem>)

    /** The results in their groups: the server's order (by popularity; "Popular", "Results" while a search is on), then
     *  the official MCP Registry's entries (they come only with a search or when picked) in a group of their own. A
     *  connected entry stays in its place with its mark (the page's own Connected section is above). Empty groups are
     *  left out. */
    fun groups(entries: List<CatalogItem>, searching: Boolean): List<Group> = listOf(
        Group("main", if (searching) tr("Results") else tr("Popular"), entries.filter { sourceOf(it) != REGISTRY }),
        Group("registry", tr("Official MCP Registry"), entries.filter { sourceOf(it) == REGISTRY }),
    ).filter { it.entries.isNotEmpty() }

    /** Set up by Dreamshift or the team (not an entry of a registry or an address). */
    fun setUpHere(e: CatalogItem): Boolean = sourceOf(e) in SET_UP_HERE
    private val SET_UP_HERE = setOf("dreamshift", "team")

    /** Connect can go at once (one tap, no form): nothing to fill in, and set up by Dreamshift or the team. An entry of
     *  a registry or an address opens its sheet first, so its source and "No guarantee" are read before it connects. */
    fun oneClick(e: CatalogItem): Boolean =
        e.auth.keys.isEmpty() && e.vars.none { it.required && it.default.isNullOrBlank() } && !accountRequired(e) && e.auth.kind !in setOf("account", "oauth-app") && setUpHere(e)

    /** Another account of a service that is connected already, the same for every connector (`accounts`: every
     *  connector with a sign-in, server/connectorcatalog.ts takesAccounts): the form asks for its short name and Connect
     *  needs it. A first connector keeps the service's name and asks nothing more, Google and Microsoft too. The same
     *  rule as the web's (web/connectorBrowse.ts). */
    fun accountRequired(e: CatalogItem): Boolean = e.accounts && e.connected.isNotEmpty()
    /** The entry as Connect's 400 described it: `missing.account` names the accounts it has already (a pasted address,
     *  or a list read before), so its form asks for the name. */
    fun withAccounts(e: CatalogItem, missing: ConnectMissing?): CatalogItem =
        if (missing?.account.isNullOrEmpty()) e else e.copy(accounts = true, connected = missing!!.account)
    /** The account name as Connect takes it (the server does the same): accents off ("Büro" → buro), letters like đ and ł
     *  spelled out, lower case, other characters as dashes. */
    fun accountName(s: String): String =
        asciiLower(s.trim()).replace(Regex("[^a-z0-9-]+"), "-").trim('-').take(40)
    /** Lower case with accents off and letters like ø, ł, ß spelled in ASCII (kit/lib/letters.mjs `asciiFold`, then
     *  lower case); every other character stays. The account name and a to-do group's key (IssueRules.groupKeyFor). */
    fun asciiLower(s: String): String =
        Normalizer.normalize(s, Normalizer.Form.NFKD).replace(MARKS, "").lowercase().map { SPELL[it] ?: it.toString() }.joinToString("")
    private val MARKS = Regex("\\p{M}+")
    /** Letters NFKD does not split, as kit/lib/letters.mjs spells them. */
    private val SPELL = mapOf(
        'ı' to "i", 'ə' to "a", 'ø' to "o", 'æ' to "ae", 'œ' to "oe", 'ł' to "l", 'đ' to "d", 'ð' to "d", 'þ' to "th",
        'ß' to "ss", 'ħ' to "h", 'ŧ' to "t",
    )

    /** The level a new connector starts at: one not set up here starts at "Asks you" where that exists (a shared
     *  server), else "Fills at once". */
    fun startLevel(e: CatalogItem, asksYou: Boolean): String = if (asksYou && !setUpHere(e)) "approval" else "free"

    /** The order the source chips prefer; any other key of the facets follows by its count. */
    val SOURCES = listOf("dreamshift", "team", "github", "registry", "url")
    /** Sign-in kinds as chips: "oauth" counts cimd too (one chip, "Sign-in"). */
    val KINDS = listOf("oauth", "key", "oauth-app", "account", "none")
    val CATEGORIES = listOf("work", "tasks", "code", "cloud", "sales", "money", "data", "design", "web", "auto", "other")

    /** One facet's chips: the known values in their order, then any other value by its count; a value with no entry left
     *  shows only while it is picked. */
    fun chips(counts: Map<String, Int>, order: List<String>, picked: Set<String>): List<Pair<String, Int>> {
        val known = order.map { it to (counts[it] ?: 0) }
        val rest = counts.filterKeys { it !in order }.toList().sortedByDescending { it.second }
        return (known + rest).filter { (v, n) -> n > 0 || v in picked }
    }

    /** The sign-in facet's counts with cimd folded into oauth ("Sign-in"). */
    fun kindCounts(counts: Map<String, Int>): Map<String, Int> {
        val cimd = counts["cimd"] ?: return counts
        return (counts - "cimd") + ("oauth" to ((counts["oauth"] ?: 0) + cimd))
    }

    /** A source's neutral label (chips, row badges, the detail sheet); a key the app does not know yet shows as it is. */
    fun sourceLabel(source: String): String = SOURCE_LABELS[source]?.let { tr(it) } ?: source.replaceFirstChar { it.uppercase() }
    private val SOURCE_LABELS = mapOf(
        "dreamshift" to "Set up by Dreamshift", "team" to "Your team", "github" to "GitHub's MCP Registry",
        "registry" to "Official MCP Registry", "url" to "Your address",
    )

    /** Where an entry comes from, one line (the detail sheet and the connect form); null for a source the app does not know. */
    fun sourceNote(e: CatalogItem): String? = when (sourceOf(e)) {
        "github" -> tr("GitHub picks these entries (partners and the community) and sorts them by stars; it does not check them for security.")
        "registry" -> tr("Anyone can publish there; it only checks who owns the name.")
        "dreamshift" -> tr("Dreamshift wrote how it signs in and runs here.")
        else -> null
    }

    /** The sheet's one quiet note: the entry's own note, its source's note, then No guarantee. */
    fun notes(e: CatalogItem): List<String> = listOfNotNull(e.note?.takeIf { it.isNotBlank() }, sourceNote(e), noGuarantee())

    /** The same line under every entry, whatever its source. */
    fun noGuarantee(): String = tr("No guarantee: Dreamshift does not check connectors. Connect only what you trust.")

    /** GitHub stars, short: 950, 1.2K, 18K (the web's compact number). */
    fun stars(n: Int?): String? = when {
        n == null || n < 0 -> null
        n < 1000 -> "$n"
        n < 1_000_000 -> "%.1fK".format(java.util.Locale.ROOT, n / 1000.0).replace(".0K", "K")
        else -> "%.1fM".format(java.util.Locale.ROOT, n / 1_000_000.0).replace(".0M", "M")
    }

    /** The stars for the sheet: "48.2K on GitHub". */
    fun starsLine(n: Int): String = tr("{n} on GitHub", "n" to (stars(n) ?: "$n"))

    /** How it signs in, in a word (the web's `KINDS`); an unknown kind counts as none. */
    fun kindLabel(kind: String): String = when (kind) {
        "oauth", "cimd" -> tr("Sign-in")
        "key" -> tr("API key")
        "oauth-app" -> tr("Own app")
        "account" -> tr("Account")
        else -> tr("No sign-in")
    }

    /** How it signs in, one line. */
    fun kindAbout(kind: String): String = when (kind) {
        "oauth", "cimd" -> tr("Sign in in the browser")
        "key" -> tr("A key you make at the service")
        "oauth-app" -> tr("An OAuth app of your own: its client id and secret, then the sign-in")
        "account" -> tr("Your account's address, then the provider's sign-in")
        else -> tr("Nothing to sign in to")
    }

    fun categoryLabel(category: String): String = when (category) {
        "work" -> tr("Mail, chat and files")
        "tasks" -> tr("Projects and docs")
        "code" -> tr("Code and dev tools")
        "cloud" -> tr("Hosting and databases")
        "sales" -> tr("Sales, marketing and support")
        "money" -> tr("Payments")
        "data" -> tr("Analytics and monitoring")
        "design" -> tr("Design, sites and media")
        "web" -> tr("Search and web")
        "auto" -> tr("Automation")
        "other" -> tr("Other")
        else -> category
    }

    fun toolsText(n: Int?): String? = n?.let { plural("1 tool", "{n} tools", it) }

    /** Who publishes it, for the sheet: "Linear, linear.app", or "Not stated". */
    fun publisherText(e: CatalogItem): String =
        listOfNotNull(e.publisher?.name?.takeIf { it.isNotBlank() }, e.publisher?.domain?.takeIf { it.isNotBlank() }).joinToString(", ").ifEmpty { tr("Not stated") }

    /** A row's second line: what it does. The source, publisher and sign-in kind are in the sheet. */
    fun rowLine(e: CatalogItem): String = e.about.trim()

    /** Where it runs, when the entry says (its `runs`): a remote server's host, or a package that runs on this server
     *  (the app talks to a shared server) or on this computer. */
    fun runs(e: CatalogItem, server: Boolean): String? {
        val r = e.runs ?: return null
        return when (r.where) {
            "remote" -> r.host?.takeIf { it.isNotBlank() }?.let { tr("On {host}", "host" to it) }
            "local" -> r.pkg?.takeIf { it.isNotBlank() }?.let { if (server) tr("On this server: {what}", "what" to it) else tr("On this computer: {what}", "what" to it) }
            else -> null
        }
    }

    /** The levels of the form, all three ("Asks you" can be picked only on a shared server, where the approval goes to
     *  the person's phone). */
    val LEVELS = listOf("free", "approval", "never")

    /** A level's one line. */
    fun levelAbout(level: String, asksYou: Boolean): String = when (level) {
        "free" -> tr("Your agents use it without asking you")
        "approval" -> if (asksYou) tr("Each chat asks you first, on your phone (face or fingerprint)") else tr("“Asks you” needs Dreamshift on a shared server: the approval goes to your phone.")
        else -> tr("Turned off for agents: no chat gets it")
    }

    /** A field of the connect form. */
    data class Field(val kind: Kind, val name: String, val label: String, val help: String? = null, val url: String? = null, val required: Boolean = false, val default: String? = null) {
        enum class Kind { ACCOUNT, EMAIL, KEY, VAR, CLIENT_ID, CLIENT_SECRET }
        val secure: Boolean get() = kind == Kind.KEY || kind == Kind.CLIENT_SECRET
        /** The id of its value in the form (a key and a var may share a name). */
        val id: String get() = "${kind.name}:$name"
    }

    /** The form from the entry's `auth` and `vars` only, plus what a 400 named that the entry did not (a pasted address). */
    fun fields(entry: CatalogItem, missing: ConnectMissing? = null): List<Field> = buildList {
        val e = withAccounts(entry, missing)
        if (accountRequired(e)) add(Field(Field.Kind.ACCOUNT, "account", tr("Account name"), tr("Connected already as {names}. Give this account a short name of its own, like work or a client's name.", "names" to e.connected.joinToString(", ")), required = true))
        if (e.auth.kind == "account") add(Field(Field.Kind.EMAIL, "email", tr("Account address")))
        val keys = e.auth.keys.map { it.name }.toSet()
        // A key shows its own label ("API key" without one), never its name in the key store.
        fun keyLabel(label: String?) = label?.takeIf { it.isNotBlank() } ?: tr("API key")
        e.auth.keys.forEach { k -> add(Field(Field.Kind.KEY, k.name, keyLabel(k.label), k.help?.takeIf { it.isNotBlank() }, k.url?.takeIf { it.startsWith("https://") }, required = true)) }
        missing?.keys.orEmpty().filter { it !in keys }.forEach { add(Field(Field.Kind.KEY, it, keyLabel(null), required = true)) }
        val vars = e.vars.map { it.name }.toSet()
        e.vars.forEach { v -> add(Field(Field.Kind.VAR, v.name, v.label?.takeIf { it.isNotBlank() } ?: v.name, v.help?.takeIf { it.isNotBlank() }, required = v.required, default = v.default)) }
        missing?.vars.orEmpty().filter { it !in vars }.forEach { add(Field(Field.Kind.VAR, it, it, required = true)) }
        if (e.auth.kind == "oauth-app" || missing?.clientId == true) {
            add(Field(Field.Kind.CLIENT_ID, "clientId", tr("Client id"), required = true))
            add(Field(Field.Kind.CLIENT_SECRET, "clientSecret", tr("Client secret"), tr("Leave it empty when the app has none. It goes into your key store and never shows again.")))
        }
    }

    /** The fields a 400 named as missing (their ids). */
    fun missingIds(m: ConnectMissing): Set<String> =
        (m.keys.map { "${Field.Kind.KEY.name}:$it" } + m.vars.map { "${Field.Kind.VAR.name}:$it" } + (if (m.clientId) listOf("${Field.Kind.CLIENT_ID.name}:clientId") else emptyList()) + (if (m.account.isNotEmpty()) listOf("${Field.Kind.ACCOUNT.name}:account") else emptyList())).toSet()

    /** What is still missing, as one line, by the fields' labels ("Still needed: API key, Client id"). */
    fun stillNeeded(fields: List<Field>, ids: Set<String>): String? =
        fields.filter { it.id in ids }.map { it.label }.distinct().takeIf { it.isNotEmpty() }?.let { tr("Still needed: {what}", "what" to it.joinToString(", ")) }

    /** Required fields still empty (checked before sending; the server checks again). */
    fun empty(fields: List<Field>, values: Map<String, String>): Set<String> =
        fields.filter { it.required && values[it.id].isNullOrBlank() && it.default.isNullOrBlank() }.map { it.id }.toSet()

    /** What follows a Connect that worked. */
    sealed class Next {
        data class Done(val name: String) : Next()
        data class Open(val name: String, val url: String) : Next()
        data class Device(val name: String, val provider: String) : Next()
        data class Command(val name: String, val command: String) : Next()
        data class Failed(val name: String, val error: String) : Next()
    }

    /** A connector added whose sign-in is the kit's command (Next.Command): the web's words; the command goes under it
     *  as a code line with Copy. `server`: the app talks to a shared server. */
    fun commandNote(name: String, server: Boolean): String =
        tr("{name} is added. Sign it in: run this in a terminal on {where}.", "name" to name, "where" to tr(if (server) "this server" else "this computer"))

    fun next(a: ConnectAnswer): Next = when {
        a.next != "signin" -> Next.Done(a.name)
        !a.url.isNullOrBlank() -> Next.Open(a.name, a.url)
        !a.device.isNullOrBlank() -> Next.Device(a.name, a.device)
        !a.command.isNullOrBlank() -> Next.Command(a.name, a.command)
        else -> Next.Failed(a.name, a.error?.takeIf { it.isNotBlank() } ?: tr("The sign-in could not start."))
    }

    /** A pasted MCP server or manifest address (https only), or null. */
    fun address(text: String): String? = text.trim().takeIf { Regex("^https://[^\\s/]+\\S*$", RegexOption.IGNORE_CASE).matches(it) }

    /** The catalog entry of a pasted address: Connect takes it as its id; its source is `url`. */
    fun entryOf(address: String): CatalogItem {
        val host = runCatching { java.net.URI(address).host }.getOrNull()?.removePrefix("www.").orEmpty()
        return CatalogItem(id = address, name = host, title = host.ifEmpty { address }, about = address, publisher = dev.taskdesk.mobile.api.CatalogPublisher(domain = host.ifEmpty { null }), source = "url", category = "other")
    }

    /** The first letter of its title, for an icon that is missing or does not load. */
    fun letter(e: CatalogItem): String = e.title.firstOrNull { it.isLetterOrDigit() }?.uppercase() ?: "?"
}
