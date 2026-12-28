import SwiftUI
import UIKit
import WebKit

// The one connector catalog on the phone (docs/connectors-catalog.md, "The Connectors page"; the web's
// web/connectorBrowse.ts and web/ConnectorCatalog.tsx, Android's ConnectorCatalog.kt): the answer of
// GET /api/connectors/catalog and of POST /api/connectors/connect, the rules the page groups and labels entries by,
// and the entries' icons. Nothing here knows a service by its id: every label, group and form field comes from the
// entry's own source, `auth` and `vars`. Sources are neutral data: none is called tested or checked, none gets a
// warning colour; every entry says where it comes from and the same "No guarantee" line.

/// GET /api/connectors/catalog: one page of the catalog with its counts.
struct CatalogAnswer: Decodable, Equatable {
    var total: Int
    var facets: CatalogFacets
    var entries: [ConnectorEntry]
    /// The cursor of the next page; nil on the last one.
    var next: String?
    /// The service has no index of the registries yet (its first fetch still runs).
    var indexing: Bool
    /// The kit could not list the built-in and team manifests.
    var warning: String?

    init(total: Int, facets: CatalogFacets, entries: [ConnectorEntry], next: String?, indexing: Bool, warning: String?) {
        self.total = total
        self.facets = facets
        self.entries = entries
        self.next = next
        self.indexing = indexing
        self.warning = warning
    }

    init(from d: Decoder) throws {
        let c = try d.container(keyedBy: CodingKeys.self)
        total = try c.decodeIfPresent(Int.self, forKey: .total) ?? 0
        facets = try c.decodeIfPresent(CatalogFacets.self, forKey: .facets) ?? CatalogFacets()
        entries = try c.decodeIfPresent([ConnectorEntry].self, forKey: .entries) ?? []
        next = try c.decodeIfPresent(String.self, forKey: .next)
        indexing = try c.decodeIfPresent(Bool.self, forKey: .indexing) ?? false
        warning = try c.decodeIfPresent(String.self, forKey: .warning)
    }

    private enum CodingKeys: String, CodingKey { case total, facets, entries, next, indexing, warning }
}

/// How many entries each filter value has (with the search and the two other filters applied).
struct CatalogFacets: Decodable, Equatable {
    var source: [String: Int] = [:]
    var kind: [String: Int] = [:]
    var category: [String: Int] = [:]

    init(source: [String: Int] = [:], kind: [String: Int] = [:], category: [String: Int] = [:]) {
        self.source = source
        self.kind = kind
        self.category = category
    }

    init(from d: Decoder) throws {
        let c = try d.container(keyedBy: CodingKeys.self)
        source = try c.decodeIfPresent([String: Int].self, forKey: .source) ?? [:]
        kind = try c.decodeIfPresent([String: Int].self, forKey: .kind) ?? [:]
        category = try c.decodeIfPresent([String: Int].self, forKey: .category) ?? [:]
    }

    private enum CodingKeys: String, CodingKey { case source, kind, category }
}

/// One entry of the catalog (server/connectorcatalog.ts `ConnectorEntry`).
struct ConnectorEntry: Decodable, Equatable, Identifiable {
    struct Publisher: Decodable, Equatable { var name: String?; var domain: String? }
    struct Key: Decodable, Equatable { var name: String; var label: String?; var help: String?; var url: String? }
    struct Auth: Decodable, Equatable {
        var kind: String
        var keys: [Key]
        var provider: String?

        init(kind: String, keys: [Key] = [], provider: String? = nil) {
            self.kind = kind
            self.keys = keys
            self.provider = provider
        }

        init(from d: Decoder) throws {
            let c = try d.container(keyedBy: CodingKeys.self)
            kind = try c.decodeIfPresent(String.self, forKey: .kind) ?? "none"
            keys = try c.decodeIfPresent([Key].self, forKey: .keys) ?? []
            provider = try c.decodeIfPresent(String.self, forKey: .provider)
        }

