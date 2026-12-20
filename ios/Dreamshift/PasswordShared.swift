import AuthenticationServices
import CryptoKit
import Foundation
import LocalAuthentication
import Security

// Dreamshift's own vaults (server/pwstore.ts, docs/passwords.md), the part the app and its AutoFill extension
// (DreamshiftAutoFill) share. Every secret field of an item is sealed on its own to the vault's public key (the ECIES of
// server/sealed.ts with the AAD "taskdesk-pw/v1\n<person>\n<vault>\n<item>\n<field>"). The vault's private key is in
// its token (`tdv_` + base64url JSON {p, v, k}); this phone keeps a copy of every vault's token sealed to its Secure
// Enclave key for the purpose "keep" (`keep`), so it opens every vault itself after Face ID, whatever the vault's level.

struct PwSealed: Codable, Equatable { var v: Int; var epk: String; var box: String; var kid: String }
struct PwSyncFrom: Codable { var vault: String; var sync: Bool; var at: Double?; var error: String?; var count: Int? }
struct PwItem: Codable, Identifiable, Equatable {
    var id: String
    var kind: String
    var title: String
    var urls: [String]
    var hosts: [String]
    var folder: String?
    var last4: String?
    var exp: String?
    var updatedAt: Double
    var archived: Bool
    var versions: Int?
    var fields: [String: PwSealed]
}
struct PwVault: Codable, Identifiable {
    var slug: String
    var name: String
    var level: String
    var publicKey: String
    var keep: PwSealed?
    var from: PwSyncFrom?
    var items: [PwItem]
    var id: String { slug }
}
struct PwPage: Codable { var person: String; var vaults: [PwVault] }

enum PwCrypto {
    enum Failure: LocalizedError {
        case badToken, otherVault, noKey, notOnPhone(String)
        var errorDescription: String? {
            switch self {
            case .badToken: return tr("This vault's key is damaged.")
            case .otherVault: return tr("This key belongs to another vault.")
            case .noKey: return tr("Set up website logins on this phone first (Settings › Passwords and keys).")
            case let .notOnPhone(name): return tr("“{name}” was made before this phone's key: it opens only on the phone it was made with.", ["name": name])
            }
        }
    }

    /// The AAD of one field (pwstore.ts fieldAad).
    static func fieldAad(person: String, vault: String, item: String, field: String) throws -> Data {
        guard ![person, vault, item].contains(where: { $0.contains(where: \.isNewline) }) else { throw Sealing.Failure.badField }
        return Data("taskdesk-pw/v1\n\(person)\n\(vault)\n\(item)\n\(field)".utf8)
    }

    /// The code of a key (sealed.ts keyCode): a box names the key it was sealed to.
    static func keyCode(_ x963b64: String) -> String {
        guard let d = Data(base64Encoded: x963b64) else { return "" }
        let hex = SHA256.hash(data: d).map { String(format: "%02X", $0) }.joined()
        return stride(from: 0, to: 16, by: 4).map { i in String(hex.dropFirst(i).prefix(4)) }.joined(separator: "-")
    }

    /// The private key in a vault token, checked against the vault (person, slug, public key).
    static func key(fromToken token: String, person: String, vault: PwVault) throws -> P256.KeyAgreement.PrivateKey {
        let trimmed = token.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.hasPrefix("tdv_") else { throw Failure.badToken }
        var b = String(trimmed.dropFirst(4)).replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        while b.count % 4 != 0 { b += "=" }
        guard let d = Data(base64Encoded: b), let o = try? JSONSerialization.jsonObject(with: d) as? [String: Any],
              let p = o["p"] as? String, let v = o["v"] as? String, let k = o["k"] as? String else { throw Failure.badToken }
        guard p == person, v == vault.slug else { throw Failure.otherVault }
        var kb = k.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        while kb.count % 4 != 0 { kb += "=" }
        guard var raw = Data(base64Encoded: kb) else { throw Failure.badToken }
        // Keys made before pwstore.ts padded them may have lost leading zero bytes (about 1 in 256 has 31 bytes).
        if raw.count >= 28 && raw.count < 32 { raw = Data(repeating: 0, count: 32 - raw.count) + raw }
        guard raw.count == 32, let priv = try? P256.KeyAgreement.PrivateKey(rawRepresentation: raw) else { throw Failure.badToken }
        guard priv.publicKey.x963Representation.base64EncodedString() == vault.publicKey else { throw Failure.otherVault }
        return priv
    }

