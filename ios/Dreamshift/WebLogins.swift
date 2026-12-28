import CryptoKit
import Foundation
import LocalAuthentication
import Security
import SwiftUI

/// Website logins from 1Password (server/sitelogins.ts, docs/logins.md). Agents in the server browser ask Dreamshift to
/// fill a login; vaults "on request" need an approval here. Their service-account tokens are stored on the server only
/// sealed to a P-256 key in this iPhone's Secure Enclave (server/sealed.ts: ECDH, HKDF-SHA256, AES-GCM). Approve opens
/// them after Face ID and hands them over for that one request: Dreamshift fetches the approved site's login(s) with them
/// and drops the tokens; only those logins stay in its memory for the approval's time.
enum LoginsKey {
    /// Makes (or reuses) this phone's key and sends its public half, signed with the guard key (Face ID): from then on the
    /// server counts this phone as set up (Your devices › Phone, Website logins › Set up). Returns the public key.
    static func publish(api: API, replace: Bool) async throws -> String {
        let pub = try (replace ? nil : existing()) ?? make()
        let text = keyText(pub)
        _ = try MacGuardKey.publicKey()
        let signature = try await MacGuardKey.sign(text, reason: tr("Set up website logins on this phone"))
        _ = try await api.send("/api/vault/logins/key", method: "POST", body: ["publicKey": pub, "text": text, "signature": signature, "replace": replace], timeout: 20)
        return pub
    }

    private static let service = KeychainNames.webLogins
    private static let account = "secure-enclave-key"

    private static func blob() -> Data? { KeychainNames.data(service, account: account) }
    /// The Secure Enclave key's blob for the AutoFill extension (PasswordShared.swift): usable only on this phone, only
    /// after Face ID.
    static func secureEnclaveBlob() -> Data? { blob() }

    /// The public key (x9.63, base64), or nil before the setup.
    static func existing() -> String? {
        guard let b = blob(), let k = try? SecureEnclave.P256.KeyAgreement.PrivateKey(dataRepresentation: b) else { return nil }
        return k.publicKey.x963Representation.base64EncodedString()
    }

    /// Makes the key (Face ID guards every use of it) and returns its public half.
    static func make() throws -> String {
        guard SecureEnclave.isAvailable else { throw MacGuardKey.Failure.noSecureEnclave }
        var err: Unmanaged<CFError>?
        guard let access = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleWhenUnlockedThisDeviceOnly, [.privateKeyUsage, .userPresence], &err) else { throw MacGuardKey.Failure.keychain(-1) }
        let k = try SecureEnclave.P256.KeyAgreement.PrivateKey(accessControl: access)
        KeychainNames.delete(service, account: account)
        let add: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: account, kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly, kSecValueData as String: k.dataRepresentation]
        let s = SecItemAdd(add as CFDictionary, nil)
        guard s == errSecSuccess else { throw MacGuardKey.Failure.keychain(s) }
        return k.publicKey.x963Representation.base64EncodedString()
    }

    /// The code to compare with the Mac's setup: 16 hex characters of the key's SHA-256 (server/sealed.ts keyCode),
    /// computed here from this iPhone's own key, never taken from the server.
    static func code(_ publicKey: String) -> String {
        guard let d = Data(base64Encoded: publicKey) else { return "" }
        let hex = SHA256.hash(data: d).map { String(format: "%02X", $0) }.joined()
        return stride(from: 0, to: 16, by: 4).map { i in String(hex.dropFirst(i).prefix(4)) }.joined(separator: "-")
    }

    /// What the Mac guard key signs, so the Mac's setup can trust this key: {"key":…,"kind":"logins-key","v":1}.
    static func keyText(_ publicKey: String) -> String {
        let o: [String: Any] = ["v": 1, "kind": "logins-key", "key": publicKey]
        return String(data: (try? JSONSerialization.data(withJSONObject: o, options: [.sortedKeys])) ?? Data(), encoding: .utf8) ?? ""
    }

    /// Seals a token to a key (the Mac's logins key, or this phone's own), the ECIES of server/sealed.ts (`Sealing`),
    /// for one purpose: `release` for an on-request token, `keep` for a token this phone keeps for itself.
    static func seal(_ token: String, to recipient: String, _ purpose: SealPurpose, person: String, vault: String) throws -> SealedToken {
        guard let rData = Data(base64Encoded: recipient) else { throw APIError.http(0, tr("Not a key.")) }
        let rpk = try P256.KeyAgreement.PublicKey(x963Representation: rData)
        let s = try Sealing.seal(Data(token.utf8), to: rpk, purpose, person: person, vault: vault)
        return SealedToken(v: Sealing.version, epk: s.epk.base64EncodedString(), box: s.box.base64EncodedString(), kid: code(recipient))
    }

    /// What the Mac guard key signs to add the paired Mac's logins key: {"key":…,"kind":"logins-mac-key","v":1}
    /// (server/sitelogins.ts setMacKey; MacView.swift does it right after the pairing).
    static func macKeyText(_ publicKey: String) -> String {
        let o: [String: Any] = ["v": 1, "kind": "logins-mac-key", "key": publicKey]
        return String(data: (try? JSONSerialization.data(withJSONObject: o, options: [.sortedKeys, .withoutEscapingSlashes])) ?? Data(), encoding: .utf8) ?? ""
    }

    /// Opens one sealed token for exactly this purpose (the context has passed Face ID already): an on-request token
    /// only as `release`, this phone's own token only as `keep`. A box made for the other purpose does not open.
    static func open(_ s: SealedToken, _ purpose: SealPurpose, person: String, vault: String, context: LAContext) throws -> String {
        // Sealed to another iPhone's key (a new iPhone, or "Use this iPhone" since): say so, not a CryptoKit error.
        if let mine = existing().map(code), s.kid != mine { throw otherKey(vault) }
        let data: Data
        do { data = try openBox(s, purpose, person: person, vault: vault, context: context) } catch is CryptoKitError { throw otherKey(vault) }
        guard let token = String(data: data, encoding: .utf8) else { throw APIError.http(0, tr("A sealed token is damaged.")) }
        return token
    }

    /// The vault's access was made for another iPhone's key. The paired Mac hands it to this iPhone by itself within a
    /// few minutes while it is online (companion mode, server/itemsonmac.ts items-share).
    static func otherKey(_ vault: String) -> Error {
        APIError.http(0, tr("“{vault}” is not handed to this phone yet: it still opens only on the phone it was set up with. Keep your computer on with Dreamshift running for a few minutes; it hands the vault over by itself. Then approve again. (A vault without a computer copy needs its setup again on this phone.)", ["vault": vault]))
    }

    /// Checks an item read from 1Password here against the signed item: the id, the title, and a login's own host
    /// (or a card's last 4), as the text names them. Returns its secrets.
    static func checked(_ got: [String: Any], _ item: SignedItem, card: Bool) throws -> [String: Any] {
        let meta = got["meta"] as? [String: Any] ?? [:]
        let hosts = meta["hosts"] as? [String] ?? []
        let isCard = got["kind"] as? String == "card"
        let same: Bool
        if let l = item.last4 { same = card && isCard && meta["last4"] as? String == l } else { same = !isCard && item.itemHost.map { hosts.contains($0) } == true }
        guard meta["id"] as? String == item.id, !item.title.isEmpty, meta["title"] as? String == item.title, same, let secrets = got["secrets"] as? [String: Any] else {
            throw APIError.http(0, tr("“{title}” does not match the login in 1Password. Nothing was sent.", ["title": item.title]))
        }
        return secrets
    }

    /// A vault's slug from its name (server/onepass.ts slugOf): lower case, compatibility-decomposed, every run of other
    /// characters one "-". The sealed box's AAD names the slug, so a vault name the server shows must have it.
    static func slugOf(_ name: String) -> String {
        var out = ""
        for u in name.lowercased().decomposedStringWithCompatibilityMapping.unicodeScalars {
            if (0x300...0x36F).contains(u.value) { continue } // accents drop (onepass.ts slugOf: privat-geschutzt)
            if (97...122).contains(u.value) || (48...57).contains(u.value) { out.unicodeScalars.append(u) } else if !out.hasSuffix("-") { out += "-" }
        }
        while out.hasPrefix("-") { out.removeFirst() }
        while out.hasSuffix("-") { out.removeLast() }
        let s = String(out.prefix(40))
        return s.isEmpty ? "vault" : s
    }

    private static func openBox(_ s: SealedToken, _ purpose: SealPurpose, person: String, vault: String, context: LAContext) throws -> Data {
        guard let b = blob() else { throw MacGuardKey.Failure.keychain(errSecItemNotFound) }
        let priv = try SecureEnclave.P256.KeyAgreement.PrivateKey(dataRepresentation: b, authenticationContext: context)
        return try Sealing.open(v: s.v, epk: s.epk, box: s.box, recipient: priv.publicKey.x963Representation, purpose, person: person, vault: vault) { try priv.sharedSecretFromKeyAgreement(with: $0) }
    }
}

