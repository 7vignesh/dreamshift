import Foundation
import SwiftUI

// The first-time setup as data: a copy of the desktop app's wizard (web/setupflow.ts, docs/setup-flow.md), the same
// screens, edges, Back and phases. SetupFlowTests replays every phone path of web/setupflow.cases.json against it
// (.claude/rules/setup-parity.md): change web/setupflow.ts first, then this file and Android's SetupFlow.kt.
// Rules (as on the desktop):
// - Back returns to exactly the screen shown before, with the answers kept. Screens that are not shown are skipped
//   forward and back alike.
// - An edge with `commit` cannot be walked back (renting a server, connecting to it): behind it the history is empty.
// - An edge with `connect` joins the server: the flow goes on there with the server phase ticked (`onServer`).
// The titles and main buttons are the English keys of `tr` (their German in i18n/i18n-de-setup.json).

/// A screen of the wizard; the raw values are the web's ids.
enum ScreenId: String, CaseIterable, Codable {
    case whereTo = "where"
    case ownServer = "own-server"
    case host
    case hostKey = "host-key"
    case hostPlan = "host-plan"
    case progress
    case hostOther = "host-other"
    case manual
    case command
    case agent
    case invite
    case practice
    case hello
    case model
    case github
    case bring
    case computer
    case access
    case intro
}

enum PhaseId: String, Codable {
    case server, you, ai, extras, start
}

enum SetupFlow {
    /// After the last screen: the setup chat (the setup task with its checklist). A flow there has `at == nil`.
    static let end = "chat"

    /// What is true for this person and this app.
    struct Ctx: Codable, Equatable {
        /// This app can set a server up (the server phase is shown).
        var app: Bool
        /// The app is on a Dreamshift server: the server phase is done.
        var onServer: Bool
        /// The computer-use question shows (never on a phone).
        var computer: Bool
        /// The macOS permissions screen can follow (never on a phone).
        var mac: Bool
        /// There is something to bring over from this computer (never on a phone).
        var bring: Bool
        /// A keyboard: the practice of the keys shows (not on a phone).
        var keys: Bool
    }

    /// The person's answers. Each screen's forward sets its own answer.
    struct Answers: Codable, Equatable {
        /// S1: "rent" or "existing".
        var `where`: String?
        /// S2b: "install" or "invite".
        var ownServer: String?
        /// S2: a hosting company Dreamshift rents at (`rent`), or "other".
        var host: String?
        /// S3: "Create the server by hand instead".
        var byHand: Bool?
        /// S6: another hosting company's id, or "agent".
        var other: String?
        /// S7 at Hostinger: set a VPS bought there up with an API key instead.
        var useKey: Bool?
        /// P1: also for code (shows GitHub).
        var dev: Bool?
        /// P5: agents may use apps on this computer.
        var computerUse: Bool?

        /// These answers with the ones of `patch` over them.
        func merged(_ patch: Answers) -> Answers {
            var out = self
            if let v = patch.`where` { out.`where` = v }
            if let v = patch.ownServer { out.ownServer = v }
            if let v = patch.host { out.host = v }
            if let v = patch.byHand { out.byHand = v }
            if let v = patch.other { out.other = v }
            if let v = patch.useKey { out.useKey = v }
            if let v = patch.dev { out.dev = v }
            if let v = patch.computerUse { out.computerUse = v }
            return out
        }
    }

    struct Edge {
        /// nil: the setup chat (the end).
        var to: ScreenId?
        /// When this edge is taken (the first whose `when` holds wins).
        var when: ((Ctx, Answers) -> Bool)? = nil
        var commit = false
        var connect = false
    }

    struct ScreenDef {
        var id: ScreenId
        /// The concept's code (S1…S9, J1, P0…P7).
        var code: String
        var phase: PhaseId
        /// The title (English, a key of `tr`; `{company}` is the hosting company's name).
        var title: String
        /// The main button (English, a key of `tr`; `{price}` from the hosting company).
        var primary: String
        /// Has a Skip next to the main button.
        var optional = false
        /// Shown for this person; default always.
        var shown: ((Ctx, Answers) -> Bool)? = nil
        var next: [Edge]
    }