        private enum CodingKeys: String, CodingKey { case kind, keys, provider }
    }
    struct Var: Decodable, Equatable { var name: String; var label: String?; var help: String?; var required: Bool?; var `default`: String? }
    /// Where it runs (server/connectorcatalog.ts `Runs`): a remote server's host, or a package run where Dreamshift
    /// runs, as one ready string ("npm @example/maps-mcp@1.2.0").
    struct Runs: Decodable, Equatable {
        var `where`: String
        var host: String?
        var package: String?
    }

    /// What Connect takes: the manifest id (built-in, team), the registry name (github, registry) or an address.
    var id: String
    /// The connector's default name.
    var name: String
    var title: String
    var about: String
    var publisher: Publisher?
    /// `/connectors/<file>` or `/connector-icons/<hash>.<ext>`, served by the same server.
    var icon: String?
    var category: String
    /// dreamshift (set up by Dreamshift), team, github (GitHub's MCP Registry), registry (the official MCP Registry)
    /// or url (an address the person added); a source the app does not know yet still shows with its own name.
    var source: String
    /// The service's popularity (GitHub stars), when the source says.
    var stars: Int?
    var auth: Auth
    var vars: [Var]
    var accounts: Bool
    var tools: Int?
    /// The person's connectors of this entry, by name.
    var connected: [String]
    var registryName: String?
    var note: String?
    var runs: Runs?

    init(id: String, name: String, title: String, about: String = "", publisher: Publisher? = nil, icon: String? = nil, category: String = "other",
         source: String, stars: Int? = nil, auth: Auth = Auth(kind: "none"), vars: [Var] = [], accounts: Bool = false, tools: Int? = nil,
         connected: [String] = [], registryName: String? = nil, note: String? = nil, runs: Runs? = nil) {
        self.id = id
        self.name = name
        self.title = title
        self.about = about
        self.publisher = publisher
        self.icon = icon
        self.category = category
        self.source = source
        self.stars = stars
        self.auth = auth
        self.vars = vars
        self.accounts = accounts
        self.tools = tools
        self.connected = connected
        self.registryName = registryName
        self.note = note
        self.runs = runs
    }

    init(from d: Decoder) throws {
        let c = try d.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        name = try c.decodeIfPresent(String.self, forKey: .name) ?? id
        let t = try c.decodeIfPresent(String.self, forKey: .title) ?? ""
        title = t.isEmpty ? id : t
        about = try c.decodeIfPresent(String.self, forKey: .about) ?? ""
        publisher = try c.decodeIfPresent(Publisher.self, forKey: .publisher)
        icon = try c.decodeIfPresent(String.self, forKey: .icon)
        category = try c.decodeIfPresent(String.self, forKey: .category) ?? "other"
        source = try c.decodeIfPresent(String.self, forKey: .source) ?? "dreamshift"
        stars = try? c.decodeIfPresent(Int.self, forKey: .stars)
        auth = try c.decodeIfPresent(Auth.self, forKey: .auth) ?? Auth(kind: "none")
        vars = try c.decodeIfPresent([Var].self, forKey: .vars) ?? []
        accounts = try c.decodeIfPresent(Bool.self, forKey: .accounts) ?? false
        tools = try c.decodeIfPresent(Int.self, forKey: .tools)
        connected = try c.decodeIfPresent([String].self, forKey: .connected) ?? []
        registryName = try c.decodeIfPresent(String.self, forKey: .registryName)
        note = try c.decodeIfPresent(String.self, forKey: .note)
        runs = try? c.decodeIfPresent(Runs.self, forKey: .runs)
    }

    private enum CodingKeys: String, CodingKey {
        case id, name, title, about, publisher, icon, category, source, stars, auth, vars, accounts, tools, connected, registryName, note, runs
    }

    /// The source it counts under (a key of `facets.source`).
    var facet: String { CatalogRules.facet(source: source) }
    var isConnected: Bool { !connected.isEmpty }
}

