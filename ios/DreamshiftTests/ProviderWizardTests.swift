import XCTest
@testable import Dreamshift

final class ProviderWizardTests: XCTestCase {
    private let sampleEntries: [CatalogEntry] = [
        CatalogEntry(kind: "claude", agent: nil, label: "Claude", hint: "Your Claude account.", vendor: "Anthropic", docs: nil, installed: true, install: nil, multi: false, account: true),
        CatalogEntry(kind: "codex", agent: nil, label: "OpenAI Codex", hint: "Your ChatGPT subscription.", vendor: "OpenAI", docs: nil, installed: true, install: nil, multi: false, account: true),
        CatalogEntry(kind: "antigravity", agent: nil, label: "Google Antigravity", hint: "Your Google subscription.", vendor: "Google", docs: nil, installed: true, install: nil, multi: false, account: true),
        CatalogEntry(kind: "openrouter", agent: nil, label: "OpenRouter", hint: "Pay per token.", vendor: nil, docs: nil, installed: true, install: nil, multi: true, account: false),
        CatalogEntry(kind: "ollama", agent: nil, label: "Ollama", hint: "Local models.", vendor: nil, docs: nil, installed: true, install: nil, multi: true, account: false),
        CatalogEntry(kind: "anthropic", agent: nil, label: "Anthropic-compatible", hint: "Custom endpoint.", vendor: nil, docs: nil, installed: true, install: nil, multi: true, account: false),
        CatalogEntry(kind: "acp", agent: "kiro", label: "Kiro", hint: "ACP agent.", vendor: "AWS", docs: nil, installed: false, install: "npm i -g kiro", multi: false, account: false),
    ]

    func testVisibleEntriesAndMoreCount() {
        XCTAssertEqual(ProviderWizard.moreCount(sampleEntries), 1)
        let main = ProviderWizard.visibleEntries(sampleEntries, more: false, query: "")
        XCTAssertFalse(main.contains { $0.kind == "acp" })
        let all = ProviderWizard.visibleEntries(sampleEntries, more: true, query: "")
        XCTAssertEqual(all.count, sampleEntries.count)
        let search = ProviderWizard.visibleEntries(sampleEntries, more: false, query: "kiro")
        XCTAssertEqual(search.map(\.id), ["acp:kiro"])
    }

    func testStepsAndReuse() {
        let claude = sampleEntries[0]
        let codex = sampleEntries[1]
        let ollama = sampleEntries[4]
        XCTAssertEqual(ProviderWizard.stepsOf(claude), [.provider, .signin])
        XCTAssertEqual(ProviderWizard.stepsOf(codex), [.provider, .identity, .signin])
        XCTAssertEqual(ProviderWizard.stepsOf(ollama), [.provider, .config, .signin])

        let existing = [ProviderStub(id: "codex", kind: "codex", name: "Codex", agent: nil)]
        XCTAssertTrue(ProviderWizard.reuses(codex, in: existing))
        XCTAssertFalse(ProviderWizard.reuses(ollama, in: existing))
    }

    func testConfigValidationAndAddBody() {
        let ollama = sampleEntries[4]
        let anthropic = sampleEntries[5]
        XCTAssertEqual(ProviderWizard.configProblems(kind: "ollama", values: ["baseUrl": "http://127.0.0.1:11434"]), [])
        XCTAssertFalse(ProviderWizard.configProblems(kind: "ollama", values: ["baseUrl": "https://example.com"]).isEmpty)
        XCTAssertEqual(ProviderWizard.configProblems(kind: "anthropic", values: ["baseUrl": "https://api.example.com", "auth": "key", "key": "MY_KEY"]), [])
        XCTAssertFalse(ProviderWizard.configProblems(kind: "anthropic", values: ["baseUrl": "https://api.example.com", "auth": "key", "key": "bad-key"]).isEmpty)
        XCTAssertEqual(ProviderWizard.configProblems(kind: "anthropic", values: ["baseUrl": "https://api.example.com", "auth": "none", "key": "bad-key"]), [])

        let body = ProviderWizard.addBody(anthropic, email: "", values: ["baseUrl": "https://api.example.com", "auth": "none", "models": "m1, m2"])
        XCTAssertEqual(body["kind"] as? String, "anthropic")
        XCTAssertNil(body["name"])
        XCTAssertEqual(body["keyless"] as? Bool, true)
        XCTAssertEqual(body["models"] as? [String], ["m1", "m2"])
        XCTAssertNil(body["key"])
    }