    /// The server screens show only before the app has a server.
    private static let serverShown: (Ctx, Answers) -> Bool = { c, _ in c.app && !c.onServer }

    static let screens: [ScreenDef] = [
        ScreenDef(id: .whereTo, code: "S1", phase: .server, title: "Your agents need a computer that never sleeps", primary: "Continue", shown: serverShown, next: [ // i18n-ignore: a key of tr
            Edge(to: .host, when: { _, a in (a.`where` ?? "rent") == "rent" }),
            Edge(to: .ownServer, when: { _, a in a.`where` == "existing" }),
        ]),
        ScreenDef(id: .ownServer, code: "S2b", phase: .server, title: "Is Dreamshift already on your server?", primary: "Continue", shown: serverShown, next: [ // i18n-ignore: a key of tr
            Edge(to: .command, when: { _, a in (a.ownServer ?? "install") == "install" }),
            Edge(to: .invite, when: { _, a in a.ownServer == "invite" }),
        ]),
        ScreenDef(id: .host, code: "S2", phase: .server, title: "Which hosting company should run your server?", primary: "Continue", shown: serverShown, next: [ // i18n-ignore: a key of tr
            Edge(to: .hostKey, when: { _, a in a.host != "other" }),
            Edge(to: .hostOther),
        ]),
        ScreenDef(id: .hostKey, code: "S3", phase: .server, title: "Connect your {company} account", primary: "Continue", shown: serverShown, next: [ // i18n-ignore: a key of tr
            Edge(to: .hostPlan, when: { _, a in !(a.byHand ?? false) }),
            Edge(to: .manual),
        ]),
        ScreenDef(id: .hostPlan, code: "S4", phase: .server, title: "Choose your server", primary: "Rent server for {price}/month", shown: serverShown, next: [ // i18n-ignore: a key of tr
            Edge(to: .progress, commit: true),
        ]),
        ScreenDef(id: .hostOther, code: "S6", phase: .server, title: "Which hosting company?", primary: "Continue", shown: serverShown, next: [ // i18n-ignore: a key of tr
            Edge(to: .manual, when: { _, a in a.other != "agent" }),
            Edge(to: .agent),
        ]),
        ScreenDef(id: .manual, code: "S7", phase: .server, title: "Create your server at {company}", primary: "I created the server", shown: serverShown, next: [ // i18n-ignore: a key of tr
            Edge(to: .progress, when: { _, a in !(a.useKey ?? false) }),
            Edge(to: .hostKey),
        ]),
        ScreenDef(id: .command, code: "S8", phase: .server, title: "Run one command on your server", primary: "I ran the command", shown: serverShown, next: [ // i18n-ignore: a key of tr
            Edge(to: .progress),
        ]),
        ScreenDef(id: .agent, code: "S9", phase: .server, title: "Let your coding agent set it up", primary: "I started my agent", shown: serverShown, next: [ // i18n-ignore: a key of tr
            Edge(to: .progress),
        ]),
        ScreenDef(id: .progress, code: "S5", phase: .server, title: "Setting up your server", primary: "Connect to my server", shown: serverShown, next: [ // i18n-ignore: a key of tr
            Edge(to: .practice, commit: true, connect: true),
        ]),
        ScreenDef(id: .invite, code: "J1", phase: .server, title: "Connect to your server", primary: "Connect", shown: serverShown, next: [ // i18n-ignore: a key of tr
            Edge(to: .practice, commit: true, connect: true),
        ]),
        ScreenDef(id: .practice, code: "P0", phase: .you, title: "Try the keys in the demo", primary: "Next", optional: true, shown: { c, _ in c.keys }, next: [ // i18n-ignore: a key of tr
            Edge(to: .hello),
        ]),
        ScreenDef(id: .hello, code: "P1", phase: .you, title: "What should your agents call you?", primary: "Continue", next: [ // i18n-ignore: a key of tr
            Edge(to: .model),
        ]),
        ScreenDef(id: .model, code: "P2", phase: .ai, title: "Connect your AI account", primary: "Sign in with Claude", optional: true, next: [ // i18n-ignore: a key of tr
            Edge(to: .github),
        ]),
        ScreenDef(id: .github, code: "P3", phase: .extras, title: "Connect GitHub", primary: "Continue", optional: true, shown: { _, a in a.dev ?? false }, next: [ // i18n-ignore: a key of tr
            Edge(to: .bring),
        ]),
        ScreenDef(id: .bring, code: "P4", phase: .extras, title: "Bring your work from this computer", primary: "Bring it over", optional: true, shown: { c, _ in c.bring }, next: [ // i18n-ignore: a key of tr
            Edge(to: .computer),
        ]),
        ScreenDef(id: .computer, code: "P5", phase: .extras, title: "Let agents use apps on this computer?", primary: "Continue", shown: { c, _ in c.computer }, next: [ // i18n-ignore: a key of tr
            Edge(to: .access),
        ]),
        ScreenDef(id: .access, code: "P6", phase: .extras, title: "Allow two macOS permissions", primary: "Continue", optional: true, shown: { c, a in c.mac && c.computer && a.computerUse != false }, next: [ // i18n-ignore: a key of tr
            Edge(to: .intro),
        ]),
        ScreenDef(id: .intro, code: "P7", phase: .start, title: "Now let’s make Dreamshift yours", primary: "Start setup with my agent", next: [ // i18n-ignore: a key of tr
            Edge(to: nil),
        ]),
    ]

