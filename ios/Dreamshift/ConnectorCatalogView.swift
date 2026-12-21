import SwiftUI

// Settings › Connectors › Connect a service on the phone (docs/connectors-catalog.md, "The Connectors page"; design
// option 2, "list with filters", its filters as chips; the web's web/ConnectorCatalog.tsx): a search over the
// whole catalog with its total and paging, filter chips for source, sign-in kind and category with their
// counts (categories as chips, Source and Sign-in as menus), the results grouped (Popular or Results, then the official
// MCP Registry with a search), and an entry's detail sheet with the connect form built from its `auth` and `vars`, where
// the entry comes from and "No guarantee".
// The page around it (Needs you, Connected) is LoginsView.

/// The catalog's state on the Connectors page: the search, the picked filters, the pages loaded so far.
@MainActor
final class CatalogModel: ObservableObject {
    enum Dim { case source, kind, category }

    /// The search (the shots start with `-demoCatalogSearch <text>`, so the first page is already that search).
    @Published var query = UserDefaults.standard.string(forKey: "demoCatalogSearch") ?? ""
    @Published var source: Set<String> = []
    @Published var kind: Set<String> = []
    @Published var category: Set<String> = []
    /// The first page of the current search (its total, counts and state).
    @Published private(set) var answer: CatalogAnswer?
    @Published private(set) var entries: [ConnectorEntry] = []
    @Published private(set) var next: String?
    @Published private(set) var loading = false
    @Published private(set) var loadingMore = false
    @Published private(set) var error: String?
    private var generation = 0

    /// The current search as its first page's address: a new one loads again.
    var key: String { CatalogRules.query(q: query, source: source, kind: kind, category: category, cursor: nil) }
    var searching: Bool { !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    var filtered: Bool { searching || !source.isEmpty || !kind.isEmpty || !category.isEmpty }
    /// Every connector of every source, for the search field's prompt.
    var everything: Int { (answer?.facets.source ?? [:]).values.reduce(0, +) }

    func load(_ api: API) async {
        generation += 1
        let gen = generation
        loading = true
        defer { if gen == generation { loading = false } }
        do {
            let a = try await api.connectorCatalog(key)
            guard gen == generation else { return }
            answer = a
            entries = a.entries
            next = a.next
            error = nil
        } catch {
            if gen == generation { self.error = error.localizedDescription }
        }
    }

    /// The next page, added below.
    func more(_ api: API) async {
        guard let cursor = next, !loadingMore else { return }
        let gen = generation
        loadingMore = true
        defer { loadingMore = false }
        do {
            let a = try await api.connectorCatalog(CatalogRules.query(q: query, source: source, kind: kind, category: category, cursor: cursor))
            guard gen == generation else { return }
            let have = Set(entries.map(\.id))
            entries += a.entries.filter { !have.contains($0.id) }
            next = a.next
        } catch {
            self.error = error.localizedDescription
        }
    }

    func toggle(_ dim: Dim, _ value: String) {
        switch dim {
        case .source: source.formSymmetricDifference([value])
        case .kind: kind.formSymmetricDifference([value])
        case .category: category.formSymmetricDifference([value])
        }
    }

    /// Categories go one at a time, like the groups of a list (nil: All).
    func setCategory(_ id: String?) {
        category = id.map { category.contains($0) ? [] : [$0] } ?? []
    }

    func clear() {
        query = ""
        source = []
        kind = []
        category = []
    }

    /// An entry of what is loaded (the demo's shots open one by its id).
    func entry(_ id: String) -> ConnectorEntry? { entries.first { $0.id == id } }
}

/// What the detail sheet opens with: the entry, and what Connect said was missing (a pasted address).
struct CatalogOpen: Identifiable {
    var entry: ConnectorEntry
    var missing: ConnectMissing? = nil
    var id: String { entry.id }
}

/// The catalog's sections inside the Connectors page's list.
struct CatalogSections: View {
    @EnvironmentObject var store: Store
    @ObservedObject var model: CatalogModel
    /// The entry Connect runs for from its row (one tap), if any.
    var busy: String?
    let open: (ConnectorEntry) -> Void
    /// Connect from the row: only for an entry set up here that asks for nothing (`CatalogRules.oneTap`).
    let connect: (ConnectorEntry) -> Void
    let paste: () -> Void

