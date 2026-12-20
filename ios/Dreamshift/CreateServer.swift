import Foundation
import SwiftUI
import WebKit

/// Create my server on the phone (docs/phone-setup.md, TAS-291): the desktop app's own flow and setup watcher
/// (electron/createflow.cjs, cloudcreate.cjs, setupwatch.cjs, setupclaim.cjs, wired up by phonesetup.cjs and loaded by
/// phoneloader.js) run unchanged in one hidden WKWebView, bundled as `phonesetup.bundle.js`. Like OnePassword.swift:
/// the page posts JSON text to `webkit.messageHandlers.taskdesk`, the app answers with `TaskdeskPhone.receive(text)`.
///
/// - `request`: the app does every network call (a web view could not call a provider's API across origins), https
///   only, no cache, no cookies; headers and bodies are never logged.
/// - `persist`: the pending record, the setup being watched and the servers made and not joined yet, in the Keychain
///   (KeychainNames.phoneSetup). The provider token is never among them: it goes in once with the `token` action and
///   lives only in the page's memory.
/// - One engine for the app's life (`shared`), not tied to a screen: leaving the screen never stops a create, and a
///   setup that is watched goes on at the next start (`resumeIfWatching`).
@MainActor
final class PhoneSetupEngine: NSObject, ObservableObject, WKScriptMessageHandler, WKNavigationDelegate {
    static let shared = PhoneSetupEngine()

    /// The flow's screen (createflow.cjs `view()`), nil before the page started.
    @Published private(set) var model: CreateModel?
    /// The setup being watched (setupclaim.cjs `viewOf`), nil while none is.
    @Published private(set) var watch: WatchState?
    /// The watch ended (joined elsewhere, expired, gone): its last view.
    @Published private(set) var ended: WatchState?
    /// The new server's join code arrived: the app asks the person before it joins (a server it created joins at once).
    @Published var join: JoinOffer?
    /// A message of the page (`error`), shown on the screen.
    @Published private(set) var failure: String?
    /// A setup is kept (Keychain `setup`): the welcome screen offers to watch it.
    @Published private(set) var hasSetup: Bool
    /// Counts up each time the flow says the person left it (Back on the provider list, Cancel).
    @Published private(set) var left = 0
    /// The texts of a server Dreamshift does not rent (the wizard's S6–S9, `setupStart`): each hosting company's steps and
    /// setup text, the one command and the coding agent's prompt, for the setup token being watched.
    @Published private(set) var texts: SetupTexts?

    struct JoinOffer: Identifiable, Equatable {
        var code: String
        var control: String
        var ip: String
        /// A server this app created (phonesetup.cjs `joinsAtOnce`): joined without asking.
        var auto = false
        var id: String { code }
    }

    private var web: WKWebView?
    /// The page posted `ready` (the bundle ran).
    private var ready = false
    /// `start` was sent to this page.
    private var started = false
    /// Asked for before the page was ready: the create flow at this provider's key step, the setup watch (`setupStart`).
    private var pendingProvider: String?
    private var pendingSetup = false
    /// The page's last `state`: a create under way, a setup watched.
    private var creating = false
    private var watching = false

    private override init() {
        _hasSetup = Published(initialValue: PhoneSetupRecords.read("setup") != nil)
        super.init()
    }

    /// At app start: a setup that was being watched goes on (the engine starts without a screen).
    static func resumeIfWatching() {
        if PhoneSetupRecords.read("setup") != nil { shared.open() }
    }

    /// The screen opens: the page starts once; again (a fresh provider list) only while nothing runs in it.
    func open() {
        failure = nil
        if web == nil { load(); return }
        guard ready else { return }
        if !started || (!creating && !watching) { sendStart() }
    }

    /// The create flow straight at a provider's key step (the wizard's S3; `start` with `raw.provider`). A Create under
    /// way keeps its state.
    func open(provider: String) {
        failure = nil
        guard web != nil, ready else {
            pendingProvider = provider
            if web == nil { load() }
            return
        }
        if creating { return }
        sendStart(raw: ["provider": provider])
    }

