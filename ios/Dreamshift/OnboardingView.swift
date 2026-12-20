import SwiftUI

// The setup wizard after the join (docs/phone-setup.md "After the join (P1…P7)"): the desktop app's screens P1, P2, P3
// and P7 (web/Onboarding.tsx, web/TourModel.tsx), driven by SetupFlow.swift on the server (`onServer`), over the server's
// own tour (`GET`/`POST /api/onboarding`, server/onboarding.ts) with the steps hello, use, model, github, intro.
// Finishing starts the setup session, whose chat has the checklist (OnboardingChecklist.swift).

/// `GET /api/onboarding`: the steps and the one to show.
struct TourState: Decodable, Equatable {
    struct Step: Decodable, Equatable { var id: String; var state: String }
    var steps: [Step]
    var current: String?
    var finished: Bool
    var cloudWelcome: Bool?
    var firstName: String?
    var developer: Bool?
    /// After `finish` with `then: "agent"`: the setup session's task.
    var task: String?
    /// After `finish`: why no setup session started.
    var note: String?
}

/// `GET /api/github/login/<id>` (server/ghdevice.ts): the sign-in's one-time code and GitHub's device page.
struct GithubDeviceLogin: Decodable, Equatable {
    var code: String?
    var url: String
    var done: Bool
    var ok: Bool
}

/// `GET /api/github/app`: where the person picks the repositories the agents may use.
struct GithubAppInfo: Decodable {
    var installUrl: String?
    var signedIn: Bool?
}

extension API {
    func onboarding() async throws -> TourState {
        try JSONDecoder().decode(TourState.self, from: await send("/api/onboarding"))
    }

    func onboarding(_ body: [String: Any]) async throws -> TourState {
        try JSONDecoder().decode(TourState.self, from: await send("/api/onboarding", method: "POST", body: body, timeout: 60))
    }

    /// Starts the GitHub sign-in by device code (never stars the repository from here); the terminal's id.
    func githubLogin() async throws -> String {
        let o = try JSONSerialization.jsonObject(with: await send("/api/github/login", method: "POST", body: ["star": false])) as? [String: Any]
        guard let id = o?["terminalId"] as? String, !id.isEmpty else { throw APIError.http(500, tr("GitHub did not start the sign-in.")) }
        return id
    }

    func githubLoginState(_ id: String) async throws -> GithubDeviceLogin {
        let safe = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id
        return try JSONDecoder().decode(GithubDeviceLogin.self, from: await send("/api/github/login/\(safe)"))
    }

    func githubApp() async throws -> GithubAppInfo {
        try JSONDecoder().decode(GithubAppInfo.self, from: await send("/api/github/app"))
    }
}

/// Shows the tour once per start of the app, over the task list, when the server says it is not finished (a paired
/// server, not the demo).
struct OnboardingGate: ViewModifier {
    let store: Store
    @State private var show = false
    /// The servers whose tour was looked at since the app started.
    @MainActor private static var checked: Set<String> = []

    func body(content: Content) -> some View {
        content
            .fullScreenCover(isPresented: $show) { OnboardingView { show = false }.environmentObject(store) }
            .task { await check() }
    }

    @MainActor private func check() async {
        guard let p = store.pairing, !p.isDemo, let api = store.api else { return }
        let key = p.mesh?.control ?? "\(p.host):\(p.port)"
        guard !Self.checked.contains(key), let tour = try? await api.onboarding() else { return }
        Self.checked.insert(key)
        if !tour.finished, tour.current != nil { show = true }
    }
}

@MainActor
struct OnboardingView: View {
    @EnvironmentObject var store: Store
    /// Opened again by the person (Settings › App › Welcome tour): a finished tour starts over at its first screen
    /// instead of closing at once, with the name and the developer view as they are now.
    var replay = false
    let close: () -> Void
    /// The server's tour steps this app draws (P1 answers hello and use).
    static let screens = ["hello", "use", "model", "github", "intro"]
    /// The phone on its server: the server phase is done, nothing of a computer.
    static let ctx = SetupFlow.phoneOnServer

    private static let setupTopics = ["GitHub", "Your apps", "Where agents run", "Phone app", "Your preferences"] // i18n-ignore: keys of tr
    // design-lint: allow official Dreamshift corona pulse ring (#F56E1E)
    private static let coronaRing = Color(hex: 0xF56E1E, dark: 0xF56E1E)

