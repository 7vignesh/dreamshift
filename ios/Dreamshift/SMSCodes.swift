import AppIntents
import LocalAuthentication
import Security
import SwiftUI
import UserNotifications

/// SMS codes for agents (server/smscode.ts, tool `sms_code`). iOS lets no app read SMS, so a code gets here in one of
/// two ways:
/// 1. A Shortcuts automation (Automation › Message › "Message contains Code / TAN / Bestätigung", Run Immediately)
///    runs `KeepSMSCodeIntent` with the message and its sender. The intent keeps only the code and the sender, on this
///    iPhone, for 10 minutes (`SMSInbox`); nothing leaves the phone.
/// 2. The code field of a request (`textContentType(.oneTimeCode)`): iOS offers the SMS code above the keyboard.
/// Only when an agent asked for a code and the person sends it here with Face ID does the code go to Dreamshift, for
/// that one request (`/api/vault/sms/<id>/approve`, phone listener only).

// MARK: - The code inside a message

enum SMSCode {
    /// The likeliest code in an SMS: digits (4–8, also "123 456" / "123-456") right after a word like Code, TAN or
    /// Bestätigung; else the first such number that is no date, amount or phone number.
    static func extract(_ text: String) -> String? {
        let t = text.replacingOccurrences(of: "\u{00A0}", with: " ")
        let num = #"(\d{3,4}[ -]\d{3,4}|\d{4,8})"#
        let key = #"(?i)(?<!\p{L})(\p{L}*code|(?:sms|m|push|i|chip|photo)?tan|(?:e|m)?pin|passcode|kennwort|bestätigung\p{L}*|best\.-?code|verification|sicherheitscode|einmal\p{L}*)(?!\p{L})\D{0,40}?"#
        if let m = t.range(of: key + num, options: .regularExpression) {
            let s = String(t[m])
            if let n = s.range(of: num + "$", options: .regularExpression) { return clean(String(s[n])) }
        }
        // A number standing alone (no amount, date, time or long phone number around it).
        // (A group of a phone number, "30 0000 0000", is no code either.)
        let pattern = #"(?<![\d.,:/+€$])(?<!\d[ -])"# + num + #"(?![\d.,:/€$%])(?![ -]\d)"#
        guard let re = try? NSRegularExpression(pattern: pattern) else { return nil }
        let ns = t as NSString
        for m in re.matches(in: t, range: NSRange(location: 0, length: ns.length)) {
            let c = clean(ns.substring(with: m.range(at: 1)))
            if (4 ... 8).contains(c.count) { return c }
        }
        return nil
    }

    static func clean(_ s: String) -> String { s.filter { $0.isNumber || $0.isLetter } }
}

// MARK: - Kept codes (this iPhone only, 10 minutes)

struct KeptCode: Codable, Equatable {
    var code: String
    var sender: String?
    var at: Date
}

/// The codes the automation handed over, in the Keychain of this device only (readable after the first unlock, so the
/// intent can write while the phone is locked), never synced, gone after 10 minutes or once sent.
enum SMSInbox {
    static let keep: TimeInterval = 10 * 60
    private static let service = "dev.taskdesk.sms", account = "codes"

    static func all(now: Date = Date()) -> [KeptCode] {
        let q: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: account, kSecReturnData as String: true]
        var out: CFTypeRef?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let d = out as? Data,
              let list = try? JSONDecoder().decode([KeptCode].self, from: d) else { return [] }
        return list.filter { now.timeIntervalSince($0.at) < keep }.sorted { $0.at > $1.at }
    }

    static func add(_ c: KeptCode) {
        save(Array(([c] + all()).prefix(5)))
    }

    static func remove(_ code: String) { save(all().filter { $0.code != code }) }

    /// The newest code that came after the request (or up to 2 min before it: the agent asks right after the SMS).
    static func newest(after: Date) -> KeptCode? { all().first { $0.at > after.addingTimeInterval(-120) } }

    private static func save(_ list: [KeptCode]) {
        let base: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: account]
        SecItemDelete(base as CFDictionary)
        guard !list.isEmpty, let d = try? JSONEncoder().encode(list) else { return }
        var add = base
        add[kSecValueData as String] = d
        add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        SecItemAdd(add as CFDictionary, nil)
    }
}

// MARK: - The intent the Shortcuts automation runs

