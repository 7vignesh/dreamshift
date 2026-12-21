import AuthenticationServices
import LocalAuthentication
import SwiftUI

/// Connectors (multiplayer; server/logins.ts): everything your agents use on the server, grouped by how it signs in,
/// so whatever broke can be fixed from the phone. Every row has the same menu (⋯) with what fits it: "Sign in again"
/// opens the provider's page in an in-app browser (ASWebAuthenticationSession; the server finishes the sign-in and
/// sends the browser to taskdesk://logins, which closes it); "Replace key" sends a new value straight into the key
/// store on the server. Values never show here. "Connectors that ask you" (the level "Asks you", from GET /api/vault) has
/// its own section here, also on a computer for one person; their approvals are on Settings › Passwords and keys (VaultView).
struct LoginsView: View {
    @EnvironmentObject var store: Store
    @Environment(\.webAuthenticationSession) private var webAuth
    @State private var page: LoginsPage?
    @State private var error: String?
    @State private var note: (ok: Bool, text: String)?
    /// The kit's sign-in command under the note it belongs to (a Dreamshift for one person answers Connect with it):
    /// a code line with Copy, as on the web.
    @State private var noteCommand: (text: String, command: String)?
    @State private var commandCopied = false
    /// `-demoConnect <id>` (the shots): Connect that catalog entry once it is there, as a tap on its row.
    @State private var demoConnect = UserDefaults.standard.string(forKey: "demoConnect")
    /// A connector Connect added whose sign-in did not start: "Do it for me" under the note finishes it (the catalog
    /// id and the connector's name).
    @State private var finish: (id: String, title: String, name: String)?
    @State private var busy: String?
    @State private var replacing: LoginSecret?
    @State private var value = ""
    /// The connectors at "Asks you" (GET /api/vault); nil: not loaded or the server has none to tell.
    @State private var vault: VaultPage?
    @State private var confirmRemove: VaultAccount?
    /// A Microsoft account's sign-in with a code (POST /api/logins/device): whose, its id, and the code once it is there.
    @State private var codeSignIn: (name: String, id: String, state: CodeSignIn?)?
    @State private var codePoll: Task<Void, Never>?
    @State private var codeCopied = false
    /// The server connector whose Remove waits for its confirmation.
    @State private var removing: String?
    /// Rename: the row whose account name changes, and the name typed (linear → linear-work).
    @State private var renaming: LoginConnector?
    @State private var accountDraft = ""
    /// Connect a service: the whole catalog (ConnectorCatalogView.swift), the entry whose sheet is open, and a pasted
    /// address (Paste an address or a manifest).
    @StateObject private var catalog = CatalogModel()
    @State private var catalogOpen: CatalogOpen?
    @State private var pasteOpen = false
    @State private var pasted = ""
    /// `-demoCatalogEntry <id>` (the shots): that entry's sheet opens once the catalog is there.
    @State private var demoEntry = UserDefaults.standard.string(forKey: "demoCatalogEntry")
    /// Connectors › Per folder (FolderConnectorsView).
    @State private var foldersOpen = false
    /// GitHub's own sign-in (git, gh and the github connector): signed in on the server (nil: not known yet), and a
    /// sign-in with a code while it runs (its id, then the code and GitHub's page; server/ghdevice.ts).
    @State private var github: Bool?
    @State private var githubChecked = false
    @State private var githubCode: (id: String, state: GithubDeviceLogin?)?
    @State private var githubPoll: Task<Void, Never>?
    @State private var githubCopied = false

    private typealias C = SettingsTree.Connectors
    /// Keys and tokens (pushed from Connected): every stored key with Replace key.
    @State private var keysOpen = false