/// The answer of POST /api/connectors/connect when it went through: what is next for the new connector.
struct ConnectResult: Decodable, Equatable {
    var name: String
    /// done, or signin (with `url`, `device` or `error`; `command` on a computer for one person).
    var next: String
    var url: String?
    var callbackScheme: String?
    var device: String?
    var command: String?
    var error: String?
}

/// The 400 answer of POST /api/connectors/connect: what the connector still needs.
struct ConnectMissing: Decodable, Equatable {
    struct Names: Decodable, Equatable {
        var keys: [String]
        var vars: [String]
        var clientId: Bool?
        /// The service is connected already as these names: another account needs a name of its own.
        var account: [String]

        init(keys: [String] = [], vars: [String] = [], clientId: Bool? = nil, account: [String] = []) {
            self.keys = keys
            self.vars = vars
            self.clientId = clientId
            self.account = account
        }

        init(from d: Decoder) throws {
            let c = try d.container(keyedBy: CodingKeys.self)
            keys = try c.decodeIfPresent([String].self, forKey: .keys) ?? []
            vars = try c.decodeIfPresent([String].self, forKey: .vars) ?? []
            clientId = try c.decodeIfPresent(Bool.self, forKey: .clientId)
            account = try c.decodeIfPresent([String].self, forKey: .account) ?? []
        }

        private enum CodingKeys: String, CodingKey { case keys, vars, clientId, account }
    }
    struct Plan: Decodable, Equatable { var name: String?; var kind: String? }
    var error: String
    var plan: Plan?
    var missing: Names?
}

/// What Connect answered: added (and what comes next), or the form needs more.
enum ConnectOutcome: Equatable {
    case added(ConnectResult)
    case needs(ConnectMissing)
}

/// The page's rules, the same on every app (web/connectorBrowse.ts, Android ConnectorCatalog.kt).
enum CatalogRules {
    /// The known sources in the filter's order, each with its words and its one-line note (English source text, tr()
    /// where shown). The chips come from the keys of `facets.source`: a source not named here still gets its chip
    /// (after these) and shows with its own name and the plain "No guarantee" line.
    static let sources = ["dreamshift", "team", "github", "registry", "url"]
    static let sourceLabels: [String: (label: String, note: String)] = [
        "dreamshift": ("Set up by Dreamshift", "Dreamshift wrote how it signs in and runs here."), // i18n-ignore: tr() where shown
        "team": ("Your team", ""), // i18n-ignore: tr() where shown
        "github": ("GitHub's MCP Registry", "GitHub picks these entries (partners and the community) and sorts them by stars; it does not check them for security."), // i18n-ignore: tr() where shown
        "registry": ("Official MCP Registry", "Anyone can publish there; it only checks who owns the name."), // i18n-ignore: tr() where shown
        "url": ("Your address", ""), // i18n-ignore: tr() where shown
    ]
    /// The line every detail sheet and connect form shows, whatever the source.
    static let noGuarantee = "No guarantee: Dreamshift does not check connectors. Connect only what you trust." // i18n-ignore: tr() where shown
    /// Sources whose entries come only with a search (or when picked): after the others, in a group of their own.
    static let searchOnly: Set<String> = ["registry"]
    /// Sources set up on this side (by Dreamshift or the team): Connect may go in one tap when nothing is asked.
    static let setUpHere: Set<String> = ["dreamshift", "team"]
    /// Sign-in kinds in the filter's order (cimd counts as a sign-in: one chip with oauth).
    static let kinds = ["oauth", "key", "oauth-app", "account", "none"]
    static let categories = ["work", "tasks", "code", "cloud", "sales", "money", "data", "design", "web", "auto", "other"]

    /// The source an entry counts under: the server's own word (so a new source needs no change here).
    static func facet(source: String) -> String { source.isEmpty ? "dreamshift" : source }