    static func open(_ s: PwSealed, key: P256.KeyAgreement.PrivateKey, person: String, vault: String, item: String, field: String) throws -> String {
        let data = try Sealing.openRaw(v: s.v, epk: s.epk, box: s.box, recipient: key.publicKey.x963Representation, aad: try fieldAad(person: person, vault: vault, item: item, field: field)) { try key.sharedSecretFromKeyAgreement(with: $0) }
        return String(decoding: data, as: UTF8.self)
    }

    /// Seals a field to the vault's public key: the server only ever stores the box.
    static func seal(_ plain: String, vault: PwVault, person: String, item: String, field: String) throws -> PwSealed {
        guard let pk = Data(base64Encoded: vault.publicKey) else { throw Failure.badToken }
        let s = try Sealing.sealRaw(Data(plain.utf8), to: try P256.KeyAgreement.PublicKey(x963Representation: pk), aad: try fieldAad(person: person, vault: vault.slug, item: item, field: field))
        return PwSealed(v: Sealing.version, epk: s.epk.base64EncodedString(), box: s.box.base64EncodedString(), kid: keyCode(vault.publicKey))
    }

    /// Opens a vault's keep copy with this phone's Secure Enclave key (`blob`, its dataRepresentation; the context has
    /// passed Face ID) and returns the vault's token.
    static func openKeep(_ vault: PwVault, person: String, blob: Data, context: LAContext) throws -> String {
        guard let keep = vault.keep else { throw Failure.notOnPhone(vault.name) }
        let se = try SecureEnclave.P256.KeyAgreement.PrivateKey(dataRepresentation: blob, authenticationContext: context)
        guard keep.kid == keyCode(se.publicKey.x963Representation.base64EncodedString()) else { throw Failure.notOnPhone(vault.name) }
        let data = try Sealing.open(v: keep.v, epk: keep.epk, box: keep.box, recipient: se.publicKey.x963Representation, .keep, person: person, vault: vault.slug) { try se.sharedSecretFromKeyAgreement(with: $0) }
        return String(decoding: data, as: UTF8.self)
    }

    /// A new item id like the server's (26 of a-z0-9): the id is part of every field's AAD.
    static func newId() -> String {
        let abc = Array("abcdefghijklmnopqrstuvwxyz0123456789")
        return String((0 ..< 26).map { _ in abc[Int.random(in: 0 ..< abc.count)] })
    }

    /// A strong password (pwstore.ts generatePassword): letters, digits and symbols, each kind at least once.
    static func generate(length: Int = 24) -> String {
        let sets = [Array("abcdefghijkmnopqrstuvwxyz"), Array("ABCDEFGHJKLMNPQRSTUVWXYZ"), Array("23456789"), Array("-_.!@#%+=")] // i18n-ignore
        while true {
            let all = sets.flatMap { $0 }
            let s = (0 ..< length).map { _ in all[Int.random(in: 0 ..< all.count)] }
            if sets.allSatisfy({ set in s.contains(where: set.contains) }) { return String(s) }
        }
    }
}

/// What the AutoFill extension reads without the network: the vaults as the server gave them (sealed fields only) and
/// this phone's Secure Enclave key blob (usable only on this phone, only after Face ID). Both in the Keychain group the
/// app shares with the extension (`TDPasswordsKeychainGroup`).
enum PwShared {
    private static let service = "dev.taskdesk.passwords"

    static var group: String? {
        guard let g = Bundle.main.object(forInfoDictionaryKey: "TDPasswordsKeychainGroup") as? String, !g.isEmpty, !g.contains("$(") else { return nil }
        return g
    }

    private static func query(_ account: String) -> [String: Any]? {
        guard let group else { return nil }
        return [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: account, kSecAttrAccessGroup as String: group]
    }

