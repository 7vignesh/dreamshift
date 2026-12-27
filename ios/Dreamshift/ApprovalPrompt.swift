import Combine
import SwiftUI
import UIKit

/// The approval popup, like a bank app's TAN approval: every request that waits for Face ID (a protected connector,
/// a website login, a card payment, a change in 1Password, an SMS code, your Mac) pops up over whatever is on screen,
/// one at a time, with what it is, who asks and why, and two big buttons: Approve with Face ID and Deny. It opens
/// from the request's push, when the app comes to the front, and while the app is open. "Later" hides that request
/// here; it stays on Settings › Passwords and keys / Your computer until it is decided or runs out. The decisions run the same code
/// as those pages (ApproveActions.swift).
@MainActor
final class ApprovalCenter: ObservableObject {
    static let shared = ApprovalCenter()

    /// The open requests, oldest kind first; the popup shows the first one not put off with Later.
    @Published private(set) var items: [PendingApproval] = []
    @Published private(set) var later: Set<String> = []
    /// The last decision, shown in the popup for a moment (then the next request, or the popup closes). A failure stays
    /// until the person picks Try again or Later.
    @Published var result: (id: String, note: ApproveActions.Note, denied: Bool, failed: PendingApproval?)?
    /// The decision under way: set the moment Face ID or Touch ID passed (or Deny was tapped), until its outcome shows,
    /// so the popup says at once that it is being approved instead of looking unchanged while Dreamshift completes it.
    /// The popup's window stays while it is set, also when a poll already took the request off the list.
    @Published var working: Working? { didSet { if oldValue != working { update() } } }
    struct Working: Equatable {
        let id: String
        let denying: Bool
        let sms: Bool
        let symbol: String
        let danger: Bool
    }
    private var window: UIWindow?
    private var poll: AnyCancellable?
    private var loading = false
    /// The last answer of GET /api/vault as it came (JSON): the one copy every reader of the open requests uses (the
    /// popup here, a task's ApprovalsCard, Push.checkVault), so only this poll asks the server.
    @Published private(set) var vault: Data?
    /// Its ETag (an unchanged answer is a 304, server mobile.ts) and when it was last asked.
    private var vaultEtag: String?
    private var loadedAt: Date?
    /// The server `items` came from: a decision goes only there. `round` counts `reset()`s, so an answer that was under
    /// way during a server switch (also there and back) never shows.
    private var source: Pairing?
    private var round = 0
    private var relink = RelinkPrompt()

    var shown: [PendingApproval] { items.filter { !later.contains($0.id) } }

    /// Polls while the app is in front, so a request also pops up without its push (push off, or no push key).
    func start() {
        #if DEBUG
        // Simulator shots: `-demoApproval login|card|mac|sms|connector|working|denying` shows that request with demo data.
        if let k = UserDefaults.standard.string(forKey: "demoApproval") {
            if k == "chat" {
                // Both requests were put off in the popup but still belong on the chat card.
                items = Self.demo(k)
                later = Set(items.map(\.id))
            } else if k == "login-used" || k == "login-error" {
                let ok = k == "login-used"
                let reply = LoginApprovalResult(
                    grant: .init(state: "ended", endedBy: ok ? "used" : "error"),
                    connectors: [.init(name: "Google Drive", mode: "read", state: ok ? "active" : "ended")])
                let request = Self.demo("secret")[0]
                result = (request.id, reply.note(kind: "secret", minutes: 120), false, ok ? nil : request)
            } else if k == "working" || k == "denying" {
                // Face ID passed (or Deny was tapped) and Dreamshift completes it: the in-between state.
                items = Self.demo("login")
                if let a = items.first {
                    let f = ApprovalFace.of(a)
                    working = .init(id: a.id, denying: k == "denying", sms: false, symbol: f.symbol, danger: f.danger)
                }
            } else {
                items = Self.demo(k)
            }
            source = Pairing.load()
            update()
            return
        }
        #endif
        guard poll == nil else { return }
        relink.beginVisit()
        poll = Timer.publish(every: 6, on: .main, in: .common).autoconnect().sink { [weak self] _ in Task { @MainActor in await self?.refresh() } }
        Task { await refresh() }
    }

    func stop() {
        poll = nil
    }

    /// Another server became current (Store.connect), or the last one went: nothing of the old server's requests stays.
    func reset() {
        round += 1
        relink = RelinkPrompt()
        source = nil
        vaultEtag = nil
        loadedAt = nil
        if vault != nil { vault = nil }
        if !items.isEmpty { items = [] }
        if !later.isEmpty { later = [] }
        if result != nil { result = nil }
        if working != nil { working = nil }
        update()
    }