/// The text the phone signs (server/itemlogins.ts releaseText / changeText, v2) holds everything the request shows: the
/// card is drawn from it alone, so what the person sees is what Face ID signs (and what the Mac checks and runs).
struct SignedItem: Codable { var vault: String; var id: String; var title: String; var host: String; var itemHost: String?; var last4: String? }
/// A signed item as one line: title, a card's last 4.
func itemLabel(_ i: SignedItem) -> String {
    guard let l = i.last4 else { return i.title }
    return "\(i.title) •••• \(l)"
}
struct ShownVault: Codable { var name: String; var account: String }
struct ShownCard: Codable { var amount: String; var submit: Bool }
struct ShownBefore: Codable { var title: String; var url: String?; var username: String? }
struct Shown: Codable {
    var v: Int
    var kind: String
    var id: String
    var rev: Int
    var person: String
    var task: String
    var reason: String
    var minutes: Int?
    var sites: [String]?
    var vaults: [String: ShownVault]
    var items: [SignedItem]?
    var card: ShownCard?
    var change: String?
    var before: ShownBefore?
    func vaultName(_ slug: String) -> String { vaults[slug]?.name ?? slug }
}
/// What the phone signs: the byte 0xFF, this prefix and the text (server/itemlogins.ts shownText). Builds before it
/// signed any string the server sent; a Swift string is valid UTF-8 and never holds 0xFF, so the Mac takes none of those.
let shownPrefix = "taskdesk-logins/shown/v2\n"
func shownBytes(_ text: String) -> Data { Data([0xFF]) + Data((shownPrefix + text).utf8) }

/// A signed change as lines, old → new (server/itemlogins.ts changeLines; never a secret: the text holds only hashes).
enum ShownChange {
    static func lines(_ s: Shown) -> [String]? {
        guard let data = s.change?.data(using: .utf8), let c = try? JSONSerialization.jsonObject(with: data) as? [String: Any], let op = c["op"] as? String, let vault = c["vault"] as? String else { return nil }
        let f = c["fields"] as? [String: Any] ?? [:]
        let pw: String? = f["generate"] as? Bool == true ? tr("a new generated password") : (f["passwordSha256"] != nil || f["password"] != nil) ? tr("the password the agent gives") : nil
        let otp = f["otpSha256"] != nil || f["otp"] != nil
        let dash = { (v: String) in v.isEmpty ? "–" : v }
        func row(_ label: String, _ now: String?, _ was: String? = nil) -> String? {
            guard let now else { return nil }
            if let was, was != now { return "\(label): \(dash(was)) → \(dash(now))" }
            return "\(label): \(dash(now))"
        }
        let title = f["title"] as? String, url = f["url"] as? String, user = f["username"] as? String
        let notes = f["notes"] != nil
        if op == "create" {
            return [tr("New login in {vault}", ["vault": s.vaultName(vault)]), row(tr("Title"), title), row(tr("Website"), url), row(tr("Username"), user), pw.map { tr("Password: {password}", ["password": $0]) }, otp ? tr("One-time code: set") : nil, notes ? tr("Notes: set") : nil].compactMap { $0 }
        }
        guard let item = c["item"] as? String else { return nil }
        let name = s.before.map { "“\($0.title)”" } ?? item
        if op == "delete" {
            let archive = c["archive"] as? Bool ?? true
            return [archive ? tr("Archive {name} in {vault} (it can be restored from the archive)", ["name": name, "vault": s.vaultName(vault)]) : tr("Delete {name} in {vault} (30 days in Recently Deleted)", ["name": name, "vault": s.vaultName(vault)])]
        }
        if op == "move" {
            guard let to = c["to"] as? String else { return nil }
            return [tr("Move {name} from {vault} to {to}", ["name": name, "vault": s.vaultName(vault), "to": s.vaultName(to)])]
        }
        guard op == "edit" else { return nil }
        return [tr("Change {name} in {vault}", ["name": name, "vault": s.vaultName(vault)]), row(tr("Title"), title, s.before?.title), row(tr("Website"), url, s.before?.url), row(tr("Username"), user, s.before?.username), pw.map { tr("Password: {password}", ["password": $0]) }, otp ? tr("One-time code: new") : nil, notes ? tr("Notes: new") : nil].compactMap { $0 }
    }
}