    /// The phases of the bar (their labels are keys of `tr`).
    struct Phase: Equatable {
        var id: PhaseId
        var label: String
    }

    static let phases: [Phase] = [
        Phase(id: .server, label: "Server"), // i18n-ignore: a key of tr
        Phase(id: .you, label: "You"), // i18n-ignore: a key of tr
        Phase(id: .ai, label: "AI account"), // i18n-ignore: a key of tr
        Phase(id: .extras, label: "Extras"), // i18n-ignore: a key of tr
        Phase(id: .start, label: "Start"), // i18n-ignore: a key of tr
    ]

    /// The phone apps before they have a server: the server phase as in the desktop app, nothing of a computer.
    static let phone = Ctx(app: true, onServer: false, computer: false, mac: false, bring: false, keys: false)
    /// The phone apps after they joined their server (the tour P1…P7).
    static let phoneOnServer = Ctx(app: true, onServer: true, computer: false, mac: false, bring: false, keys: false)

    /// The hosting companies Dreamshift rents a server at with the person's API key (electron/cloudcreate.cjs), S2's list.
    static let rent = ["hetzner", "digitalocean", "vultr", "linode"]
    /// Hostinger: Dreamshift sets up a VPS bought there with its API key (a link on its S7).
    static let keySetup = ["hostinger"]

    /// S2's recommended hosting company for a time zone: Hetzner in Europe, DigitalOcean everywhere else.
    static func recommendedHost(_ tz: String?) -> String {
        inEurope(tz) ? "hetzner" : "digitalocean"
    }

    /// A time zone in Europe (Europe/*, and the Atlantic islands that belong to European countries).
    static func inEurope(_ tz: String?) -> Bool {
        let z = tz ?? ""
        return z.hasPrefix("Europe/") || ["Atlantic/Canary", "Atlantic/Madeira", "Atlantic/Azores", "Atlantic/Faroe", "Atlantic/Reykjavik"].contains(z)
    }

    static func screen(_ id: ScreenId) -> ScreenDef {
        screens.first { $0.id == id }!
    }

    static func isShown(_ id: ScreenId, _ c: Ctx, _ a: Answers) -> Bool {
        screen(id).shown?(c, a) ?? true
    }

    /// Where the wizard is: the screen shown (nil: the setup chat), the screens shown before it and the answers.
    struct Flow: Equatable {
        var at: ScreenId?
        var history: [ScreenId]
        var answers: Answers

        /// The screen's id as in the cases ("chat" at the end).
        var atId: String { at?.rawValue ?? SetupFlow.end }
    }