    var body: some View {
        Section {
            SearchField(text: $model.query, prompt: model.everything > 0 ? tr("Search {n} connectors", ["n": model.everything.formatted()]) : tr("Search connectors"), keepsText: true)
                .listRowInsets(EdgeInsets(top: 6, leading: 12, bottom: 6, trailing: 12))
                .id("catalog")
            filterRow
            if model.answer?.indexing == true {
                ShimmerText(tr("The MCP Registry is still loading on this server: the list grows by itself."), font: .footnote)
            }
            if let w = model.answer?.warning { Text(w).font(.footnote).foregroundStyle(Palette.inkMuted) }
            if let e = model.error { Text(e).font(.footnote).foregroundStyle(Palette.danger) }
            Button(action: paste) {
                Label(tr("Paste an address or a manifest"), systemImage: "link").foregroundStyle(Palette.ink)
            }
        } header: {
            Text(tr(SettingsTree.Connectors.connectService))
        }
        results
    }

    // MARK: Filters

    /// One row: the categories as chips with their counts, then two menus, Source and Sign-in (native menus with
    /// their counts), so the filters never take three rows.
    @ViewBuilder private var filterRow: some View {
        if let f = model.answer?.facets {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    Chip(on: model.category.isEmpty, size: .sm, action: {
                        Haptics.selection()
                        model.setCategory(nil)
                    }) {
                        ChipText(text: tr("All"), count: f.category.values.reduce(0, +), on: model.category.isEmpty)
                    }
                    ForEach(CatalogRules.chips(f.category, order: CatalogRules.categories, picked: model.category)) { c in
                        Chip(on: model.category.contains(c.value), size: .sm, action: {
                            Haptics.selection()
                            model.setCategory(c.value)
                        }) {
                            ChipText(text: tr(CatalogRules.categoryLabel(c.value)), lead: CatalogRules.categoryIcon(c.value).map { ChipLead.icon($0) },
                                     count: c.count, on: model.category.contains(c.value))
                        }
                    }
                    menu(tr("Source##catalog"), CatalogRules.chips(f.source, order: CatalogRules.sources, picked: model.source), picked: model.source,
                         label: { tr(CatalogRules.sourceLabel($0)) }) { model.toggle(.source, $0) }
                    menu(tr("Sign-in"), CatalogRules.kindChips(f.kind, picked: model.kind), picked: model.kind,
                         label: { tr(CatalogRules.kindLabel($0)) }) { model.toggle(.kind, $0) }
                }
                .padding(.vertical, 1)
            }
            .listRowInsets(EdgeInsets(top: 4, leading: 12, bottom: 4, trailing: 0))
        } else {
            HStack(spacing: 6) {
                ForEach(0..<4, id: \.self) { i in Skeleton(width: i == 0 ? 44 : 76, height: 28, radius: 14) }
            }
        }
    }

    private func menu(_ title: String, _ chips: [CatalogRules.Chip], picked: Set<String>, label: @escaping (String) -> String,
                      toggle: @escaping (String) -> Void) -> some View {
        Menu {
            if !picked.isEmpty {
                Button(tr("Clear")) { picked.forEach(toggle) }
                Divider()
            }
            ForEach(chips) { c in
                Toggle(isOn: Binding(get: { picked.contains(c.value) }, set: { _ in
                    Haptics.selection()
                    toggle(c.value)
                })) {
                    Text(label(c.value))
                    Text(c.count.formatted())
                }
            }
        } label: {
            HStack(spacing: 4) {
                ChipText(text: title, count: picked.isEmpty ? nil : picked.count, on: !picked.isEmpty)
                Image(systemName: "chevron.down").iconSize(.small, weight: .semibold)
            }
            .chipLook(on: !picked.isEmpty, size: .sm)
        }
        .menuOrder(.fixed)
        .accessibilityLabel(title)
    }

    // MARK: Results

    @ViewBuilder private var results: some View {
        if model.loading || (model.answer == nil && model.error == nil) {
            Section { SkeletonRows(count: 5, leading: .icon, trailing: .badge) }
        } else if model.answer != nil && model.entries.isEmpty {
            Section {
                if model.searching {
                    SearchEmptyView(query: model.query, things: tr("connectors")) { model.clear() }
                } else {
                    VStack(spacing: 10) {
                        Text(tr("No connector matches these filters.")).font(.subheadline).foregroundStyle(Palette.inkMuted)
                        Button(tr("Clear filters")) { model.clear() }.buttonStyle(.bordered).controlSize(.small)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 8)
                }
            }
        } else {
            ForEach(CatalogRules.grouped(model.entries)) { g in
                Section {
                    ForEach(g.entries) { e in
                        CatalogRow(entry: e, busy: busy == e.id, open: { open(e) }, connect: { CatalogRules.oneTap(e) ? connect(e) : open(e) })
                    }
                } header: {
                    Text(tr(CatalogRules.groupTitle(g.group, searching: model.searching)))
                }
            }
            if model.next != nil, let api = store.api, let total = model.answer?.total {
                Section {
                    Button { Task { await model.more(api) } } label: {
                        Text(tr("Show {n} more", ["n": max(0, total - model.entries.count).formatted()])).foregroundStyle(Palette.ink).frame(maxWidth: .infinity)
                    }
                    .busy(model.loadingMore)
                }
            }
        }
    }
}