    /// The wizard's S6–S9: one setup token watched from now on (the kept one, if any), and its texts (`texts`).
    func startSetup() {
        failure = nil
        guard web != nil, ready else {
            pendingSetup = true
            if web == nil { load() }
            return
        }
        if !started { sendStart() }
        send(["type": "setupStart"])
    }

    /// One action of the screen (createflow.cjs `act`). `token`: only with `token`, the pasted provider token.
    func act(_ action: String, _ params: [String: String] = [:], token: String? = nil) {
        failure = nil
        var msg: [String: Any] = ["type": "act", "action": action, "params": params]
        if action == "token", let token { msg["token"] = token }
        send(msg)
    }

    /// Joined the new server (or gave it up): the setup and its server leave the records.
    func forget(joined: Bool) {
        send(["type": "forget", "joined": joined])
        watch = nil
        ended = nil
        texts = nil
    }

    /// The end screen's Back: the next open starts a fresh list.
    func clearEnded() { ended = nil }

    // MARK: - The page

    private func load() {
        guard let url = Bundle.main.url(forResource: "phonesetup.bundle", withExtension: "js"),
              let source = try? String(contentsOf: url, encoding: .utf8) else {
            failure = tr("This build cannot create a server. Update Dreamshift (TestFlight).")
            return
        }
        let cfg = WKWebViewConfiguration()
        cfg.websiteDataStore = .nonPersistent()
        cfg.userContentController.add(self, name: "taskdesk")
        // The bundle: the desktop app's files as text, then the loader, which posts `ready` at its end.
        cfg.userContentController.addUserScript(WKUserScript(source: source, injectionTime: .atDocumentEnd, forMainFrameOnly: true))
        let w = WKWebView(frame: CGRect(x: 0, y: 0, width: 1, height: 1), configuration: cfg)
        w.navigationDelegate = self
        w.isUserInteractionEnabled = false
        w.alpha = 0
        // In the window (invisible), so WebKit keeps its timers (the watch polls every few seconds) running at full pace.
        if let window = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }).flatMap(\.windows).first(where: \.isKeyWindow)
            ?? UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }).flatMap(\.windows).first {
            window.addSubview(w)
        }
        web = w
        ready = false
        started = false
        // An https origin: WebCrypto (setupclaim.cjs seals and opens the setup reports) needs a secure context. Nothing
        // is loaded from it; every request goes through `request`.
        w.loadHTMLString("<html><head><meta charset=\"utf-8\"></head><body></body></html>", baseURL: URL(string: "https://phone-setup.taskdesk.invalid/"))
    }

    private func reset() {
        web?.navigationDelegate = nil
        web?.configuration.userContentController.removeScriptMessageHandler(forName: "taskdesk")
        web?.removeFromSuperview()
        web = nil
        ready = false
        started = false
        creating = false
        watching = false
    }

    /// iOS ended the page's process (the app was in the background): load it again with the kept records; a setup
    /// goes on being watched. (A create that was under way picks its server up by the pending record.)
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        guard webView === web else { return }
        let wasStarted = started
        reset()
        if wasStarted { load() }
    }

    private func sendStart(raw: [String: Any] = [:]) {
        started = true
        ended = nil
        let saved: [String: Any] = [
            "pending": PhoneSetupRecords.read("pending") ?? NSNull(),
            "setup": PhoneSetupRecords.read("setup") ?? NSNull(),
            "created": PhoneSetupRecords.read("created") ?? [Any](),
        ]
        // `channel`: the app follows no update channel of its own; the server installs the default (stable).
        send(["type": "start", "saved": saved, "tz": TimeZone.current.identifier, "channel": "", "raw": raw])
    }

    /// A message to the page as JSON text (an argument, so nothing needs escaping).
    private func send(_ msg: [String: Any]) {
        guard let web, ready, let data = try? JSONSerialization.data(withJSONObject: msg), let text = String(data: data, encoding: .utf8) else { return }
        Task { _ = try? await web.callAsyncJavaScript("if (window.TaskdeskPhone && window.TaskdeskPhone.receive) window.TaskdeskPhone.receive(m); return null;", arguments: ["m": text], contentWorld: .page) }
    }

    func userContentController(_ c: WKUserContentController, didReceive m: WKScriptMessage) {
        guard m.name == "taskdesk", let s = m.body as? String,
              let o = (try? JSONSerialization.jsonObject(with: Data(s.utf8))) as? [String: Any], let type = o["type"] as? String else { return }
        switch type {
        case "ready":
            ready = true
            let provider = pendingProvider
            pendingProvider = nil
            let raw: [String: Any] = provider.map { ["provider": $0] } ?? [:]
            sendStart(raw: raw)
            if pendingSetup {
                pendingSetup = false
                send(["type": "setupStart"])
            }
        case "request":
            perform(o)
        case "model":
            if let raw = o["model"] as? [String: Any] {
                let next = CreateModel(raw)
                if model != next { model = next }
            }
        case "watch":
            if let raw = o["view"] as? [String: Any] {
                let next = WatchState(raw)
                if watch != next { watch = next }
            }
        case "texts":
            if let raw = o["texts"] as? [String: Any] {
                let next = SetupTexts(raw)
                if texts != next { texts = next }
            }
        case "join":
            let code = o["code"] as? String ?? ""
            if !code.isEmpty { join = JoinOffer(code: code, control: o["control"] as? String ?? "", ip: o["ip"] as? String ?? "", auto: o["auto"] as? Bool ?? false) }
        case "end":
            ended = (o["view"] as? [String: Any]).map(WatchState.init) ?? WatchState([:])
            watch = nil
        case "persist":
            guard let key = o["key"] as? String, PhoneSetupRecords.keys.contains(key) else { return }
            PhoneSetupRecords.write(key, o["value"])
            if key == "setup" { hasSetup = PhoneSetupRecords.read("setup") != nil }
        case "state":
            let st = o["state"] as? [String: Any] ?? [:]
            creating = st["creating"] as? Bool ?? false
            watching = st["watching"] as? Bool ?? false
            let kept = !(st["setup"] is NSNull) && st["setup"] != nil
            if hasSetup != kept { hasSetup = kept }
            if o["leave"] as? Bool == true { left += 1 }
        case "error":
            failure = o["message"] as? String ?? tr("Something went wrong.")
        default:
            break
        }
    }

    // MARK: - The app's HTTP for the page

    private static let session: URLSession = {
        let c = URLSessionConfiguration.ephemeral
        c.urlCache = nil
        c.requestCachePolicy = .reloadIgnoringLocalCacheData
        c.httpShouldSetCookies = false
        c.timeoutIntervalForRequest = 30
        return URLSession(configuration: c)
    }()

    /// `{type: 'request', id, url, method, headers, body}` → `{type: 'reply', id, status, body}` or `{…, error}`.
    private func perform(_ o: [String: Any]) {
        let id = o["id"] ?? NSNull()
        guard let r = PhoneSetupRules.request(o) else {
            return send(["type": "reply", "id": id, "error": "Only https addresses."]) // i18n-ignore: for the page, not shown
        }
        Task {
            do {
                let (data, resp) = try await PhoneSetupEngine.session.data(for: r)
                let status = (resp as? HTTPURLResponse)?.statusCode ?? 0
                send(["type": "reply", "id": id, "status": status, "body": String(decoding: data, as: UTF8.self)])
            } catch {
                send(["type": "reply", "id": id, "error": error.localizedDescription])
            }
        }
    }
}