// Kept minimal on purpose: with a description, parameter descriptions, a parameter summary or isDiscoverable,
// Xcode Cloud's "Preparing build for App Store Connect" step fails (Xcode 27.2, 01.12.2026, builds 1194–1199).
struct KeepSMSCodeIntent: AppIntent {
    static var title: LocalizedStringResource = "Keep SMS Code for Dreamshift" // i18n-ignore: the name the setup steps point to
    static var openAppWhenRun = false

    @Parameter(title: "Message") // i18n-ignore: AppIntent metadata (LocalizedStringResource)
    var message: String

    @Parameter(title: "Sender") // i18n-ignore: AppIntent metadata (LocalizedStringResource)
    var sender: String?

    func perform() async throws -> some IntentResult {
        guard let code = SMSCode.extract(message) else { return .result() }
        let from = sender?.trimmingCharacters(in: .whitespacesAndNewlines)
        SMSInbox.add(KeptCode(code: code, sender: from?.isEmpty == false ? from : nil, at: Date()))
        await Self.tellIfAsked(from: from)
        return .result()
    }

    /// An agent waits for a code right now: a notification that opens the request (one tap + Face ID). Nothing about
    /// the code goes to Dreamshift here; it only reads its open requests.
    private static func tellIfAsked(from: String?) async {
        guard let pairing = Pairing.load(), let data = try? await API(pairing: pairing).send("/api/vault", timeout: 8),
              let o = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let open = (o["sms"] as? [[String: Any]])?.first(where: { $0["state"] as? String == "pending" }) else { return }
        let c = UNMutableNotificationContent()
        c.title = tr("Send the SMS code to {site}?", ["site": open["site"] as? String ?? tr("the agent")])
        c.body = (from.map { tr("From {sender}.", ["sender": $0]) + " " } ?? "") + (open["reason"] as? String ?? "")
        c.sound = .default
        c.interruptionLevel = .timeSensitive
        c.userInfo = ["open": "vault"]
        try? await UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: "sms-\(open["id"] as? String ?? "")", content: c, trigger: nil))
    }
}

// MARK: - Requests on the Passwords page

struct SMSRequest: Codable, Identifiable {
    var id: String
    var taskId: String
    var taskTitle: String
    var reason: String
    var site: String
    var host: String
    var from: String?
    var state: String
    var createdAt: Double
    var decidedAt: Double?
    var sender: String?
    var until: Double
}

/// The open SMS code requests (code field + Send with Face ID / Deny), the last ones, and how to set up the automation.
struct SMSSections: View {
    @EnvironmentObject var store: Store
    let requests: [SMSRequest]
    let reload: () async -> Void
    @State private var codes: [String: String] = [:]
    @State private var senders: [String: String] = [:]
    @State private var auto: Set<String> = []
    @State private var busy: String?
    @State private var note: (ok: Bool, text: String)?
    @State private var showSetup = false
    @FocusState private var focus: String?

    var body: some View {
        let open = requests.filter { $0.state == "pending" }
        if !open.isEmpty {
            Section {
                ForEach(open) { r in row(r) }
                if let note { ResultLabel(text: note.text, ok: note.ok) }
            } header: { Text(tr("Asks for an SMS code")) } footer: {
                Text(tr("The code goes to Dreamshift only for this request, once, and is typed into the agent's tab; the agent never sees it."))
            }
        }
        Section {
            let past = requests.filter { $0.state != "pending" }.prefix(5)
            ForEach(Array(past)) { r in
                VStack(alignment: .leading, spacing: 2) {
                    Text("\(r.site): \(stateText(r))").font(.subheadline) // i18n-ignore
                    Text("\(r.taskTitle) · \(Date(timeIntervalSince1970: r.createdAt / 1000).formatted(Date.FormatStyle(date: .omitted, time: .shortened).locale(L10n.shared.locale)))").font(.caption).foregroundStyle(.secondary) // i18n-ignore
                }
            }
            Button { showSetup.toggle() } label: { Label(showSetup ? tr("Hide the setup") : tr("Set up the Shortcuts automation"), systemImage: "gearshape.2") }
            if showSetup { setup }
        } header: { Text(tr("SMS codes")) } footer: {
            Text(tr("Agents can ask for a code that comes by SMS (smsTAN, bank TAN, sign-in code). With the automation the code is ready here when you open the request; without it, tap the code iOS suggests above the keyboard."))
        }
        .onAppear { fill(open) }
        .onChange(of: requests.map(\.id)) { _, _ in fill(requests.filter { $0.state == "pending" }) }
        // A code the automation keeps while this page is open (the intent runs in the app): into the field at once.
        .onReceive(Timer.publish(every: 1.5, on: .main, in: .common).autoconnect()) { _ in fill(requests.filter { $0.state == "pending" }) }
    }

