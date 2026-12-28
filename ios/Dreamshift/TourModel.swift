import Foundation

/// The welcome tour's AI account picker (web/tourmodel.ts; Android's TourModel.kt; the same cases in
/// web/tourmodel.cases.json): built from the provider catalog Settings' Add uses (GET /api/providers/catalog), so the
/// names, logos and hints are the same everywhere. "With your plan", "Pay per use or on this server", and every other
/// AI agent the server can run under "More agents", the makers' agents first and open source last.
enum TourModel {
    /// "With your plan": the agents that sign in with a subscription.
    static let planKinds = ["claude", "codex", "antigravity"] // i18n-ignore: kinds
    /// "Pay per use or on this server": a key, a local model, any endpoint.
    static let payKinds = ["openrouter", "ollama", "lmstudio", "anthropic"] // i18n-ignore: kinds

    /// Who makes each ACP agent (web/vendors.ts `AGENT_VENDOR`); an unknown agent counts as open source.
    static let agentVendor: [String: String] = [
        "kiro": "amazon", "opencode": "open", "cursor": "cursor", "gemini": "google", "github-copilot-cli": "github", // i18n-ignore: ids
        "muse-code": "meta", "goose": "open", "qwen-code": "alibaba", "grok-build": "xai", "devin": "cognition", // i18n-ignore: ids
    ]
    /// The vendors in web/vendors.ts `VENDORS` order, with their labels (brand names; "Open source" is translated where shown).
    static let vendors: [(id: String, label: String)] = [
        ("google", "Google"), ("openai", "OpenAI"), ("amazon", "Amazon"), ("meta", "Meta"), ("cursor", "Cursor"), // i18n-ignore: brand names
        ("github", "GitHub"), ("xai", "xAI"), ("alibaba", "Alibaba"), ("cognition", "Cognition"), ("open", "Open source"), // i18n-ignore: brand names
    ]

    static func vendorOf(_ agent: String?) -> String { agentVendor[agent ?? ""] ?? "open" }

    /// One part of "More agents": the makers' agents (`vendors` names them), then open source.
    struct Part: Equatable {
        var open: Bool
        var vendors: [String]
        var entries: [CatalogEntry]
    }

    struct Choices: Equatable {
        var plan: [CatalogEntry]
        var pay: [CatalogEntry]
        var agents: [Part]
        var agentCount: Int
    }

    /// The name key of web/vendors.ts `nameKey`: lower case, no spaces.
    static func nameKey(_ s: String) -> String { s.lowercased().filter { !$0.isWhitespace } }

    /// An agent the tour may offer: on this machine, or one Dreamshift can install (an older server says nothing: offer it).
    static func offered(_ e: CatalogEntry) -> Bool { e.installed == true || e.installable != false }

    static func choices(_ entries: [CatalogEntry]) -> Choices {
        func pick(_ kinds: [String]) -> [CatalogEntry] { kinds.compactMap { k in entries.first { $0.kind == k } } }
        let agents = entries.filter { $0.kind == "acp" && offered($0) }
        let sections: [(id: String, label: String, entries: [CatalogEntry])] = vendors.compactMap { v in
            let list = agents.filter { vendorOf($0.agent) == v.id }
            return list.isEmpty ? nil : (v.id, v.label, list)
        }
        let ordered = ProviderUsage.vendorOrder(sections, label: { $0.label }, ready: { _ in false })
        func sorted(_ list: [CatalogEntry]) -> [CatalogEntry] {
            list.enumerated().sorted { a, b in
                let ka = nameKey(a.element.label), kb = nameKey(b.element.label)
                return ka != kb ? ka < kb : a.offset < b.offset
            }.map(\.element)
        }
        let makers = ordered.filter { $0.id != "open" }
        let open = ordered.filter { $0.id == "open" }
        var parts: [Part] = []
        if !makers.isEmpty { parts.append(Part(open: false, vendors: makers.map(\.label), entries: makers.flatMap { sorted($0.entries) })) }
        if let o = open.first { parts.append(Part(open: true, vendors: [], entries: sorted(o.entries))) }
        return Choices(plan: pick(planKinds), pay: pick(payKinds), agents: parts, agentCount: agents.count)
    }

    /// What the footer's main button says: a sign-in names the provider; a key, a local model or an open agent goes on.
    enum Go: Equatable {
        case signin(String)
        case `continue`
    }

    /// Agents of a maker that now work with a key, not a sign-in (web/tourmodel.ts KEY_AGENTS).
    static let keyAgents: Set<String> = ["gemini", "qwen-code"]

    static func go(kind: String, agent: String?, label: String) -> Go {
        switch kind {
        case "claude": return .signin("Claude") // i18n-ignore: a name
        case "codex": return .signin("ChatGPT") // i18n-ignore: a name
        case "antigravity": return .signin("Google") // i18n-ignore: a name
        case "acp" where vendorOf(agent) != "open" && !keyAgents.contains(agent ?? ""): return .signin(label)
        default: return .continue
        }
    }

    /// The logo of an entry (web/api.ts `logoKey`): the agent itself for an ACP agent, else the kind.
    static func logoKey(_ e: CatalogEntry) -> String { e.kind == "acp" ? (e.agent ?? e.kind) : e.kind }

    /// The kinds Dreamshift always has, when the catalog did not load (the same names as Settings).
    static let fallback: [CatalogEntry] = [
        CatalogEntry(kind: "claude", label: "Claude", hint: "", short: "Sign in with Claude Pro or Max.", multi: false), // i18n-ignore: tr() at render
        CatalogEntry(kind: "codex", label: "OpenAI Codex", hint: "", short: "Sign in with ChatGPT Plus or Pro.", multi: false), // i18n-ignore: tr() at render
        CatalogEntry(kind: "antigravity", label: "Google Antigravity", hint: "", short: "Sign in with Google AI Pro or Ultra.", multi: false), // i18n-ignore: tr() at render
        CatalogEntry(kind: "openrouter", label: "OpenRouter", hint: "", short: "Any model, pay per token with a key.", multi: true), // i18n-ignore: tr() at render
        CatalogEntry(kind: "ollama", label: "Ollama", hint: "", short: "Free models on this server.", multi: true), // i18n-ignore: tr() at render
        CatalogEntry(kind: "lmstudio", label: "LM Studio", hint: "", short: "Free models on this server.", multi: true), // i18n-ignore: tr() at render
        CatalogEntry(kind: "anthropic", label: "Custom endpoint", hint: "", short: "LiteLLM, a gateway or an API.", multi: true), // i18n-ignore: tr() at render
    ]
}