    /// The edge a screen goes along with these answers (nil: none fits).
    static func edgeOf(_ id: ScreenId, _ c: Ctx, _ a: Answers) -> Edge? {
        screen(id).next.first { $0.when?(c, a) ?? true }
    }

    /// The first screen shown from `from` on (itself when shown, else along its first edge).
    private static func firstShown(_ from: ScreenId?, _ c: Ctx, _ a: Answers) -> ScreenId? {
        var at = from
        var n = 0
        while let s = at, !isShown(s, c, a), n <= screens.count {
            at = edgeOf(s, c, a)?.to
            n += 1
        }
        return at
    }

    /// The wizard's start. `at`: a screen asked for (a setup that runs already opens "progress"), used when it is shown.
    static func begin(_ c: Ctx, at: String? = nil, answers: Answers = Answers(), seed: [ScreenId] = []) -> Flow {
        if let raw = at, let id = ScreenId(rawValue: raw), isShown(id, c, answers) {
            return Flow(at: id, history: seed.filter { isShown($0, c, answers) }, answers: answers)
        }
        let first: ScreenId = !c.onServer && c.app ? .whereTo : .practice
        return Flow(at: firstShown(first, c, answers), history: [], answers: answers)
    }

    /// On to the next screen: this screen's answers first, then its edge. `connect`: the edge joins the server.
    static func forward(_ f: Flow, _ c: Ctx, _ patch: Answers = Answers()) -> (flow: Flow, connect: Bool, commit: Bool) {
        let answers = f.answers.merged(patch)
        guard let at = f.at, let e = edgeOf(at, c, answers) else {
            var same = f
            same.answers = answers
            return (same, false, false)
        }
        var after = c
        if e.connect { after.onServer = true }
        let to = firstShown(e.to, after, answers)
        let history = e.commit ? [] : f.history + [at]
        return (Flow(at: to, history: history, answers: answers), e.connect, e.commit)
    }

    /// Straight to a screen (a setup that runs already, Start over with `commit`): Back returns here.
    static func jump(_ f: Flow, to: ScreenId, commit: Bool = false) -> Flow {
        if f.at == to { return f }
        let history: [ScreenId] = commit || f.at == nil ? [] : f.history + [f.at!]
        return Flow(at: to, history: history, answers: f.answers)
    }

    /// Back to a screen behind a commit (S5's Try again after a failed rent, back to S4): Back there works as it did
    /// before the commit, along the screens these answers lead through to it (S1 › S2 › S3 › S4). When they do not lead
    /// there, the history starts empty (as `jump` with commit). The same as web/setupflow.ts `retrace`.
    static func retrace(_ f: Flow, _ c: Ctx, to: ScreenId) -> Flow {
        var history: [ScreenId] = []
        var at = begin(c, answers: f.answers).at
        var n = 0
        while let s = at, s != to, n <= screens.count {
            guard let e = edgeOf(s, c, f.answers), !e.commit, !e.connect else { break }
            history.append(s)
            at = firstShown(e.to, c, f.answers)
            n += 1
        }
        return Flow(at: to, history: at == to ? history : [], answers: f.answers)
    }

    /// Back: exactly the screen shown before, with every answer kept.
    static func back(_ f: Flow) -> Flow {
        guard let last = f.history.last else { return f }
        return Flow(at: last, history: Array(f.history.dropLast()), answers: f.answers)
    }

    static func canBack(_ f: Flow) -> Bool { !f.history.isEmpty }

    /// The hosting company of the screen shown: whose account S3/S4 use and whose steps S7 shows.
    static func company(_ f: Flow) -> String? {
        let trail: [ScreenId?] = f.history.map { Optional($0) } + [f.at]
        let a = f.answers
        for i in stride(from: trail.count - 1, through: 0, by: -1) {
            let s = trail[i]
            let from: ScreenId? = i >= 1 ? trail[i - 1] : nil
            if s == .hostKey { return from == .manual ? a.other : a.host }
            if s == .manual {
                if from == .hostKey {
                    let before: ScreenId? = i >= 2 ? trail[i - 2] : nil
                    return before == .manual ? a.other : a.host
                }
                return a.other
            }
        }
        return a.host
    }