    /// Reads the open requests from Dreamshift and shows or hides the popup. `force`: a push or a tap asked for it, so a
    /// request put off with Later comes back.
    func refresh(force: Bool = false) async {
        #if DEBUG
        if UserDefaults.standard.string(forKey: "demoApproval") != nil { return }
        #endif
        // `loading` is set before the request: a poll while one is under way is skipped (a push or a tap still goes).
        guard force || !loading, let pairing = Pairing.load() else { return }
        loading = true
        defer { loading = false }
        // A forced read takes the whole answer: a request put off with Later comes back even when nothing changed.
        let asked = round
        guard let r = try? await API(pairing: pairing).exchange("/api/vault", timeout: 10, ifNoneMatch: force ? nil : vaultEtag) else { return }
        // Another server became current while this read ran (Store.connect → reset): its requests are not this server's.
        guard Self.fits(asked: pairing, round: asked, current: Pairing.load(), now: round) else { return }
        loadedAt = Date()
        vaultEtag = r.etag
        // A popup can have closed or been put off since the last read, even when the answer is unchanged.
        if r.notModified { showRelinkIfNeeded(); return }
        let data = r.data
        if vault != data { vault = data }
        let page = try? JSONDecoder().decode(VaultPage.self, from: data)
        let logins = (try? JSONDecoder().decode(LoginsEnvelope.self, from: data))?.logins
        if let logins {
            ItemVaults.learn(logins)
            // Sealed connector approvals held on this phone: answer any remint ask and drop ended ones.
            let activeIds = page.map { MintHolder.activeIds(logins: logins.grants, grants: $0.grants) }
            let remintIds = logins.grants.filter { $0.remint == true }.map(\.id)
            Task {
                if let activeIds { await MintHolder.shared.prune(activeIds: activeIds) }
                for id in remintIds { await MintHolder.shared.remint(id: id, api: API(pairing: pairing)) }
            }
        }
        var list: [PendingApproval] = []
        for g in page?.mac?.grants ?? [] where g.state == "pending" { list.append(.mac(g)) }
        if let logins { for g in logins.grants where g.state == "pending" { list.append(.login(g, logins)) } }
        if let page { for g in page.grants where g.state == "pending" { list.append(.connector(g, page)) } }
        for r in page?.sms ?? [] where r.state == "pending" { list.append(.sms(r)) }
        if force { later.removeAll() }
        later.formIntersection(list.map(\.id))
        // A request on screen keeps its object while the person looks at it (only its decided state ends it).
        items = list
        source = pairing
        relink.computer = logins?.relink.map { $0.mac ?? $0.host }
        update()
        showRelinkIfNeeded()
    }

    private func showRelinkIfNeeded() {
        guard poll != nil, relink.computer != nil, shown.isEmpty, result == nil, working == nil else { return }
        // Never dismiss a draft or compete with another sheet. A later poll can try again.
        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
            .first { $0.activationState == .foregroundActive }
        guard let root = scene?.keyWindow?.rootViewController else { return }
        if relink.shouldOpen(available: root.presentedViewController == nil) { Push.shared.openMac = true }
    }

    /// The person can also have opened the page by hand or from a notification before the next poll.
    func displayedRelink(_ request: LoginRelink, on pairing: Pairing) {
        guard pairing == Pairing.load() else { return }
        relink.displayed(request.mac ?? request.host)
    }

    /// A push can bring the next poll forward. Only a pending request on this server can open the page.
    /// A different server still needs its banner so the person can choose to switch.
    func refreshRelink(sid: String?) async -> Bool {
        guard poll != nil, let current = Pairing.load(), sid == nil || sid == current.id else { return false }
        let asked = round
        await refresh()
        return poll != nil && Self.fits(asked: current, round: asked, current: Pairing.load(), now: round)
            && relink.computer != nil
    }

    /// May an answer read from `asked` in `round` show? Only while that server is still current and no reset ran since.
    nonisolated static func fits(asked: Pairing, round: Int, current: Pairing?, now: Int) -> Bool {
        round == now && asked == current
    }

    /// The server a request on screen came from, which its decision goes to; nil when the request is gone (a server
    /// switch reset the list), so nothing is opened with Face ID or sent to another server.
    nonisolated static func server(of id: String, items: [String], failed: String?, source: Pairing?) -> Pairing? {
        items.contains(id) || failed == id ? source : nil
    }

    func server(of id: String) -> Pairing? {
        Self.server(of: id, items: items.map(\.id), failed: result?.failed?.id, source: source)
    }

    /// For a reader that polls too (ApprovalsCard): reads again only when the copy here is older than `age` seconds.
    func refresh(olderThan age: TimeInterval) async {
        if let at = loadedAt, Date().timeIntervalSince(at) < age { return }
        await refresh()
    }

    /// Brings one request to the front of the popup (a task's approval card), also one put off with Later.
    func show(_ id: String) async {
        later.remove(id)
        if !items.contains(where: { $0.id == id }) { await refresh() }
        if let n = items.firstIndex(where: { $0.id == id }) { items.insert(items.remove(at: n), at: 0) }
        update()
    }

    /// Leave an unanswered request in place on failure. A server switch invalidates even a
    /// matching id, including a switch away and back while the denial is in flight.
    func denyFromCard(_ item: PendingApproval) async -> String? {
        guard let pairing = server(of: item.id), items.contains(where: { $0.id == item.id }) else { return nil }
        let asked = round
        let error = await ApproveActions.deny(api: API(pairing: pairing), path: item.path)
        guard Self.fits(asked: pairing, round: asked, current: Pairing.load(), now: round) else { return nil }
        if let error { return error.text }
        finished(item.id, nil)
        return nil
    }

    func putOff(_ id: String) {
        later.insert(id)
        update()
    }