    private static func put(_ account: String, _ data: Data) {
        guard let q = query(account) else { return }
        let attrs: [String: Any] = [kSecValueData as String: data, kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly]
        if SecItemUpdate(q as CFDictionary, attrs as CFDictionary) == errSecItemNotFound {
            SecItemAdd(q.merging(attrs) { $1 } as CFDictionary, nil)
        }
    }

    private static func get(_ account: String) -> Data? {
        guard var q = query(account) else { return nil }
        q[kSecReturnData as String] = true
        var out: CFTypeRef?
        return SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess ? out as? Data : nil
    }

    /// `sid`: the saved server the page came from. A page of another server than the one AutoFill is on now
    /// (`pageServer`, set when the app switches) is ignored: a late answer of the old server must not show as the new one's.
    static func save(_ page: PwPage, keyBlob: Data?, sid: String?) {
        if let sid {
            if let owner = pageServer(), owner != sid { return }
            if pageServer() == nil { put("pagesid", Data(sid.utf8)) }
        }
        // Only what AutoFill fills: live logins with a password or a one-time code, and passkeys.
        var slim = page
        slim.vaults = page.vaults.map { v in
            var v = v
            v.items = v.items.filter { !$0.archived && (($0.kind == "login" && ($0.fields["password"] != nil || $0.fields["otp"] != nil)) || ($0.kind == "passkey" && $0.fields["passkey"] != nil)) }.map { i in
                var i = i
                i.fields = i.fields.filter { ["username", "password", "otp", "passkey"].contains($0.key) }
                return i
            }
            return v
        }
        if let d = try? JSONEncoder().encode(slim) { put("page", d) }
        if let keyBlob { put("key", keyBlob) }
    }

    /// The username of each login ("vault/item" → username), so the AutoFill list can tell accounts of one site apart
    /// before Face ID. The same usernames iOS already gets for the bar above the keyboard (`publish`); no secret.
    static func users() -> [String: String] {
        get("users").flatMap { try? JSONDecoder().decode([String: String].self, from: $0) } ?? [:]
    }
    static func setUsers(_ all: [String: String]) {
        if let d = try? JSONEncoder().encode(all) { put("users", d) }
    }

    static func page() -> PwPage? { get("page").flatMap { try? JSONDecoder().decode(PwPage.self, from: $0) } }
    static func keyBlob() -> Data? { get("key") }

    static func clear() {
        // "server": an older build's record of where the extension sent saves itself.
        for a in ["page", "key", "pending", "server", "users", "pagesid"] { if let q = query(a) { SecItemDelete(q as CFDictionary) } }
        ASCredentialIdentityStore.shared.removeAllCredentialIdentities { _, _ in }
    }

    /// The saved server (Servers.swift id) whose vaults are in `page`: a save made from them is tagged with it and goes
    /// only to that server. nil: an older build's page (its saves go to the current server, as before).
    static func pageServer() -> String? { get("pagesid").flatMap { String(data: $0, encoding: .utf8) } }

    /// Another server became current: the vaults as last seen were the old server's, so AutoFill forgets them until the
    /// new server's vaults come in. Waiting saves stay (each is tagged with its server, `queue`).
    static func switchPage(to sid: String) {
        guard pageServer() != sid else { return }
        for a in ["page", "key", "users"] { if let q = query(a) { SecItemDelete(q as CFDictionary) } }
        put("pagesid", Data(sid.utf8))
        ASCredentialIdentityStore.shared.removeAllCredentialIdentities { _, _ in }
    }

    /// An older build's page (no server noted): it is the current server's.
    static func adoptPage(_ sid: String) {
        if pageServer() == nil, page() != nil { put("pagesid", Data(sid.utf8)) }
    }

    /// A new save waits for its server: tagged with the server of the vaults it was sealed to (`pageServer`).
    static func queue(_ body: [String: Any]) {
        var b = body
        if let sid = pageServer() { b[sidField] = sid }
        b[idField] = UUID().uuidString
        setPending(pending() + [b])
    }
    static let sidField = "_sid"
    /// Each waiting save's own id: the app and the extension may flush at the same time, so a sent save is removed by
    /// its id, never by its place in the queue (the other flush may have removed one before it, issue #3124).
    static let idField = "_qid"