    private var setup: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(tr("1. Shortcuts › Automation › + › Message."))
            Text(tr("2. Message Contains: Code. Choose Run Immediately, then Next. (Add one more automation each for TAN and Bestätigung.)"))
            Text(tr("3. New Blank Automation › add the action “Keep SMS Code for Dreamshift”."))
            Text(tr("4. Message: Shortcut Input › Content. Sender: Shortcut Input › Sender. Done."))
            Text(tr("The code stays on this phone for 10 minutes and goes to Dreamshift only when you send it here with {biometry}.", ["biometry": Biometry.name])).foregroundStyle(.secondary)
        }
        .font(.footnote)
    }

    private func row(_ r: SMSRequest) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(tr("Code for {site}", ["site": r.site])).font(.subheadline.weight(.semibold))
            Text(r.reason).font(.subheadline)
            Text(r.taskTitle + (r.from.map { " · " + tr("SMS from {sender}", ["sender": $0]) } ?? "")).font(.caption).foregroundStyle(.secondary) // i18n-ignore
            if let s = senders[r.id] { Label(tr("From the SMS of {sender}", ["sender": s]), systemImage: "message").font(.caption).foregroundStyle(.secondary) }
            TextField(tr("Code from the SMS"), text: Binding(get: { codes[r.id] ?? "" }, set: { codes[r.id] = $0; auto.remove(r.id) }))
                .textContentType(.oneTimeCode)
                .keyboardType(.numberPad)
                .font(.title3.monospacedDigit())
                .focused($focus, equals: r.id)
                .padding(8)
                .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 8))
            HStack {
                Button {
                    Task { await approve(r) }
                } label: {
                    Label(tr("Send with {biometry}", ["biometry": Biometry.name]), systemImage: Biometry.name == "Touch ID" ? "touchid" : "faceid")
                }
                .buttonStyle(InkButtonStyle())
                .shimmer(busy == r.id)
                .disabled(busy != nil || SMSCode.clean(codes[r.id] ?? "").count < 3)
                Spacer()
                Button(tr("Deny"), role: .destructive) { Task { await deny(r) } }.buttonStyle(.bordered).disabled(busy != nil)
            }
        }
        .padding(.vertical, 4)
    }

    /// Prefills each open request with the newest kept code; with none, the field gets the keyboard (iOS suggestion).
    private func fill(_ open: [SMSRequest]) {
        for r in open where (codes[r.id] ?? "").isEmpty {
            if let k = SMSInbox.newest(after: Date(timeIntervalSince1970: r.createdAt / 1000)) {
                codes[r.id] = k.code
                if let s = k.sender { senders[r.id] = s }
                auto.insert(r.id)
            }
        }
        if focus == nil, let first = open.first(where: { (codes[$0.id] ?? "").isEmpty }) { focus = first.id }
    }

    private func approve(_ r: SMSRequest) async {
        guard let api = store.api else { return }
        let code = SMSCode.clean(codes[r.id] ?? "")
        busy = r.id
        defer { busy = nil }
        guard let n = await ApproveActions.sms(api: api, r, code: code, typed: !auto.contains(r.id), sender: senders[r.id]) else { return }
        Haptics.decided(ok: n.ok)
        if n.ok { codes[r.id] = nil }
        note = n
        await reload()
    }

    private func deny(_ r: SMSRequest) async {
        guard let api = store.api else { return }
        do { _ = try await api.send("/api/vault/sms/\(r.id)/deny", method: "POST", body: [:], timeout: 20) } catch { note = (false, error.localizedDescription) }
        await reload()
    }

    private func stateText(_ r: SMSRequest) -> String {
        switch r.state {
        case "approved": return r.sender.map { tr("sent (SMS from {sender}), waits to be typed", ["sender": $0]) } ?? tr("sent, waits to be typed")
        case "used": return tr("sent and typed")
        case "denied": return tr("denied")
        default: return tr("ran out")
        }
    }
}