    func finished(_ id: String, _ note: ApproveActions.Note?, denied: Bool = false, failed: PendingApproval? = nil) {
        if working?.id == id { working = nil }
        items.removeAll { $0.id == id }
        if let note { showResult(id, note, denied: denied, failed: failed) }
        update()
        Task { await refresh() }
    }

    /// Shows the outcome. A failure with Try again waits for the person (Try again, Later or a tap outside); it never
    /// turns into a request whose only way out is Deny. Every other outcome closes by itself.
    private func showResult(_ id: String, _ note: ApproveActions.Note, denied: Bool = false, failed: PendingApproval? = nil) {
        result = (id, note, denied, failed)
        update()
        guard failed == nil else { return }
        Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(note.ok && !note.text.contains("\n") ? 1.4 : 3.5))
            guard let self, self.result?.id == id, self.result?.failed == nil else { return }
            self.result = nil
            self.update()
        }
    }

    /// Closes the outcome now: Later, a tap outside or a swipe down (a request that is still open on Dreamshift, an SMS
    /// code or the Mac, waits under Later; a login or an account request ended with the failure, and the agent was
    /// told it may ask again).
    func dismissResult() {
        guard let r = result else { return }
        if let a = r.failed { later.insert(a.id) }
        result = nil
        update()
    }

    /// Try again after a failure. A login, card, change or account request ended with the failure, so Dreamshift opens
    /// the same request once more and the popup shows it; an SMS code or a Mac request is still open and shows again.
    func tryAgain() async {
        guard let r = result, let a = r.failed else { return }
        switch a {
        case .login, .connector:
            guard let pairing = server(of: a.id) else { return }
            switch await ApproveActions.retry(api: API(pairing: pairing), path: a.path) {
            case .success(let id):
                result = nil
                await refresh(force: true)
                await show(a.isConnector ? "c:\(id)" : "l:\(id)")
            case .failure(let e):
                // Closes by itself like every outcome without Try again (it used to stay with no way out).
                showResult(r.id, (false, e.localizedDescription))
            }
        case .sms, .mac:
            later.remove(a.id)
            result = nil
            await refresh(force: true)
            await show(a.id)
        }
    }

    /// The popup lives in a window of its own above the app, so it shows over any sheet or full-screen view.
    private func update() {
        let want = !shown.isEmpty || result != nil || working != nil
        if want, window == nil {
            guard let scene = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }).first(where: { $0.activationState == .foregroundActive })
                ?? UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }).first else {
                // Right at launch the scene is not connected yet: try again in a moment.
                Task { @MainActor [weak self] in
                    try? await Task.sleep(for: .milliseconds(300))
                    self?.update()
                }
                return
            }
            let w = PassThroughWindow(windowScene: scene)
            w.windowLevel = .alert + 1
            w.backgroundColor = .clear
            let host = UIHostingController(rootView: ApprovalPrompt(center: self))
            host.view.backgroundColor = .clear
            w.rootViewController = host
            w.makeKeyAndVisible()
            window = w
        } else if !want, let w = window {
            window = nil
            w.isHidden = true
            // The app's own window takes the keyboard again.
            w.windowScene?.windows.first { $0 !== w && !$0.isHidden }?.makeKey()
        }
    }
}