    /// The queue without `sent`: by its id, or for a save of an older build (no id) by its whole content.
    static func removing(_ sent: [String: Any], from all: [[String: Any]]) -> [[String: Any]] {
        let same: ([String: Any]) -> Bool
        if let id = sent[idField] as? String {
            same = { ($0[idField] as? String) == id }
        } else {
            same = { $0[idField] == nil && NSDictionary(dictionary: $0).isEqual(to: sent) }
        }
        var left = all
        if let i = left.firstIndex(where: same) { left.remove(at: i) }
        return left
    }

    // Saving logins from other apps (the extension's save, docs/passwords.md "Saving from other apps").

    /// Saves waiting for the server: bodies of POST /api/vault/passwords/item, every secret field already sealed to
    /// its vault's key (PwSave.body), so nothing here is in the clear. The app sends them when it opens (the server is
    /// reached only through the app's node on the Dreamshift network, so the extension never sends one itself).
    static func pending() -> [[String: Any]] {
        get("pending").flatMap { try? JSONSerialization.jsonObject(with: $0) as? [[String: Any]] } ?? []
    }

    static func setPending(_ all: [[String: Any]]) {
        if all.isEmpty { if let q = query("pending") { SecItemDelete(q as CFDictionary) }; return }
        if let d = try? JSONSerialization.data(withJSONObject: all) { put("pending", d) }
    }

    /// Sends the waiting saves in order. `send` throws `PwSave.Offline` when the server cannot be reached: the rest
    /// waits. Any other refusal drops that save (it would be refused again). Returns how many went.
    /// `sid`: only the saves made for that server (or untagged ones of an older build) go; the others wait for theirs.
    @discardableResult
    static func flush(for sid: String?, _ send: ([String: Any]) async throws -> Void) async -> Int {
        let mine = { (b: [String: Any]) -> Bool in
            guard let tag = b[sidField] as? String else { return true }
            return sid == nil || tag == sid
        }
        var sent = 0
        while let queued = pending().first(where: mine) {
            var b = queued
            b[sidField] = nil
            b[idField] = nil
            var stop = false
            do { try await send(b); sent += 1 } catch is PwSave.Offline { stop = true } catch {}
            if stop { break }
            setPending(removing(queued, from: pending()))
        }
        return sent
    }

    /// A new login (or passkey) fills at once, before the server answers: into the vaults as last seen, and to iOS's list.
    static func addLocally(_ body: [String: Any], user: String, passkey: PwPasskey? = nil) {
        guard var page = page(), let slug = body["vault"] as? String, let id = body["id"] as? String,
              let vi = page.vaults.firstIndex(where: { $0.slug == slug }),
              let raw = body["fields"] as? [String: [String: Any]] else { return }
        var fields: [String: PwSealed] = [:]
        for (k, m) in raw {
            guard let v = m["v"] as? Int, let epk = m["epk"] as? String, let box = m["box"] as? String, let kid = m["kid"] as? String else { continue }
            fields[k] = PwSealed(v: v, epk: epk, box: box, kid: kid)
        }
        let urls = body["urls"] as? [String] ?? []
        let hosts = urls.map(hostOf).filter { !$0.isEmpty }
        if let ii = page.vaults[vi].items.firstIndex(where: { $0.id == id }) {
            page.vaults[vi].items[ii].fields.merge(fields) { $1 }
            if !urls.isEmpty { page.vaults[vi].items[ii].urls = urls; page.vaults[vi].items[ii].hosts = hosts }
        } else {
            page.vaults[vi].items.append(PwItem(id: id, kind: body["kind"] as? String ?? "login", title: body["title"] as? String ?? hosts.first ?? "Login", urls: urls, hosts: hosts, folder: nil, last4: nil, exp: nil, updatedAt: Date().timeIntervalSince1970 * 1000, archived: false, versions: 0, fields: fields))
        }
        if let d = try? JSONEncoder().encode(page) { put("page", d) }
        if !user.isEmpty { var u = users(); u["\(slug)/\(id)"] = user; setUsers(u) }
        let ids: [ASCredentialIdentity] = passkey.map { [ASPasskeyCredentialIdentity(relyingPartyIdentifier: $0.rpId, userName: user, credentialID: $0.credentialIdData, userHandle: $0.userHandleData, recordIdentifier: "\(slug)/\(id)")] }
            ?? hosts.map { ASPasswordCredentialIdentity(serviceIdentifier: ASCredentialServiceIdentifier(identifier: $0, type: .domain), user: user, recordIdentifier: "\(slug)/\(id)") }
        ASCredentialIdentityStore.shared.getState { state in
            guard state.isEnabled, !ids.isEmpty else { return }
            ASCredentialIdentityStore.shared.saveCredentialIdentities(ids) { _, _ in }
        }
    }