struct SealedToken: Codable { var v: Int; var epk: String; var box: String; var kid: String }
struct LoginFill: Codable { var at: Double; var item: String; var site: String; var kind: String; var status: String; var taskTitle: String? }
struct LoginItemRef: Codable { var vault: String; var id: String?; var title: String; var host: String }
struct LoginGrantItem: Codable, Identifiable {
    var id: String
    var taskId: String?
    var taskTitle: String
    var reason: String
    var sites: [String]
    var items: [LoginItemRef]
    var vaults: [String]
    var vaultNames: [String: String]?
    var minutes: Int
    var state: String
    var rev: Int?
    var until: Double?
    var error: String?
    var fills: [LoginFill]
    var sealed: [String: SealedToken?]?
    /// "card": one card fill (server/cardfill.ts), with the amount the agent named and whether it presses pay.
    var kind: String?
    var amount: String?
    var submit: Bool?
    /// One item per approval (server/itemlogins.ts): this phone's sealed tokens of the request's item vaults by slug
    /// (it reads or changes the items itself with them, OnePassword.swift), the text it shows and signs, and for a
    /// change the values the text names only by hash (a password the agent gave, a one-time-code secret).
    var itemTokens: [String: SealedToken]?
    var changeSecrets: [String: String]?
    var signText: String?
    var lines: [String]?
    /// A sealed connector's sign-in (ConnMint.swift): this phone refreshes it itself and hands over only the access token.
    var mint: LoginMint?
    /// Later in the approval: the server asks this phone to refresh again without asking Face ID.
    var remint: Bool?
    /// The signed text, read here (v2 only, this request only): the only source of what the card shows for it.
    var shown: Shown? {
        guard let t = signText, let s = try? JSONDecoder().decode(Shown.self, from: Data(t.utf8)), s.v == 2, s.id == id, s.rev == (rev ?? 1) else { return nil }
        return s
    }
    /// The vaults whose whole token this approval opens (on-request vaults). A name that does not fit the slug the
    /// sealed box is bound to (a vault renamed after its setup keeps its slug) is shown with that slug.
    var opens: [String] {
        (sealed ?? [:]).keys.sorted().map { slug in
            guard let n = vaultNames?[slug], !n.isEmpty else { return slug }
            return LoginsKey.slugOf(n) == slug ? n : "\(n) (\(slug))"
        }
    }
}
/// `manager`: onepassword, bitwarden, keepassxc, or taskdesk (Dreamshift's own vaults, listed under Your vaults instead).
struct LoginVaultInfo: Codable, Identifiable { var slug: String; var name: String; var account: String?; var tier: String; var items: Int?; var indexedAt: Double?; var sealedTo: String?; var manager: String?; var id: String { slug } }
struct LoginKeyInfo: Codable { var publicKey: String; var code: String }
/// A computer set up for passwords: `platform` mac, windows or linux and `presence` touchid, hello or dialog (how it
/// asks; ComputerCheck in MacGuard.swift). Older servers send neither: a Mac with Touch ID.
struct LoginMacInfo: Codable { var publicKey: String; var host: String; var label: String?; var code: String; var platform: String?; var presence: String? }
/// The pairing covered a Mac logins key the server does not have yet (MacView.swift adds it with Face ID).
struct LoginMacToAdd: Codable { var host: String; var label: String? }
/// A computer with a new, safer key (the security switch, web/bindswitch.ts) that waits for this phone to link it again.
struct LoginRelink: Codable { var host: String; var label: String?; var mac: String? }
struct WebLoginsPage: Codable {
    var person: String
    var minutes: Int
    var key: LoginKeyInfo?
    var mac: LoginMacInfo?
    /// Every computer set up for passwords (several Macs, PCs, Linux desktops); older servers send only `mac`.
    var computers: [LoginMacInfo]?
    var macToAdd: LoginMacToAdd?
    /// A computer to link again after its security switch (server sitelogins.ts relinkOf): Your computer asks by itself.
    var relink: LoginRelink?
    /// This iPhone's own sealed copy of each on-request token, to seal to the paired Mac's logins key (MacView.swift).
    var macSeal: [String: SealedToken?]?
    /// This iPhone's keep copy of each Dreamshift vault the linked computer has none of yet: sealed to the computer here,
    /// so both devices show and open the same vaults (MacView.swift addMacLogins, server/pwstore.ts macKeepNeeds).
    var macKeep: [String: SealedToken?]?
    /// The approvals whose opened connector sign-in this phone keeps for a refresh later (server connseal.ts
    /// mintHolds): MintHolder drops everything else it holds. nil from a server before it sent the list.
    var hold: [String]?
    var vaults: [LoginVaultInfo]
    var grants: [LoginGrantItem]
    var fills: [LoginFill]?
    /// This iPhone's own token copies of item vaults (sealed to its key): it reads their lists itself with them and
    /// sends them (while the Mac is offline, or without a Mac).
    var listTokens: [String: SealedToken]?
    /// The vaults this iPhone holds a token for (item and free): it reads and changes them itself.
    var phoneVaults: [String]?
    /// A Mac is paired (companion mode): the Mac sets vaults up and hands this iPhone its copies by itself.
    var paired: Bool?
}