    /// The phases the bar shows, in order: the server phase where the app sets a server up, Extras only when one of
    /// its screens applies.
    static func phasesOf(_ c: Ctx, _ a: Answers) -> [Phase] {
        var probe = a
        probe.computerUse = a.computerUse ?? true
        return phases.filter { p in
            switch p.id {
            case .server: return c.app
            case .extras: return screens.contains { $0.phase == .extras && isShown($0.id, c, probe) }
            default: return true
            }
        }
    }

    enum PhaseState: String { case done, now, todo }

    struct PhaseShown: Identifiable, Equatable {
        var id: PhaseId
        var label: String
        var state: PhaseState
    }

    /// Each phase of the bar: done, now, or still to come. On a server the server phase is done.
    static func phaseStates(_ f: Flow, _ c: Ctx) -> [PhaseShown] {
        let list = phasesOf(c, f.answers)
        let at: Int
        if let s = f.at {
            let phase = screen(s).phase
            at = list.firstIndex { $0.id == phase } ?? -1
        } else {
            at = list.count
        }
        return list.enumerated().map { i, p in
            let state: PhaseState = (p.id == .server && c.onServer) || i < at ? .done : i == at ? .now : .todo
            return PhaseShown(id: p.id, label: p.label, state: state)
        }
    }

    /// The phase bar as one line ("server:done you:now …"), as the cases write it.
    static func bar(_ f: Flow, _ c: Ctx) -> String {
        phaseStates(f, c).map { "\($0.id.rawValue):\($0.state.rawValue)" }.joined(separator: " ")
    }
}

/// Sticky brand + phase header at the top of the phone setup wizard, matching Desktop's SetupFrame (web/SetupShell.tsx).
struct SetupHeaderBar: View {
    let flow: SetupFlow.Flow
    let ctx: SetupFlow.Ctx
    var onBack: (() -> Void)? = nil
    var backDisabled = false
    var onClose: (() -> Void)? = nil

    var body: some View {
        let list = SetupFlow.phaseStates(flow, ctx)
        let nowIndex = list.firstIndex(where: { $0.state == .now }) ?? 0
        VStack(spacing: 10) {
            HStack(spacing: 10) {
                if let onBack {
                    Button(action: onBack) {
                        HStack(spacing: 4) {
                            Image(systemName: "chevron.left").font(.subheadline.weight(.semibold))
                            Text(tr("Back")).font(.subheadline.weight(.medium))
                        }
                        .foregroundStyle(Palette.ink)
                        .padding(.vertical, 4)
                        .padding(.trailing, 6)
                    }
                    .buttonStyle(PressableStyle())
                    .disabled(backDisabled)
                    .opacity(backDisabled ? 0.45 : 1)
                }
                HStack(spacing: 7) {
                    Image("brand-dreamshift")
                        .resizable()
                        .scaledToFit()
                        .frame(width: 20, height: 20)
                        .clipShape(RoundedRectangle(cornerRadius: 5, style: .continuous))
                        .accessibilityHidden(true)
                    Text("Dreamshift") // i18n-ignore: product name
                        .font(.system(size: 18, weight: .semibold, design: .serif))
                        .tracking(-0.45)
                        .foregroundStyle(Palette.ink)
                }
                Spacer(minLength: 8)
                if !list.isEmpty {
                    Text(tr("{n} of {total}", ["n": "\(nowIndex + 1)", "total": "\(list.count)"]))
                        .font(.caption.weight(.medium))
                        .foregroundStyle(Palette.inkFaint)
                        .monospacedDigit()
                }
                if let onClose {
                    Button(tr("Close"), action: onClose)
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(Palette.inkMuted)
                }
            }
            SetupPhaseBar(flow: flow, ctx: ctx)
        }
        .padding(.horizontal, 20)
        .padding(.top, 10)
        .padding(.bottom, 10)
        .background(Palette.bg)
        .overlay(alignment: .bottom) {
            Rectangle().fill(Palette.line).frame(height: 1)
        }
    }
}