    /// What iOS offers above the keyboard (the usernames come from the opened vaults; nothing secret): a password
    /// entry per login with a password, from iOS 18 a verification-code entry per login with a one-time code, and a
    /// passkey entry per passkey (`passkey`: its rpId, credential id and user handle, from the opened vault).
    struct Entry { var host: String; var user: String; var record: String; var title: String; var password: Bool; var code: Bool; var passkey: PwPasskey? = nil }
    static func publish(_ entries: [Entry]) {
        var u = users()
        for e in entries where !e.user.isEmpty { u[e.record] = e.user }
        setUsers(u)
        let store = ASCredentialIdentityStore.shared
        store.getState { state in
            guard state.isEnabled else { return }
            var ids: [ASCredentialIdentity] = entries.compactMap { e in e.passkey.map { ASPasskeyCredentialIdentity(relyingPartyIdentifier: $0.rpId, userName: e.user, credentialID: $0.credentialIdData, userHandle: $0.userHandleData, recordIdentifier: e.record) } }
            ids += entries.filter(\.password).map { ASPasswordCredentialIdentity(serviceIdentifier: ASCredentialServiceIdentifier(identifier: $0.host, type: .domain), user: $0.user, recordIdentifier: $0.record) }
            if #available(iOS 18.0, *) {
                ids += entries.filter(\.code).map { ASOneTimeCodeCredentialIdentity(serviceIdentifier: ASCredentialServiceIdentifier(identifier: $0.host, type: .domain), label: $0.user.isEmpty ? $0.title : "\($0.title) (\($0.user))", recordIdentifier: $0.record) }
            }
            Task { try? await store.replaceCredentialIdentities(ids) }
        }
    }

    /// Whether a login's hosts fit a site iOS asks for (same host or a subdomain, either way).
    static func fits(_ hosts: [String], _ site: String) -> Bool {
        let s = hostOf(site)
        guard !s.isEmpty else { return false }
        return hosts.map(hostOf).contains { h in h == s || s.hasSuffix(".\(h)") || h.hasSuffix(".\(s)") }
    }

    static func hostOf(_ s: String) -> String {
        let t = s.trimmingCharacters(in: .whitespaces).lowercased()
        if let u = URL(string: t.contains("://") ? t : "https://\(t)"), let h = u.host { return h.hasPrefix("www.") ? String(h.dropFirst(4)) : h }
        return t
    }
}

/// A login saved from Safari or another app (the AutoFill extension's save, iOS 26.2+; docs/passwords.md "Saving from
/// other apps"): the vault offered first, whether it changes a login already there, and the request body with every
/// secret field sealed here to the vault's public key (pwstore.ts putSealedItem). Tested in PasswordVaultTests.
enum PwSave {
    /// The server could not be reached: the save waits in PwShared.pending.
    struct Offline: Error {}

    /// The address of the site iOS names (a domain or a URL) as the login keeps it.
    static func url(for site: String) -> String? {
        let h = PwShared.hostOf(site)
        return h.isEmpty ? nil : "https://\(h)"
    }

    /// The vault that already holds a login for the site, else the first one.
    static func suggested(_ page: PwPage, site: String) -> PwVault? {
        page.vaults.first { v in v.items.contains { PwShared.fits($0.hosts, site) } } ?? page.vaults.first
    }

