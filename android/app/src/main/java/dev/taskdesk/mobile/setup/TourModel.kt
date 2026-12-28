package dev.taskdesk.mobile.setup

import dev.taskdesk.mobile.SettingsRules
import dev.taskdesk.mobile.api.CatalogEntry

/**
 * The welcome tour's AI account picker (web/tourmodel.ts; the iPhone's TourModel.swift; the same cases in
 * web/tourmodel.cases.json): built from the provider catalog Settings' Add uses (GET /api/providers/catalog), so the
 * names, logos and hints are the same everywhere. "With your plan", "Pay per use or on this server", and every other
 * AI agent the server can run under "More agents", the makers' agents first and open source last.
 */
object TourModel {
    /** "With your plan": the agents that sign in with a subscription. */
    val PLAN_KINDS = listOf("claude", "codex", "antigravity") // i18n-ignore: kinds
    /** "Pay per use or on this server": a key, a local model, any endpoint. */
    val PAY_KINDS = listOf("openrouter", "ollama", "lmstudio", "anthropic") // i18n-ignore: kinds

    /** Who makes each ACP agent (web/vendors.ts `AGENT_VENDOR`); an unknown agent counts as open source. */
    val AGENT_VENDOR = mapOf(
        "kiro" to "amazon", "opencode" to "open", "cursor" to "cursor", "gemini" to "google", "github-copilot-cli" to "github", // i18n-ignore: ids
        "muse-code" to "meta", "goose" to "open", "qwen-code" to "alibaba", "grok-build" to "xai", "devin" to "cognition", // i18n-ignore: ids
    )

    /** The vendors in web/vendors.ts `VENDORS` order, with their labels (brand names; "Open source" is translated where shown). */
    private val VENDORS = listOf(
        "google" to "Google", "openai" to "OpenAI", "amazon" to "Amazon", "meta" to "Meta", "cursor" to "Cursor", // i18n-ignore: brand names
        "github" to "GitHub", "xai" to "xAI", "alibaba" to "Alibaba", "cognition" to "Cognition", "open" to "Open source", // i18n-ignore: brand names
    )

    fun vendorOf(agent: String?): String = AGENT_VENDOR[agent.orEmpty()] ?: "open"

    /** One part of "More agents": the makers' agents ([vendors] names them), then open source. */
    data class Part(val open: Boolean, val vendors: List<String>, val entries: List<CatalogEntry>)

    data class Choices(val plan: List<CatalogEntry>, val pay: List<CatalogEntry>, val agents: List<Part>, val agentCount: Int)

    /** The name key of web/vendors.ts `nameKey`: lower case, no spaces. */
    fun nameKey(s: String): String = s.lowercase().filterNot { it.isWhitespace() }

    /** An agent the tour may offer: on this machine, or one Dreamshift can install (an older server says nothing: offer it). */
    fun offered(e: CatalogEntry): Boolean = e.installed == true || e.installable != false

    private class Section(val id: String, val label: String, val entries: List<CatalogEntry>)

    fun choices(entries: List<CatalogEntry>): Choices {
        fun pick(kinds: List<String>) = kinds.mapNotNull { k -> entries.firstOrNull { it.kind == k } }
        val agents = entries.filter { it.kind == "acp" && offered(it) }
        val sections = VENDORS.mapNotNull { (id, label) ->
            agents.filter { vendorOf(it.agent) == id }.takeIf { it.isNotEmpty() }?.let { Section(id, label, it) }
        }
        val ordered = SettingsRules.vendorOrder(sections, { it.label }, { false })
        // sortedBy is stable: entries with the same name keep the catalog's order, like the web's sort.
        fun sorted(list: List<CatalogEntry>) = list.sortedBy { nameKey(it.label) }
        val makers = ordered.filter { it.id != "open" }
        val open = ordered.firstOrNull { it.id == "open" }
        val parts = buildList {
            if (makers.isNotEmpty()) add(Part(false, makers.map { it.label }, makers.flatMap { sorted(it.entries) }))
            if (open != null) add(Part(true, emptyList(), sorted(open.entries)))
        }
        return Choices(pick(PLAN_KINDS), pick(PAY_KINDS), parts, agents.size)
    }

    /** What the footer's main button says: a sign-in names the provider; a key, a local model or an open agent goes on. */
    sealed class Go {
        data class Signin(val name: String) : Go()
        data object Continue : Go()
    }

    /** Agents of a maker that now work with a key, not a sign-in (web/tourmodel.ts KEY_AGENTS). */
    val KEY_AGENTS = setOf("gemini", "qwen-code")

    fun go(kind: String, agent: String?, label: String): Go = when {
        kind == "claude" -> Go.Signin("Claude") // i18n-ignore: a name
        kind == "codex" -> Go.Signin("ChatGPT") // i18n-ignore: a name
        kind == "antigravity" -> Go.Signin("Google") // i18n-ignore: a name
        kind == "acp" && vendorOf(agent) != "open" && agent !in KEY_AGENTS -> Go.Signin(label)
        else -> Go.Continue
    }

    /** The logo of an entry (web/api.ts `logoKey`): the agent itself for an ACP agent, else the kind. */
    fun logoKey(e: CatalogEntry): String = if (e.kind == "acp") e.agent ?: e.kind else e.kind

    /** The kinds Dreamshift always has, when the catalog did not load (the same names as Settings). */
    val FALLBACK = listOf(
        CatalogEntry(kind = "claude", label = "Claude", short = "Sign in with Claude Pro or Max."), // i18n-ignore: tr() at render
        CatalogEntry(kind = "codex", label = "OpenAI Codex", short = "Sign in with ChatGPT Plus or Pro."), // i18n-ignore: tr() at render
        CatalogEntry(kind = "antigravity", label = "Google Antigravity", short = "Sign in with Google AI Pro or Ultra."), // i18n-ignore: tr() at render
        CatalogEntry(kind = "openrouter", label = "OpenRouter", short = "Any model, pay per token with a key.", multi = true), // i18n-ignore: tr() at render
        CatalogEntry(kind = "ollama", label = "Ollama", short = "Free models on this server.", multi = true), // i18n-ignore: tr() at render
        CatalogEntry(kind = "lmstudio", label = "LM Studio", short = "Free models on this server.", multi = true), // i18n-ignore: tr() at render
        CatalogEntry(kind = "anthropic", label = "Custom endpoint", short = "LiteLLM, a gateway or an API.", multi = true), // i18n-ignore: tr() at render
    )
}