/// The wizard's phase bar on top of every screen (web/SetupShell.tsx): numbered steps, done ones ticked, active one named.
struct SetupPhaseBar: View {
    let flow: SetupFlow.Flow
    let ctx: SetupFlow.Ctx

    var body: some View {
        let list = SetupFlow.phaseStates(flow, ctx)
        // Centered on the screen like the web's phase bar (web/SetupShell.tsx): the same room on both sides.
        HStack(spacing: 6) {
            Spacer(minLength: 0)
            ForEach(Array(list.enumerated()), id: \.element.id) { idx, p in
                if idx > 0 {
                    Rectangle()
                        .fill(p.state == .todo ? Palette.line : Palette.inkMuted.opacity(0.45))
                        .frame(height: 1)
                        .frame(maxWidth: 16)
                }
                HStack(spacing: 6) {
                    ZStack {
                        Circle()
                            .fill(p.state == .now ? Palette.ink : p.state == .done ? Palette.surfaceStrong : Palette.surfaceHover)
                            .frame(width: 20, height: 20)
                        if p.state == .done {
                            Image(systemName: "checkmark")
                                .iconSize(.small, weight: .bold)
                                .foregroundStyle(Palette.ink)
                        } else {
                            Text("\(idx + 1)") // i18n-ignore: step number
                                .font(.caption2.weight(.semibold))
                                .monospacedDigit()
                                .foregroundStyle(p.state == .now ? Palette.onInk : Palette.inkFaint)
                        }
                    }
                    if p.state == .now {
                        Text(tr(p.label))
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(Palette.ink)
                            .lineLimit(1)
                    }
                }
                .padding(.vertical, 3)
                .padding(.leading, 3)
                .padding(.trailing, p.state == .now ? 9 : 3)
                .background(p.state == .now ? Palette.surfaceHover : Color.clear, in: Capsule())
                .accessibilityElement(children: .combine)
                .accessibilityLabel(tr(p.label))
                .accessibilityAddTraits(p.state == .now ? .isSelected : [])
            }
            Spacer(minLength: 0)
        }
    }
}

/// The Dreamshift Corona Bot + speech bubble at the top of each wizard screen (matches web/Mascot.tsx).
struct SetupMascot: View {
    let say: String
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        HStack(alignment: .center, spacing: 11) {
            BotFaceView(face: BotGlyph.defaultFace, size: 44, state: reduceMotion ? .idle : .working)
                .accessibilityHidden(true)
            Text(say)
                .font(.footnote)
                .foregroundStyle(Palette.ink)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .background(Palette.surface, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(Palette.line, lineWidth: 1))
        }
    }
}