/// The pure rules of the engine (tested in PhoneSetupTests).
enum PhoneSetupRules {
    /// Only https addresses with a host (the page asks providers, the setup relay and the new server's health check).
    static func allowed(_ url: URL) -> Bool {
        url.scheme?.lowercased() == "https" && !(url.host ?? "").isEmpty
    }

    /// The page's `request` as a URLRequest: https only, the given method, headers and body, 30 s, no cache, no cookies.
    static func request(_ o: [String: Any]) -> URLRequest? {
        guard let s = o["url"] as? String, let url = URL(string: s), allowed(url) else { return nil }
        var r = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 30)
        r.httpMethod = (o["method"] as? String).flatMap { $0.isEmpty ? nil : $0.uppercased() } ?? "GET"
        r.httpShouldHandleCookies = false
        for (k, v) in (o["headers"] as? [String: Any]) ?? [:] { r.setValue("\(v)", forHTTPHeaderField: k) }
        if let body = o["body"] as? String { r.httpBody = Data(body.utf8) }
        return r
    }

    /// "Copy for my agent": a short plain text about a setup that stopped or needs a firewall fix (English: an agent reads it).
    static func agentText(_ w: WatchState) -> String {
        var lines = ["Dreamshift server setup (phone app): \(w.phase)", w.title] // i18n-ignore: for an agent
        if !w.body.isEmpty { lines.append(w.body) }
        if let s = w.server, !s.ip.isEmpty || !s.providerName.isEmpty {
            lines.append("Server: \([s.providerName, s.ip, s.meshHost].filter { !$0.isEmpty }.joined(separator: ", "))") // i18n-ignore: for an agent
        }
        if let f = w.steps.first(where: { $0.status == "failed" }) {
            lines.append("Failed step: \(f.label)\(f.text.isEmpty ? "" : ": \(f.text)")") // i18n-ignore: for an agent
        }
        if let fix = w.fix {
            lines.append("Firewall (\(fix.ports)): \(fix.text)") // i18n-ignore: for an agent
        }
        if !w.error.isEmpty { lines.append("Error: \(w.error)") } // i18n-ignore: for an agent
        let tail = w.log.suffix(15)
        if !tail.isEmpty {
            lines.append("Last log lines:") // i18n-ignore: for an agent
            lines.append(contentsOf: tail)
        }
        return lines.joined(separator: "\n")
    }
}