/// One result: icon, name and the entry's own line (`about`, wrapped, never cut); on the right at most its stars
/// (small, faint) and an outlined Connect ("Add account" when it has an account already), or a quiet Connected badge in
/// the same place. The row opens the detail sheet; Connect goes at once only for an entry set up here that asks for
/// nothing (`CatalogRules.oneTap`), every other one opens the sheet.
struct CatalogRow: View {
    let entry: ConnectorEntry
    var busy = false
    let open: () -> Void
    let connect: () -> Void

    var body: some View {
        HStack(spacing: 10) {
            Button(action: open) {
                HStack(alignment: .center, spacing: 10) {
                    ConnectorIcon(path: entry.icon, title: entry.title, side: 30)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(entry.title).font(.subheadline.weight(.medium)).foregroundStyle(Palette.ink)
                        if !entry.about.isEmpty {
                            Text(entry.about).font(.caption).foregroundStyle(Palette.inkMuted).fixedSize(horizontal: false, vertical: true)
                        }
                    }
                    Spacer(minLength: 4)
                    if let n = entry.stars {
                        Text(verbatim: "☆ " + CatalogRules.starsText(n)).font(.caption2).monospacedDigit().foregroundStyle(Palette.inkFaint).fixedSize()
                            .accessibilityLabel(tr("{n} stars on GitHub", ["n": n.formatted()]))
                    }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(PressableStyle())
            if entry.isConnected && !entry.accounts {
                Badge(tr("Connected"), tone: .ok, size: .sm)
            } else {
                Button(action: connect) { Text(entry.isConnected ? tr("Add account") : tr("Connect")) }
                    .buttonStyle(ChipButtonStyle(size: .sm))
                    .busy(busy)
            }
        }
    }
}

/// An entry's detail sheet: who publishes it, where it comes from and runs, how it signs in, its tools and stars, its
/// source's note with the same "No guarantee" line for every source; below, the connect form built only from its
/// `auth` and `vars`, its level, and the two buttons: Connect (POST /api/connectors/connect; what is missing comes back into the form) and Do it for me.
struct CatalogEntrySheet: View {
    @EnvironmentObject var store: Store
    @Environment(\.dismiss) private var dismiss
    let open: CatalogOpen
    /// "Asks you" exists here (a shared server).
    var asksYou: Bool
    let connected: (ConnectorEntry, ConnectResult) -> Void
    let doItForMe: (ConnectorEntry) -> Void

    @State private var keys: [String: String] = [:]
    @State private var vars: [String: String] = [:]
    @State private var account = ""
    @State private var email = ""
    @State private var clientId = ""
    @State private var clientSecret = ""
    @State private var level = "free"
    @State private var missing: ConnectMissing?
    @State private var error: String?
    @State private var busy = false
    @State private var redirect: String?
    @State private var copied = false
    @State private var ready = false