    var body: some View {
        // The spec's blocks (SettingsTree.Connectors, web/settings.cases.json): Needs you, Connected (with Keys and
        // tokens), Connect a service (the catalog), then the phone's own: the requests of connectors at "Asks you", the
        // accesses now and earlier (ConnectorGrantSections in VaultView.swift).
        ScrollViewReader { proxy in
        List {
            if let note {
                Section {
                    ResultLabel(text: note.text, ok: note.ok)
                    if let c = noteCommand, c.text == note.text {
                        HStack(spacing: 8) {
                            Text(verbatim: c.command).font(.footnote.monospaced()).textSelection(.enabled).lineLimit(3)
                                .frame(maxWidth: .infinity, alignment: .leading)
                            Button {
                                UIPasteboard.general.string = c.command
                                commandCopied = true
                            } label: { Label(commandCopied ? tr("Copied") : tr("Copy"), systemImage: commandCopied ? "checkmark" : "doc.on.doc") }
                                .buttonStyle(.borderless).font(.caption)
                        }
                    }
                    if let f = finish {
                        Button(tr("Do it for me")) { Task { await doItForMe(id: f.id, title: f.title, name: f.name) } }
                            .disabled(busy != nil)
                    }
                }
            }
            if let error {
                Section { Text(error).foregroundStyle(.red).font(.subheadline) }
            }
            // Paste an address or Do it for me: its wait shows on top until the server answers.
            if busy == "paste" || busy?.hasPrefix("connect:") == true {
                Section { ShimmerText(busy == "paste" ? tr("Connecting…") : tr("Starting a chat…")) }
            }
            if let s = codeSignIn { codeSection(s.name, s.state) }
            if let g = githubCode { githubCodeSection(g.state) }
            if let page, !page.available {
                // A Dreamshift for one person: no per-person connectors, but the catalog connects with the computer's
                // own sign-ins (Connect answers the kit's sign-in command).
                Section { Text(tr("Connectors are per person on a shared server. This Dreamshift uses the computer's own sign-ins.")).foregroundStyle(.secondary) }
                catalogSections
            } else if let page {
                if !page.broken.isEmpty { needsYouSection(page) }
                connectedSection(page)
                signInsSection
                catalogSections
            } else if error == nil {
                Section { SkeletonRows(count: 4, leading: .icon, trailing: .chevron) }
            }
            if let vault { ConnectorGrantSections(page: vault, reload: { await load() }) { asksSection(vault) } }
        }
        // The catalog loads with every new search or filter (a moment after the last key), and again while the
        // service still reads the MCP Registry.
        .task(id: catalog.key) {
            guard let api = store.api else { return }
            if catalog.answer != nil { try? await Task.sleep(for: .milliseconds(300)) }
            guard !Task.isCancelled else { return }
            await catalog.load(api)
            // The shots: `-demoCatalog 1` scrolls to the catalog; with `-demoCatalogSearch <text>` (the model starts with
            // that search, so the official MCP Registry's group shows) it scrolls to the last result.
            if UserDefaults.standard.string(forKey: "demoCatalogSearch") != nil, let id = catalog.entries.last?.id {
                try? await Task.sleep(for: .milliseconds(400))
                proxy.scrollTo(id, anchor: .bottom)
            } else if UserDefaults.standard.bool(forKey: "demoCatalog") {
                try? await Task.sleep(for: .milliseconds(400))
                proxy.scrollTo("catalog", anchor: .top)
            }
            if let id = demoEntry, let e = catalog.entry(id) {
                demoEntry = nil
                catalogOpen = CatalogOpen(entry: e)
            }
            if let id = demoConnect, let e = catalog.entry(id) {
                demoConnect = nil
                await connectAtOnce(e)
            }
        }
        .task(id: catalog.answer?.indexing == true) {
            guard let api = store.api else { return }
            while catalog.answer?.indexing == true && !Task.isCancelled {
                try? await Task.sleep(for: .seconds(8))
                if Task.isCancelled { return }
                await catalog.load(api)
            }
        }
        }
        .navigationTitle(tr(SettingsTree.entry("connectors").key))
        .navigationBarTitleDisplayMode(.inline)
        .refreshable {
            await load()
            if let api = store.api { await catalog.load(api) }
        }
        .task { await load() }
        .sheet(item: $catalogOpen) { o in
            CatalogEntrySheet(open: o, asksYou: page?.available == true, connected: { e, r in
                catalogOpen = nil
                Task { await afterConnect(e.id, e.title, r) }
            }, doItForMe: { e in
                catalogOpen = nil
                Task { await doItForMe(id: e.id, title: e.title, name: nil) }
            })
            .environmentObject(store)
        }
        .alert(tr("Paste an address or a manifest"), isPresented: $pasteOpen) {
            TextField("https://", text: $pasted).textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.URL)
            Button(tr("Add")) { Task { await connectAddress(pasted) } }
            Button(tr("Cancel"), role: .cancel) {}
        } message: {
            Text(tr("The https address of an MCP server, or of a connector manifest."))
        }
        // The code's poll stops while the page is away (Keys pushed on top, or closed) and goes on when it shows again.
        .onDisappear { codePoll?.cancel(); githubPoll?.cancel() }
        .onAppear {
            if let s = codeSignIn, let api = store.api, codePoll?.isCancelled ?? true {
                codePoll = Task { await pollCode(api, s.name, s.id) }
            }
            if let g = githubCode, let api = store.api, githubPoll?.isCancelled ?? true {
                githubPoll = Task { await pollGithub(api, g.id) }
            }
        }
        .sheet(item: $replacing) { s in replaceSheet(s) }
        .navigationDestination(isPresented: $keysOpen) { keysPage }
        .navigationDestination(isPresented: $foldersOpen) { FolderConnectorsView() }
        .confirmationDialog(tr("Remove {name}?", ["name": confirmRemove?.email ?? ""]), isPresented: Binding(get: { confirmRemove != nil }, set: { if !$0 { confirmRemove = nil } }), titleVisibility: .visible) {
            Button(tr("Remove"), role: .destructive) { if let a = confirmRemove { Task { await remove(a) } } }
        } message: { Text(tr("The sign-in is deleted from this phone and agents can no longer ask for it. To revoke it at the provider too, remove Dreamshift in the account's app permissions.")) }
        .alert(tr("Remove {name}?", ["name": removing ?? ""]), isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } })) {
            Button(tr("Remove"), role: .destructive) { if let n = removing { Task { await removeConnector(n) } } }
            Button(tr("Cancel"), role: .cancel) {}
        } message: { Text(tr("Your chats lose it from their next turn. Its level goes with it.")) }
        .alert(tr("Rename…"), isPresented: Binding(get: { renaming != nil }, set: { if !$0 { renaming = nil } })) {
            TextField(tr("Account name, like work"), text: $accountDraft)
                .textInputAutocapitalization(.never).autocorrectionDisabled()
            Button(tr("Rename")) { if let c = renaming { Task { await renameConnector(c) } } }
            Button(tr("Cancel"), role: .cancel) {}
        } message: {
            if let c = renaming { Text(tr("Becomes {name}", ["name": LoginsView.renamed(c, accountDraft)])) }
        }
    }

    /// The name Rename gives: the service part of the name (linear-work → linear) with the new account name, if any.
    static func renamed(_ c: LoginConnector, _ draft: String) -> String {
        var service = c.name
        if let a = c.account, !a.isEmpty, c.name.hasSuffix("-\(a)") { service = String(c.name.dropLast(a.count + 1)) }
        let next = CatalogRules.accountName(draft)
        return next.isEmpty ? service : "\(service)-\(next)"
    }

    /// Connected: every connector that works now, by name, each row saying how it gets in, and Keys and tokens.
    @ViewBuilder private func connectedSection(_ page: LoginsPage?) -> some View {
        let broken = Set((page?.broken ?? []).map(\.id))
        let rows = (page?.connectors ?? []).filter { !broken.contains("connector:\($0.name)") }.sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
        Section {
            if let page {
                ForEach(rows) { c in connectorRow(c, page) }
            }
            if rows.isEmpty { Text(tr("None yet")).foregroundStyle(.secondary) }
            if let page, !page.secrets.isEmpty {
                Button { keysOpen = true } label: {
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(tr(C.keysAndTokens)).foregroundStyle(Palette.ink)
                            Text(tr("Every key, with its level and what uses it")).font(.caption).foregroundStyle(.secondary)
                        }
                        Spacer()
                        Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(.tertiary)
                    }
                }
            }
            Button { foldersOpen = true } label: {
                HStack {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(tr("Per folder")).foregroundStyle(Palette.ink)
                        Text(tr("Which connectors the chats in a folder get")).font(.caption).foregroundStyle(.secondary)
                    }
                    Spacer()
                    Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(.tertiary)
                }
            }
        } header: { Text(tr(C.connected)) } footer: {
            Text(tr("Connectors give your agents access to services: mail, payments, code, files. Each row says how it signs in."))
        }
    }

    /// Sign-ins: GitHub's own (git, gh and the github connector), as on the web's Connectors page.
    private var signInsSection: some View {
        Section {
            HStack(spacing: 10) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: "GitHub").font(.subheadline.weight(.medium))
                    if let github {
                        Text(github ? tr("Signed in") : tr("Not signed in")).font(.caption).foregroundStyle(.secondary)
                    } else if !githubChecked {
                        Skeleton(width: 72, height: 11)
                    }
                }
                Spacer()
                if busy == "github" {
                    ShimmerMark()
                } else if github == false {
                    Button(tr("Sign in to GitHub")) { Task { await githubSignIn() } }
                        .buttonStyle(InkButtonStyle(small: true)).disabled(busy != nil || githubCode != nil)
                }
            }
            // The GitHub row's detail (Settings › GitHub, the web's "GitHub App and repositories").
            NavigationLink { GithubSettingsView() } label: { Text(tr("GitHub App and repositories")) }
        } header: { Text(tr("Sign-ins")) }
    }

    /// GitHub's sign-in: the one-time code (a copy line) and GitHub's device page, until it ends.
    @ViewBuilder private func githubCodeSection(_ s: GithubDeviceLogin?) -> some View {
        Section {
            if let s, let code = s.code {
                Text(tr("Type this code on GitHub:")).font(.footnote).foregroundStyle(.secondary)
                HStack(spacing: 10) {
                    Text(code).font(.body.monospaced().weight(.semibold)).textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    Button {
                        UIPasteboard.general.string = code
                        githubCopied = true
                    } label: { Label(githubCopied ? tr("Copied") : tr("Copy"), systemImage: githubCopied ? "checkmark" : "doc.on.doc") }
                        .buttonStyle(.borderless)
                }
                if let u = URL(string: s.url.isEmpty ? "https://github.com/login/device" : s.url), u.scheme == "https" {
                    Button(tr("Open github.com/login/device")) { UIApplication.shared.open(u) }.buttonStyle(InkButtonStyle(small: true))
                }
                Text(tr("Finish signing in on GitHub. Dreamshift continues automatically.")).font(.footnote).foregroundStyle(Palette.inkMuted)
            } else {
                ShimmerText(tr("Starting…"), font: .footnote)
            }
        } header: { Text(verbatim: "GitHub") }
    }

    /// GitHub by device code (the web's Sign in to GitHub; the phone's first start uses the same calls).
    private func githubSignIn() async {
        guard let api = store.api, githubCode == nil else { return }
        busy = "github"
        defer { busy = nil }
        do {
            let id = try await api.githubLogin()
            githubCopied = false
            githubCode = (id, nil)
            githubPoll?.cancel()
            githubPoll = Task { await pollGithub(api, id) }
        } catch { note = (false, "GitHub: \(error.localizedDescription)") }
    }

    /// The sign-in's state every 2 s until it ends; five failed reads in a row (it is gone) end it too.
    private func pollGithub(_ api: API, _ id: String) async {
        var misses = 0
        while !Task.isCancelled {
            let s = try? await api.githubLoginState(id)
            misses = s == nil ? misses + 1 : 0
            if let s, !s.done {
                githubCode = (id, s)
            } else if s != nil || misses >= 5 {
                if s?.ok == true { note = (true, tr("GitHub is connected")) } else { note = (false, tr("The sign-in did not finish. Try again.")) }
                githubCode = nil
                await load()
                return
            }
            try? await Task.sleep(nanoseconds: 2_000_000_000)
        }
    }

    /// GitHub's row (web/Logins.tsx `isGithub`): its sign-in is GitHub's own, never the connector's browser login.
    private func signIn(_ c: LoginConnector) async {
        if c.name == "github" && c.kind == "login" { await githubSignIn() } else { await loginAgain(c.name) }
    }

    /// Connectors that ask you: the connectors at the level "Asks you"; every task needs the person's approval first
    /// (the blocks around it). A Google or Microsoft account an older version kept on this phone still works until
    /// PHONE_ACCOUNTS_UNTIL in server/vault.ts (2027-06-30); its row says to sign it in again on the server.
    @ViewBuilder private func asksSection(_ v: VaultPage) -> some View {
        if !v.accounts.isEmpty { Section {
            ForEach(v.accounts) { a in
                HStack {
                    let ok = a.isServerConnector || (VaultKeychain.has(a) && a.connector != nil)
                    Image(systemName: ok ? "lock.fill" : "lock.slash").foregroundStyle(ok ? Color.green : Color.red)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(a.connector ?? a.email).font(.subheadline.weight(.medium))
                        Text(accountLine(a)).font(.caption).foregroundStyle(.secondary)
                    }
                }
                .swipeActions { if !a.isServerConnector { Button(tr("Remove"), role: .destructive) { confirmRemove = a } } }
            }
        } header: { Text(tr(C.asksYou)) } footer: {
            Text(tr("A lock: every chat needs your approval first ({biometry}), on this page. Their sign-in stays on the server.", ["biometry": Biometry.name]))
        } }
    }

    /// Keys and tokens: every key the person stored (connectors' and the ones agents use in scripts), names only; a new
    /// value goes straight into the key store on the server.
    private var keysPage: some View {
        List {
            if let page {
                Section {
                    ForEach(page.secrets) { s in secretRow(s, page) }
                } footer: {
                    Text(tr("Keys your agents use in connectors, scripts and deploys. Only names show; a new value goes straight into your key store on the server."))
                }
            }
        }
        .navigationTitle(tr(C.keysAndTokens))
        .navigationBarTitleDisplayMode(.inline)
    }

    private func accountLine(_ a: VaultAccount) -> String {
        // A connector whose key or sign-in stays on the server: only the approval happens on the phone.
        if a.isServerConnector { return tr("Key or sign-in on the server · asks you here") }
        // Its sign-in on this phone works until 2027-06-30 (server/vault.ts PHONE_ACCOUNTS_UNTIL); then only the server's.
        // One without a connector (from before connector names) has no row above to move it from.
        return a.connector == nil ? a.email : "\(a.email) · " + tr("sign in again on the server (Needs you above)")
    }

    private func remove(_ a: VaultAccount) async {
        guard let api = store.api else { return }
        VaultKeychain.delete(a)
        do {
            _ = try await api.send("/api/vault/accounts/remove", method: "POST", body: ["id": a.id], timeout: 20)
        } catch { note = (false, error.localizedDescription) }
        confirmRemove = nil
        await load()
    }

    // MARK: - Sections

    /// A Microsoft account's sign-in: the code from the server (a copy line) and Microsoft's page, until it ends.
    @ViewBuilder private func codeSection(_ name: String, _ s: CodeSignIn?) -> some View {
        Section {
            if let s, let code = s.code {
                Text(tr("Enter this code at Microsoft:")).font(.footnote).foregroundStyle(.secondary)
                HStack(spacing: 10) {
                    Text(code).font(.body.monospaced().weight(.semibold)).textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    Button {
                        UIPasteboard.general.string = code
                        codeCopied = true
                    } label: { Label(codeCopied ? tr("Copied") : tr("Copy"), systemImage: codeCopied ? "checkmark" : "doc.on.doc") }
                        .buttonStyle(.borderless)
                }
                if let u = URL(string: s.url), u.scheme == "https" {
                    Button(tr("Open Microsoft")) { UIApplication.shared.open(u) }.buttonStyle(InkButtonStyle(small: true))
                }
                Text(tr("Finish signing in at Microsoft. Dreamshift continues automatically.")).font(.footnote).foregroundStyle(Palette.inkMuted)
            } else {
                ShimmerText(tr("Getting a code from Microsoft…"), font: .footnote)
            }
        } header: { Text(name) }
    }

    /// Needs you: what does not work now, each with the one button that fixes it (the badge on Settings counts these).
    @ViewBuilder private func needsYouSection(_ page: LoginsPage) -> some View {
        Section {
            ForEach(page.broken, id: \.id) { b in
                HStack(spacing: 10) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(b.name).font(.subheadline.weight(.semibold))
                        Text(b.reason).font(.caption).foregroundStyle(.secondary)
                    }
                    Spacer()
                    fixButton(b, page)
                }
            }
        } header: { Text(tr(C.needsYou)) }
    }

    private func renameConnector(_ c: LoginConnector) async {
        guard let api = store.api else { return }
        renaming = nil
        let account = CatalogRules.accountName(accountDraft)
        if account == (c.account ?? "") { return }
        busy = c.name
        defer { busy = nil }
        do {
            let to = try await api.kitRename(c.name, account: account)
            note = (true, tr("{name} is now {to}.", ["name": c.name, "to": to]))
        } catch { note = (false, "\(c.name): \(error.localizedDescription)") }
        await load()
    }

    private func removeConnector(_ name: String) async {
        guard let api = store.api else { return }
        removing = nil
        busy = name
        defer { busy = nil }
        do {
            try await api.kitRemove(name)
            note = (true, tr("{name} removed.", ["name": name]))
        } catch { note = (false, "\(name): \(error.localizedDescription)") }
        await load()
    }

    /// The one button that fixes a broken item, right in "Needs you".
    @ViewBuilder private func fixButton(_ b: LoginBroken, _ page: LoginsPage) -> some View {
        if busy == b.id || busy == b.name {
            ShimmerMark()
        } else if b.kind == "secret", let s = page.secrets.first(where: { "secret:\($0.id)" == b.id }) {
            Button(tr("Replace")) { value = ""; replacing = s }.buttonStyle(InkButtonStyle(small: true))
        } else if let c = page.connectors.first(where: { "connector:\($0.name)" == b.id }) {
            if c.codeLogin == true {
                Button(tr("Sign in again on the server")) { Task { await codeLogin(c.name) } }.buttonStyle(InkButtonStyle(small: true)).disabled(codeSignIn != nil)
            } else if c.canLogin {
                Button(c.name == "github" && c.kind == "login" ? tr("Sign in to GitHub") : tr("Sign in again")) { Task { await signIn(c) } }.buttonStyle(InkButtonStyle(small: true))
            } else if let k = keysOf(c, page).first(where: { stored($0, page) == nil }) {
                Button(tr("Add key")) { value = ""; replacing = missingSecret(k) }.buttonStyle(InkButtonStyle(small: true))
            } else if let s = keysOf(c, page).compactMap({ stored($0, page) }).first {
                Button(tr("Replace")) { value = ""; replacing = s }.buttonStyle(InkButtonStyle(small: true))
            }
        }
    }

    /// A connector's row as on the web (web/Logins.tsx): the name with the account's email on the left (a broken one says
    /// what broke in red instead), then one fixed column each for how it gets in, its state, extras and its level, as
    /// icons whose words come up on a long press; the level's menu spells each level out. The one fix of a broken row
    /// is its button; everything else (Sign in again, Replace key, Check, Remove) is in the menu (⋯).
    @ViewBuilder private func connectorRow(_ c: LoginConnector, _ page: LoginsPage) -> some View {
        let bad = !c.ok || page.broken.contains { $0.id == "connector:\(c.name)" } || keysOf(c, page).contains { stored($0, page)?.check?.ok == false }
        HStack(spacing: 8) {
            Dot(tone: c.levelNow == "never" ? .muted : bad ? .bad : .ok)
            IconColWho(name: c.name, sub: bad ? sub(c, page) : c.email, bad: bad)
            if busy == c.name || busy == "check:\(c.name)" || busy == "level:\(c.name)" {
                ShimmerMark()
            } else {
                let keys = c.how == "key" ? keysOf(c, page) : []
                // A broken row: its one fix as the button itself ("Sign in again" signs in on the first tap).
                if bad {
                    if c.codeLogin == true {
                        Button(tr("Sign in again on the server")) { Task { await codeLogin(c.name) } }
                            .font(.caption.weight(.semibold)).buttonStyle(.borderless).tint(.accentColor).disabled(codeSignIn != nil)
                    } else if c.canLogin {
                        Button(c.name == "github" && c.kind == "login" ? tr("Sign in to GitHub") : tr("Sign in again")) { Task { await signIn(c) } }
                            .font(.caption.weight(.semibold)).buttonStyle(.borderless).tint(.accentColor)
                    } else if keys.count == 1 {
                        Button(tr("Replace key")) { value = ""; replacing = stored(keys[0], page) ?? missingSecret(keys[0]) }
                            .font(.caption.weight(.semibold)).buttonStyle(.borderless).tint(.accentColor)
                    }
                }
                HStack(spacing: 0) {
                    IconCell(symbol: Self.accessIcon(c.how), tip: accessTip(c))
                    let st = bad ? nil : status(c, page)
                    IconCell(symbol: st?.symbol, tip: st?.tip, tone: st?.tone ?? .plain)
                    let ex = extra(c, page)
                    IconCell(symbol: ex?.symbol, tip: ex?.tip)
                    LevelMenu(
                        now: c.levelNow,
                        choices: ConnectorLevels.order.map { l in
                            let can = c.levelChoices.contains(l)
                            return .init(id: l, label: tr(ConnectorLevels.text(l)), tip: can ? tr(ConnectorLevels.tip(l)) : tr(levelOff(c, l)), can: can)
                        },
                        busy: busy != nil
                    ) { l in Task { await setLevel(c, l) } }
                }
                Menu {
                    if c.canLogin && !bad { Button(c.name == "github" && c.kind == "login" ? tr("Sign in to GitHub") : tr("Sign in again"), systemImage: "person.badge.key") { Task { await signIn(c) } } }
                    if !keys.isEmpty && !(bad && !c.canLogin && keys.count == 1) { keyButtons(keys, page) }
                    if c.group != "protected" { Button(tr("Check"), systemImage: "checkmark.seal") { Task { await check(c) } } }
                    if c.canRename == true { Button(tr("Rename…"), systemImage: "pencil") { accountDraft = c.account ?? ""; renaming = c } }
                    if c.group != "protected" { Button(tr("Remove"), systemImage: "trash", role: .destructive) { removing = c.name } }
                } label: { Image(systemName: "ellipsis.circle").font(.title3) }
                .buttonStyle(.borderless).tint(.secondary)
                .accessibilityLabel(tr("More for {name}", ["name": c.name]))
            }
        }
    }

    /// How a connector gets in, as an icon (web `ACCESS_ICON`): a browser sign-in, a key, an account, the phone, the server.
    static func accessIcon(_ how: String) -> String {
        switch how {
        case "login": return "globe"
        case "key": return "key"
        case "account": return "person.crop.circle"
        case "protected": return "iphone"
        default: return "server.rack"
        }
    }

    private func accessTip(_ c: LoginConnector) -> String {
        let keys = c.keys ?? []
        if c.how == "key", !keys.isEmpty { return "\(tr("Key")) \(keys.map(keyName).joined(separator: ", "))" }
        let about: [String: String] = [
            "login": "You signed in once in the browser; the server renews the login by itself. When one breaks: Sign in again.", // i18n-ignore: tr() below
            "key": "Sign in with a key you made at the service. When it expires or was revoked: Replace, with a new one from the service.", // i18n-ignore: tr() below
            "account": "The connector keeps the account's sign-in on the server. When it runs out, an agent signs in again and sends you the link.", // i18n-ignore: tr() below
            "protected": "A Google or Microsoft account an older Dreamshift signed in on your phone. It still works for now; sign it in again on the server: it keeps its name and stays at “Asks you”.", // i18n-ignore: tr() below
            "server": "Run on the server and need no login.", // i18n-ignore: tr() below
        ]
        let name: [String: String] = ["login": "Sign-in", "key": "Key", "account": "Account sign-in", "protected": "Sign-in on your phone", "server": "No sign-in"] // i18n-ignore: tr() below
        let how = about[c.how] == nil ? "server" : c.how
        return "\(tr(name[how]!)) · \(tr(about[how]!))"
    }

    /// A working connector's state as one icon with its words (web `statusOf`): renews itself, key checked, sealed, …
    private func status(_ c: LoginConnector, _ page: LoginsPage) -> (symbol: String, tip: String, tone: IconTone)? {
        if c.unsealing == true { return ("clock", tr("Back to “Fills at once” once you approve on your phone or computer"), .plain) }
        if c.sealed == true { return ("lock", tr("Its sign-in is sealed to your devices: the server cannot read it alone"), .plain) }
        switch c.how {
        case "login": return ("arrow.clockwise", c.refreshedAt.map { tr("Renews itself · renewed {when}", ["when": ago($0)]) } ?? tr("Logged in · renews itself"), .plain)
        case "key":
            let keys = keysOf(c, page)
            if keys.isEmpty { return nil }
            let states: [(ok: Bool?, text: String)] = keys.map { k in
                let s = stored(k, page)
                let ok: Bool? = s == nil ? false : s?.check?.ok
                let text = s == nil ? tr("Key missing") : ok == nil ? tr("Not checked yet") : "\(ok! ? tr("Works") : tr("FAILED")) · \(tr("checked {when}", ["when": ago(s!.check!.at)]))"
                return (ok, keys.count > 1 ? "\(keyName(k)): \(text)" : text)
            }
            let tip = states.map(\.text).joined(separator: " · ")
            if states.contains(where: { $0.ok == false }) { return ("exclamationmark.triangle", tip, .bad) }
            if states.allSatisfy({ $0.ok == true }) { return ("checkmark", tip, .ok) }
            return ("clock", tip, .plain)
        case "account":
            guard let e = c.expiresAt, let d = Self.date(e) else { return nil }
            let f = DateFormatter()
            f.locale = L10n.shared.locale
            f.setLocalizedDateFormatFromTemplate("dMMM")
            return ("calendar", tr("signed in until {date}", ["date": f.string(from: d)]), .plain)
        case "protected": return ("clock", sub(c, page), .plain)
        default: return c.kind == "open" ? ("info.circle", tr("Works without a sign-in · Sign in is optional (menu)"), .plain) : nil
        }
    }

    /// The extras column: a key at another level than usual (web `extraCell`; GitHub's repositories are their own row on
    /// the phone, Sign-ins › GitHub App and repositories).
    private func extra(_ c: LoginConnector, _ page: LoginsPage) -> (symbol: String, tip: String)? {
        guard let odd = keysOf(c, page).compactMap({ stored($0, page)?.level }).first(where: { $0 != "free" }) else { return nil }
        return (LevelIcon.of(odd), tr("Key: {level}", ["level": tr(ConnectorLevels.text(odd))]))
    }

    /// Why a level is not open to a connector today (web `levelOff`).
    private func levelOff(_ c: LoginConnector, _ l: String) -> String {
        l == "free" ? "Its sign-in stays on your phone, so a chat always asks you there first." : l == "approval" ? (c.levelWhy ?? "“Asks you” needs Dreamshift on a shared server: the approval goes to your phone.") : "" // i18n-ignore: tr() where shown
    }

    private static func date(_ iso: String) -> Date? {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f.date(from: iso) ?? ISO8601DateFormatter().date(from: iso)
    }

    @ViewBuilder private func keyButtons(_ keys: [String], _ page: LoginsPage) -> some View {
        ForEach(keys, id: \.self) { k in
            Button(keys.count > 1 ? tr("Replace {name}", ["name": keyName(k)]) : tr("Replace key"), systemImage: "key") {
                value = ""
                replacing = stored(k, page) ?? missingSecret(k)
            }
        }
    }

    @ViewBuilder private func secretRow(_ s: LoginSecret, _ page: LoginsPage) -> some View {
        let bad = page.broken.contains { $0.id == "secret:\(s.id)" }
        let gateway = s.service == "taskdesk" && s.name == "TASKDESK_KIT_GATEWAY_TOKEN"
        // The key's name; under it only Dreamshift's own key's purpose or what is wrong (red). Its check as an icon.
        HStack(spacing: 8) {
            IconColWho(name: s.label, sub: gateway ? tr("Dreamshift's own key to your connectors") : bad ? sub(s) : nil, bad: bad, mono: true)
            IconCell(symbol: s.check == nil ? (s.checkable == false ? "minus" : "clock") : s.check?.ok == true ? "checkmark" : s.check?.ok == false ? "exclamationmark.triangle" : "minus",
                     tip: sub(s), tone: s.check?.ok == true ? .ok : s.check?.ok == false || bad ? .bad : .plain)
            if busy == s.id {
                ShimmerMark()
            } else if !gateway {
                // One action: the button itself, not a menu with one row.
                Button(tr("Replace key")) { value = ""; replacing = s }
                    .font(.caption.weight(.semibold))
                    .buttonStyle(.borderless)
            }
        }
    }

    private func replaceSheet(_ s: LoginSecret) -> some View {
        NavigationStack {
            Form {
                Section {
                    SecureField(tr("New value"), text: $value).textInputAutocapitalization(.never).autocorrectionDisabled()
                } header: { Text(s.label) } footer: {
                    Text(tr("Paste the new key from the service. It is stored on the server and checked; it never shows again. Agents use it from their next step."))
                }
            }
            .navigationTitle(s.updatedAt == nil && s.check == nil ? tr("Add key") : tr("Replace key"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button(tr("Cancel")) { replacing = nil } }
                ToolbarItem(placement: .confirmationAction) { Button(tr("Save")) { Task { await replace(s) } }.disabled(value.isEmpty) }
            }
        }
        .presentationDetents([.medium])
    }

    // MARK: - Data

    /// The keys a connector uses (secret ids).
    private func keysOf(_ c: LoginConnector, _ page: LoginsPage) -> [String] { c.keys ?? [] }
    private func stored(_ id: String, _ page: LoginsPage) -> LoginSecret? { page.secrets.first { $0.id == id } }
    private func keyName(_ id: String) -> String { id.hasPrefix("taskdesk/") ? String(id.dropFirst("taskdesk/".count)) : id }
    /// A key the connector needs that is not stored yet: "Add key" stores it under that name.
    private func missingSecret(_ id: String) -> LoginSecret {
        let parts = id.split(separator: "/", maxSplits: 1).map(String.init)
        return LoginSecret(service: parts.count == 2 ? parts[0] : "taskdesk", name: parts.last ?? id, updatedAt: nil, check: nil)
    }

    // MARK: - Text

    private func sub(_ c: LoginConnector, _ page: LoginsPage) -> String {
        if let b = page.broken.first(where: { $0.id == "connector:\(c.name)" }), c.ok { return b.reason }
        switch c.state {
        case "error": return tr("Sign-in broken: {error}", ["error": c.error.map { $0.replacingOccurrences(of: #"^[^:]*: "#, with: "", options: .regularExpression) } ?? tr("the last renewal failed")])
        case "expired": return tr("Sign-in expired")
        case "needs-login": return tr("Not signed in on the server")
        default: break
        }
        switch c.how {
        case "login": return c.refreshedAt.map { tr("Renews itself · renewed {when}", ["when": ago($0)]) } ?? tr("Logged in · renews itself")
        case "key":
            let keys = keysOf(c, page)
            if keys.isEmpty { return tr("Uses a key") }
            return keys.map { k in
                guard let s = stored(k, page) else { return "\(keyName(k)): " + tr("missing") }
                guard let ch = s.check, let ok = ch.ok else { return keyName(k) }
                return "\(keyName(k)) · " + (ok ? tr("works {when}", ["when": ago(ch.at)]) : tr("failed {when}", ["when": ago(ch.at)]))
            }.joined(separator: ", ")
        case "account": return c.email ?? tr("Account on the server")
        default: return tr("Runs on the server")
        }
    }

    private func sub(_ s: LoginSecret) -> String {
        let stored = s.updatedAt.map { tr("Stored {when}", ["when": ago($0)]) } ?? tr("Stored")
        guard let c = s.check else { return stored }
        let r = c.ok == true ? tr("works") : c.ok == false ? tr("failed") + (c.detail.map { " (\($0))" } ?? "") : tr("not checked")
        return "\(stored) · " + tr("checked {when}: {result}", ["when": ago(c.at), "result": r])
    }

    private func ago(_ iso: String) -> String {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        guard let d = f.date(from: iso) ?? ISO8601DateFormatter().date(from: iso) else { return "" }
        let rf = RelativeDateTimeFormatter()
        rf.locale = L10n.shared.locale
        return rf.localizedString(for: d, relativeTo: Date())
    }

    // MARK: - Actions

    private func load() async {
        guard let api = store.api else { return }
        defer { githubChecked = true }
        do {
            let p = try await api.logins()
            page = p
            if let info = try? await api.githubApp() { github = info.signedIn == true }
            store.brokenLogins = p.broken.count
            error = nil
        } catch { self.error = error.localizedDescription }
        // Connectors that ask you: an older server or one without them answers with an error, then the section stays away.
        if let d = try? await api.send("/api/vault", timeout: 20), let v = try? JSONDecoder().decode(VaultPage.self, from: d) { vault = v }
    }

    /// Connect a service: the catalog (ConnectorCatalogView.swift), on a shared server and on a computer for one person.
    private var catalogSections: some View {
        CatalogSections(model: catalog, busy: busy?.hasPrefix("add:") == true ? String(busy!.dropFirst(4)) : nil,
                        open: { catalogOpen = CatalogOpen(entry: $0) },
                        connect: { e in Task { await connectAtOnce(e) } },
                        paste: { pasted = ""; pasteOpen = true })
    }

    /// After Connect (the catalog's form or a pasted address): the lists again, then what the new connector still
    /// needs: its sign-in in the in-app browser, a Microsoft or GitHub code, or a note.
    private func afterConnect(_ id: String, _ title: String, _ r: ConnectResult) async {
        finish = nil
        await load()
        if let api = store.api { await catalog.load(api) }
        guard r.next == "signin" else {
            note = (true, tr("{name} is connected. Your chats get it from their next turn.", ["name": title]))
            return
        }
        if let url = r.url {
            // The sheet goes away first: the sign-in window shows over the page.
            try? await Task.sleep(for: .milliseconds(450))
            await signIn(r.name, LoginStart(url: url, callbackScheme: r.callbackScheme))
        } else if r.device == "microsoft" {
            await codeLogin(r.name)
        } else if r.device == "github" {
            await githubSignIn()
        } else if let e = r.error {
            note = (false, tr("{name} was added, but its sign-in did not start: {error}", ["name": title, "error": e]))
            finish = (id, title, r.name)
        } else if let c = r.command {
            let text = CatalogRules.commandNote(title: title, isServer: Host.isServer)
            note = (true, text)
            noteCommand = (text, c)
            commandCopied = false
        } else {
            note = (true, tr("{name} was added. Sign it in from its row.", ["name": title]))
        }
    }

    /// Connect from a catalog row (an entry set up by Dreamshift or the team that asks for nothing): at once, at
    /// "Fills at once"; what it still needs opens its sheet.
    private func connectAtOnce(_ e: ConnectorEntry) async {
        guard let api = store.api, busy == nil else { return }
        busy = "add:\(e.id)"
        defer { busy = nil }
        do {
            switch try await api.connectCatalog(["id": e.id, "app": true, "level": "free"]) {
            case .added(let r): await afterConnect(e.id, e.title, r)
            case .needs(let m): catalogOpen = CatalogOpen(entry: e, missing: m)
            }
        } catch {
            note = (false, "\(e.title): \(error.localizedDescription)")
        }
    }

    /// Paste an address or a manifest: Connect with the address itself; what it still needs opens in the form.
    private func connectAddress(_ text: String) async {
        let address = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let api = store.api, !address.isEmpty else { return }
        guard address.lowercased().hasPrefix("https://"), URL(string: address)?.host != nil else {
            note = (false, tr("Paste an https address: of an MCP server or of a connector manifest."))
            return
        }
        busy = "paste"
        defer { busy = nil }
        do {
            switch try await api.connectCatalog(["id": address, "app": true]) {
            case .added(let r): await afterConnect(address, URL(string: address)?.host ?? address, r)
            case .needs(let m): catalogOpen = CatalogOpen(entry: CatalogRules.pasted(address, m), missing: m)
            }
        } catch {
            note = (false, "\(address): \(error.localizedDescription)")
        }
    }

    /// Do it for me: the server's agent brief for the catalog entry (GET /api/connectors/prompt, every catalog id;
    /// `name` finishes a connector that is added already); a new chat connects it with the person and opens (the task
    /// list closes Settings, like a tapped notification). An error of the server shows as the note.
    private func doItForMe(id: String, title: String, name: String?) async {
        guard let api = store.api else { return }
        busy = "connect:\(id)"
        defer { busy = nil }
        do {
            let prompt = try await api.connectPrompt(id, name: name)
            let t = try await api.newTask(prompt: prompt, cwd: "~")
            finish = nil
            store.add(t)
            Push.shared.openTask = t.id
        } catch {
            note = (false, "\(title): \(error.localizedDescription)")
        }
    }

    private func loginAgain(_ name: String) async {
        guard let api = store.api else { return }
        busy = name
        defer { busy = nil }
        do {
            let start = try await api.loginAgain(name)
            busy = nil
            await signIn(name, start)
            return
        } catch {
            note = (false, "\(name): \(error.localizedDescription)")
        }
        await load()
    }

    /// A sign-in in the in-app browser (ASWebAuthenticationSession): the server finishes it and sends the browser to
    /// the app's address, which closes it.
    private func signIn(_ name: String, _ start: LoginStart) async {
        busy = name
        defer { busy = nil }
        do {
            guard let url = URL(string: start.url) else { throw APIError.http(0, tr("No sign-in address")) }
            let back = try await webAuth.authenticate(using: url, callbackURLScheme: start.callbackScheme ?? "taskdesk", preferredBrowserSession: .shared)
            let q = URLComponents(url: back, resolvingAgainstBaseURL: false)?.queryItems ?? []
            if q.first(where: { $0.name == "ok" })?.value == "1" {
                note = (true, "\(name): " + tr("signed in again. Your chats use it from their next turn."))
            } else {
                note = (false, "\(name): \(q.first(where: { $0.name == "error" })?.value ?? tr("the sign-in did not finish"))")
            }
        } catch let e as ASWebAuthenticationSessionError where e.code == .canceledLogin {
            return
        } catch {
            note = (false, "\(name): \(error.localizedDescription)")
        }
        await load()
    }

    /// A Microsoft account: the server gets a code; it shows above until the sign-in ends (every 2 s), then the list again.
    private func codeLogin(_ name: String) async {
        guard let api = store.api, codeSignIn == nil else { return }
        busy = name
        defer { busy = nil }
        do {
            let id = try await api.loginDevice(name)
            codeCopied = false
            codeSignIn = (name, id, nil)
            codePoll?.cancel()
            codePoll = Task { await pollCode(api, name, id) }
        } catch {
            note = (false, "\(name): \(error.localizedDescription)")
        }
    }

    private func pollCode(_ api: API, _ name: String, _ id: String) async {
        // A failed read is tried again (a moment offline); five in a row (the sign-in is gone) end it.
        var misses = 0
        while !Task.isCancelled {
            let s = try? await api.loginDeviceState(id)
            if Task.isCancelled { return }
            misses = s == nil ? misses + 1 : 0
            if let s, !s.done {
                codeSignIn = (name, id, s)
            } else if s != nil || misses >= 5 {
                codeSignIn = nil
                if s?.ok == true {
                    note = (true, "\(name): " + tr("signed in again. Your chats use it from their next turn."))
                } else {
                    note = (false, "\(name): \(s?.error ?? tr("the sign-in did not finish"))")
                }
                await load()
                return
            }
            try? await Task.sleep(nanoseconds: 2_000_000_000)
        }
    }

    /// Check (the web's): the gateway's handshake with the connector, then one request with each key it uses where a
    /// check is known. The result as a note, in the web's words.
    private func check(_ c: LoginConnector) async {
        guard let api = store.api else { return }
        busy = "check:\(c.name)"
        defer { busy = nil }
        do {
            let (r, p) = try await api.checkLogin(["connector": c.name])
            page = p
            guard r?.ok != false else {
                note = (false, "\(c.name): \(r?.error ?? tr("the check failed"))")
                return
            }
            var results: [String] = []
            var ok = true
            for k in keysOf(c, p) {
                guard let s = p.secrets.first(where: { $0.id == k }), s.checkable != false else { continue }
                let (kr, kp) = try await api.checkLogin(["service": s.service, "name": s.name])
                page = kp
                if kr?.ok == false { ok = false }
                results.append(kr?.detail ?? (kr?.ok == true ? tr("{name} works", ["name": s.name]) : tr("{name} not checked", ["name": s.name])))
            }
            store.brokenLogins = page?.broken.count ?? store.brokenLogins
            let what = !results.isEmpty ? results.joined(separator: "; ")
                : c.group == "login" ? tr("the service accepted the sign-in")
                : c.group == "account" ? tr("it starts; the account itself is only reached when an agent uses it")
                : !keysOf(c, p).isEmpty ? tr("it starts; there is no check for its key")
                : tr("it starts")
            note = (ok, "\(c.name): \(what).")
        } catch {
            note = (false, "\(c.name): \(error.localizedDescription)")
        }
    }

    /// A connector's level. Loosening it (toward "Fills at once") asks for Face ID first: an agent gets more with it.
    private func setLevel(_ c: LoginConnector, _ level: String) async {
        guard let api = store.api, level != c.levelNow else { return }
        if ConnectorLevels.loosens(from: c.levelNow, to: level) {
            let reason = tr("Let agents use {name} with less asking: {level}", ["name": c.name, "level": tr(ConnectorLevels.text(level))])
            do { try await LAContext().evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason) } catch { return }
        }
        busy = "level:\(c.name)"
        defer { busy = nil }
        do {
            let (pending, p) = try await api.setConnectorLevel(c.name, level)
            page = p
            store.brokenLogins = p.broken.count
            if pending {
                note = (true, tr("Approve on your phone or computer: {name} goes back to “Fills at once” then.", ["name": c.name]))
            } else if level == "never" {
                note = (true, tr("{name} is turned off for agents. Chats get it again once you set another level.", ["name": c.name]))
            } else {
                note = (true, tr("{name}: {level}. Chats get it from their next turn.", ["name": c.name, "level": tr(ConnectorLevels.text(level))]))
            }
        } catch {
            note = (false, "\(c.name): \(error.localizedDescription)")
        }
    }

    private func replace(_ s: LoginSecret) async {
        guard let api = store.api, !value.isEmpty else { return }
        let v = value
        replacing = nil
        value = ""
        busy = s.id
        defer { busy = nil }
        do {
            let (r, p) = try await api.replaceSecret(service: s.service, name: s.name, value: v)
            page = p
            store.brokenLogins = p.broken.count
            note = (r?.ok != false, r?.ok == true ? tr("{name} replaced and checked: works.", ["name": s.label]) : r?.ok == false ? tr("{name} replaced, but the check failed: {error}", ["name": s.label, "error": r?.detail ?? ""]) : tr("{name} replaced.", ["name": s.label]))
        } catch { note = (false, "\(s.label): \(error.localizedDescription)") }
    }
}