    func testProviderMenuItemsAndPreferOrder() {
        let g1 = ProviderUsage.AccountGrant(id: "g1", source: "alice", owner: "alice", sharedWith: ["*"], email: "alice@example.com")
        let g2 = ProviderUsage.AccountGrant(id: "g2", source: "bob", owner: "bob", sharedWith: ["*"], email: "bob@example.com")
        let p = ProviderUsage(
            id: "codex",
            kind: "codex",
            name: "Codex",
            email: "alice@example.com",
            ready: true,
            status: "Ready",
            key: nil,
            signIn: "ChatGPT",
            accountGrants: [g1, g2],
            accountOrder: ["g1", "g2"]
        )
        let admin = AccountMenu.Viewer(multiplayer: true, me: "alice", admin: true)
        let items = ProviderMenu.items(p, vendorSubs: ["codex", "codex-2"], viewer: admin, personName: { $0 })
        XCTAssertTrue(items.contains(.sharing))
        XCTAssertTrue(items.contains(.moveUp(disabled: true)))
        XCTAssertTrue(items.contains(.moveDown(disabled: false)))
        XCTAssertTrue(items.contains(.preferGrant(id: "g2", label: "bob@example.com")))
        XCTAssertTrue(items.contains(.edit))
        XCTAssertTrue(items.contains(.remove))
        XCTAssertEqual(ProviderMenu.preferOrder(p, grantId: "g2", me: "alice"), ["g2", "g1"])

        let member = AccountMenu.Viewer(multiplayer: true, me: "bob", admin: false)
        let memberItems = ProviderMenu.items(p, vendorSubs: ["codex"], viewer: member, personName: { $0 })
        XCTAssertFalse(memberItems.contains(.sharing))
        XCTAssertFalse(memberItems.contains(.edit))
        XCTAssertFalse(memberItems.contains(.remove))
    }

    func testProviderModelsEditorRules() {
        let catalog = [
            ModelItem(provider: "openrouter", id: "", label: "Default model"),
            ModelItem(provider: "openrouter", id: "moonshotai/kimi-k3.1-pro", label: "Kimi K3.1 Pro"),
            ModelItem(provider: "openrouter", id: "z-ai/glm-5.4", label: "GLM 5.4"),
            ModelItem(provider: "openrouter", id: "deepseek/deepseek-v4-pro", label: "DeepSeek V4 Pro"),
        ]
        XCTAssertEqual(ProviderModels.label(for: "moonshotai/kimi-k3.1-pro", in: catalog), "Kimi K3.1 Pro")
        XCTAssertEqual(ProviderModels.label(for: "custom/model", in: catalog), "custom/model")

        let toggled = ProviderModels.toggle(["moonshotai/kimi-k3.1-pro"], id: "z-ai/glm-5.4")
        XCTAssertEqual(toggled, ["moonshotai/kimi-k3.1-pro", "z-ai/glm-5.4"])
        XCTAssertEqual(ProviderModels.move(toggled, index: 1, delta: -1), ["z-ai/glm-5.4", "moonshotai/kimi-k3.1-pro"])
        XCTAssertEqual(ProviderModels.toggle(toggled, id: "moonshotai/kimi-k3.1-pro"), ["z-ai/glm-5.4"])

        let filtered = ProviderModels.filter(catalog: catalog, selected: ["z-ai/glm-5.4"], query: "kimi")
        XCTAssertEqual(filtered.map(\.id), ["moonshotai/kimi-k3.1-pro"])
        XCTAssertEqual(ProviderModels.customCandidate("my-org/custom-1", catalog: catalog, selected: []), "my-org/custom-1")
        XCTAssertNil(ProviderModels.customCandidate("z-ai/glm-5.4", catalog: catalog, selected: []))
    }
}