    /// The entry, connected already as Connect's 400 said (`missing.account`), so the form asks for the name.
    private var entry: ConnectorEntry { CatalogRules.withAccounts(open.entry, missing?.missing) }
    private var kind: String { entry.auth.kind }
    private var needs: ConnectMissing.Names { missing?.missing ?? .init() }
    /// The key fields: the entry's keys, then any key Connect said is missing that the entry did not name.
    private var keyFields: [ConnectorEntry.Key] {
        entry.auth.keys + needs.keys.filter { k in !entry.auth.keys.contains { $0.name == k } }.map { .init(name: $0, label: nil, help: nil, url: nil) }
    }
    private var varFields: [ConnectorEntry.Var] {
        entry.vars + needs.vars.filter { v in !entry.vars.contains { $0.name == v } }.map { .init(name: $0, label: nil, help: nil, required: true, default: nil) }
    }
    private var hasFields: Bool { !keyFields.isEmpty || !varFields.isEmpty || CatalogRules.accountRequired(entry) || kind == "account" || kind == "oauth-app" }
    /// Another account of a connected service: why its name is needed, and which connectors it has already.
    private var anotherAccount: String {
        tr("Connected already as {names}. Give this account a short name of its own, like work or a client's name.", ["names": entry.connected.joined(separator: ", ")])
    }
    /// What Connect said is still missing, in the form's own words (never an env name).
    private var stillNeeded: String? {
        guard missing != nil else { return nil }
        let words = needs.keys.map { n in CatalogRules.keyLabel(keyFields.first { $0.name == n } ?? .init(name: n, label: nil, help: nil, url: nil), count: keyFields.count) }
            + needs.vars.map { n in varFields.first { $0.name == n }?.label ?? CatalogRules.readable(n) }
            + (needs.clientId == true ? ["Client id"] : []) // i18n-ignore: tr() below
            + (needs.account.isEmpty ? [] : ["Account name"]) // i18n-ignore: tr() below
        return words.isEmpty ? nil : tr("Still needed: {what}", ["what": words.map { tr($0) }.joined(separator: ", ")])
    }

    var body: some View {
        NavigationStack {
            Form {
                headSection
                if !entry.about.isEmpty {
                    Section { Text(entry.about).font(.subheadline).foregroundStyle(Palette.ink) }
                }
                aboutSection
                if hasFields { formSection }
                levelSection
                if let error {
                    Section { Text(error).font(.subheadline).foregroundStyle(Palette.danger) }
                }
                buttonsSection
            }
            .navigationTitle(entry.title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button(tr("Close")) { dismiss() } }
            }
            .task {
                guard !ready else { return }
                ready = true
                missing = open.missing
                level = CatalogRules.defaultLevel(entry, asksYou: asksYou)
                for v in entry.vars { if let d = v.default, !d.isEmpty { vars[v.name] = d } }
                if kind == "oauth-app" { redirect = await store.api?.loginRedirect(entry.name) ?? "" }
            }
        }
        .presentationDetents([.large])
    }

    // MARK: Detail

    /// Icon, name, and "publisher · domain" below it.
    private var headSection: some View {
        Section {
            HStack(spacing: 12) {
                ConnectorIcon(path: entry.icon, title: entry.title, side: 48)
                VStack(alignment: .leading, spacing: 3) {
                    Text(entry.title).font(.headline).foregroundStyle(Palette.ink)
                    if let p = publisherText { Text(p).font(.subheadline).foregroundStyle(Palette.inkMuted) }
                }
            }
            .padding(.vertical, 4)
        }
    }

    /// One idea per row: source, where it runs (when known), how it signs in, stars, category (the publisher is
    /// under the name; a row says "Not stated" only when there is none).
    private var aboutSection: some View {
        Section {
            if publisherText == nil { LabeledContent(tr("Publisher"), value: tr("Not stated")) }
            LabeledContent(tr("Source##catalog"), value: tr(CatalogRules.sourceLabel(entry.facet)))
            if let w = CatalogRules.whereItRuns(entry) {
                LabeledContent(tr("Runs"), value: w.remote ? tr("On {host}", ["host": w.text]) : (Host.isServer ? tr("On this server: {what}", ["what": w.text]) : tr("On this computer: {what}", ["what": w.text])))
            }
            LabeledContent(tr("Sign-in"), value: tr(CatalogRules.kindAbout(kind)))
            if let n = entry.stars {
                LabeledContent(tr("Stars"), value: tr("{n} on GitHub", ["n": CatalogRules.starsText(n)]))
            }
            LabeledContent(tr("Category"), value: tr(CatalogRules.categoryLabel(entry.category)))
        }
    }