    /// The login this save changes: the vault's login for the site with the same username (`userOf` opens it; nil
    /// when the vault did not open on this phone).
    static func existing(_ v: PwVault, site: String, user: String, userOf: (PwItem) -> String?) -> PwItem? {
        let want = user.trimmingCharacters(in: .whitespaces).lowercased()
        return v.items.first { it in it.kind == "login" && !it.archived && PwShared.fits(it.hosts, site) && (userOf(it) ?? "").trimmingCharacters(in: .whitespaces).lowercased() == want }
    }

    /// The body: a new login with its own id, title, address, username and password; or, for `existing`, only the new
    /// password (and the address when it is new to the item).
    static func body(person: String, vault v: PwVault, title: String, url: String?, user: String, password: String, existing: PwItem? = nil, id: String? = nil) throws -> [String: Any] {
        guard !password.isEmpty else { throw PwCrypto.Failure.badToken }
        let id = existing?.id ?? id ?? PwCrypto.newId()
        func seal(_ f: String, _ val: String) throws -> [String: Any] {
            let s = try PwCrypto.seal(val, vault: v, person: person, item: id, field: f)
            return ["v": s.v, "epk": s.epk, "box": s.box, "kid": s.kid]
        }
        if let existing {
            var b: [String: Any] = ["vault": v.slug, "id": id, "fields": ["password": try seal("password", password)]]
            if let url, !existing.urls.contains(where: { $0.caseInsensitiveCompare(url) == .orderedSame }) { b["urls"] = existing.urls + [url] }
            return b
        }
        var fields: [String: Any] = ["password": try seal("password", password)]
        let u = user.trimmingCharacters(in: .whitespaces)
        if !u.isEmpty { fields["username"] = try seal("username", u) }
        let t = title.trimmingCharacters(in: .whitespaces)
        return ["vault": v.slug, "id": id, "kind": "login", "title": t.isEmpty ? (url.map(PwShared.hostOf) ?? u) : t, "urls": url.map { [$0] } ?? [], "fields": fields]
    }
}

/// One-time codes (RFC 6238) from a login's `otp` field: a bare base32 secret or an otpauth://totp/… link, the same
/// rules as the server (onepass.ts parseTotp/totpCode) and Android (Totp in vault/Passwords.kt). Tested in
/// PasswordVaultTests with the RFC's own vectors.
enum PwTotp {
    struct Spec: Equatable { var secret: Data; var digits = 6; var period = 30; var algorithm = "sha1" }
    enum Failure: LocalizedError {
        case bad(String)
        var errorDescription: String? { if case let .bad(s) = self { return s }; return nil }
    }

    static func base32(_ s: String) throws -> Data {
        let abc = Array("ABCDEFGHIJKLMNOPQRSTUVWXYZ234567") // i18n-ignore
        var out = Data()
        var buf = 0, bits = 0
        for c in s.uppercased() where c != " " && c != "=" && c != "-" {
            guard let v = abc.firstIndex(of: c) else { throw Failure.bad(tr("Not a one-time-code secret.")) }
            buf = (buf << 5 | v) & 0xFFFF
            bits += 5
            if bits >= 8 { out.append(UInt8((buf >> (bits - 8)) & 0xFF)); bits -= 8 }
        }
        return out
    }

    static func spec(_ stored: String) throws -> Spec {
        let s = stored.trimmingCharacters(in: .whitespacesAndNewlines)
        guard s.lowercased().hasPrefix("otpauth://") else {
            let k = try base32(s)
            guard k.count >= 10 else { throw Failure.bad(tr("This one-time-code secret is too short.")) }
            return Spec(secret: k)
        }
        guard let link = PwOtpLink(s) else { throw Failure.bad(tr("Only time-based one-time codes (TOTP) are supported.")) }
        return link.spec
    }

    static func code(_ stored: String, at now: Date = Date()) throws -> String { try code(spec(stored), at: now) }