/// Compact architecture diagram on S1 (matches web/DataFlow.tsx): Your devices ⇄ Your server → Your AI account.
/// "Your server" intentionally uses a server rack icon (not the Dreamshift brand mark) so it is visually clear the data lives on your own server.
struct SetupDataFlow: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var pulse = false

    var body: some View {
        VStack(spacing: 10) {
            HStack(alignment: .center, spacing: 6) {
                node(label: tr("Your devices")) {
                    HStack(spacing: 4) {
                        Image(systemName: "laptopcomputer").iconSize(.small, weight: .medium)
                        Image(systemName: "iphone").iconSize(.small, weight: .medium)
                    }
                    .foregroundStyle(Palette.ink)
                    .frame(height: 28)
                    .padding(.horizontal, 8)
                    .background(Palette.surfaceHover, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                }
                link(label: tr("encrypted"), locked: true)
                VStack(spacing: 5) {
                    ZStack {
                        RoundedRectangle(cornerRadius: 7, style: .continuous)
                            .fill(Palette.surface)
                            .frame(width: 28, height: 28)
                            .overlay(RoundedRectangle(cornerRadius: 7, style: .continuous).strokeBorder(Palette.line, lineWidth: 1))
                        Image(systemName: "server.rack")
                            .iconSize(.small, weight: .medium)
                            .foregroundStyle(Palette.ink)
                    }
                    .overlay(alignment: .topTrailing) {
                        Dot(tone: .ok, size: .sm).offset(x: 2, y: -2)
                    }
                    // Two lines like the other nodes: on one line "Your server" was cut off on an iPhone ("Your s…").
                    Text(tr("Your server"))
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(Palette.ink)
                        .multilineTextAlignment(.center)
                        .lineLimit(2)
                        .minimumScaleFactor(0.8)
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 9)
                .background(Palette.surfaceHover, in: RoundedRectangle(cornerRadius: 11, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 11, style: .continuous).strokeBorder(Palette.line, lineWidth: 1))
                link(label: tr("prompts only"), locked: false)
                node(label: tr("Your AI account")) {
                    Image(systemName: "sparkles")
                        .iconSize(.small, weight: .medium)
                        .foregroundStyle(Palette.ink)
                        .frame(width: 30, height: 28)
                        .background(Palette.surfaceHover, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                }
            }
            HStack(spacing: 4) {
                Image(systemName: "lock.fill").iconSize(.small)
                Text(tr("Only you own your data")).font(.caption2)
            }
            .foregroundStyle(Palette.inkMuted)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 12)
        .frame(maxWidth: .infinity)
        .background(Palette.surface, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(Palette.line, lineWidth: 1))
        .accessibilityElement(children: .combine)
        .onAppear {
            guard !reduceMotion else { return }
            withAnimation(.easeInOut(duration: 1.8).repeatForever(autoreverses: true)) { pulse = true }
        }
    }

    private func node<Content: View>(label: String, @ViewBuilder icon: () -> Content) -> some View {
        VStack(spacing: 5) {
            icon()
            Text(label)
                .font(.caption2.weight(.semibold))
                .foregroundStyle(Palette.ink)
                .multilineTextAlignment(.center)
                .lineLimit(2)
                .minimumScaleFactor(0.8)
        }
        .frame(maxWidth: .infinity)
    }

    private func link(label: String, locked: Bool) -> some View {
        VStack(spacing: 4) {
            GeometryReader { geo in
                ZStack(alignment: .leading) {
                    Rectangle().fill(Palette.line).frame(height: 1.5)
                    if !reduceMotion {
                        Dot(tone: .ok, size: .sm)
                            .offset(x: pulse ? max(0, geo.size.width - 6) : 0)
                    }
                }
                .frame(maxHeight: .infinity)
            }
            .frame(height: 8)
            // The lock above the label. A one-word label stays on one line and shrinks a little when needed (two lines
            // broke it inside the word: "encrypt-ed"); a longer one wraps between its words ("prompts / uniquement").
            // Beside the lock on one line it was cut ("verschlüs…", "prompts uniquem…").
            VStack(spacing: 2) {
                if locked { Image(systemName: "lock.fill").iconSize(.small) }
                Text(label)
                    .font(.caption2)
                    .multilineTextAlignment(.center)
                    .lineLimit(label.contains(" ") ? 2 : 1)
                    .minimumScaleFactor(0.6)
            }
            .foregroundStyle(Palette.inkFaint)
        }
        .frame(minWidth: 44, maxWidth: 68)
    }
}

/// The wizard's one main button per screen (the desktop's primary).
struct SetupPrimaryButton: View {
    let title: String
    var disabled = false
    var busy = false
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 8) {
                Text(title).font(.subheadline.weight(.semibold))
            }
            .frame(maxWidth: .infinity).frame(height: 48)
            .background(Palette.ink, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .foregroundStyle(Palette.onInk)
            .shimmer(busy)
        }
        .buttonStyle(PressableStyle())
        .disabled(disabled || busy)
        .opacity(disabled ? 0.45 : 1)
    }
}

/// Outlined secondary button for calm secondary actions (Try the demo on S1, Look around first on P7).
struct SetupSecondaryButton: View {
    let title: String
    var systemImage: String? = nil
    var brandMark = false
    var disabled = false
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 8) {
                if brandMark {
                    Image("brand-dreamshift")
                        .resizable()
                        .scaledToFit()
                        .frame(width: 18, height: 18)
                        .clipShape(RoundedRectangle(cornerRadius: 4.5, style: .continuous))
                } else if let systemImage {
                    Image(systemName: systemImage)
                        .font(.footnote.weight(.semibold))
                }
                Text(title).font(.subheadline.weight(.semibold))
            }
            .frame(maxWidth: .infinity).frame(height: 44)
            .background(Palette.surface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .foregroundStyle(Palette.ink)
            .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Palette.line, lineWidth: 1))
        }
        .buttonStyle(PressableStyle())
        .disabled(disabled)
        .opacity(disabled ? 0.5 : 1)
    }
}