#if DEBUG
extension ApprovalCenter {
    static func demo(_ kind: String) -> [PendingApproval] {
        func decode<T: Decodable>(_ json: String) -> T { try! JSONDecoder().decode(T.self, from: Data(json.utf8)) }
        let now = Date().timeIntervalSince1970 * 1000
        let logins: WebLoginsPage = decode(#"{"person":"demo","minutes":120,"vaults":[{"slug":"private","name":"Private","tier":"request","manager":"onepassword"}],"grants":[]}"#)
        switch kind {
        case "chat":
            guard case .mac(var computer) = demo("mac")[0],
                  case .connector(var connector, let page) = demo("connector")[0] else { return [] }
            computer.taskId = "demo-workflow-idle"
            computer.reason = "Move the selected messages to the archive on your computer."
            connector.taskId = computer.taskId
            connector.reason = "Find newsletters for the weekly digest."
            return [.mac(computer), .connector(connector, page)]
        case "card":
            let g: LoginGrantItem = decode(#"{"id":"d1","taskTitle":"Book the train to Munich","reason":"Pay the ICE ticket Berlin to Munich on 12 Dec, seat 42","sites":["bahn.de"],"items":[{"vault":"private","id":"x","title":"Visa •••• 4242","host":"bahn.de"}],"vaults":["private"],"vaultNames":{"private":"Private"},"minutes":10,"state":"pending","fills":[],"kind":"card","amount":"€89.90","submit":false}"#)
            return [.login(g, logins)]
        case "store-card": // the App Store screenshots (SHOTS_ONLY=store): the same payment as Android's demo
            let g: LoginGrantItem = decode(#"{"id":"d6","taskTitle":"Renew the domain","reason":"Renew the company domain for one year","sites":["registrar.example"],"items":[{"vault":"private","id":"x","title":"Company Visa •••• 4242","host":"registrar.example"}],"vaults":["private"],"vaultNames":{"private":"Private"},"minutes":10,"state":"pending","fills":[],"kind":"card","amount":"$12.00","submit":true}"#)
            return [.login(g, logins)]
        case "mac":
            let g: MacGrantItem = decode(#"{"id":"d2","taskId":"t","taskTitle":"Build the iOS app","mac":"m","scopes":["shell"],"minutes":120,"reason":"xcodebuild -scheme Dreamshift test","state":"pending"}"#)
            return [.mac(g)]
        case "sms":
            let r: SMSRequest = decode("{\"id\":\"d3\",\"taskId\":\"t\",\"taskTitle\":\"Download the tax certificate\",\"reason\":\"Sign in to the bank to download the 2026 tax certificate\",\"site\":\"bank.example\",\"host\":\"bank.example\",\"from\":\"Bank\",\"state\":\"pending\",\"createdAt\":\(now),\"until\":\(now + 300000)}")
            return [.sms(r)]
        case "connector":
            let page: VaultPage = decode(#"{"providers":[],"accounts":[{"id":"a","provider":"google","email":"demo@example.com","connector":"google-private"}],"grants":[{"id":"d4","taskId":"t","taskTitle":"Find the flight booking","account":"a","reason":"Search the mail for the Lufthansa booking of next week","minutes":30,"mode":"read","state":"pending","calls":[]}]}"#)
            return [.connector(page.grants[0], page)]
        default:
            var g: LoginGrantItem = decode(#"{"id":"d5","taskTitle":"Check the electricity bill","reason":"Sign in to download the November invoice","sites":["energy.example"],"items":[{"vault":"private","id":"y","title":"Energy","host":"energy.example"}],"vaults":["private"],"vaultNames":{"private":"Private"},"minutes":120,"state":"pending","fills":[]}"#)
            if kind == "secret" { g.kind = "secret"; return [.login(g, logins)] }
            return [.login(g, logins), .sms(decode("{\"id\":\"d6\",\"taskId\":\"t\",\"taskTitle\":\"x\",\"reason\":\"x\",\"site\":\"x\",\"host\":\"x\",\"state\":\"pending\",\"createdAt\":\(now),\"until\":\(now)}"))]
        }
    }
}
#endif

private final class PassThroughWindow: UIWindow {}

/// One waiting request of any kind.
enum PendingApproval: Identifiable {
    case connector(VaultGrant, VaultPage)
    case login(LoginGrantItem, WebLoginsPage)
    case sms(SMSRequest)
    case mac(MacGrantItem)

    var id: String {
        switch self {
        case .connector(let g, _): return "c:\(g.id)"
        case .login(let g, _): return "l:\(g.id)"
        case .sms(let r): return "s:\(r.id)"
        case .mac(let g): return "m:\(g.id)"
        }
    }

    /// The deny call of this request.
    var path: String {
        switch self {
        case .connector(let g, _): return "/api/vault/grants/\(g.id)"
        case .login(let g, _): return "/api/vault/logins/\(g.id)"
        case .sms(let r): return "/api/vault/sms/\(r.id)"
        case .mac(let g): return "/api/vault/mac/\(g.id)"
        }
    }
}

/// What the popup shows of a request: all of it from the request itself (for a login: from the signed text, the same
/// text Face ID signs).
struct ApprovalFace {
    var symbol: String
    var kind: String
    var headline: String
    var big: String?
    var lines: [String] = []
    var rows: [(String, String)] = []
    var reason: String
    var warning: String?
    var danger = false
    var cannot: String?

    @MainActor
    static func of(_ a: PendingApproval) -> ApprovalFace {
        switch a {
        case .connector(let g, let page):
            let write = g.mode == "write"
            return ApprovalFace(symbol: "lock.shield.fill", kind: tr("Protected account"), headline: page.name(g.account),
                                rows: [(tr("Access"), write ? tr("Read and write") : tr("Read only")), (tr("Chat"), g.taskTitle), (tr("Lasts"), "\(g.minutes) min")],
                                reason: g.reason, warning: write ? tr("The agent can also send, change and delete.") : nil, danger: write)
        case .mac(let g):
            let window = MacGuardKey.window
            return ApprovalFace(symbol: "laptopcomputer", kind: tr("Your computer"), headline: g.scopeText.prefix(1).uppercased() + g.scopeText.dropFirst(),
                                rows: [(tr("Chat"), g.taskTitle), (tr("Lasts"), window == 0 ? tr("This step only") : tr("All chats, {time}", ["time": MacGuardKey.windowText(window)]))],
                                reason: g.reason, danger: true)
        case .sms(let r):
            return ApprovalFace(symbol: "message.fill", kind: tr("SMS code"), headline: r.site,
                                rows: [(tr("Chat"), r.taskTitle)] + (r.from.map { [(tr("SMS from"), $0)] } ?? []),
                                reason: r.reason)
        case .login(let g, let page):
            var f: ApprovalFace
            if let s = g.shown {
                let sites = (s.sites ?? []).joined(separator: ", ")
                if s.kind == "logins-change" {
                    let lines = ShownChange.lines(s) ?? []
                    f = ApprovalFace(symbol: "square.and.pencil", kind: tr("Change in 1Password"), headline: lines.first ?? tr("Change"), lines: Array(lines.dropFirst()),
                                     rows: [(tr("Chat"), s.task)], reason: s.reason)
                } else if let c = s.card {
                    f = ApprovalFace(symbol: "creditcard.fill", kind: tr("Payment"), headline: sites, big: c.amount.isEmpty ? nil : c.amount,
                                     rows: [(tr("Card"), s.items?.first.map(itemLabel) ?? tr("Card")), (tr("Chat"), s.task), (tr("Valid for"), paymentScope(c.submit))],
                                     reason: s.reason, danger: true)
                } else {
                    f = ApprovalFace(symbol: "key.fill", kind: tr("Website login"), headline: sites,
                                     lines: (s.items ?? []).map { ApprovalFace.itemLine(ApprovalFace.repeatsSite($0.title, hosts: (s.sites ?? []) + [$0.host]) ? nil : itemLabel($0), vault: s.vaultName($0.vault), manager: page.manager(of: $0.vault)) },
                                     rows: [(tr("Chat"), s.task), (tr("Lasts"), tr("{n} h, only these logins", ["n": (s.minutes ?? 120) / 60]))], reason: s.reason)
                }
            } else if let m = g.mint, m.reveal == true {
                // Fixed device wording so the server cannot disguise a reveal ("Fills at once") as a normal approval.
                f = ApprovalFace(symbol: "exclamationmark.triangle", kind: tr("Connector sign-in"),
                                 headline: tr("Hand {name} back to the server?", ["name": m.name]),
                                 rows: [(tr("Effect"), tr("Every chat can then use it without asking."))],
                                 reason: tr("Its sign-in goes back to the server, readable by it."), danger: true)
            } else if g.mint != nil {
                f = ApprovalFace(symbol: "key.fill", kind: tr("Connector sign-in"),
                                 headline: g.sites.joined(separator: ", "),
                                 rows: [(tr("Chat"), g.taskTitle), (tr("Lasts"), "\(g.minutes / 60) h")],
                                 reason: g.reason,
                                 warning: tr("This phone refreshes the sign-in itself; the server gets only an access token that ends within an hour."))
            } else {
                let card = g.kind == "card"
                f = ApprovalFace(symbol: card ? "creditcard.fill" : g.kind == "change" ? "square.and.pencil" : "key.fill",
                                 kind: card ? tr("Payment") : g.kind == "change" ? tr("Change in 1Password") : tr("Website login"),
                                 headline: g.sites.joined(separator: ", "), big: card ? g.amount : nil,
                                 lines: g.items.map { ApprovalFace.itemLine($0.id == nil ? tr("Any login for {host}", ["host": $0.host]) : ApprovalFace.repeatsSite($0.title, hosts: g.sites + [$0.host]) ? nil : $0.title, vault: g.vaultNames?[$0.vault] ?? $0.vault, manager: page.manager(of: $0.vault)) },
                                 rows: [(tr("Chat"), g.taskTitle), (tr("Lasts"), card ? paymentScope(g.submit == true) : "\(g.minutes / 60) h")], reason: g.reason, danger: card)
            }
            if ApproveActions.loginCannotShow(g) { f.cannot = tr("This change cannot be shown as it would be signed. Update Dreamshift on the server, then look again.") }
            return f
        }
    }

    @MainActor private static func paymentScope(_ submit: Bool) -> String {
        submit ? tr("One payment, Dreamshift presses pay") : tr("One payment, the agent presses pay")
    }

    /// Does a login's title only repeat its site ("Salesforce" for salesforce.com)? Then the popup leaves it out.
    nonisolated static func repeatsSite(_ title: String, hosts: [String]) -> Bool {
        let t = title.lowercased().filter { $0.isLetter || $0.isNumber }
        guard !t.isEmpty else { return true }
        return hosts.contains { h in
            let host = h.lowercased().hasPrefix("www.") ? String(h.lowercased().dropFirst(4)) : h.lowercased()
            let whole = host.filter { $0.isLetter || $0.isNumber }
            let name = (host.split(separator: ".").dropLast().last.map(String.init) ?? host).filter { $0.isLetter || $0.isNumber }
            return t == whole || t == name
        }
    }

    /// One login's line under the site: its title (left out when it only repeats the site), vault and password manager.
    nonisolated static func itemLine(_ title: String?, vault: String, manager: String?) -> String {
        [title, vault, managerName(manager)].compactMap { $0 }.joined(separator: " · ")
    }

    /// "Work · 1Password": each vault once, with its password manager when known.
    nonisolated static func source(_ vaults: [(String, String?)]) -> String? {
        var seen = Set<String>()
        let parts = vaults.compactMap { v -> String? in
            let line = [v.0, managerName(v.1)].compactMap { $0 }.joined(separator: " · ")
            return seen.insert(line).inserted ? line : nil
        }
        return parts.isEmpty ? nil : parts.joined(separator: ", ")
    }

    nonisolated static func managerName(_ m: String?) -> String? {
        switch m {
        case "onepassword": return "1Password"
        case "bitwarden": return "Bitwarden"
        case "keepassxc": return "KeePassXC"
        case "taskdesk": return "Dreamshift"
        default: return nil
        }
    }
}

extension WebLoginsPage {
    /// The password manager of a vault, from the vault list (nil when the list does not name it).
    func manager(of slug: String) -> String? { vaults.first { $0.slug == slug }?.manager }
}

struct ApprovalPrompt: View {
    @ObservedObject var center: ApprovalCenter
    @State private var busy = false
    @State private var code = ""
    @State private var auto: (code: String, sender: String?)?
    @State private var appeared = false
    @FocusState private var codeFocus: Bool
    @State private var requestHeight: CGFloat = 460
    @State private var drag: CGFloat = 0

    /// Tap outside or swipe down: always closes, also while a call is under way (an approval that finishes after it
    /// still shows its outcome, which closes the same way).
    private func close() {
        if center.result != nil { center.dismissResult() }
        else if let w = center.working { center.putOff(w.id); center.working = nil }
        else if let a = center.shown.first { center.putOff(a.id) }
    }

    var body: some View {
        ZStack(alignment: .bottom) {
            // A tap outside the card closes it: an outcome at once, a request goes to Later (like its Later button).
            Color.black.opacity(appeared ? 0.45 : 0).ignoresSafeArea()
                .contentShape(Rectangle())
                .onTapGesture { close() }
                .accessibilityAddTraits(.isButton)
                .accessibilityLabel(tr("Close"))
            if appeared {
                card
                    .offset(y: drag)
                    .simultaneousGesture(
                        DragGesture()
                            .onChanged { v in drag = max(0, v.translation.height) }
                            .onEnded { v in
                                // A swipe down closes it the same way; a short pull springs back.
                                if v.translation.height > 80 || v.predictedEndTranslation.height > 200 { close() }
                                withAnimation(.spring(duration: 0.3)) { drag = 0 }
                            }
                    )
                    .transition(.move(edge: .bottom))
            }
        }
        .animation(.spring(duration: 0.35), value: appeared)
        .onAppear { appeared = true }
    }

    @ViewBuilder private var card: some View {
        VStack(spacing: 0) {
            Capsule().fill(Palette.line).frame(width: 36, height: 5).padding(.top, 8)
            if let r = center.result {
                resultView(r.note, denied: r.denied, failed: r.failed)
                    .transition(.opacity.combined(with: .scale(scale: 0.96)))
            } else if let w = center.working {
                workingView(w)
                    .transition(.opacity.combined(with: .scale(scale: 0.96)))
            } else if let a = center.shown.first {
                request(a, of: center.shown.count)
                    .id(a.id)
                    .onAppear { prefill(a) }
            }
        }
        .frame(maxWidth: 520)
        .animation(.spring(duration: 0.35), value: center.working)
        .animation(.spring(duration: 0.35), value: center.result?.id)
        // The surface runs to the screen's bottom edge; the content stays above the home indicator and the keyboard.
        .background {
            UnevenRoundedRectangle(topLeadingRadius: 28, topTrailingRadius: 28, style: .continuous)
                .fill(Palette.surface).ignoresSafeArea(.container, edges: .bottom)
        }
    }

    private func resultView(_ n: ApproveActions.Note, denied: Bool, failed: PendingApproval?) -> some View {
        VStack(spacing: 14) {
            Image(systemName: !n.ok ? "xmark.octagon.fill" : denied ? "hand.raised.fill" : "checkmark.circle.fill")
                .font(.system(size: 64)).foregroundStyle(!n.ok ? Palette.danger : denied ? Palette.inkMuted : Palette.live)
                .symbolEffect(.bounce, value: n.text)
            if case .login(let g, _)? = failed, g.kind == "secret" {
                Text(tr("Approval results")).font(.title2.weight(.bold))
            } else {
                Text(failed != nil ? tr("Approval failed") : !n.ok ? tr("Not done") : denied ? tr("Denied") : tr("Approved")).font(.title2.weight(.bold))
            }
            Text(n.text).font(.callout).foregroundStyle(Palette.inkMuted).multilineTextAlignment(.center)
            if let a = failed {
                // Not a denial: the agent is told what failed and may ask again.
                Text(a.endsOnFailure ? tr("Nothing was denied. The agent is told why and may ask again.") : tr("The request is still open."))
                    .font(.footnote).foregroundStyle(Palette.inkFaint).multilineTextAlignment(.center)
                VStack(spacing: 10) {
                    if canRetry(a) {
                        Button { Task { busy = true; await center.tryAgain(); busy = false } } label: {
                            HStack {
                                Image(systemName: "arrow.clockwise")
                                Text(tr("Try again"))
                            }
                            .font(.headline).frame(maxWidth: .infinity, minHeight: 52)
                            .foregroundStyle(Palette.onInk)
                            .background(Palette.ink, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                            .shimmer(busy)
                        }
                        .disabled(busy)
                    }
                    Button { center.dismissResult() } label: {
                        Text(tr("Later")).font(.headline).frame(maxWidth: .infinity, minHeight: 48)
                            .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).stroke(Palette.line, lineWidth: 1))
                    }
                    .disabled(busy)
                }
                .padding(.top, 8)
            }
        }
        .padding(.horizontal, 24).padding(.top, 36).padding(.bottom, failed != nil ? 16 : 36)
        .frame(maxWidth: .infinity)
    }

    /// Between Face ID and the outcome: the request's mark with a pulse and what is happening now, so the person sees
    /// at once that their Face ID or Touch ID went through (then Approved, Denied or what failed).
    private func workingView(_ w: ApprovalCenter.Working) -> some View {
        VStack(spacing: 14) {
            ApprovalPulse(symbol: w.denying ? "hand.raised.fill" : w.symbol, tint: w.denying ? Palette.inkMuted : w.danger ? Palette.danger : Palette.info,
                          soft: w.denying ? Palette.bubble : w.danger ? Palette.dangerSoft : Palette.infoSoft)
            Text(w.denying ? tr("Denying…") : w.sms ? tr("Sending…") : tr("Approving…")).font(.title2.weight(.bold))
            ShimmerText(w.denying ? tr("Telling the agent.") : tr("Confirmed. Dreamshift completes it now."), font: .callout)
                .multilineTextAlignment(.center)
        }
        .padding(.horizontal, 24).padding(.top, 36).padding(.bottom, 36)
        .frame(maxWidth: .infinity)
        .accessibilityElement(children: .combine)
    }

    /// Try again helps unless Dreamshift said it cannot (a rate limit until a time, a sign-in to redo).
    private func canRetry(_ a: PendingApproval) -> Bool {
        a.endsOnFailure ? ApproveActions.retryable.contains(a.path) : true
    }

    private func request(_ a: PendingApproval, of count: Int) -> some View {
        let f = ApprovalFace.of(a)
        return VStack(spacing: 0) {
            HStack {
                Label(tr("Dreamshift approval"), systemImage: "checkmark.shield.fill").font(.footnote.weight(.semibold)).foregroundStyle(Palette.inkMuted)
                Spacer()
                if count > 1 { Text(tr("1 of {n}", ["n": count])).font(.footnote.monospacedDigit()).foregroundStyle(Palette.inkFaint) }
                Button(tr("Later")) { center.putOff(a.id) }.font(.footnote.weight(.semibold)).padding(.leading, 10).disabled(busy)
            }
            .padding(.horizontal, 20).padding(.top, 10)

            ScrollView {
                VStack(spacing: 14) {
                    if !a.isSMS || !codeFocus {
                        ZStack {
                            Circle().fill(f.danger ? Palette.dangerSoft : Palette.infoSoft).frame(width: 72, height: 72)
                            Image(systemName: f.symbol).font(.system(size: 30, weight: .semibold)).foregroundStyle(f.danger ? Palette.danger : Palette.info)
                        }
                        .padding(.top, 14)
                    }
                    VStack(spacing: 4) {
                        Text(f.kind.uppercased()).font(.caption.weight(.bold)).tracking(0.8).foregroundStyle(Palette.inkFaint)
                        if let big = f.big, !big.isEmpty { Text(big).font(.system(size: 40, weight: .bold).monospacedDigit()) }
                        Text(f.headline).font(f.big == nil ? .title2.weight(.bold) : .headline).multilineTextAlignment(.center)
                            .lineLimit(3)
                        ForEach(Array(f.lines.enumerated()), id: \.offset) { _, l in
                            Text(l).font(.subheadline).foregroundStyle(Palette.inkMuted).multilineTextAlignment(.center)
                        }
                    }
                    .padding(.top, a.isSMS && codeFocus ? 14 : 0)
                    Text(f.reason).font(a.isMac ? .system(.subheadline, design: .monospaced) : .body).multilineTextAlignment(.center).frame(maxWidth: .infinity)
                        .padding(12).background(Palette.bubble, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    VStack(spacing: 0) {
                        ForEach(Array(f.rows.enumerated()), id: \.offset) { n, row in
                            HStack(alignment: .firstTextBaseline) {
                                Text(row.0).foregroundStyle(Palette.inkMuted)
                                Spacer(minLength: 16)
                                Text(row.1).multilineTextAlignment(.trailing).fontWeight(.medium)
                            }
                            .font(.subheadline).padding(.vertical, 8)
                            if n < f.rows.count - 1 { Divider() }
                        }
                    }
                    if let w = f.warning { Label(w, systemImage: "exclamationmark.triangle").font(.footnote).foregroundStyle(f.danger ? Palette.danger : Palette.warn) }
                    if let c = f.cannot { Text(c).font(.footnote).foregroundStyle(Palette.danger) }
                    if case .sms = a { smsField }
                }
                .padding(.horizontal, 20)
                .padding(.bottom, 6)
                // Measure the content, not the viewport. Long requests still scroll above the buttons.
                .onGeometryChange(for: CGFloat.self, of: { $0.size.height }) { requestHeight = ceil($0) }
            }
            .scrollBounceBehavior(.basedOnSize)
            .frame(maxHeight: min(requestHeight, 460))

            VStack(spacing: 10) {
                Button { Task { await approve(a) } } label: {
                    HStack {
                        Image(systemName: Biometry.name == "Touch ID" ? "touchid" : "faceid")
                        Text(approveLabel(a))
                    }
                    .font(.headline).frame(maxWidth: .infinity, minHeight: 52)
                    .foregroundStyle(Palette.onInk)
                    .background(Palette.ink, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                    .shimmer(busy)
                }
                .disabled(busy || f.cannot != nil || (a.isSMS && SMSCode.clean(code).count < 3))
                .opacity(busy || f.cannot != nil || (a.isSMS && SMSCode.clean(code).count < 3) ? 0.5 : 1)
                Button(role: .destructive) { Task { await deny(a) } } label: {
                    Text(tr("Deny")).font(.headline).frame(maxWidth: .infinity, minHeight: 48)
                        .foregroundStyle(Palette.danger)
                        .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).stroke(Palette.danger.opacity(0.5), lineWidth: 1))
                }
                .disabled(busy)
            }
            .padding(.horizontal, 20).padding(.top, 14).padding(.bottom, 12)
        }
    }

    private var smsField: some View {
        VStack(spacing: 6) {
            TextField(tr("Code from the SMS"), text: Binding(get: { code }, set: { code = $0; auto = nil }))
                .textContentType(.oneTimeCode).keyboardType(.numberPad)
                .font(.title2.monospacedDigit().weight(.semibold)).multilineTextAlignment(.center)
                .focused($codeFocus)
                .padding(12).background(Palette.surfaceHover, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            if let s = auto?.sender { Label(tr("From the SMS of {sender}", ["sender": s]), systemImage: "message").font(.caption).foregroundStyle(Palette.inkMuted) }
        }
    }

    private func approveLabel(_ a: PendingApproval) -> String {
        if case .sms = a { return tr("Send with {biometry}", ["biometry": Biometry.name]) }
        return tr("Approve with {biometry}", ["biometry": Biometry.name])
    }

    /// An SMS request: the newest code the Shortcuts automation kept; else the field gets the keyboard (iOS suggests it).
    private func prefill(_ a: PendingApproval) {
        code = ""
        auto = nil
        guard case .sms(let r) = a else { return }
        if let k = SMSInbox.newest(after: Date(timeIntervalSince1970: r.createdAt / 1000)) {
            code = k.code
            auto = (k.code, k.sender)
        } else {
            codeFocus = true
        }
    }

    private func approve(_ a: PendingApproval) async {
        guard let pairing = center.server(of: a.id) else { return }
        let api = API(pairing: pairing)
        busy = true
        defer { busy = false }
        let f = ApprovalFace.of(a)
        let authed: @MainActor () -> Void = { center.working = .init(id: a.id, denying: false, sms: a.isSMS, symbol: f.symbol, danger: f.danger) }
        let note: ApproveActions.Note?
        switch a {
        case .connector(let g, let page): note = await ApproveActions.connector(api: api, g, page, authed: authed)
        case .login(let g, let page): note = await ApproveActions.login(api: api, g, page, authed: authed)
        case .sms(let r): note = await ApproveActions.sms(api: api, r, code: SMSCode.clean(code), typed: auto?.code != SMSCode.clean(code), sender: auto?.sender, authed: authed)
        case .mac(let g): note = await ApproveActions.mac(api: api, g, authed: authed)
        }
        // Face ID cancelled: the request stays, nothing happened.
        guard let note else {
            if center.working?.id == a.id { center.working = nil }
            return
        }
        Haptics.decided(ok: note.ok)
        center.finished(a.id, note, failed: note.ok ? nil : a)
    }

    private func deny(_ a: PendingApproval) async {
        guard let pairing = center.server(of: a.id) else { return }
        busy = true
        defer { busy = false }
        let f = ApprovalFace.of(a)
        center.working = .init(id: a.id, denying: true, sms: a.isSMS, symbol: f.symbol, danger: f.danger)
        let failed = await ApproveActions.deny(api: API(pairing: pairing), path: a.path)
        center.finished(a.id, failed ?? (true, tr("The agent is told.")), denied: failed == nil)
    }
}

extension PendingApproval {
    var isSMS: Bool { if case .sms = self { return true } else { return false } }
    var isConnector: Bool { if case .connector = self { return true } else { return false } }
    /// A failed approval ends a login, card, change or account request on Dreamshift (ApproveActions.failed); an SMS
    /// code or a Mac request stays open.
    var endsOnFailure: Bool {
        switch self {
        case .login, .connector: return true
        case .sms, .mac: return false
        }
    }
    var isMac: Bool { if case .mac = self { return true } else { return false } }
}

/// The request's mark in its circle with a ring that pulses outward while Dreamshift completes the decision. Core
/// Animation runs the pulse (no body per frame); Reduce Motion: a still ring.
struct ApprovalPulse: View {
    let symbol: String
    let tint: Color
    let soft: Color
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var pulse = false

    var body: some View {
        ZStack {
            Circle().stroke(tint.opacity(0.35), lineWidth: 2)
                .frame(width: 72, height: 72)
                .scaleEffect(reduceMotion ? 1.12 : pulse ? 1.45 : 1)
                .opacity(reduceMotion ? 1 : pulse ? 0 : 1)
            Circle().fill(soft).frame(width: 72, height: 72)
            Image(systemName: symbol).font(.system(size: 30, weight: .semibold)).foregroundStyle(tint)
                .symbolEffect(.pulse, options: .repeating, isActive: !reduceMotion)
        }
        .frame(width: 110, height: 110)
        .onAppear {
            guard !reduceMotion else { return }
            withAnimation(.easeOut(duration: 1.2).repeatForever(autoreverses: false)) { pulse = true }
        }
        .accessibilityHidden(true)
    }
}