    /// A source's words; an unknown key shows with its own name.
    static func sourceLabel(_ facet: String) -> String {
        if let known = sourceLabels[facet] { return known.label }
        return facet.prefix(1).uppercased() + facet.dropFirst()
    }
    /// Where an entry of this source comes from, in one line ("" for a source the app does not know yet).
    static func sourceNote(_ facet: String) -> String { sourceLabels[facet]?.note ?? "" }

    /// Set up by Dreamshift or the team (not an entry of a registry or an address).
    static func isSetUpHere(_ e: ConnectorEntry) -> Bool { setUpHere.contains(e.facet) }

    /// The results in their groups, in the server's order (by popularity) inside each: the main list ("Popular",
    /// "Results" with a search), then the official MCP Registry's entries. A connected entry stays in its place with its
    /// mark (the page's own Connected section lists them above). Empty groups are left out.
    enum Group: String, CaseIterable { case main, registry }
    struct Grouped: Identifiable, Equatable {
        var group: Group
        var entries: [ConnectorEntry]
        var id: String { group.rawValue }
    }
    static func grouped(_ entries: [ConnectorEntry]) -> [Grouped] {
        var by: [Group: [ConnectorEntry]] = [:]
        for e in entries { by[searchOnly.contains(e.facet) ? .registry : .main, default: []].append(e) }
        return Group.allCases.compactMap { g in by[g].map { Grouped(group: g, entries: $0) } }
    }

    /// A group's title (English source text: tr() where shown).
    static func groupTitle(_ g: Group, searching: Bool) -> String {
        switch g {
        case .main: return searching ? "Results" : "Popular" // i18n-ignore: tr() where shown
        case .registry: return "Official MCP Registry" // i18n-ignore: tr() where shown
        }
    }

    /// A sign-in kind in a few words (English source text).
    static func kindLabel(_ kind: String) -> String {
        switch kind {
        case "oauth", "cimd": return "Sign-in" // i18n-ignore: tr() where shown
        case "oauth-app": return "Own app" // i18n-ignore: tr() where shown
        case "key": return "API key" // i18n-ignore: tr() where shown
        case "account": return "Account" // i18n-ignore: tr() where shown
        default: return "No sign-in" // i18n-ignore: tr() where shown
        }
    }

    /// A sign-in kind in one sentence, for the sheet (English source text).
    static func kindAbout(_ kind: String) -> String {
        switch kind {
        case "oauth", "cimd": return "Sign in in the browser" // i18n-ignore: tr() where shown
        case "oauth-app": return "An OAuth app of your own: its client id and secret, then the sign-in" // i18n-ignore: tr() where shown
        case "key": return "A key you make at the service" // i18n-ignore: tr() where shown
        case "account": return "Your account's address, then the provider's sign-in" // i18n-ignore: tr() where shown
        default: return "Nothing to sign in to" // i18n-ignore: tr() where shown
        }
    }