/// A choice card of the wizard (the desktop's TourChoice): optional icon/monogram tile, title, subtitle, badge and crisp control.
struct SetupChoiceRow: View {
    let selected: Bool
    let title: String
    var subtitle = ""
    var badge = ""
    var trailing = ""
    var systemImage: String? = nil
    var monogram: String? = nil
    var tint: Color? = nil
    /// A provider's logo (ProviderLogo's key: the kind, or an agent's id) instead of an icon.
    var logoKey: String? = nil
    /// Several may be picked (a tick box instead of a radio).
    var multi = false
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(alignment: subtitle.isEmpty ? .center : .top, spacing: 12) {
                if let systemImage {
                    Image(systemName: systemImage)
                        .iconSize(.regular, .subheadline, weight: .semibold)
                        .foregroundStyle(selected ? Palette.ink : Palette.inkMuted)
                        .frame(width: 34, height: 34)
                        .background(selected ? Palette.ink.opacity(0.08) : Palette.surfaceHover, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                } else if let logoKey {
                    ProviderLogo(key: logoKey, size: 20)
                        .frame(width: 34, height: 34)
                        .background(Palette.surfaceHover, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                } else if let monogram {
                    let c = tint ?? Palette.ink
                    Text(monogram)
                        .font(.caption.weight(.bold))
                        .foregroundStyle(tint != nil ? .white : Palette.ink)
                        .frame(width: 32, height: 32)
                        .background(tint != nil ? c : Palette.surfaceHover, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                }
                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 6) {
                        Text(title).font(.subheadline.weight(.semibold)).foregroundStyle(Palette.ink).multilineTextAlignment(.leading)
                        if !badge.isEmpty {
                            Text(badge)
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(selected ? Palette.onInk : Palette.ink)
                                .padding(.horizontal, 7)
                                .padding(.vertical, 2)
                                .background(selected ? Palette.ink : Palette.surfaceHover, in: Capsule())
                                .lineLimit(1)
                                .fixedSize()
                        }
                    }
                    if !subtitle.isEmpty {
                        Text(subtitle).font(.footnote).foregroundStyle(Palette.inkMuted).multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
                    }
                }
                Spacer(minLength: 4)
                if !trailing.isEmpty { Text(trailing).font(.footnote.weight(.semibold)).foregroundStyle(Palette.ink) }
                if multi {
                    ZStack {
                        RoundedRectangle(cornerRadius: 5.5, style: .continuous)
                            .fill(selected ? Palette.ink : Color.clear)
                            .frame(width: 20, height: 20)
                            .overlay(RoundedRectangle(cornerRadius: 5.5, style: .continuous).strokeBorder(selected ? Palette.ink : Palette.line, lineWidth: 1.5))
                        if selected {
                            Image(systemName: "checkmark")
                                .iconSize(.small, weight: .bold)
                                .foregroundStyle(Palette.onInk)
                        }
                    }
                    .padding(.top, subtitle.isEmpty ? 0 : 1)
                } else {
                    ZStack {
                        Circle()
                            .strokeBorder(selected ? Palette.ink : Palette.line, lineWidth: 1.5)
                            .frame(width: 20, height: 20)
                        if selected {
                            Circle()
                                .fill(Palette.ink)
                                .frame(width: 10, height: 10)
                        }
                    }
                    .padding(.top, subtitle.isEmpty ? 0 : 1)
                }
            }
            .padding(14)
            .raisedCard()
            .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(selected ? Palette.ink : Palette.line.opacity(0.7), lineWidth: selected ? 1.5 : 1))
        }
        .buttonStyle(PressableStyle())
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}