    private var publisherText: String? {
        let name = entry.publisher?.name ?? "", domain = entry.publisher?.domain ?? ""
        if !name.isEmpty && !domain.isEmpty && name != domain { return "\(name) · \(domain)" }
        return !name.isEmpty ? name : !domain.isEmpty ? domain : nil
    }

    /// One quiet note: the entry's own note, its source's note, then the same "No guarantee" line for every source.
    private var sourceFootnote: some View {
        let note = CatalogRules.sourceNote(entry.facet)
        let lines = [entry.note ?? "", note.isEmpty ? "" : tr(note), tr(CatalogRules.noGuarantee)].filter { !$0.isEmpty }
        return Text(lines.joined(separator: " "))
            .font(.footnote).foregroundStyle(Palette.inkMuted).textCase(nil)
            .frame(maxWidth: .infinity, alignment: .leading)
    }

    // MARK: Form

    /// The fields from the entry's `auth` and `vars` only: each with its own label above, a key's placeholder "Paste
    /// the key", a value's its default; the env name never shows.
    private var formSection: some View {
        Section {
            if kind == "account" {
                field(tr("Account address")) {
                    TextField("name@example.com", text: $email) // i18n-ignore: an example address, like the web's
                        .keyboardType(.emailAddress).textContentType(.emailAddress)
                        .textInputAutocapitalization(.never).autocorrectionDisabled().accessibilityLabel(tr("Account address"))
                }
            }
            if CatalogRules.accountRequired(entry) {
                field(tr("Account name"), missing: !needs.account.isEmpty, help: anotherAccount) {
                    TextField("work", text: $account) // i18n-ignore: an example name, like the web's
                        .textInputAutocapitalization(.never).autocorrectionDisabled().accessibilityLabel(tr("Account name"))
                }
            }
            if kind == "oauth-app" {
                // Where the sign-in comes back to (GET /api/logins/redirect, the connector's name): a code line with
                // Copy; while it loads a shimmer; without one the hint that it shows once the connector is added.
                field(tr("Redirect address for your OAuth app"),
                      help: tr("Make an OAuth app at the service with this redirect address, then paste its client id and secret.")) {
                    if redirect == nil {
                        Skeleton(width: 200, height: 13)
                    } else if let redirect, !redirect.isEmpty {
                        HStack(spacing: 8) {
                            Text(verbatim: redirect).font(.footnote.monospaced()).textSelection(.enabled).lineLimit(2)
                                .frame(maxWidth: .infinity, alignment: .leading)
                            Button {
                                UIPasteboard.general.string = redirect
                                copied = true
                            } label: { Label(copied ? tr("Copied") : tr("Copy"), systemImage: copied ? "checkmark" : "doc.on.doc") }
                                .buttonStyle(.borderless).font(.caption)
                        }
                    } else {
                        Text(tr("Shown once the connector is added; Do it for me sets the app up for you.")).font(.caption).foregroundStyle(Palette.inkMuted)
                    }
                }
                field(tr("Client id"), missing: needs.clientId == true) {
                    TextField("", text: $clientId).textInputAutocapitalization(.never).autocorrectionDisabled().accessibilityLabel(tr("Client id"))
                }
                field(tr("Client secret"), help: tr("Leave it empty when the app has none. It goes into your key store and never shows again.")) {
                    SecureField("", text: $clientSecret).textInputAutocapitalization(.never).autocorrectionDisabled().accessibilityLabel(tr("Client secret"))
                }
            }
            ForEach(keyFields, id: \.name) { k in
                field(tr(CatalogRules.keyLabel(k, count: keyFields.count)), missing: needs.keys.contains(k.name),
                      help: k.help, link: CatalogRules.helpLink(k.url)) {
                    SecureField(tr("Paste the key"), text: Binding(get: { keys[k.name] ?? "" }, set: { keys[k.name] = $0 }))
                        .textInputAutocapitalization(.never).autocorrectionDisabled()
                }
            }
            ForEach(varFields, id: \.name) { v in
                let name = v.label ?? CatalogRules.readable(v.name)
                field(v.required == true ? name : tr("{name} (optional)", ["name": name]), missing: needs.vars.contains(v.name), help: v.help) {
                    TextField(v.default ?? "", text: Binding(get: { vars[v.name] ?? "" }, set: { vars[v.name] = $0 }))
                        .textInputAutocapitalization(.never).autocorrectionDisabled()
                }
            }
        } footer: {
            if let stillNeeded { Text(stillNeeded).foregroundStyle(Palette.danger) }
        }
    }