    /// A name from a manifest made readable ("REGION_ID" → "Region id"); the raw name stays out of sight.
    static func readable(_ name: String) -> String {
        let s = name.replacingOccurrences(of: #"[_-]+"#, with: " ", options: .regularExpression).trimmingCharacters(in: .whitespaces).lowercased()
        return s.prefix(1).uppercased() + s.dropFirst()
    }
    /// A key field's label (English source text when it is the app's own): its own label, else "API key" when it is the
    /// only one, else its name made readable.
    static func keyLabel(_ k: ConnectorEntry.Key, count: Int) -> String {
        if let l = k.label, !l.isEmpty { return l }
        return count == 1 ? "API key" : readable(k.name) // i18n-ignore: tr() where shown
    }

    /// A category chip's icon (the web's CATEGORY_ICON in SF Symbols); nil: the name only.
    static func categoryIcon(_ c: String) -> String? {
        ["work": "bubble.left", "tasks": "checklist", "code": "chevron.left.forwardslash.chevron.right", "cloud": "server.rack", "sales": "person.2",
         "money": "tag", "data": "gauge.with.dots.needle.33percent", "design": "pencil", "web": "globe", "auto": "repeat"][c]
    }

    /// A category's words (the web's CATEGORIES); a new one shows its own key.
    static func categoryLabel(_ c: String) -> String {
        switch c {
        case "work": return "Mail, chat and files" // i18n-ignore: tr() where shown
        case "tasks": return "Projects and docs" // i18n-ignore: tr() where shown
        case "code": return "Code and dev tools" // i18n-ignore: tr() where shown
        case "cloud": return "Hosting and databases" // i18n-ignore: tr() where shown
        case "sales": return "Sales, marketing and support" // i18n-ignore: tr() where shown
        case "money": return "Payments" // i18n-ignore: tr() where shown
        case "data": return "Analytics and monitoring" // i18n-ignore: tr() where shown
        case "design": return "Design, sites and media" // i18n-ignore: tr() where shown
        case "web": return "Search and web" // i18n-ignore: tr() where shown
        case "auto": return "Automation" // i18n-ignore: tr() where shown
        case "other": return "Other" // i18n-ignore: tr() where shown
        default: return c
        }
    }

    /// The values of one filter in their order: the known ones first, then any other the server counted, each with
    /// its count; values without entries are left out, unless they are picked.
    struct Chip: Identifiable, Equatable {
        var value: String
        var count: Int
        var id: String { value }
    }
    static func chips(_ counts: [String: Int], order: [String], picked: Set<String>) -> [Chip] {
        let known = order.filter { (counts[$0] ?? 0) > 0 || picked.contains($0) }
        let rest = counts.keys.filter { !order.contains($0) && ((counts[$0] ?? 0) > 0 || picked.contains($0)) }.sorted()
        return (known + rest).map { Chip(value: $0, count: counts[$0] ?? 0) }
    }
    /// The sign-in chips: a sign-in through the server's own client document (cimd) counts as a sign-in.
    static func kindChips(_ counts: [String: Int], picked: Set<String>) -> [Chip] {
        var c = counts
        if let n = c.removeValue(forKey: "cimd") { c["oauth", default: 0] += n }
        return chips(c, order: kinds, picked: picked)
    }

    /// The query of one catalog page (a picked "oauth" also asks for cimd).
    static func query(q: String, source: Set<String>, kind: Set<String>, category: Set<String>, cursor: String?) -> String {
        var c = URLComponents()
        c.path = "/api/connectors/catalog"
        var items: [URLQueryItem] = []
        let text = q.trimmingCharacters(in: .whitespacesAndNewlines)
        let kinds = kind.contains("oauth") ? kind.union(["cimd"]) : kind
        if !text.isEmpty { items.append(URLQueryItem(name: "q", value: text)) }
        if !source.isEmpty { items.append(URLQueryItem(name: "source", value: source.sorted().joined(separator: ","))) }
        if !kinds.isEmpty { items.append(URLQueryItem(name: "kind", value: kinds.sorted().joined(separator: ","))) }
        if !category.isEmpty { items.append(URLQueryItem(name: "category", value: category.sorted().joined(separator: ","))) }
        if let cursor, !cursor.isEmpty { items.append(URLQueryItem(name: "cursor", value: cursor)) }
        c.queryItems = items.isEmpty ? nil : items
        // A "+" stays a plus (URLSearchParams on the server reads a bare one as a space).
        c.percentEncodedQuery = c.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        return c.string ?? "/api/connectors/catalog"
    }

    /// The level a new connector starts at: one not set up here starts at "Asks you" where that exists (a shared
    /// server); else "Fills at once".
    static func defaultLevel(_ e: ConnectorEntry, asksYou: Bool) -> String {
        asksYou && !isSetUpHere(e) ? "approval" : "free"
    }

    /// Another account of a service that is connected already, the same for every connector (`accounts`: every
    /// connector with a sign-in, server/connectorcatalog.ts takesAccounts): the form asks for its short name and Connect
    /// needs it. A first connector keeps the service's name and asks nothing more, Google and Microsoft too. Connect's
    /// 400 names the accounts it has (`missing.account`) for an entry that did not know it (a pasted address). The same
    /// rule as the web's (web/connectorBrowse.ts).
    static func accountRequired(_ e: ConnectorEntry) -> Bool { e.accounts && e.isConnected }
    /// The entry as the form should show it after Connect's 400: connected already as `missing.account`, so the form
    /// asks for the name.
    static func withAccounts(_ e: ConnectorEntry, _ missing: ConnectMissing.Names?) -> ConnectorEntry {
        guard let names = missing?.account, !names.isEmpty else { return e }
        var out = e
        out.accounts = true
        out.connected = names
        return out
    }
    /// Letters NFKD does not split, as kit/lib/letters.mjs spells them.
    private static let spell: [Unicode.Scalar: String] = [
        "ı": "i", "ə": "a", "ø": "o", "æ": "ae", "œ": "oe", "ł": "l", "đ": "d", "ð": "d", "þ": "th", "ß": "ss",
        "ħ": "h", "ŧ": "t",
    ]
    /// Lower case with accents off and letters like ø, ł, ß spelled in ASCII (kit/lib/letters.mjs `asciiFold`, then lower
    /// case); every other character stays. The account name and a to-do group's key (`IssueRules.groupKeyFor`).
    static func asciiLower(_ s: String) -> String {
        let split = s.decomposedStringWithCompatibilityMapping
        let bare = String(String.UnicodeScalarView(split.unicodeScalars.filter { !CharacterSet.nonBaseCharacters.contains($0) }))
        return bare.lowercased().unicodeScalars.map { spell[$0] ?? String($0) }.joined()
    }
    /// The account name as Connect takes it (the server does the same): accents off ("Büro" → buro), letters like đ and
    /// ł spelled out, lower case, other characters as dashes.
    static func accountName(_ s: String) -> String {
        let plain = asciiLower(s.trimmingCharacters(in: .whitespacesAndNewlines))
        var out = ""
        var dash = false
        for ch in plain.unicodeScalars {
            if ("a" ... "z").contains(ch) || ("0" ... "9").contains(ch) || ch == "-" {
                if dash && !out.isEmpty { out.append("-") }
                dash = false
                out.unicodeScalars.append(ch)
            } else {
                dash = true
            }
        }
        while out.hasPrefix("-") { out.removeFirst() }
        while out.hasSuffix("-") { out.removeLast() }
        return String(out.prefix(40))
    }

    /// Connect can go at once from the row (no sheet): nothing to fill in, and set up by Dreamshift or the team. An
    /// entry of a registry or an address opens its sheet first, so its source and "No guarantee" are read before.
    static func oneTap(_ e: ConnectorEntry) -> Bool {
        e.auth.keys.isEmpty && !e.vars.contains { $0.required == true && ($0.default ?? "").isEmpty } && !accountRequired(e)
            && e.auth.kind != "account" && e.auth.kind != "oauth-app" && isSetUpHere(e)
    }

    /// Where it runs, when the entry says (`runs`): a remote server's host, or the package run where Dreamshift runs
    /// (`remote` false); a pasted address is remote.
    static func whereItRuns(_ e: ConnectorEntry) -> (remote: Bool, text: String)? {
        if let r = e.runs {
            if r.where == "remote", let h = r.host, !h.isEmpty { return (true, h) }
            if r.where == "local", let p = r.package, !p.isEmpty { return (false, p) }
        }
        if e.facet == "url" { return (true, URL(string: e.id)?.host ?? e.id) }
        return nil
    }

    /// The note after Connect when the sign-in is the kit's command (a Dreamshift for one person): the web's words
    /// (web/Connectors.tsx), the command shows under it with Copy.
    static func commandNote(title: String, isServer: Bool) -> String {
        tr("{name} is added. Sign it in: run this in a terminal on {where}.", ["name": title, "where": isServer ? tr("this server") : tr("this computer")])
    }

    /// An entry for an address the person pasted, so the form can ask for what Connect said is missing.
    static func pasted(_ address: String, _ m: ConnectMissing) -> ConnectorEntry {
        let host = URL(string: address)?.host ?? address
        let missing = m.missing ?? .init()
        return ConnectorEntry(id: address, name: m.plan?.name ?? host, title: host, about: address, category: "other",
                            source: "url", auth: .init(kind: m.plan?.kind ?? (missing.clientId == true ? "oauth-app" : missing.keys.isEmpty ? "none" : "key"),
                                                       keys: missing.keys.map { .init(name: $0, label: nil, help: nil, url: nil) }),
                            vars: missing.vars.map { .init(name: $0, label: nil, help: nil, required: true, default: nil) })
    }

    /// Stars, short: 950, 1.2K, 34K (the person's locale).
    static func starsText(_ n: Int) -> String { n.formatted(.number.notation(.compactName).precision(.fractionLength(0...1))) }

    /// An https link of a key's help (the service's key page); nil for anything else.
    static func helpLink(_ s: String?) -> URL? {
        guard let s, let u = URL(string: s), u.scheme == "https", u.host != nil else { return nil }
        return u
    }
}


// MARK: - Icons

/// An entry's icon: the same address the web loads (`/connectors/<file>`, `/connector-icons/<hash>.<ext>`), through
/// the app's own connection. PNG, WebP and JPEG decode as images; an SVG is drawn once by a web view without scripts
/// (SVGPicture). While it loads a shimmering square, without one (or when it fails) the title's first letter.
struct ConnectorIcon: View {
    @EnvironmentObject var store: Store
    let path: String?
    let title: String
    var side: CGFloat = 28
    @State private var image: UIImage?
    @State private var tried = false

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: side * 0.24, style: .continuous)
        ZStack {
            if let image = image ?? path.flatMap(ConnectorIcons.cached) {
                // The icon on a light tile in both schemes: brand marks are drawn for a light ground.
                shape.fill(Color.white)
                Image(uiImage: image).resizable().scaledToFit().padding(side * 0.14)
            } else if path != nil && !tried && ConnectorIcons.cached(path!) == nil && !ConnectorIcons.failed(path!) {
                Skeleton(width: side, height: side, radius: side * 0.24)
            } else {
                shape.fill(Palette.surfaceStrong)
                Text(String(title.prefix(1)).uppercased()).font(.system(size: side * 0.46, weight: .semibold)).foregroundStyle(Palette.inkMuted)
            }
        }
        .frame(width: side, height: side)
        .overlay(shape.strokeBorder(Palette.line, lineWidth: image == nil && path.flatMap(ConnectorIcons.cached) == nil ? 0 : 1))
        .accessibilityHidden(true)
        .task(id: path) {
            guard let path, let api = store.api else { tried = true; return }
            image = await ConnectorIcons.load(path, api: api, side: side)
            tried = true
        }
    }
}

