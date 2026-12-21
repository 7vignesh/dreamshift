import XCTest
@testable import Dreamshift

/// The connector catalog on the phone (ConnectorCatalog.swift): the answer of GET /api/connectors/catalog and of
/// POST /api/connectors/connect, and the page's rules (groups, sources, chips, the query, one-tap Connect).
final class ConnectorCatalogTests: XCTestCase {
    private let answer = #"""
    {"total": 20418,
     "facets": {"source": {"dreamshift": 14, "team": 3, "github": 9120, "registry": 11281, "newsource": 4},
                "kind": {"oauth": 15210, "key": 3100, "none": 900, "oauth-app": 40, "cimd": 3, "account": 3},
                "category": {"code": 1240}},
     "entries": [
       {"id": "linear", "name": "linear", "title": "Linear", "about": "Issues", "publisher": {"name": "Linear"}, "icon": null, "category": "tasks",
        "source": "dreamshift", "auth": {"kind": "oauth", "keys": []}, "vars": [], "accounts": false, "tools": null, "connected": ["linear"]},
       {"id": "com.example.maps/maps", "name": "maps", "title": "Maps", "about": "", "publisher": null, "icon": "/connector-icons/ab12.png", "category": "data",
        "source": "github", "stars": 34100, "auth": {"kind": "key", "keys": [{"name": "MAPS_KEY", "label": "API key", "help": "Keys page", "url": "https://maps.example.com/keys"}]},
        "vars": [{"name": "REGION", "label": "Region", "required": true, "default": "eu"}], "accounts": true, "tools": 7, "connected": [], "registryName": "com.example.maps/maps",
        "runs": {"where": "local", "package": "npm @example/maps@1.2.0"}},
       {"id": "io.github.someone/notes", "name": "notes", "title": "", "source": "registry", "auth": {"kind": "oauth"}, "connected": [],
        "runs": {"where": "remote", "host": "notes.example.com"}},
       {"id": "weather", "name": "weather", "title": "Weather", "source": "team", "auth": {"kind": "none"}, "connected": [], "runs": null}
     ],
     "next": "50", "indexing": true}
    """#

    func testDecodesTheCatalogAnswer() throws {
        let a = try JSONDecoder().decode(CatalogAnswer.self, from: Data(answer.utf8))
        XCTAssertEqual(a.total, 20418)
        XCTAssertEqual(a.facets.source["github"], 9120)
        XCTAssertEqual(a.facets.kind["oauth-app"], 40)
        XCTAssertEqual(a.next, "50")
        XCTAssertTrue(a.indexing)
        XCTAssertNil(a.warning)
        XCTAssertEqual(a.entries.count, 4)
        let maps = a.entries[1]
        XCTAssertEqual(maps.facet, "github")
        XCTAssertEqual(maps.stars, 34100)
        XCTAssertEqual(maps.auth.keys.first?.name, "MAPS_KEY")
        XCTAssertEqual(maps.vars.first?.default, "eu")
        XCTAssertTrue(maps.accounts)
        XCTAssertEqual(maps.tools, 7)
        XCTAssertNil(maps.publisher)
        XCTAssertEqual(maps.runs, .init(where: "local", host: nil, package: "npm @example/maps@1.2.0"))
        XCTAssertNil(a.entries[3].runs)
        // Missing fields take their defaults; an empty title shows the id.
        let notes = a.entries[2]
        XCTAssertEqual(notes.title, "io.github.someone/notes")
        XCTAssertEqual(notes.category, "other")
        XCTAssertEqual(notes.auth.keys, [])
        XCTAssertEqual(notes.facet, "registry")
        XCTAssertNil(notes.stars)
        XCTAssertTrue(a.entries[0].isConnected)
    }

    func testDecodesConnectAnswers() throws {
        let done = try JSONDecoder().decode(ConnectResult.self, from: Data(#"{"name":"linear","next":"signin","url":"https://linear.app/oauth","callbackScheme":"taskdesk"}"#.utf8))
        XCTAssertEqual(done.next, "signin")
        XCTAssertEqual(done.callbackScheme, "taskdesk")
        let missing = try JSONDecoder().decode(ConnectMissing.self, from: Data(#"{"error":"maps needs MAPS_KEY.","plan":{"name":"maps","kind":"key","keys":["MAPS_KEY"],"vars":[],"missing":{"keys":["MAPS_KEY"],"vars":[]}},"missing":{"keys":["MAPS_KEY"],"vars":[]}}"#.utf8))
        XCTAssertEqual(missing.missing?.keys, ["MAPS_KEY"])
        XCTAssertNil(missing.missing?.clientId)
        XCTAssertEqual(missing.plan?.kind, "key")
        // A pasted address that needs a key: the form asks for exactly that key.
        let e = CatalogRules.pasted("https://mcp.example.com/mcp", missing)
        XCTAssertEqual(e.facet, "url")
        XCTAssertEqual(e.title, "mcp.example.com")
        XCTAssertEqual(e.auth.keys.map(\.name), ["MAPS_KEY"])
        XCTAssertEqual(CatalogRules.whereItRuns(e)?.text, "mcp.example.com")
    }

    func testGroupsPutTheOfficialRegistryLast() throws {
        let a = try JSONDecoder().decode(CatalogAnswer.self, from: Data(answer.utf8))
        let groups = CatalogRules.grouped(a.entries)
        // No group of its own for connected entries: they stay in place (the page lists them above).
        XCTAssertEqual(groups.map(\.group), [.main, .registry])
        XCTAssertEqual(groups.map { $0.entries.map(\.name) }, [["linear", "maps", "weather"], ["notes"]])
        XCTAssertEqual(CatalogRules.groupTitle(.main, searching: false), "Popular")
        XCTAssertEqual(CatalogRules.groupTitle(.main, searching: true), "Results")
        XCTAssertEqual(CatalogRules.groupTitle(.registry, searching: true), "Official MCP Registry")
    }

    func testSourcesAreNeutralData() {
        let chips = CatalogRules.chips(["registry": 2, "dreamshift": 1, "newsource": 5, "team": 0], order: CatalogRules.sources, picked: ["team"])
        // Known ones in their order (a picked one stays with 0), then any new source the server counts.
        XCTAssertEqual(chips.map(\.value), ["dreamshift", "team", "registry", "newsource"])
        XCTAssertEqual(CatalogRules.sourceLabel("newsource"), "Newsource")
        XCTAssertEqual(CatalogRules.sourceNote("newsource"), "")
        XCTAssertEqual(CatalogRules.sourceLabel("github"), "GitHub's MCP Registry")
        XCTAssertEqual(CatalogRules.sourceLabel("url"), "Your address")
        XCTAssertTrue(CatalogRules.sourceNote("registry").contains("Anyone can publish there"))
        XCTAssertEqual(CatalogRules.sourceNote("team"), "")
        XCTAssertTrue(CatalogRules.noGuarantee.hasPrefix("No guarantee"))
        // Nothing is called tested, verified or checked as a source.
        for (_, v) in CatalogRules.sourceLabels {
            for word in ["Tested", "tested", "Verified", "verified", "Trusted", "trusted"] { XCTAssertFalse(v.label.contains(word), v.label) }
        }
        XCTAssertEqual(CatalogRules.facet(source: ""), "dreamshift")
        // cimd counts as a sign-in: one chip.
        XCTAssertEqual(CatalogRules.kindChips(["oauth": 2, "cimd": 3, "key": 1], picked: []).map { "\($0.value)=\($0.count)" }, ["oauth=5", "key=1"])
    }

    func testFormWordsNeverShowTheEnvName() {
        let one = ConnectorEntry.Key(name: "MAPS_API_KEY", label: nil, help: nil, url: nil)
        XCTAssertEqual(CatalogRules.keyLabel(one, count: 1), "API key")
        XCTAssertEqual(CatalogRules.keyLabel(one, count: 2), "Maps api key")
        XCTAssertEqual(CatalogRules.keyLabel(.init(name: "X", label: "Auth token", help: nil, url: nil), count: 1), "Auth token")
        XCTAssertEqual(CatalogRules.readable("REGION_ID"), "Region id")
        XCTAssertEqual(CatalogRules.kindAbout("cimd"), "Sign in in the browser")
    }

    func testCommandNoteUsesTheWebsWords() {
        XCTAssertEqual(CatalogRules.commandNote(title: "Notion", isServer: false),
                       tr("{name} is added. Sign it in: run this in a terminal on {where}.", ["name": "Notion", "where": tr("this computer")]))
        XCTAssertTrue(CatalogRules.commandNote(title: "Notion", isServer: true).contains(tr("this server")))
        let r = try? JSONDecoder().decode(ConnectResult.self, from: Data(#"{"name":"notion","next":"signin","command":"taskdesk login notion"}"#.utf8))
        XCTAssertEqual(r?.command, "taskdesk login notion")
        XCTAssertNil(r?.url)
    }

    func testQuery() {
        XCTAssertEqual(CatalogRules.query(q: "", source: [], kind: [], category: [], cursor: nil), "/api/connectors/catalog")
        XCTAssertEqual(CatalogRules.query(q: " c++ db ", source: ["registry", "github"], kind: ["key"], category: [], cursor: "50"),
                       "/api/connectors/catalog?q=c%2B%2B%20db&source=github,registry&kind=key&cursor=50")
        XCTAssertEqual(CatalogRules.query(q: "", source: [], kind: ["oauth"], category: [], cursor: nil), "/api/connectors/catalog?kind=cimd,oauth")
    }

    /// Another account (web/connectorBrowse.test.ts, the same cases): the name is asked once the service is connected
    /// and needed then, Google and Microsoft too (their first account asks only for its address); Connect's 400 names
    /// the accounts a pasted address has; the name as Connect takes it.
    func testAnotherAccount() throws {
        let key = ConnectorEntry.Auth(kind: "key", keys: [.init(name: "API_KEY", label: nil, help: nil, url: nil)])
        let first = ConnectorEntry(id: "maps", name: "maps", title: "Maps", source: "dreamshift", auth: key, accounts: true)
        XCTAssertFalse(CatalogRules.accountRequired(first))
        XCTAssertTrue(CatalogRules.oneTap(ConnectorEntry(id: "maps", name: "maps", title: "Maps", source: "dreamshift", auth: .init(kind: "oauth"), accounts: true)))
        let two = ConnectorEntry(id: "maps", name: "maps", title: "Maps", source: "dreamshift", auth: key, accounts: true, connected: ["maps"])
        XCTAssertTrue(CatalogRules.accountRequired(two))
        XCTAssertFalse(CatalogRules.oneTap(ConnectorEntry(id: "maps", name: "maps", title: "Maps", source: "dreamshift", auth: .init(kind: "oauth"), accounts: true, connected: ["maps"])))
        let google = ConnectorEntry(id: "google", name: "google", title: "Google", source: "dreamshift", auth: .init(kind: "account"), accounts: true)
        XCTAssertFalse(CatalogRules.accountRequired(google))
        XCTAssertTrue(CatalogRules.accountRequired(ConnectorEntry(id: "google", name: "google", title: "Google", source: "dreamshift", auth: .init(kind: "account"), accounts: true, connected: ["google"])))
        XCTAssertFalse(CatalogRules.accountRequired(ConnectorEntry(id: "maps", name: "maps", title: "Maps", source: "dreamshift", auth: key, accounts: false, connected: ["maps"])))
        // A pasted address connected already: the 400's missing.account makes the form ask for the name.
        let m = try JSONDecoder().decode(ConnectMissing.self, from: Data(#"{"error":"It is connected already as docs-a.","missing":{"keys":[],"vars":[],"account":["docs-a"]}}"#.utf8))
        XCTAssertEqual(m.missing?.account, ["docs-a"])
        let pasted = ConnectorEntry(id: "https://docs.example.com/mcp", name: "docs", title: "docs", source: "url", auth: .init(kind: "oauth"), accounts: false)
        XCTAssertFalse(CatalogRules.accountRequired(pasted))
        XCTAssertTrue(CatalogRules.accountRequired(CatalogRules.withAccounts(pasted, m.missing)))
        XCTAssertEqual(CatalogRules.withAccounts(pasted, m.missing).connected, ["docs-a"])
        XCTAssertEqual(CatalogRules.accountName(" Big Client "), "big-client")
        XCTAssertEqual(CatalogRules.accountName("Acme_GmbH!"), "acme-gmbh")
        XCTAssertEqual(CatalogRules.accountName("ü"), "")
    }

    func testLevelOneTapAndLinks() throws {
        let a = try JSONDecoder().decode(CatalogAnswer.self, from: Data(answer.utf8))
        let maps = a.entries[1], notes = a.entries[2], weather = a.entries[3]
        // Not set up here: "Asks you" where the server has it.
        XCTAssertEqual(CatalogRules.defaultLevel(notes, asksYou: true), "approval")
        XCTAssertEqual(CatalogRules.defaultLevel(notes, asksYou: false), "free")
        XCTAssertEqual(CatalogRules.defaultLevel(maps, asksYou: true), "approval")
        XCTAssertEqual(CatalogRules.defaultLevel(weather, asksYou: true), "free")
        // One tap only for an entry set up here that asks for nothing.
        XCTAssertTrue(CatalogRules.oneTap(weather))
        XCTAssertFalse(CatalogRules.oneTap(maps))
        XCTAssertFalse(CatalogRules.oneTap(notes))
        XCTAssertTrue(CatalogRules.oneTap(a.entries[0]))
        XCTAssertEqual(CatalogRules.whereItRuns(notes)?.text, "notes.example.com")
        XCTAssertEqual(CatalogRules.whereItRuns(notes)?.remote, true)
        XCTAssertEqual(CatalogRules.whereItRuns(maps)?.remote, false)
        XCTAssertEqual(CatalogRules.whereItRuns(maps)?.text, "npm @example/maps@1.2.0")
        // A shape it does not know shows nothing.
        let odd = try JSONDecoder().decode(ConnectorEntry.self, from: Data(#"{"id":"x","runs":{"where":"moon"}}"#.utf8))
        XCTAssertNil(CatalogRules.whereItRuns(odd))
        XCTAssertNil(CatalogRules.whereItRuns(weather))
        XCTAssertNotNil(CatalogRules.helpLink("https://maps.example.com/keys"))
        XCTAssertNil(CatalogRules.helpLink("javascript:alert(1)"))
        XCTAssertTrue(ConnectorIcons.allowed("/connectors/linear.svg"))
        XCTAssertTrue(ConnectorIcons.allowed("/connector-icons/ab12.png"))
        XCTAssertFalse(ConnectorIcons.allowed("https://evil.example.com/x.svg"))
        XCTAssertFalse(ConnectorIcons.allowed("/connectors/../secret"))
    }
}