    static func code(_ sp: Spec, at now: Date = Date()) -> String {
        var counter = UInt64(now.timeIntervalSince1970 / Double(sp.period)).bigEndian
        let msg = Data(bytes: &counter, count: 8)
        let key = SymmetricKey(data: sp.secret)
        let h: [UInt8]
        switch sp.algorithm {
        case "sha256": h = Array(HMAC<SHA256>.authenticationCode(for: msg, using: key))
        case "sha512": h = Array(HMAC<SHA512>.authenticationCode(for: msg, using: key))
        default: h = Array(HMAC<Insecure.SHA1>.authenticationCode(for: msg, using: key))
        }
        let o = Int(h[h.count - 1] & 0x0F)
        let n = (UInt32(h[o] & 0x7F) << 24) | (UInt32(h[o + 1]) << 16) | (UInt32(h[o + 2]) << 8) | UInt32(h[o + 3])
        var mod: UInt64 = 1
        for _ in 0 ..< sp.digits { mod *= 10 }
        let v = String(UInt64(n) % mod)
        return String(repeating: "0", count: max(0, sp.digits - v.count)) + v
    }

    static func secondsLeft(_ stored: String, at now: Date = Date()) -> Int {
        let p = (try? spec(stored).period) ?? 30
        return p - Int(now.timeIntervalSince1970) % p
    }
}

/// An otpauth://totp/<issuer>:<account>?secret=…&issuer=… link, as a site's QR code or a "set up verification codes"
/// link from iOS hands it over. What the app shows before it adds the code to a login.
struct PwOtpLink: Equatable {
    var uri: String
    var issuer: String
    var account: String
    var spec: PwTotp.Spec

    init?(_ s: String) {
        guard let c = URLComponents(string: s.trimmingCharacters(in: .whitespacesAndNewlines)), c.scheme?.lowercased() == "otpauth", c.host?.lowercased() == "totp" else { return nil }
        let q = Dictionary((c.queryItems ?? []).map { ($0.name.lowercased(), $0.value ?? "") }, uniquingKeysWith: { a, _ in a })
        guard let secret = q["secret"], let key = try? PwTotp.base32(secret), key.count >= 10 else { return nil }
        let digits = Int(q["digits"] ?? "") ?? 6, period = Int(q["period"] ?? "") ?? 30
        guard (6 ... 10).contains(digits), (10 ... 300).contains(period) else { return nil }
        let alg = (q["algorithm"] ?? "SHA1").lowercased()
        spec = PwTotp.Spec(secret: key, digits: digits, period: period, algorithm: alg == "sha256" || alg == "sha512" ? alg : "sha1")
        let label = String(c.path.drop { $0 == "/" })
        let parts = label.split(separator: ":", maxSplits: 1).map { $0.trimmingCharacters(in: .whitespaces) }
        account = parts.count == 2 ? parts[1] : label
        issuer = q["issuer"].flatMap { $0.isEmpty ? nil : $0 } ?? (parts.count == 2 ? parts[0] : "")
        uri = s.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// The logins this code likely belongs to: the issuer in the title or a host, then the account as the username.
    func ranks(_ items: [(vault: PwVault, item: PwItem, user: String?)]) -> [(vault: PwVault, item: PwItem, user: String?)] {
        let iss = issuer.lowercased().filter { !$0.isWhitespace }
        let acc = account.lowercased()
        func score(_ r: (vault: PwVault, item: PwItem, user: String?)) -> Int {
            var s = 0
            if !iss.isEmpty {
                let t = r.item.title.lowercased().filter { !$0.isWhitespace }
                if t.contains(iss) || (!t.isEmpty && iss.contains(t)) { s += 2 }
                if r.item.hosts.contains(where: { $0.lowercased().replacingOccurrences(of: ".", with: "").contains(iss) || $0.lowercased().split(separator: ".").contains { iss == $0 } }) { s += 2 }
            }
            if !acc.isEmpty, let u = r.user?.lowercased(), u == acc { s += 3 }
            return s
        }
        return items.map { ($0, score($0)) }.filter { $0.1 > 0 }.sorted { $0.1 > $1.1 }.map(\.0)
    }
}