    @State private var flow = SetupFlow.begin(SetupFlow.phoneOnServer)
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var introSaid = false
    @State private var ringPulse = false
    @State private var tour: TourState?
    @State private var busy = false
    @State private var error: String?
    // P1
    @State private var name = ""
    @State private var everyday = false
    @State private var dev = false
    // P2
    @State private var pick = "claude"
    @State private var opened: String?
    /// The provider catalog (the same as Settings' Add, GET /api/providers/catalog): nil while it loads.
    @State private var catalog: [CatalogEntry]?
    /// A pick other than Claude: Settings' add wizard on that entry, in a sheet.
    @State private var wizardKey: String?
    @State private var agentsOpen = false
    @State private var modelReady = false
    @State private var sawNotReady = false
    @State private var readyPoll: Task<Void, Never>?
    // P3
    @State private var gh: GithubDeviceLogin?
    @State private var ghPoll: Task<Void, Never>?
    @State private var ghSignedIn = false
    @State private var installUrl: String?
    @State private var copied = false

    private var mascotLine: String? {
        switch flow.at {
        case .hello?: return tr("Now a bit about you.")
        case .model?: return modelReady ? tr("Your agents can think now. Nice!") : tr("Now the brain your agents think with.")
        case .github?: return tr("Optional: GitHub lets agents file issues and code for you.")
        default: return nil
        }
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                if !(tour?.cloudWelcome == true && !replay) {
                    SetupHeaderBar(
                        flow: flow,
                        ctx: Self.ctx,
                        onBack: SetupFlow.canBack(flow) ? { goBack() } : nil,
                        backDisabled: busy,
                        onClose: replay ? { close() } : nil
                    )
                }
                ScrollView {
                    VStack(alignment: .leading, spacing: 18) {
                        if tour?.cloudWelcome == true && !replay {
                            cloudWelcome
                        } else if tour == nil {
                            if error == nil { VStack(alignment: .leading, spacing: 12) { SkeletonRows(count: 3) }.padding(.top, 24) }
                        } else {
                            if let say = mascotLine {
                                SetupMascot(say: say)
                            }
                            screen
                        }
                        if let error { Text(error).font(.footnote).foregroundStyle(Palette.danger).textSelection(.enabled) }
                    }
                    .padding(20)
                }
                .id(flow.atId)
            }
            .background(Palette.bg)
            .toolbar(.hidden, for: .navigationBar)
            // The steps swap in place (no push): the swipe from the left edge goes back like the Back button.
            .edgeSwipeBack(enabled: SetupFlow.canBack(flow) && !busy) { goBack() }
        }
        .task { await begin() }
        .onChange(of: flow.at) { _, at in arrived(at) }
        .onDisappear {
            ghPoll?.cancel()
            readyPoll?.cancel()
        }
        .sheet(item: Binding(get: { wizardKey.map(WizardPick.init) }, set: { wizardKey = $0?.id }), onDismiss: { Task { await checkReady() } }) { w in
            ProviderWizardView(onChange: { Task { await checkReady() } }, initialKey: w.id).environmentObject(store)
        }
    }

    // MARK: Screens

    private var cloudWelcome: some View {
        VStack(spacing: 18) {
            BotFaceView(face: BotGlyph.defaultFace, size: 104, state: reduceMotion ? .idle : .working)
                .accessibilityHidden(true)
            Text(tr("Welcome to Dreamshift Cloud"))
                .font(.title.bold()).foregroundStyle(Palette.ink).accessibilityAddTraits(.isHeader)
            Text(tr("Give your AI agents a task and they’ll keep working on your private server, even when you close the app."))
                .foregroundStyle(Palette.inkMuted)
            SetupPrimaryButton(title: tr("Continue"), busy: busy) { Task { await post(["action": "welcome"]) } }
        }
        .multilineTextAlignment(.center)
        .frame(maxWidth: .infinity)
        .padding(.vertical, 24)
    }

    @ViewBuilder private var screen: some View {
        switch flow.at {
        case .hello?: hello
        case .model?: model
        case .github?: github
        case .intro?: intro
        default: VStack(alignment: .leading, spacing: 12) { SkeletonRows(count: 3) }
        }
    }

    /// P1: the first name and what Dreamshift is for (neither ticked at first).
    private var hello: some View {
        VStack(alignment: .leading, spacing: 14) {
            heading(tr("What should your agents call you?"), nil)
            Text(tr("First name")).font(.footnote.weight(.semibold)).foregroundStyle(Palette.inkMuted)
            TextField(tr("First name"), text: $name)
                .textContentType(.givenName).submitLabel(.continue)
                .padding(12)
                .background(Palette.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Palette.line))
            Text(tr("What will you use Dreamshift for? Pick one or both.")).font(.subheadline.weight(.semibold)).foregroundStyle(Palette.ink)
            SetupChoiceRow(selected: everyday, title: tr("Everyday work"), subtitle: tr("Email, documents, research, websites."), systemImage: "sparkles", multi: true) { everyday.toggle() }
            SetupChoiceRow(selected: dev, title: tr("Coding"), subtitle: tr("Agents work in your GitHub repositories. Turns on the developer view."), systemImage: "chevron.left.forwardslash.chevron.right", multi: true) { dev.toggle() }
            SetupPrimaryButton(title: tr("Continue"), busy: busy) { Task { await sendHello() } }
        }
    }

    /// P2: an AI account, required on a server (no Skip). The choices come from the provider catalog Settings' Add
    /// uses, grouped as the desktop app does (TourModel.swift, web/tourmodel.ts): Claude signs in here (AddClaudeCard),
    /// every other pick opens Settings' add wizard on that entry (sign-in, key, settings or install).
    private var model: some View {
        let entries = catalog ?? TourModel.fallback
        let groups = TourModel.choices(entries)
        let chosen = entries.first { $0.id == pick } ?? entries.first
        return VStack(alignment: .leading, spacing: 12) {
            heading(modelReady ? tr("Your AI account is connected") : tr("Connect your AI account"), modelReady ? nil : tr("Use a plan you already pay for. You can add more later in Settings › AI providers."))
            if modelReady {
                Label(tr("Ready"), systemImage: "checkmark.circle").font(.subheadline.weight(.semibold)).foregroundStyle(Palette.live)
                SetupPrimaryButton(title: tr("Continue"), busy: busy) { Task { await modelDone() } }
            } else if catalog == nil {
                VStack(alignment: .leading, spacing: 10) { SkeletonRows(count: 4) }.padding(.top, 8)
            } else {
                modelGroup(tr("With your plan"), groups.plan)
                if !groups.pay.isEmpty { modelGroup(tr("Pay per use or on this server"), groups.pay) }
                if groups.agentCount > 0 {
                    Button { withAnimation(.snappy) { agentsOpen.toggle() } } label: {
                        HStack(spacing: 6) {
                            Image(systemName: agentsOpen ? "chevron.down" : "chevron.right").iconSize(.small, weight: .semibold)
                            Text(tr("More agents ({n})", ["n": groups.agentCount])).font(.subheadline.weight(.semibold))
                        }
                        .foregroundStyle(Palette.ink)
                    }
                    .buttonStyle(PressableStyle())
                    .padding(.top, 4)
                    if agentsOpen {
                        ForEach(Array(groups.agents.enumerated()), id: \.offset) { _, part in
                            Text(part.open ? tr("Open source") : part.vendors.joined(separator: " · "))
                                .font(.caption).foregroundStyle(Palette.inkMuted)
                            ForEach(part.entries) { e in modelRow(e) }
                        }
                    }
                }
                if opened == "claude" && pick == "claude" {
                    AddClaudeCard(connectorsByDefault: true) { _ in Task { await checkReady() } }
                }
                if let chosen {
                    SetupPrimaryButton(title: modelGo(chosen), disabled: opened == "claude" && pick == "claude") { openModel(chosen) }
                }
            }
        }
        .task { await loadCatalog() }
    }

    @ViewBuilder private func modelGroup(_ title: String, _ list: [CatalogEntry]) -> some View {
        Text(title.uppercased()).font(.caption.weight(.semibold)).foregroundStyle(Palette.inkMuted).padding(.top, 4)
        ForEach(list) { e in modelRow(e) }
    }

    private func modelRow(_ e: CatalogEntry) -> some View {
        SetupChoiceRow(
            selected: pick == e.id,
            title: tr(e.label),
            subtitle: tr(e.short ?? e.hint),
            badge: e.kind == "claude" ? tr("Recommended") : "",
            logoKey: TourModel.logoKey(e)
        ) {
            pick = e.id
            opened = nil
        }
    }

    /// The main button's words (web/TourModel.tsx goLabel): a sign-in names the provider, the rest goes on.
    private func modelGo(_ e: CatalogEntry) -> String {
        switch TourModel.go(kind: e.kind, agent: e.agent, label: e.label) {
        case .continue: return tr("Continue")
        case .signin(let name):
            switch e.kind {
            case "claude": return tr("Sign in with Claude")
            case "codex": return tr("Sign in with ChatGPT")
            case "antigravity": return tr("Sign in with Google")
            default: return tr("Sign in with {name}", ["name": name])
            }
        }
    }

    private func loadCatalog() async {
        guard catalog == nil else { return }
        guard let api = store.api else { catalog = TourModel.fallback; return }
        let list = (try? await api.providerCatalog())?.entries ?? []
        catalog = list.isEmpty ? TourModel.fallback : list
    }

    /// P3: GitHub by device code, only when Coding was ticked; Skip for now.
    private var github: some View {
        VStack(alignment: .leading, spacing: 14) {
            heading(ghSignedIn ? tr("GitHub is connected") : tr("Connect GitHub"),
                    tr("Agents report bugs as issues for you, and code only in the repositories you pick. You can do it later too: it stays on the setup checklist."))
            if ghSignedIn {
                Label(tr("Signed in to GitHub."), systemImage: "checkmark.circle").foregroundStyle(Palette.live)
                if let s = installUrl, let u = URL(string: s), u.scheme == "https" {
                    Button(tr("Pick repositories")) { UIApplication.shared.open(u) }.font(.subheadline.weight(.semibold))
                }
                SetupPrimaryButton(title: tr("Continue"), busy: busy) { Task { await stepDone("github") } }
            } else {
                if let g = gh, let code = g.code {
                    Text(tr("Type this code on GitHub:")).font(.footnote).foregroundStyle(Palette.inkMuted)
                    Text(code).font(.system(.largeTitle, design: .monospaced).weight(.bold)).foregroundStyle(Palette.ink).textSelection(.enabled)
                    HStack(spacing: 16) {
                        Button {
                            UIPasteboard.general.string = code
                            copied = true
                        } label: { Label(copied ? tr("Copied") : tr("Copy"), systemImage: copied ? "checkmark" : "doc.on.doc") }
                        if let u = URL(string: g.url), u.host == "github.com" {
                            Button(tr("Open github.com/login/device")) { UIApplication.shared.open(u) }
                        }
                    }
                    .font(.subheadline.weight(.semibold))
                    Text(tr("Finish signing in on GitHub. Dreamshift continues automatically.")).font(.footnote).foregroundStyle(Palette.inkMuted)
                } else if gh != nil {
                    ShimmerText(tr("Starting…"), font: .footnote)
                } else {
                    SetupPrimaryButton(title: tr("Sign in"), busy: busy) { Task { await startGithub() } }
                }
                Button(tr("Skip for now")) { Task { await stepSkip("github") } }
                    .font(.footnote.weight(.semibold)).foregroundStyle(Palette.inkMuted)
                    .frame(maxWidth: .infinity)
                    .disabled(busy)
            }
        }
        .task { await githubKnown() }
    }

    /// P7: the launch screen (matches Desktop's Ready in web/Onboarding.tsx): the Dreamshift Bot greets, the setup topics pop in, and the setup chat starts.
    private var intro: some View {
        let first = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let greeting = first.isEmpty ? tr("Hi, I’ll set up the rest with you.") : tr("Hi {name}, I’ll set up the rest with you.", ["name": first])
        return VStack(alignment: .leading, spacing: 14) {
            VStack(alignment: .leading, spacing: 12) {
                ZStack {
                    if !reduceMotion {
                        Circle()
                            .strokeBorder(Self.coronaRing.opacity(ringPulse ? 0 : 0.44), lineWidth: 1.5)
                            .frame(width: 68, height: 68)
                            .scaleEffect(ringPulse ? 1.55 : 0.9)
                    }
                    BotFaceView(face: BotGlyph.defaultFace, size: 64, state: reduceMotion ? .idle : .working)
                        .shadow(color: Self.coronaRing.opacity(0.24), radius: 10, y: 4)
                }
                .frame(width: 74, height: 74)
                .accessibilityHidden(true)

                Group {
                    if introSaid || reduceMotion {
                        Text(greeting)
                            .font(.subheadline)
                            .foregroundStyle(Palette.ink)
                    } else {
                        HStack(spacing: 5) {
                            ForEach(0..<3, id: \.self) { _ in
                                Dot(tone: .muted, size: .sm)
                            }
                        }
                        .padding(.horizontal, 4)
                    }
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 9)
                .background(Palette.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(Palette.line, lineWidth: 1))

                FlowLayout(spacing: 6) {
                    ForEach(Self.setupTopics, id: \.self) { topic in
                        Text(tr(topic))
                            .font(.caption.weight(.medium))
                            .foregroundStyle(Palette.inkMuted)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 4)
                            .background(Palette.surfaceHover, in: Capsule())
                    }
                }
            }
            .padding(.bottom, 4)
            .onAppear {
                introSaid = reduceMotion
                if !reduceMotion {
                    withAnimation(.easeOut(duration: 2.2).repeatForever(autoreverses: false)) { ringPulse = true }
                    Task {
                        try? await Task.sleep(for: .milliseconds(900))
                        withAnimation(.easeOut(duration: 0.25)) { introSaid = true }
                    }
                }
            }

            Text(tr("You’re ready").uppercased())
                .font(.caption2.weight(.semibold))
                .tracking(0.7)
                .foregroundStyle(Palette.inkFaint)
            heading(first.isEmpty ? tr("Nice work. Now let’s make Dreamshift yours.") : tr("Nice work, {name}. Now let’s make Dreamshift yours.", ["name": first]),
                    tr("Finish setting up and customizing Dreamshift with your agent, in a chat: it asks what you work on and walks you through each step. Every step can be skipped."))
            SetupPrimaryButton(title: tr("Start setup with my agent"), busy: busy) { Task { await finish(then: "agent") } }
            SetupSecondaryButton(title: tr("Look around first"), disabled: busy) { Task { await finish(then: "none") } }
        }
    }

    // MARK: Parts

    private func heading(_ title: String, _ lede: String?) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(title).font(.title2.weight(.bold)).foregroundStyle(Palette.ink).fixedSize(horizontal: false, vertical: true)
            if let lede { Text(lede).font(.callout).foregroundStyle(Palette.inkMuted).fixedSize(horizontal: false, vertical: true) }
        }
    }

    // MARK: The flow

    private func go(_ patch: SetupFlow.Answers = SetupFlow.Answers()) {
        error = nil
        let r = SetupFlow.forward(flow, Self.ctx, patch)
        withAnimation(.snappy) { flow = r.flow }
        if r.flow.at == nil { close() }
    }

    private func goBack() {
        error = nil
        ghPoll?.cancel()
        withAnimation(.snappy) { flow = SetupFlow.back(flow) }
    }

    /// The screen shown changed: P2 looks for a connected model every few seconds while it shows.
    private func arrived(_ at: ScreenId?) {
        readyPoll?.cancel()
        guard at == .model else { return }
        sawNotReady = false
        readyPoll = Task {
            while !Task.isCancelled {
                await checkReady()
                try? await Task.sleep(nanoseconds: 3_000_000_000)
            }
        }
    }

    /// Is a model ready on the server (a Claude account, a key, or a sign-in done elsewhere)? A model connected while
    /// P2 shows moves the screen on by itself.
    private func checkReady() async {
        guard let api = store.api else { return }
        var ready = false
        if let list = try? await api.providers() {
            ready = list.contains { $0.ready }
        } else if let t = try? await api.onboarding() {
            ready = t.steps.contains { $0.id == "model" && $0.state == "done" }
        }
        if ready != modelReady { modelReady = ready }
        if !ready { sawNotReady = true }
        if ready, sawNotReady, flow.at == .model, !busy {
            sawNotReady = false
            await modelDone()
        }
    }

    private func openModel(_ e: CatalogEntry) {
        if e.kind == "claude" {
            opened = "claude"
            return
        }
        wizardKey = e.id
    }

    // MARK: Actions

    /// Registers the phone's screens, then opens the screen of the server's first open step.
    private func begin() async {
        guard tour == nil else { return }
        await post(["action": "steps", "steps": Self.screens])
        guard let t = tour else { return }
        if name.isEmpty, let firstName = t.firstName { name = firstName }
        if t.finished || t.current == nil {
            guard replay else { return close() }
            await prefill()
            flow = SetupFlow.jump(flow, to: .hello, commit: true)
            arrived(flow.at)
            return
        }
        let target: ScreenId? = t.current == "use" ? .hello : t.current.flatMap { ScreenId(rawValue: $0) }
        flow.answers.dev = t.developer
        if let target, target != flow.at, Self.screens.contains(target.rawValue) {
            flow = SetupFlow.jump(flow, to: target)
        }
        arrived(flow.at)
    }

    /// A replay starts with today's answers, so going through it changes nothing by itself: the name, and the
    /// developer view as it is (an untouched box would turn it off).
    private func prefill() async {
        name = store.me?.name ?? ""
        everyday = true
        if let api = store.api, let f = try? await FeatureFacts.load(api) { dev = f.on("developer") }
    }

    /// One POST; the answer is the tour as it is now. Errors (a 409 with the server's reason) show on the screen.
    @discardableResult
    private func post(_ body: [String: Any]) async -> Bool {
        guard let api = store.api, !busy else { return false }
        busy = true
        defer { busy = false }
        do {
            tour = try await api.onboarding(body)
            error = nil
            return true
        } catch {
            self.error = error.localizedDescription
            return false
        }
    }

    /// P1: hello with the name (or skipped without one), use with the two answers (or skipped with none), then on.
    private func sendHello() async {
        let n = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let helloBody: [String: Any] = n.isEmpty ? ["step": "hello", "action": "skip"] : ["step": "hello", "action": "done", "value": n]
        guard await post(helloBody) else { return }
        let useBody: [String: Any] = !everyday && !dev ? ["step": "use", "action": "skip"] : ["step": "use", "action": "done", "value": ["everyday": everyday, "dev": dev]]
        guard await post(useBody) else { return }
        go(SetupFlow.Answers(dev: dev))
    }

    /// P2: the server says no (409) while no model works; its reason shows.
    private func modelDone() async {
        if await post(["step": "model", "action": "done"]) { go() }
    }

    private func stepDone(_ step: String) async {
        if await post(["step": step, "action": "done"]) { go() }
    }

    private func stepSkip(_ step: String) async {
        ghPoll?.cancel()
        if await post(["step": step, "action": "skip"]) { go() }
    }

    /// Finish: with `then: "agent"` the server starts the setup session, which opens here.
    private func finish(then: String) async {
        guard await post(["action": "finish", "then": then]) else { return }
        let task = tour?.task
        let note = tour?.note
        close()
        if let note, !note.isEmpty { store.show(note) }
        guard let task else { return }
        _ = await store.refresh()
        Push.shared.openTask = task
    }

    /// P3 opens: a GitHub sign-in done before shows as connected.
    private func githubKnown() async {
        guard !ghSignedIn, let api = store.api, let info = try? await api.githubApp(), info.signedIn == true else { return }
        ghSignedIn = true
        installUrl = info.installUrl
    }

    private func startGithub() async {
        guard let api = store.api else { return }
        error = nil
        busy = true
        defer { busy = false }
        do {
            let id = try await api.githubLogin()
            gh = GithubDeviceLogin(code: nil, url: "", done: false, ok: false)
            ghPoll?.cancel()
            ghPoll = Task { await pollGithub(api, id) }
        } catch {
            self.error = error.localizedDescription
        }
    }

    /// The sign-in's state every 2 s until it ends.
    private func pollGithub(_ api: API, _ id: String) async {
        while !Task.isCancelled {
            if let s = try? await api.githubLoginState(id) {
                gh = s
                if s.done {
                    if s.ok {
                        ghSignedIn = true
                        installUrl = (try? await api.githubApp())?.installUrl
                    } else {
                        gh = nil
                        error = tr("The sign-in did not finish. Try again.")
                    }
                    return
                }
            }
            try? await Task.sleep(nanoseconds: 2_000_000_000)
        }
    }
}

/// The catalog entry Settings' add wizard opens on (the model step's sheet item).
private struct WizardPick: Identifiable {
    let id: String
}