/// The records `persist` keeps, as JSON in the Keychain (this device only).
enum PhoneSetupRecords {
    static let keys: Set<String> = ["pending", "setup", "created"]

    static func read(_ key: String) -> Any? {
        guard let d = KeychainNames.data(KeychainNames.phoneSetup, account: key),
              let v = try? JSONSerialization.jsonObject(with: d, options: [.fragmentsAllowed]), !(v is NSNull) else { return nil }
        return v
    }

    /// nil or null deletes the record.
    static func write(_ key: String, _ value: Any?) {
        guard let value, !(value is NSNull), let d = try? JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed]) else {
            return KeychainNames.delete(KeychainNames.phoneSetup, account: key)
        }
        KeychainNames.set(KeychainNames.phoneSetup, account: key, data: d)
    }
}

/// Reads JSON values loosely: a string, or a number as text.
private func looseString(_ v: Any?) -> String {
    if let s = v as? String { return s }
    if let n = v as? NSNumber { return n.stringValue }
    return ""
}

/// An engine text's values (`busyVars`, `errorVars`, `specVars`) as strings.
private func looseVars(_ v: Any?) -> [String: String] {
    ((v as? [String: Any]) ?? [:]).mapValues { looseString($0) }
}

/// The wizard's API key screen (S3): when it goes on to S4 and when it starts the company's key step. Both read only the
/// engine's own model, never a flag of the screen, so a taken key never sits on S3 in silence (the app was closed, an
/// earlier key's error was still on screen). The same rule as web/keystep.ts, the same cases: web/keystep.cases.json.
enum KeyStep {
    /// S3 → S4: the engine at its plan step, not busy, read the account with the key. `leftPlan`: Back was pressed on
    /// S4 and the engine has not said it left its plan step yet.
    static func taken(step: String?, busy: String?, creating: Bool, leftPlan: Bool) -> Bool {
        step == "plan" && (busy ?? "").isEmpty && !creating && !leftPlan
    }