/// The loaded icons, kept for the app's life (an NSCache: let go when memory runs low), and the ones that failed.
@MainActor
enum ConnectorIcons {
    private nonisolated(unsafe) static let images = NSCache<NSString, UIImage>()
    private static var failures: Set<String> = []
    private static var running: [String: Task<UIImage?, Never>] = [:]

    nonisolated static func cached(_ path: String) -> UIImage? { images.object(forKey: path as NSString) }
    static func failed(_ path: String) -> Bool { failures.contains(path) }

    /// Only the catalog's own icon addresses are loaded (never an address of another server).
    nonisolated static func allowed(_ path: String) -> Bool {
        path.range(of: #"^/(connectors|connector-icons)/[A-Za-z0-9][A-Za-z0-9._-]{0,120}$"#, options: .regularExpression) != nil
    }

    static func load(_ path: String, api: API, side: CGFloat) async -> UIImage? {
        if let img = cached(path) { return img }
        guard allowed(path), !failures.contains(path) else { return nil }
        if let t = running[path] { return await t.value }
        let t = Task<UIImage?, Never> { @MainActor in
            guard let r = api.request(path), let data = try? await api.data(r), !data.isEmpty, data.count <= 256 * 1024 else { return nil }
            if isSVG(data) { return await SVGPicture.shared.render(data, side: max(side, 28) * 2) }
            return await Task.detached(priority: .userInitiated) { MediaCache.decode(data, maxPixels: 192) }.value
        }
        running[path] = t
        let img = await t.value
        running[path] = nil
        if let img { images.setObject(img, forKey: path as NSString) } else { failures.insert(path) }
        return img
    }

    nonisolated static func isSVG(_ data: Data) -> Bool {
        guard let head = String(data: data.prefix(1024), encoding: .utf8) else { return false }
        return head.range(of: "<svg", options: .caseInsensitive) != nil
    }
}

/// Draws an SVG into a picture: one hidden web view (no scripts, no network, no stored data) shows it as an <img>
/// and takes a snapshot. One at a time; a drawing that does not finish in 5 s gives nothing (the letter shows).
@MainActor
final class SVGPicture: NSObject, WKNavigationDelegate {
    static let shared = SVGPicture()
    private var web: WKWebView?
    private var waiting: [(svg: Data, side: CGFloat, done: CheckedContinuation<UIImage?, Never>)] = []
    private var current: (side: CGFloat, done: CheckedContinuation<UIImage?, Never>, id: Int)?
    private var counter = 0