/// What this iPhone kept of each vault's items since its last list (versions, titles, sites, usernames; never a
/// secret), so a new list reads only new or changed items (family accounts allow 1,000 reads a day).
enum KnownLists {
    private static var file: URL {
        let dir = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir.appendingPathComponent("logins-known.json")
    }
    private static func all() -> [String: Any] {
        guard let d = try? Data(contentsOf: file), let o = try? JSONSerialization.jsonObject(with: d) as? [String: Any] else { return [:] }
        return o
    }
    static func of(_ person: String, _ slug: String) -> [String: Any] { (all()[person] as? [String: Any])?[slug] as? [String: Any] ?? [:] }
    static func set(_ person: String, _ slug: String, _ known: [String: Any]) {
        var a = all()
        var p = a[person] as? [String: Any] ?? [:]
        p[slug] = known
        a[person] = p
        if let d = try? JSONSerialization.data(withJSONObject: a) { try? d.write(to: file, options: [.atomic, .completeFileProtection]) }
    }
    static func drop(_ person: String, _ slug: String) {
        var a = all()
        var p = a[person] as? [String: Any] ?? [:]
        p.removeValue(forKey: slug)
        a[person] = p
        if let d = try? JSONSerialization.data(withJSONObject: a) { try? d.write(to: file, options: [.atomic, .completeFileProtection]) }
    }
}

/// The vaults this iPhone has seen as item vaults (and its own tokens of vaults it added), per person. Their tokens
/// stay on this phone: a website-login request that lists one in `sealed` is refused (ApproveActions.login), so a
/// hacked server cannot get an item vault's token released with one approval. Only ever grows (a slug that was an
/// item vault once stays refused here, also if a vault of that name comes back as on-request).
enum ItemVaults {
    private static var file: URL {
        let dir = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir.appendingPathComponent("item-vaults.json")
    }
    private static func all() -> [String: [String]] {
        guard let d = try? Data(contentsOf: file), let o = try? JSONSerialization.jsonObject(with: d) as? [String: [String]] else { return [:] }
        return o
    }
    static func has(_ person: String, _ slug: String) -> Bool { all()[person]?.contains(slug) == true }
    /// The first of `slugs` that must never leave this phone.
    static func refused(_ person: String, _ slugs: [String]) -> String? { slugs.first { has(person, $0) } }
    static func add(_ person: String, _ slugs: [String]) {
        var a = all()
        let had = a[person] ?? []
        let more = slugs.filter { !had.contains($0) }
        guard !more.isEmpty else { return }
        a[person] = had + Array(Set(more)).sorted()
        if let d = try? JSONSerialization.data(withJSONObject: a) { try? d.write(to: file, options: [.atomic, .completeFileProtection]) }
    }
    /// Remembers every item vault a page shows: the vaults of tier item, this phone's own list tokens and the item
    /// tokens of its requests.
    static func learn(_ page: WebLoginsPage) {
        add(page.person, page.vaults.filter { $0.tier == "item" }.map(\.slug) + Array((page.listTokens ?? [:]).keys) + page.grants.flatMap { Array(($0.itemTokens ?? [:]).keys) })
    }
}

extension SealedToken {
    var dict: [String: Any] { ["v": v, "epk": epk, "box": box, "kid": kid] }
}

/// Reads a vault's list with the SDK and sends it to Dreamshift (no secrets), keeping what it read for next time.
@MainActor
func sendList(api: API, person: String, slug: String, name: String, token: String) async throws -> (items: Int, failed: String?) {
    let r = try await OnePassword.shared.listing(token: token, vault: name, known: KnownLists.of(person, slug))
    let index = r["index"] as? [Any] ?? []
    _ = try await api.send("/api/vault/logins/list", method: "POST", body: ["vault": slug, "title": r["title"] as? String ?? "", "index": index, "cards": r["cards"] as? [Any] ?? []], timeout: 30)
    if let known = r["known"] as? [String: Any] { KnownLists.set(person, slug, known) }
    let failed = (r["failed"] as? String).flatMap { $0.isEmpty ? nil : $0 }
    return (index.count, failed)
}
/// /api/vault's `logins` part, read on its own so a part it cannot read never breaks the rest of the page.
struct LoginsEnvelope: Codable { var logins: WebLoginsPage? }

/// The website-logins part of Settings › Passwords and keys: the connected password managers (this iPhone's key and
/// their vaults), connecting one, then the requests (Approve with Face ID / Deny) and the approvals now (End now).
struct WebLoginsSections: View {
    @EnvironmentObject var store: Store
    let page: WebLoginsPage
    let reload: () async -> Void
    @State private var busy: String?
    @State private var note: (ok: Bool, text: String)?
    /// `-demoPwConnect onepassword|bitwarden|keepassxc` (simulator shots, scripts/ios-shots.sh pwguide): that Connect sheet open.
    @State private var adding = UserDefaults.standard.string(forKey: "demoPwConnect") == "onepassword"
    @State private var other: String? = UserDefaults.standard.string(forKey: "demoPwConnect").flatMap { $0 == "bitwarden" || $0 == "keepassxc" ? $0 : nil }
    @State private var removing: LoginVaultInfo?

    /// The connected password managers' vaults (Dreamshift's own vaults are under Your vaults).
    private var connected: [LoginVaultInfo] { page.vaults.filter { $0.manager != "taskdesk" } }