    /// S3 shown while the engine is not at this company's key step: start it there, so a pasted key is taken.
    static func start(step: String?, provider: String?, creating: Bool, who: String?, known: Bool) -> Bool {
        guard known, let who, !who.isEmpty, who != "other", !creating else { return false }
        guard let step else { return true }
        return step == "provider" || provider != who
    }
}

/// An engine text in the app's language: its key with {marks} through `tr`, else (an older engine) the English as sent.
private func engineText(_ text: String, _ key: String, _ vars: [String: String]) -> String {
    key.isEmpty ? tr(text) : tr(key, vars)
}

/// createflow.cjs `view()`: the screen of Create my server.
struct CreateModel: Equatable {
    struct Provider: Equatable, Identifiable { var id, name, note, kind: String }
    struct Pending: Equatable { var providerName: String; var sent: Bool; var serverName: String; var same: Bool; var blocked: String; var consoleUrl: String }
    struct Region: Equatable, Identifiable { var id, label: String }
    /// `instead`: the size this one stands in for in the chosen location (it costs more), `place` the location, `sizeLabel` this size's name (cloudcreate.cjs tiersIn).
    struct Tier: Equatable, Identifiable { var id, label, note, price: String; var available: Bool; var sizeLabel = "", instead = "", place = "" }
    struct Vps: Equatable, Identifiable {
        var id, hostname, plan, spec, ip: String
        var specKey = ""
        var specVars: [String: String] = [:]
        /// The size line in the app's language (`specKey` with {marks}; an older engine sends only `spec`).
        var specShown: String { engineText(spec, specKey, specVars) }
    }

    var step: String
    var providers: [Provider]
    var provider: String
    var providerName: String
    var kind: String
    var tokenUrl: String
    var tokenHelp: String
    var tokenMasked: String
    var buyUrl: String
    /// The English the engine filled in; `busyKey`/`errorKey` (English with {marks}) and their values are what `tr` reads.
    var busy: String
    var error: String
    var busyKey = ""
    var busyVars: [String: String] = [:]
    var errorKey = ""
    var errorVars: [String: String] = [:]
    var busyShown: String { engineText(busy, busyKey, busyVars) }
    var errorShown: String { engineText(error, errorKey, errorVars) }
    var creating: Bool
    var pending: Pending?
    var confirmForget: Bool
    var regions: [Region]
    var region: String
    var tiers: [Tier]
    var tier: String
    var price: String
    var vps: [Vps]
    var vpsId: String

    init(_ o: [String: Any]) {
        let list = { (k: String) in (o[k] as? [[String: Any]]) ?? [] }
        step = looseString(o["step"])
        providers = list("providers").map { Provider(id: looseString($0["id"]), name: looseString($0["name"]), note: looseString($0["note"]), kind: looseString($0["kind"])) }
        provider = looseString(o["provider"])
        providerName = looseString(o["providerName"])
        kind = looseString(o["kind"])
        tokenUrl = looseString(o["tokenUrl"])
        tokenHelp = looseString(o["tokenHelp"])
        tokenMasked = looseString(o["tokenMasked"])
        buyUrl = looseString(o["buyUrl"])
        busy = looseString(o["busy"])
        error = looseString(o["error"])
        busyKey = looseString(o["busyKey"])
        busyVars = looseVars(o["busyVars"])
        errorKey = looseString(o["errorKey"])
        errorVars = looseVars(o["errorVars"])
        creating = o["creating"] as? Bool ?? false
        if let p = o["pending"] as? [String: Any] {
            let server = p["server"] as? [String: Any]
            pending = Pending(providerName: looseString(p["providerName"]), sent: p["sent"] as? Bool ?? false,
                              serverName: looseString(server?["name"]).isEmpty ? looseString(server?["id"]) : looseString(server?["name"]),
                              same: p["same"] as? Bool ?? false, blocked: looseString(p["blocked"]), consoleUrl: looseString(p["consoleUrl"]))
        }
        confirmForget = o["confirmForget"] as? Bool ?? false
        regions = list("regions").map { Region(id: looseString($0["id"]), label: looseString($0["label"])) }
        region = looseString(o["region"])
        tiers = list("tiers").map { Tier(id: looseString($0["id"]), label: looseString($0["label"]), note: looseString($0["note"]), price: looseString($0["price"]), available: $0["available"] as? Bool ?? false, sizeLabel: looseString($0["sizeLabel"]), instead: looseString($0["instead"]), place: looseString($0["place"])) }
        tier = looseString(o["tier"])
        price = looseString(o["price"])
        vps = list("vps").map { Vps(id: looseString($0["id"]), hostname: looseString($0["hostname"]), plan: looseString($0["plan"]), spec: looseString($0["spec"]), ip: looseString($0["ip"]), specKey: looseString($0["specKey"]), specVars: looseVars($0["specVars"])) }
        vpsId = looseString(o["vpsId"])
    }
}