    func render(_ svg: Data, side: CGFloat) async -> UIImage? {
        await withCheckedContinuation { c in
            waiting.append((svg, side, c))
            next()
        }
    }

    private func view() -> WKWebView? {
        if let web { return web }
        guard let window = UIApplication.shared.connectedScenes.compactMap({ ($0 as? UIWindowScene)?.keyWindow }).first else { return nil }
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.defaultWebpagePreferences.allowsContentJavaScript = false
        let w = WKWebView(frame: CGRect(x: 0, y: 0, width: 96, height: 96), configuration: config)
        w.isOpaque = false
        w.backgroundColor = .clear
        w.scrollView.backgroundColor = .clear
        // At the window's top the safe area would push the picture down (and out of the snapshot).
        w.scrollView.contentInsetAdjustmentBehavior = .never
        w.scrollView.contentInset = .zero
        w.isUserInteractionEnabled = false
        w.accessibilityElementsHidden = true
        w.navigationDelegate = self
        // Under everything else of the window: drawn (a web view that is in no window draws nothing), never seen.
        window.insertSubview(w, at: 0)
        web = w
        return w
    }

    private func next() {
        guard current == nil, !waiting.isEmpty else { return }
        let job = waiting.removeFirst()
        guard let web = view() else { job.done.resume(returning: nil); return next() }
        counter += 1
        let id = counter
        current = (job.side, job.done, id)
        let px = Int(job.side.rounded())
        web.frame = CGRect(x: 0, y: 0, width: px, height: px)
        let html = """
        <!doctype html><html><head><meta name="viewport" content="width=\(px),initial-scale=1"><style>html,body{margin:0;padding:0;background:transparent;overflow:hidden}img{display:block;width:\(px)px;height:\(px)px;object-fit:contain}</style></head><body><img src="data:image/svg+xml;base64,\(job.svg.base64EncodedString())"></body></html>
        """ // i18n-ignore: markup
        web.loadHTMLString(html, baseURL: nil)
        Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(5))
            self?.finish(nil, id: id)
        }
    }

    private func finish(_ img: UIImage?, id: Int) {
        guard let c = current, c.id == id else { return }
        current = nil
        c.done.resume(returning: img)
        next()
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard let c = current else { return }
        let cfg = WKSnapshotConfiguration()
        cfg.rect = CGRect(x: 0, y: 0, width: c.side, height: c.side)
        cfg.afterScreenUpdates = true
        Task { @MainActor in
            let img = try? await webView.takeSnapshot(configuration: cfg)
            self.finish(img, id: c.id)
        }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        if let id = current?.id { finish(nil, id: id) }
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        if let id = current?.id { finish(nil, id: id) }
    }
}