    var body: some View {
        if let note {
            Section { ResultLabel(text: note.text, ok: note.ok) }
        }
        Section {
            let mine = LoginsKey.existing()
            if let k = page.key {
                if mine != k.publicKey {
                    Text(tr("The server's key is not this phone's. On-request vaults only open on the phone that made the key.")).font(.caption).foregroundStyle(.red)
                    Button(tr("Use this phone (setup again on the computer)")) { Task { await setUp(replace: true) } }.disabled(busy != nil)
                }
            } else {
                Button { Task { await setUp(replace: false) } } label: {
                    Label(tr("Set up"), systemImage: "key").shimmer(busy == "key")
                }
                .disabled(busy != nil)
            }
            if page.key != nil, page.mac == nil, page.macToAdd != nil {
                // The Mac is set up only on Settings › Your computer (pairing adds its key; unpairing removes it).
                Text(tr("Open Settings › Your computer to let your computer approve too ({biometry} once).", ["biometry": Biometry.name])).font(.caption).foregroundStyle(.secondary)
            }
            if connected.isEmpty && page.key != nil { LabeledContent(tr("None connected"), value: tr("Optional")) }
            ForEach(connected) { v in
                // The manager's logo, the vault's name; on the right its logins and its level as icons (web Passwords.tsx).
                HStack(spacing: 8) {
                    if let app = PwApps.all.first(where: { $0.id == (v.manager == "bitwarden" ? "bitwarden" : v.manager == "keepassxc" ? "keepassxc" : "1password") }) {
                        PwAppLogo(app: app, size: 22).tipOnHold(app.name)
                    }
                    IconColWho(name: v.name, sub: v.items == nil && page.listTokens?[v.slug] != nil ? tr("list not read yet") : nil)
                    NumCell(n: v.items, symbol: "key", tip: plural("1 login", "{n} logins", v.items ?? 0), width: 40)
                    IconCell(symbol: v.tier == "free" ? LevelIcon.of("free") : LevelIcon.of("approval"),
                             tip: v.tier == "free" ? "\(tr("Fills at once")) · \(tr("Free: agents use these logins without asking you"))" : "\(tr("Needs your approval here")) · \(tr("On request: you approve on your phone or computer (fingerprint or face)"))")
                }
                // Removed here like on the web, also while a computer is paired (it forgets its token for it too).
                .swipeActions { Button(tr("Remove"), role: .destructive) { removing = v } }
            }
            if let lt = page.listTokens, !lt.isEmpty {
                // The lists come from the Mac too; this reads them here (for a Mac that is offline, or none).
                Button { Task { await syncLists() } } label: {
                    Label(tr("Read the lists from 1Password"), systemImage: "arrow.clockwise").shimmer(busy == "lists")
                }
                .disabled(busy != nil)
            }
            if let fills = page.fills, !fills.isEmpty {
                DisclosureGroup(tr("Fills from free vaults")) { fillRows(fills) }
            }
        } header: {
            Text(tr(SettingsTree.Passwords.connectedManagers))
                .sheet(isPresented: $adding) { AddVaultSheet(page: page, done: { msg in adding = false; note = msg; Task { await reload() } }).environmentObject(store) }
                .sheet(item: Binding(get: { other.map { OtherManager(id: $0) } }, set: { other = $0?.id })) { m in
                    OtherManagerSheet(manager: m.id, done: { msg in other = nil; if let msg { note = msg }; Task { await reload() } }).environmentObject(store)
                }
                .confirmationDialog(tr("Remove {name}?", ["name": removing?.name ?? ""]), isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } }), titleVisibility: .visible) {
                    Button(tr("Remove"), role: .destructive) { if let v = removing { Task { await remove(v) } } }
                } message: { Text(tr("Agents can no longer use its logins. The vault and its entries stay in your password manager.")) }
        } footer: {
            Text((page.paired == true ? tr("Agents in the server browser get logins from your password manager (1Password, Bitwarden or KeePassXC) without seeing them. Protected vaults open only with your approval: here with {biometry}, or on your computer (fingerprint or face); one approval covers that chat and site for {n} hours.", ["biometry": Biometry.name, "n": page.minutes / 60]) : tr("Agents in the server browser get logins from your password manager (1Password, Bitwarden or KeePassXC) without seeing them. Protected vaults open only with your approval: here with {biometry}; one approval covers that chat and site for {n} hours.", ["biometry": Biometry.name, "n": page.minutes / 60])) + (page.paired == true ? " " + tr("Your computer sets the vaults up and gives this phone its own access to them, so it works on its own while the computer is offline.") : ""))
        }
        // Connect a password manager, as on the web: 1Password (without a paired computer this phone adds the vault
        // itself with a service-account token; with one, the computer does), Bitwarden or KeePassXC (a vault that fills
        // at once: its credential goes straight to the server, which checks it and keeps it there).
        Section {
            if page.paired != true, page.key != nil, LoginsKey.existing() == page.key?.publicKey {
                Button { adding = true } label: { managerLabel("1password") }.disabled(busy != nil)
            } else if page.paired == true {
                LabeledContent { Text(tr("On your computer")) } label: { managerLabel("1password") }
            }
            Button { other = "bitwarden" } label: { managerLabel("bitwarden") }.disabled(busy != nil)
            Button { other = "keepassxc" } label: { managerLabel("keepassxc") }.disabled(busy != nil)
        } header: { Text(tr(SettingsTree.Passwords.connectManager)) } footer: {
            Text(page.paired == true ? tr("Your computer connects 1Password vaults (its Settings › Passwords and keys). Bitwarden and KeePassXC connect here too: a vault that fills at once.") : tr("Without a Mac, add the vaults here with a 1Password service-account token."))
        }
        let open = page.grants.filter { $0.state == "pending" }
        if !open.isEmpty {
            Section(tr("Asks for a website login")) { ForEach(open) { g in requestRow(g) } }
                // A task's "Approve with Face ID" (ApprovalsCard): this request's Face ID starts at once.
                .task(id: open.map(\.id).joined(separator: ",")) {
                    if let id = Push.shared.approveNow, let g = open.first(where: { $0.id == id }), busy == nil {
                        Push.shared.approveNow = nil
                        await approve(g)
                    }
                }
        }
        let active = page.grants.filter { $0.state == "active" }
        if !active.isEmpty {
            Section(tr("Website logins now")) { ForEach(active) { g in activeRow(g) } }
        }
    }

    /// Reads the lists of the vaults this iPhone holds a token for and sends them to Dreamshift (Face ID once).
    private func syncLists() async {
        guard let api = store.api, page.listTokens?.isEmpty == false else { return }
        busy = "lists"
        defer { busy = nil }
        let ctx = LAContext()
        do { try await ctx.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: tr("Read your website login lists from 1Password")) } catch { return }
        let r = await ApproveActions.syncLists(api: api, page: page, only: nil, ctx: ctx)
        note = (r.ok, r.lines.joined(separator: "\n"))
        await reload()
    }

    private func remove(_ v: LoginVaultInfo) async {
        guard let api = store.api else { return }
        do {
            _ = try await api.send("/api/vault/logins/remove", method: "POST", body: ["vault": v.slug], timeout: 20)
            KnownLists.drop(page.person, v.slug)
            // What is left to do in the password manager itself, as the web says it.
            switch v.manager ?? "onepassword" {
            case "onepassword": note = (true, tr("{name} removed. Delete its service account in 1Password too.", ["name": v.name]))
            case "bitwarden": note = (true, tr("{name} removed. Rotate the API key in Bitwarden too.", ["name": v.name]))
            default: note = (true, tr("{name} removed.", ["name": v.name]))
            }
        } catch { note = (false, error.localizedDescription) }
        removing = nil
        await reload()
    }

    private func vaultText(_ g: LoginGrantItem) -> String { g.vaults.map { g.vaultNames?[$0] ?? $0 }.joined(separator: ", ") }

    /// A password manager to connect: its logo, as its connected vaults show it, then its name (web Passwords.tsx).
    @ViewBuilder private func managerLabel(_ id: String) -> some View {
        if let app = PwApps.all.first(where: { $0.id == id }) {
            Label { Text(app.name) } icon: { PwAppLogo(app: app, size: 22) }
        }
    }

    private func requestRow(_ g: LoginGrantItem) -> some View {
        let shown = g.shown
        let lines = shown.flatMap { $0.kind == "logins-change" ? ShownChange.lines($0) : nil }
        // A change is approved only from its signed text; one the server sends without one cannot be shown truly.
        let cannot = g.kind == "change" && (shown == nil || lines == nil)
        return VStack(alignment: .leading, spacing: 8) {
            if let s = shown {
                // Everything from the signed text: what Face ID signs is what this shows.
                let sites = (s.sites ?? []).joined(separator: ", ")
                Text(s.kind == "logins-change" ? tr("Change in 1Password") : s.card != nil ? tr("Pay on {sites}", ["sites": sites]) + (s.card!.amount.isEmpty ? "" : " · \(s.card!.amount)") : sites).font(.subheadline.weight(.semibold))
                if s.kind == "logins-change" {
                    ForEach(Array((lines ?? []).enumerated()), id: \.offset) { n, l in
                        Text(l).font(n == 0 ? .callout : .caption).foregroundStyle(n == 0 ? .primary : .secondary)
                    }
                } else {
                    ForEach(Array((s.items ?? []).enumerated()), id: \.offset) { _, i in
                        Label("\(itemLabel(i)) · \(i.itemHost ?? i.host) · \(s.vaultName(i.vault))", systemImage: s.card != nil ? "creditcard" : "key").font(.caption)
                    }
                }
                Text(s.reason).font(.body)
                Text(s.kind == "logins-change" ? "\(s.task) · " + tr("your computer makes this change") : s.card != nil ? "\(s.task) · " + (s.card!.submit ? tr("one payment, Dreamshift presses pay") : tr("one payment")) : "\(s.task) · \((s.minutes ?? 120) / 60) h · " + tr("only these logins")).font(.caption).foregroundStyle(.secondary)
            } else if cannot {
                Text(tr("Change in 1Password")).font(.subheadline.weight(.semibold))
                Text(tr("This change cannot be shown as it would be signed. Update Dreamshift on the server, then look again.")).font(.caption).foregroundStyle(.red)
            } else {
                Text(g.kind == "card" ? tr("Pay on {sites}", ["sites": g.sites.joined(separator: ", ")]) + (g.amount.map { " · \($0)" } ?? "") : g.sites.joined(separator: ", ")).font(.subheadline.weight(.semibold))
                ForEach(Array(g.items.enumerated()), id: \.offset) { _, i in
                    Label("\(i.id == nil ? tr("Any login for {host}", ["host": i.host]) : i.title) · \(g.vaultNames?[i.vault] ?? i.vault)", systemImage: g.kind == "card" ? "creditcard" : "key").font(.caption) // i18n-ignore
                }
                Text(g.reason).font(.body)
                Text(g.kind == "card" ? "\(g.taskTitle) · " + (g.submit == true ? tr("one payment, Dreamshift presses pay") : tr("one payment")) : "\(g.taskTitle) · \(g.minutes / 60) h").font(.caption).foregroundStyle(.secondary)
            }
            if !g.opens.isEmpty {
                // An on-request vault hands its whole token over for the fetch: that is what Face ID opens here.
                Text(tr("Opens the vault token of {vaults} for this fetch", ["vaults": g.opens.joined(separator: ", ")])).font(.caption).foregroundStyle(.orange)
            }
            HStack {
                Button { Task { await approve(g) } } label: {
                    Label(tr("Approve"), systemImage: "faceid").frame(maxWidth: .infinity)
                }
                .buttonStyle(InkButtonStyle())
                .shimmer(busy == g.id)
                .disabled(cannot)
                Button(tr("Deny"), role: .destructive) { Task { await act(g, "deny") } }.buttonStyle(.bordered)
            }
            .disabled(busy != nil)
        }
        .padding(.vertical, 4)
    }

    private func activeRow(_ g: LoginGrantItem) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text(g.sites.joined(separator: ", ")).font(.subheadline.weight(.semibold))
                Spacer()
                if let until = g.until { Text(Date(timeIntervalSince1970: until / 1000), style: .timer).font(.caption.monospacedDigit()).foregroundStyle(.secondary) }
            }
            Text("\(g.taskTitle): \(g.reason)").font(.caption).foregroundStyle(.secondary)
            if g.fills.isEmpty { Text(tr("Not filled yet")).font(.caption).foregroundStyle(.secondary) } else { fillRows(g.fills) }
            Button(tr("End now"), role: .destructive) { Task { await act(g, "end") } }.buttonStyle(.bordered)
        }
        .padding(.vertical, 4)
    }

    @ViewBuilder private func fillRows(_ fills: [LoginFill]) -> some View {
        ForEach(Array(fills.suffix(20).reversed().enumerated()), id: \.offset) { _, f in
            HStack(alignment: .top) {
                Text(Date(timeIntervalSince1970: f.at / 1000), style: .time).font(.caption2.monospacedDigit()).foregroundStyle(.secondary)
                Text("\(f.kind == "otp" ? tr("Code") : tr("Login")) \(f.item) · \(f.site)").font(.caption2).lineLimit(2) // i18n-ignore
                Spacer()
                Text(f.status).font(.caption2).foregroundStyle(f.status == "ok" ? Color.secondary : Color.red)
            }
        }
    }

    /// Makes this iPhone's key and sends its public half, signed with the Mac guard key (Face ID).
    private func setUp(replace: Bool) async {
        guard let api = store.api else { return }
        busy = "key"
        defer { busy = nil }
        do {
            let pub = try await LoginsKey.publish(api: api, replace: replace)
            note = (true, page.paired == true ? tr("Key {code} is set. Your computer gives this phone its vaults by itself within a few minutes.", ["code": LoginsKey.code(pub)]) : tr("Key {code} is set. Now add a vault.", ["code": LoginsKey.code(pub)]))
        } catch MacGuardKey.Failure.cancelled {
            return
        } catch { note = (false, error.localizedDescription) }
        await reload()
    }

    /// Face ID once, then each sealed token of the request opens here (ApproveActions.login).
    private func approve(_ g: LoginGrantItem) async {
        guard let api = store.api else { return }
        busy = g.id
        defer { busy = nil }
        guard let n = await ApproveActions.login(api: api, g, page) else { return }
        Haptics.decided(ok: n.ok)
        note = n
        await reload()
    }

    private func act(_ g: LoginGrantItem, _ action: String) async {
        guard let api = store.api else { return }
        do {
            _ = try await api.send("/api/vault/logins/\(g.id)/\(action)", method: "POST", body: [:], timeout: 20)
        } catch { note = (false, error.localizedDescription) }
        await reload()
    }
}