/// phonesetup.cjs `texts`: the setup wizard's texts for a server Dreamshift does not rent (S6–S9). English; the app
/// translates the steps.
struct SetupTexts: Equatable {
    struct Provider: Equatable, Identifiable {
        var id, name, place, url, kind, field, plan, fw: String
        /// Listed after the main ones (the desktop's "more").
        var more: Bool
        /// The company's 3 or 4 short steps (English, filled in).
        var steps: [String]
        /// What to paste: the cloud-config, the script or the script's one line.
        var userData: String
        var prompt: String
    }

    var providers: [Provider]
    /// The one command for a server the person has (S8).
    var line: String
    /// The prompt for a coding agent (S9).
    var prompt: String

    init(_ o: [String: Any]) {
        providers = ((o["providers"] as? [[String: Any]]) ?? []).map {
            Provider(id: looseString($0["id"]), name: looseString($0["name"]), place: looseString($0["where"]), url: looseString($0["url"]),
                     kind: looseString($0["kind"]), field: looseString($0["field"]), plan: looseString($0["plan"]), fw: looseString($0["fw"]),
                     more: $0["more"] as? Bool ?? false, steps: (($0["steps"] as? [Any]) ?? []).map { looseString($0) },
                     userData: looseString($0["userData"]), prompt: looseString($0["prompt"]))
        }
        line = looseString(o["line"])
        prompt = looseString(o["prompt"])
    }
}

/// setupclaim.cjs `viewOf`: the setup being watched.
struct WatchState: Equatable {
    struct Step: Equatable, Identifiable { var id, label, status, text: String }
    struct Server: Equatable { var ip, meshHost, providerName: String }
    struct Fix: Equatable { var name, text, ports: String }

    var phase: String
    var title: String
    var body: String
    var steps: [Step]
    var server: Server?
    var fix: Fix?
    var log: [String]
    var error: String

    init(_ o: [String: Any]) {
        phase = looseString(o["phase"])
        title = looseString(o["title"])
        body = looseString(o["body"])
        steps = ((o["steps"] as? [[String: Any]]) ?? []).map { Step(id: looseString($0["id"]), label: looseString($0["label"]), status: looseString($0["status"]), text: looseString($0["text"])) }
        if let s = o["server"] as? [String: Any] { server = Server(ip: looseString(s["ip"]), meshHost: looseString(s["meshHost"]), providerName: looseString(s["providerName"])) }
        if let f = o["fix"] as? [String: Any] { fix = Fix(name: looseString(f["name"]), text: looseString(f["text"]), ports: looseString(f["ports"])) }
        log = ((o["log"] as? [Any]) ?? []).map { looseString($0) }
        error = looseString(o["error"])
    }

    var doneSteps: Int { steps.filter { $0.status == "done" }.count }
    /// "Copy for my agent" is offered when the setup stopped or the firewall needs a fix.
    var needsHelp: Bool { phase == "failed" || fix != nil }
}