    /// One field: its label above, the field, a red "Needed" when Connect said it is missing, its help and its link
    /// (the key page).
    private func field<F: View>(_ title: String, missing: Bool = false, help: String? = nil, link: URL? = nil, @ViewBuilder _ content: () -> F) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
                Text(title).font(.caption.weight(.medium)).foregroundStyle(Palette.inkMuted)
                if missing { Text(tr("Needed")).font(.caption.weight(.semibold)).foregroundStyle(Palette.danger) }
            }
            content()
            if let help, !help.isEmpty { Text(help).font(.caption).foregroundStyle(Palette.inkFaint) }
            if let link {
                Link(destination: link) {
                    Label(tr("Open the key page"), systemImage: "arrow.up.right.square").font(.caption.weight(.medium))
                }
            }
        }
        .padding(.vertical, 2)
    }

    private var levelSection: some View {
        Section {
            Picker(tr("Level"), selection: $level) {
                ForEach(ConnectorLevels.order.filter { $0 != "approval" || asksYou }, id: \.self) { l in
                    Text(tr(ConnectorLevels.text(l))).tag(l)
                }
            }
        } header: {
            Text(tr("For agents"))
        } footer: {
            Text(tr(ConnectorLevels.tip(level)))
        }
    }

    /// The quiet note, then Connect (primary) and "Do it for me" (quiet); Close is in the bar.
    private var buttonsSection: some View {
        Section {
            VStack(spacing: 10) {
                Button { Task { await connect() } } label: {
                    Text(entry.isConnected && entry.accounts ? tr("Add account") : tr("Connect")).frame(maxWidth: .infinity)
                }
                .buttonStyle(InkButtonStyle(large: true))
                .busy(busy)
                Button { doItForMe(entry) } label: {
                    Text(tr("Do it for me")).font(.subheadline.weight(.semibold)).foregroundStyle(Palette.ink).frame(maxWidth: .infinity).frame(minHeight: 44)
                }
                .buttonStyle(PressableStyle())
                .disabled(busy)
            }
            // Only the buttons go edge to edge; the header keeps the Form's inset.
            .listRowBackground(Color.clear)
            .listRowInsets(EdgeInsets(top: 4, leading: 0, bottom: 4, trailing: 0))
        } header: {
            // The note as the section's header: the Form's own inset, like the level's footnote above it.
            sourceFootnote
        }
    }

    // MARK: Connect

    private func connect() async {
        guard let api = store.api, !busy else { return }
        busy = true
        defer { busy = false }
        error = nil
        var body: [String: Any] = ["id": entry.id, "app": true, "level": level]
        let k = keys.filter { !$0.value.isEmpty }
        if !k.isEmpty { body["keys"] = k }
        let v = vars.mapValues { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.value.isEmpty }
        if !v.isEmpty { body["vars"] = v }
        let a = CatalogRules.accountName(account)
        // Another account needs its own name: never sent without one (the server would refuse it too).
        if a.isEmpty && CatalogRules.accountRequired(entry) {
            Haptics.error()
            error = anotherAccount
            return
        }
        if !a.isEmpty { body["account"] = a }
        let mail = email.trimmingCharacters(in: .whitespacesAndNewlines)
        if !mail.isEmpty { body["email"] = mail }
        let id = clientId.trimmingCharacters(in: .whitespacesAndNewlines)
        if !id.isEmpty { body["clientId"] = id }
        if !clientSecret.isEmpty { body["clientSecret"] = clientSecret }
        do {
            switch try await api.connectCatalog(body) {
            case .added(let r):
                Haptics.decide()
                keys = [:]
                clientSecret = ""
                connected(entry, r)
            case .needs(let m):
                Haptics.error()
                missing = m
            }
        } catch {
            Haptics.error()
            self.error = error.localizedDescription
        }
    }
}