/// Adds a vault on this iPhone itself (no Mac paired): a 1Password service-account token, checked here with the SDK.
/// One token per vault. "Needs approval": the token is stored only sealed to this iPhone's key; this phone reads,
/// changes and lists the vault itself. "Fills at once": the server also gets a second, read-only token to fill
/// without asking; the first one stays sealed to this iPhone for changes.
struct AddVaultSheet: View {
    @EnvironmentObject var store: Store
    let page: WebLoginsPage
    let done: ((ok: Bool, text: String)?) -> Void
    @State private var token = ""
    @State private var readOnly = ""
    @State private var free = false
    @State private var found: [String] = []
    @State private var pick = ""
    @State private var busy = false
    @State private var error: String?

    /// The sign-in address in a service-account token (ops_ + base64 JSON).
    private var account: String {
        let t = token.trimmingCharacters(in: .whitespacesAndNewlines)
        guard t.hasPrefix("ops_") else { return "" }
        var b = String(t.dropFirst(4)).replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        while b.count % 4 != 0 { b += "=" }
        guard let d = Data(base64Encoded: b), let o = try? JSONSerialization.jsonObject(with: d) as? [String: Any] else { return "" }
        return (o["signInAddress"] as? String) ?? ""
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    SecureField("ops_…", text: $token).textInputAutocapitalization(.never).autocorrectionDisabled() // i18n-ignore
                        .onChange(of: token) { _, _ in found = []; pick = ""; error = nil }
                } header: { Text(tr("Service-account token")) } footer: {
                    Text(tr("Make one in 1Password (Developer › Service accounts) with access to the vault. It stays sealed to this phone's key; only this phone opens it, with {biometry}.", ["biometry": Biometry.name]))
                }
                if !found.isEmpty {
                    Section(tr("Vault")) { Text(pick) }
                    Section {
                        Picker(tr("Use"), selection: $free) {
                            Text(tr("Needs approval")).tag(false)
                            Text(tr("Fills at once")).tag(true)
                        }
                        .pickerStyle(.segmented)
                    } footer: {
                        Text(free ? tr("Agents get these logins without asking.") : tr("Each login needs your approval here with {biometry}. The server never sees the token.", ["biometry": Biometry.name]))
                    }
                    if free {
                        Section {
                            SecureField("ops_…", text: $readOnly).textInputAutocapitalization(.never).autocorrectionDisabled() // i18n-ignore
                        } header: { Text(tr("Read-only token for the server")) } footer: {
                            Text(tr("A second service account for this vault that can only read: the server keeps it to fill without asking. The token above stays on this phone for changes."))
                        }
                    }
                }
                if let error { Section { Text(error).foregroundStyle(.red).font(.subheadline) } }
                ConnectGuideSection(manager: "onepassword") // i18n-ignore: id
            }
            .demoPwScroll() // simulator shots only (-demoPwAnchor); nothing otherwise
            .navigationTitle(tr("Add a vault"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button(tr("Cancel")) { done(nil) } }
                ToolbarItem(placement: .confirmationAction) {
                    if found.isEmpty {
                        // Trimmed like check() and add() read it: a pasted token with a space in front stayed greyed out.
                        Button(tr("Check")) { Task { await check() } }.disabled(!token.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix("ops_")).busy(busy)
                    } else {
                        Button(tr("Add")) { Task { await add() } }.disabled(pick.isEmpty || (free && !readOnly.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix("ops_"))).busy(busy)
                    }
                }
            }
        }
    }

    private func check() async {
        busy = true
        defer { busy = false }
        do {
            let vs = try await OnePassword.shared.vaults(token: token.trimmingCharacters(in: .whitespacesAndNewlines)).compactMap { $0["title"] as? String }
            // One service account per vault: a token that reaches several vaults is never taken.
            guard vs.count == 1 else { throw APIError.http(0, vs.isEmpty ? tr("This token reads no vault.") : tr("This token reads {n} vaults. Make a service account for one vault only.", ["n": vs.count])) }
            if page.vaults.contains(where: { $0.slug == LoginsKey.slugOf(vs[0]) }) { throw APIError.http(0, tr("{name} is set up already.", ["name": vs[0]])) }
            found = vs
            pick = vs[0]
        } catch { self.error = error.localizedDescription }
    }

    private func add() async {
        guard let api = store.api else { return }
        guard let mine = LoginsKey.existing() else { error = tr("This phone has no key for website logins yet. Set it up on the Passwords page first."); return }
        busy = true
        defer { busy = false }
        let t = token.trimmingCharacters(in: .whitespacesAndNewlines)
        let slug = LoginsKey.slugOf(pick)
        do {
            // The phone keeps this one for itself (also for a free vault: the server gets the read-only token).
            let sealed = try LoginsKey.seal(t, to: mine, .keep, person: page.person, vault: slug)
            // Its token stays here for reading and changes: never handed to Dreamshift (the free tier sends a read-only one).
            ItemVaults.add(page.person, [slug])
            var body: [String: Any] = ["name": pick, "account": account, "tier": free ? "free" : "item", "sealed": sealed.dict]
            if free { body["token"] = readOnly.trimmingCharacters(in: .whitespacesAndNewlines) }
            _ = try await api.send("/api/vault/logins/vault", method: "POST", body: body, timeout: 60)
            var text = tr("{name} is added.", ["name": pick])
            if !free {
                // Its list right away (this phone has the token in hand: no Face ID needed for that).
                let r = try await sendList(api: api, person: page.person, slug: slug, name: pick, token: t)
                // One login says so in the singular (Android's VaultModel.addVault the same).
                let added = r.failed == nil
                    ? (plural("{name} is added: 1 login.", "{name} is added: {n} logins.", r.items, ["name": pick]))
                    : (plural("{name} is added: 1 login, some not read yet.", "{name} is added: {n} logins, some not read yet.", r.items, ["name": pick]))
                text = added.replacingOccurrences(of: "..", with: ".")
            }
            token = ""
            readOnly = ""
            done((true, text))
        } catch { self.error = error.localizedDescription }
    }
}

/// A connect sheet's manager (Identifiable for .sheet(item:)).
struct OtherManager: Identifiable { let id: String }

extension API {
    /// Connect a Bitwarden (or Vaultwarden) or KeePassXC vault that fills at once (the web's siteLoginsAddFreeOther):
    /// `fields` go straight to the server, which makes the manager's token of them, checks that it reads the vault and
    /// keeps it there; never stored or logged on the phone.
    func siteLoginsAddFreeOther(manager: String, name: String, account: String, fields: [String: String]) async throws -> (name: String, items: Int) {
        let o = try JSONSerialization.jsonObject(with: await send("/api/site-logins/vault", method: "POST", body: ["name": name, "account": account, "tier": "free", "manager": manager, "fields": fields], timeout: 90)) as? [String: Any]
        let v = o?["vault"] as? [String: Any]
        return (v?["name"] as? String ?? name, v?["items"] as? Int ?? 0)
    }
}

/// Connect a password manager: Bitwarden (or a self-hosted Vaultwarden) or KeePassXC, with the web's fields and words
/// (web/Passwords.tsx FIELDS, howOf). Secrets are cleared from the sheet after every try.
struct OtherManagerSheet: View {
    @EnvironmentObject var store: Store
    let manager: String
    let done: ((ok: Bool, text: String)?) -> Void
    @State private var vals: [String: String] = [:]
    @State private var busy = false
    @State private var error: String?

    /// [key, label, secret, optional]; "name" is the vault (its scope).
    private var fields: [(key: String, label: String, secret: Bool, optional: Bool)] {
        manager == "bitwarden"
            ? [("name", "Folder, collection or organization", false, false), ("server", "Server, e.g. https://vault.bitwarden.eu", false, true), ("clientId", "API key client_id (user.…)", false, false), ("clientSecret", "API key client_secret", true, false), ("password", "Master password", true, false)] // i18n-ignore: translated where shown
            : [("name", "Group (e.g. Agents)", false, false), ("file", "Path of the .kdbx on this server", false, false), ("password", "Database password", true, true), ("keyFile", "Key file path on this server", false, true)] // i18n-ignore: translated where shown
    }
    private var how: String {
        manager == "bitwarden"
            ? tr("Bitwarden or a self-hosted Vaultwarden: Account settings › Security › Keys › View API key ({how}). Best a separate account for agents, with only the folder or collection they may use. Only items in the folder, collection or organization you name are ever read.", ["how": "[\(tr("how"))](https://bitwarden.com/help/personal-api-key/)"])
            : tr("A KeePass database (.kdbx) on this server, e.g. one you keep in sync with KeePassXC. Only entries in the group you name are ever read; the recycle bin and old versions never.")
    }
    private func val(_ k: String) -> String { (vals[k] ?? "").trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    ForEach(fields, id: \.key) { f in
                        let label = f.optional ? tr("{field} (optional)", ["field": tr(f.label)]) : tr(f.label)
                        let binding = Binding(get: { vals[f.key] ?? "" }, set: { vals[f.key] = $0 })
                        Group {
                            if f.secret { SecureField(label, text: binding) } else { TextField(label, text: binding) }
                        }
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    }
                } header: { Text(manager == "bitwarden" ? "Bitwarden" : "KeePassXC") } footer: { // i18n-ignore: names
                    Text(LocalizedStringKey(how + " " + tr("Put only logins there that agents may use without asking you. Passwords and keys are checked, kept on this server only, and never shown or sent back.")))
                }
                if let error { Section { Text(error).foregroundStyle(.red).font(.subheadline) } }
                ConnectGuideSection(manager: manager)
            }
            .demoPwScroll() // simulator shots only (-demoPwAnchor); nothing otherwise
            .navigationTitle(tr(SettingsTree.Passwords.connectManager))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button(tr("Cancel")) { clearSecrets(); done(nil) } }
                ToolbarItem(placement: .confirmationAction) {
                    Button(tr("Add")) { Task { await add() } }.busy(busy)
                }
            }
        }
    }

    private func clearSecrets() { for f in fields where f.secret { vals[f.key] = nil } }

    private func add() async {
        guard let api = store.api else { return }
        if let missing = fields.first(where: { !$0.optional && val($0.key).isEmpty }) { error = tr("{field} is missing.", ["field": tr(missing.label)]); return }
        if manager == "keepassxc" && val("password").isEmpty && val("keyFile").isEmpty { error = tr("A password or a key file is needed."); return }
        busy = true
        error = nil
        defer { busy = false; clearSecrets() }
        var sent: [String: String] = [:]
        for f in fields where f.key != "name" && !val(f.key).isEmpty { sent[f.key] = val(f.key) }
        let account = manager == "bitwarden" ? (val("server").isEmpty ? "https://vault.bitwarden.com" : val("server")) : val("file")
        do {
            let r = try await api.siteLoginsAddFreeOther(manager: manager, name: val("name"), account: account, fields: sent)
            vals = [:]
            done((true, plural("{name} added: 1 login agents can use.", "{name} added: {n} logins agents can use.", r.items, ["name": r.name])))
        } catch { self.error = error.localizedDescription }
    }
}
