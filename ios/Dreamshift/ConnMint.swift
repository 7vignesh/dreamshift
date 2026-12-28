import CryptoKit
import Foundation

/// A sealed connector's sign-in in a login request (server/sitelogins.ts `mintAskOf`, electron/connmint.cjs).
/// `keep`: this phone's own box of the vault's key. `moveTo`: an earlier seal moved into "Connector sign-ins".
/// `reveal`: the person's own "Fills at once" (hands the sign-in back to the server whole).
struct LoginMintMoveTo: Codable {
    var vault: String
    var item: String
    var keep: SealedToken
}

/// The answer to a claim (server/mobile.ts, sitelogins.ts claimMint): the sign-in as it is now.
struct ClaimAnswer: Decodable { var mint: LoginMint? }

struct LoginMint: Codable {
    var vault: String
    var item: String
    var box: SealedToken
    var keep: SealedToken
    var name: String
    var moveTo: LoginMintMoveTo?
    var reveal: Bool?
}

/// The phone's half of a sealed connector's approval (docs/security-model.md "Connector sign-ins: the device mints the
/// access token", port of electron/connmint.cjs): opens the sealed sign-in with the vault's key (from this phone's
/// `keep` box), refreshes it at the provider itself and hands the server only the short-lived access token. Pure so
/// unit tests exercise every step without the Secure Enclave or the network.
enum ConnMint {
    struct VaultKey {
        let person: String
        let vault: String
        let priv: P256.KeyAgreement.PrivateKey
        let publicKey: String
    }

    struct RefreshResult: Equatable {
        let accessToken: String
        let expiresAt: Double
        let scope: String?
        let refreshToken: String?
    }

    struct Target {
        let vault: String
        let item: String
        let publicKey: String
    }

    /// Memory-only state kept while an approval runs so a later `remint` refreshes without asking Face ID again.
    final class Held: @unchecked Sendable {
        let person: String
        var bundle: [String: Any]
        let target: Target
        var moved: Bool
        /// An older server (`clearRotate`): a rotated refresh token also goes into the sign-in's files.
        let clear: Bool

        init(person: String, bundle: [String: Any], target: Target, moved: Bool, clear: Bool = false) {
            self.person = person
            self.bundle = bundle
            self.target = target
            self.moved = moved
            self.clear = clear
        }
    }

    /// One request to the token endpoint: the body, the status and the answer's Retry-After (TokenRetry).
    typealias Fetch = @Sendable (URLRequest) async throws -> (Data, Int, String?)

    static func defaultFetch(_ req: URLRequest) async throws -> (Data, Int, String?) {
        let (data, resp) = try await URLSession.shared.data(for: req)
        let http = resp as? HTTPURLResponse
        return (data, http?.statusCode ?? 0, http?.value(forHTTPHeaderField: "Retry-After"))
    }

    private static func unb64url(_ s: String) -> Data? {
        var b = s.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        while b.count % 4 != 0 { b += "=" }
        return Data(base64Encoded: b)
    }

    /// A Dreamshift vault token (`tdv_…`, server/pwstore.ts): its person, vault, private key and x9.63 public key.
    static func vaultKey(_ token: String) throws -> VaultKey {
        let s = token.trimmingCharacters(in: .whitespacesAndNewlines)
        guard s.hasPrefix("tdv_"), let d = unb64url(String(s.dropFirst(4))),
              let c = try? JSONSerialization.jsonObject(with: d) as? [String: Any],
              let p = c["p"] as? String, let v = c["v"] as? String, let k = c["k"] as? String,
              var raw = unb64url(k)
        else { throw APIError.http(0, tr("Not a Dreamshift vault token.")) }
        if raw.count >= 28 && raw.count < 32 { raw = Data(repeating: 0, count: 32 - raw.count) + raw }
        guard raw.count == 32, let priv = try? P256.KeyAgreement.PrivateKey(rawRepresentation: raw) else {
            throw APIError.http(0, tr("Not a Dreamshift vault token."))
        }
        return VaultKey(person: p, vault: v, priv: priv, publicKey: priv.publicKey.x963Representation.base64EncodedString())
    }

    /// Only https URLs with no embedded credentials (the server cannot point a refresh token anywhere else).
    static func httpsUrl(_ u: String) -> URL? {
        guard let url = URL(string: u), url.scheme?.lowercased() == "https",
              url.host?.isEmpty == false, url.user == nil, url.password == nil
        else { return nil }
        return url
    }

    /// The sign-in's mint part, checked (a bundle without one cannot be approved on a device: sign in again).
    static func mintPart(of bundle: [String: Any]) throws -> [String: Any] {
        guard let m = bundle["mint"] as? [String: Any], let kind = m["kind"] as? String else {
            throw APIError.http(0, tr("This sign-in has nothing to refresh with: sign the connector in again (Settings › Connectors)."))
        }
        if kind == "static" {
            guard let tok = m["accessToken"] as? String, !tok.isEmpty else {
                throw APIError.http(0, tr("This sign-in has no token: sign the connector in again (Settings › Connectors)."))
            }
            return m
        }
        guard kind == "oauth",
              let rt = m["refreshToken"] as? String, !rt.isEmpty,
              let cid = m["clientId"] as? String, !cid.isEmpty
        else {
            throw APIError.http(0, tr("This sign-in has nothing to refresh with: sign the connector in again (Settings › Connectors)."))
        }
        guard let url = m["tokenUrl"] as? String, httpsUrl(url) != nil else {
            throw APIError.http(0, tr("The sign-in names a token endpoint that is not an https address."))
        }
        return m
    }

    private static let googleTokenUrl = "https://oauth2.googleapis.com/token"

    private static func nonEmpty(_ v: Any?) -> String? {
        guard let s = v as? String, !s.isEmpty else { return nil }
        return s
    }

    /// The mint part of a sign-in sealed before it carried one (port of electron/connmint.cjs `mintOfBundle`, which
    /// mirrors kit/lib/credseal.mjs `mintOf`): from its OAuth entry, a Google token file or a Microsoft token cache.
    /// nil when it has nothing a device could refresh with.
    static func mintOfBundle(_ bundle: [String: Any]) -> [String: Any]? {
        if let l = bundle["logins"] as? [String: Any] {
            if let rt = nonEmpty(l["refreshToken"]), let cid = nonEmpty(l["clientId"]), let ep = l["tokenEndpoint"] as? String {
                var m: [String: Any] = ["kind": "oauth", "tokenUrl": ep, "clientId": cid, "refreshToken": rt]
                if let cs = nonEmpty(l["clientSecret"]) { m["clientSecret"] = cs }
                if let res = nonEmpty(l["resource"]) { m["resource"] = res }
                return m
            }
            if let at = nonEmpty(l["accessToken"]), nonEmpty(l["refreshToken"]) == nil {
                var m: [String: Any] = ["kind": "static", "accessToken": at]
                if let e = (l["expiresAt"] as? NSNumber)?.doubleValue, e > 0 { m["expiresAt"] = e }
                return m
            }
            return nil
        }
        for f in bundle["files"] as? [[String: Any]] ?? [] {
            guard let env = f["env"] as? String, let content = f["content"] as? String,
                  let j = (try? JSONSerialization.jsonObject(with: Data(content.utf8))) as? [String: Any]
            else { continue }
            if env == "WORKSPACE_MCP_CREDENTIALS_DIR", let rt = nonEmpty(j["refresh_token"]), let cid = nonEmpty(j["client_id"]) {
                var m: [String: Any] = ["kind": "oauth", "tokenUrl": nonEmpty(j["token_uri"]) ?? googleTokenUrl, "clientId": cid, "refreshToken": rt]
                if let cs = nonEmpty(j["client_secret"]) { m["clientSecret"] = cs }
                if let arr = j["scopes"] as? [String], !arr.isEmpty { m["scope"] = arr.joined(separator: " ") }
                else if let sc = nonEmpty(j["scopes"]) { m["scope"] = sc }
                if let name = nonEmpty(f["name"]) { m["account"] = name.hasSuffix(".json") ? String(name.dropLast(5)) : name }
                return m
            }
            if env == "MS365_MCP_TOKEN_CACHE_PATH", let rts = j["RefreshToken"] as? [String: Any] {
                guard let rt = rts.values.compactMap({ $0 as? [String: Any] }).first(where: { e in nonEmpty(e["secret"]) != nil && nonEmpty(e["client_id"]) != nil })
                else { continue }
                let ats = (j["AccessToken"] as? [String: Any] ?? [:]).values.compactMap { $0 as? [String: Any] }
                let realm = ats.compactMap { nonEmpty($0["realm"]) }.first ?? "common"
                let tenant = String(realm.unicodeScalars.filter { CharacterSet.alphanumerics.contains($0) || $0 == "." || $0 == "-" })
                var scopes: [String] = []
                for t in ats.compactMap({ $0["target"] as? String }) {
                    for x in t.split(whereSeparator: { $0 == " " || $0 == "\n" || $0 == "\t" }).map(String.init)
                    where !["openid", "profile", "offline_access", "email"].contains(x.lowercased()) && !scopes.contains(x) {
                        scopes.append(x)
                    }
                }
                var m: [String: Any] = [
                    "kind": "oauth",
                    "tokenUrl": "https://login.microsoftonline.com/\(tenant.isEmpty ? "common" : tenant)/oauth2/v2.0/token",
                    "clientId": rt["client_id"] as? String ?? "",
                    "refreshToken": rt["secret"] as? String ?? "",
                    "scope": (scopes + ["offline_access"]).joined(separator: " "),
                ]
                let accounts = (j["Account"] as? [String: Any] ?? [:]).values.compactMap { $0 as? [String: Any] }
                if let acc = accounts.compactMap({ entry in nonEmpty(entry["username"]) }).first {
                    m["account"] = acc
                }
                return m
            }
        }
        return nil
    }

    /// A sign-in sealed before it carried its mint part gets one from what it holds and is sealed again with it
    /// (`moved`), so the earlier seal migrates on its first approval instead of failing for good.
    static func withMintPart(_ held: Held) {
        if held.bundle["mint"] is [String: Any] { return }
        guard let m = mintOfBundle(held.bundle) else { return }
        held.bundle["mint"] = m
        held.moved = true
    }

    private static func formEncode(_ pairs: [(String, String)]) -> Data {
        var allowed = CharacterSet.alphanumerics
        allowed.insert(charactersIn: "-._~")
        let enc = { (s: String) in s.addingPercentEncoding(withAllowedCharacters: allowed) ?? s }
        return Data(pairs.map { "\(enc($0.0))=\(enc($0.1))" }.joined(separator: "&").utf8)
    }

    /// Refreshes at the provider; a static sign-in hands over its token as it is.
    static func refresh(
        _ mint: [String: Any],
        fetch: Fetch = defaultFetch,
        now: Double = Date().timeIntervalSince1970 * 1000,
        sleep: @escaping (Double) async throws -> Void = { try await Task.sleep(nanoseconds: UInt64($0 * 1_000_000)) }
    ) async throws -> RefreshResult {
        if mint["kind"] as? String == "static" {
            let tok = mint["accessToken"] as? String ?? ""
            let exp = (mint["expiresAt"] as? NSNumber)?.doubleValue ?? 0
            return RefreshResult(accessToken: tok, expiresAt: exp > now ? exp : now + 24 * 3600 * 1000, scope: nil, refreshToken: nil)
        }
        guard let urlStr = mint["tokenUrl"] as? String, let url = httpsUrl(urlStr) else {
            throw APIError.http(0, tr("The sign-in names a token endpoint that is not an https address."))
        }
        let oldRt = mint["refreshToken"] as? String ?? ""
        var pairs: [(String, String)] = [
            ("grant_type", "refresh_token"),
            ("refresh_token", oldRt),
            ("client_id", mint["clientId"] as? String ?? ""),
        ]
        if let cs = mint["clientSecret"] as? String, !cs.isEmpty { pairs.append(("client_secret", cs)) }
        if let sc = mint["scope"] as? String, !sc.isEmpty { pairs.append(("scope", sc)) }
        if let res = mint["resource"] as? String, !res.isEmpty { pairs.append(("resource", res)) }

        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.timeoutInterval = 20
        req.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.httpBody = formEncode(pairs)

        // A provider's own blip (a 5xx, `internal_failure`, no answer) is tried again first (TokenRetry).
        let request = req
        let got: Result<[String: Any], TokenRetry.FailureBox> = try await TokenRetry.run(sleep: sleep) { () async throws -> Result<[String: Any], TokenRetry.FailureBox> in
            let (data, status, retryAfter) = try await fetch(request)
            let j = (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
            if (200 ... 299).contains(status), let access = j["access_token"] as? String, !access.isEmpty { return .success(j) }
            return .failure(TokenRetry.FailureBox(TokenRetry.Failure(status: status, error: j["error"] as? String, retryAfter: retryAfter)))
        }
        let j: [String: Any]
        switch got {
        case let .success(ok): j = ok
        case let .failure(box):
            // The provider's own words, never the request (it holds the refresh token).
            let f = box.failure
            let why = f.network ? "no answer" : f.error.map { String($0.prefix(60)) } ?? "\(f.status ?? 0)"
            throw APIError.http(0, TokenRetry.text(box.kind, why: why))
        }
        let access = j["access_token"] as? String ?? ""
        let rawLife = (j["expires_in"] as? NSNumber)?.doubleValue ?? 0
        let life = rawLife > 0 ? min(rawLife, 24 * 3600) : 3600
        let scope = (j["scope"] as? String).map { String($0.prefix(4000)) }
        let newRt = (j["refresh_token"] as? String).flatMap { !$0.isEmpty && $0 != oldRt ? $0 : nil }
        return RefreshResult(accessToken: access, expiresAt: now + life * 1000, scope: scope, refreshToken: newRt)
    }

    /// Until then a phone whose claim brought no sign-in (a server from before it sent one) also writes a rotated
    /// refresh token into the sign-in's files; with a newer server only into the mint part, and the kit writes the
    /// files (kit/lib/credseal.mjs importCred). The same date as electron/connmint.cjs and web/connmint.cases.json.
    static let claimMintCompatUntil: Double = 1_814_313_600_000 // 2027-06-30T00:00:00Z
    static func clearRotate(oldServer: Bool, now: Double = Date().timeIntervalSince1970 * 1000) -> Bool {
        oldServer && now < claimMintCompatUntil
    }

    /// The bundle with the new refresh token in its mint part. `clear` (an older server, `clearRotate`): also in place
    /// of the old one wherever it holds it in the clear, the OAuth entry, a Google token file, the one entry of a plain
    /// Microsoft cache that had it (a second account's stays). Port of electron/connmint.cjs rotate.
    static func rotate(_ bundle: [String: Any], got: RefreshResult, clear: Bool = false) -> [String: Any] {
        guard let rt = got.refreshToken else { return bundle }
        var next = bundle
        var mint = next["mint"] as? [String: Any] ?? [:]
        let old = mint["refreshToken"] as? String
        mint["refreshToken"] = rt
        next["mint"] = mint
        guard clear else { return next }
        if var logins = next["logins"] as? [String: Any], let old, logins["refreshToken"] as? String == old {
            logins["refreshToken"] = rt
            next["logins"] = logins
        }
        if var files = next["files"] as? [[String: Any]], let old {
            for i in files.indices {
                guard let content = files[i]["content"] as? String,
                      var j = (try? JSONSerialization.jsonObject(with: Data(content.utf8))) as? [String: Any]
                else { continue }
                var hit = false
                if j["refresh_token"] as? String == old { j["refresh_token"] = rt; hit = true }
                if var rts = j["RefreshToken"] as? [String: Any] {
                    for (k, v) in rts {
                        if var e = v as? [String: Any], e["secret"] as? String == old { e["secret"] = rt; rts[k] = e; hit = true }
                    }
                    j["RefreshToken"] = rts
                }
                if hit, let out = try? JSONSerialization.data(withJSONObject: j), let str = String(data: out, encoding: .utf8) { files[i]["content"] = str }
            }
            next["files"] = files
        }
        return next
    }

    private static func jsonString(_ obj: [String: Any]) throws -> String {
        let d = try JSONSerialization.data(withJSONObject: obj)
        return String(decoding: d, as: UTF8.self)
    }

    private static func sealBox(_ plain: String, target: Target, person: String) throws -> [String: Any] {
        guard let pk = Data(base64Encoded: target.publicKey) else { throw PwCrypto.Failure.badToken }
        let rpk = try P256.KeyAgreement.PublicKey(x963Representation: pk)
        let aad = try PwCrypto.fieldAad(person: person, vault: target.vault, item: target.item, field: "value")
        let s = try Sealing.sealRaw(Data(plain.utf8), to: rpk, aad: aad)
        return [
            "v": Sealing.version,
            "epk": s.epk.base64EncodedString(),
            "box": s.box.base64EncodedString(),
            "kid": PwCrypto.keyCode(target.publicKey),
        ]
    }

    /// The sign-in in a claim's answer (server sitelogins.ts claimMint): nil from a server before it sent one; one that
    /// does not read fails like on the computer (electron/connmint.cjs claimedMint).
    static func claimAnswer(_ data: Data) throws -> LoginMint? {
        let raw = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        guard let m = raw?["mint"], !(m is NSNull) else { return nil }
        guard let f = try? JSONDecoder().decode(ClaimAnswer.self, from: data).mint else {
            throw APIError.http(0, tr("The sign-in changed since it was shown. Look at it again."))
        }
        return f
    }

    /// The sign-in to open after the claim (#3887, electron/connmint.cjs claimedMint): the claim's answer brings it as
    /// it is now, since an approval of the same sign-in just before may have rotated its refresh token. It must be the
    /// request shown: the same item (and move), or the item it moved to since, and the same reveal. `moved`: it is in
    /// the vault of the shown `moveTo` now. No fresh one (an older server): the one shown.
    static func claimed(shown: LoginMint, fresh: LoginMint?) throws -> (mint: LoginMint, moved: Bool) {
        guard let f = fresh else { return (shown, false) }
        let same = f.vault == shown.vault && f.item == shown.item
        let ok = (f.reveal ?? false) == (shown.reveal ?? false) && (same
            ? (f.moveTo == nil && shown.moveTo == nil) || (f.moveTo != nil && f.moveTo?.vault == shown.moveTo?.vault && f.moveTo?.item == shown.moveTo?.item)
            : shown.moveTo != nil && f.vault == shown.moveTo?.vault && f.item == shown.moveTo?.item && f.moveTo == nil)
        guard ok else { throw APIError.http(0, tr("The sign-in changed since it was shown. Look at it again.")) }
        return (f, !same)
    }

    /// Opens the sign-in with the vault key from this phone's `keep` box, refreshes it and returns the answer for the
    /// server plus the in-memory `Held` state for later refreshes in the same approval.
    static func mintFromAsk(
        person: String,
        mint: LoginMint,
        vaultToken: String,
        targetToken: String? = nil,
        clear: Bool = false,
        fetch: Fetch = defaultFetch,
        now: Double = Date().timeIntervalSince1970 * 1000
    ) async throws -> (answer: [String: Any], held: Held?) {
        let k = try vaultKey(vaultToken)
        guard k.person == person, k.vault == mint.vault else {
            throw APIError.http(0, tr("The vault key does not fit this request."))
        }
        let aad = try PwCrypto.fieldAad(person: person, vault: mint.vault, item: mint.item, field: "value")
        let plainData = try Sealing.openRaw(v: mint.box.v, epk: mint.box.epk, box: mint.box.box, recipient: k.priv.publicKey.x963Representation, aad: aad) {
            try k.priv.sharedSecretFromKeyAgreement(with: $0)
        }
        guard let bundle = (try? JSONSerialization.jsonObject(with: plainData)) as? [String: Any] else {
            throw APIError.http(0, tr("A sealed token is damaged."))
        }
        if mint.reveal == true {
            return (["revealed": try jsonString(bundle)], nil)
        }
        var target = Target(vault: mint.vault, item: mint.item, publicKey: k.publicKey)
        if let mv = mint.moveTo {
            guard let tt = targetToken else { throw APIError.http(0, tr("The target vault key does not fit this request.")) }
            let t = try vaultKey(tt)
            guard t.person == person, t.vault == mv.vault else {
                throw APIError.http(0, tr("The target vault key does not fit this request."))
            }
            target = Target(vault: mv.vault, item: mv.item, publicKey: t.publicKey)
        }
        let held = Held(person: person, bundle: bundle, target: target, moved: mint.moveTo != nil, clear: clear)
        return (try await mintHeld(held, fetch: fetch, now: now), held)
    }

    /// A refresh with what this phone holds in memory (the first one, and each later one in the same approval).
    static func mintHeld(_ held: Held, fetch: Fetch = defaultFetch, now: Double = Date().timeIntervalSince1970 * 1000) async throws -> [String: Any] {
        withMintPart(held)
        let m = try mintPart(of: held.bundle)
        let got = try await refresh(m, fetch: fetch, now: now)
        var resealed: [String: Any]?
        if got.refreshToken != nil || held.moved {
            if got.refreshToken != nil { held.bundle = rotate(held.bundle, got: got, clear: held.clear) }
            resealed = try sealBox(try jsonString(held.bundle), target: held.target, person: held.person)
            held.moved = false
        }
        var minted: [String: Any] = ["accessToken": got.accessToken, "expiresAt": got.expiresAt]
        if let sc = got.scope ?? (m["scope"] as? String) { minted["scope"] = sc }
        if let acc = m["account"] as? String { minted["account"] = String(acc.prefix(200)) }
        var ans: [String: Any] = ["minted": minted]
        if let def = held.bundle["def"] as? String { ans["def"] = def }
        if let resealed { ans["resealed"] = resealed }
        return ans
    }
}

/// Holds opened connector sign-ins in memory only for the duration of their approval so a silent push (`mintRemint`)
/// or foreground poll (`remint: true`) can refresh an expiring 1h access token without asking Face ID again.
actor MintHolder {
    static let shared = MintHolder()

    private struct Entry {
        let held: ConnMint.Held
        let until: Date
    }

    private var entries: [String: Entry] = [:]
    private var inFlight: Set<String> = []

    func hold(_ id: String, _ held: ConnMint.Held, minutes: Int) {
        let capped = min(1440, max(1, minutes)) + 5
        entries[id] = Entry(held: held, until: Date().addingTimeInterval(Double(capped) * 60))
        pruneExpired()
    }

    func forget(_ id: String) {
        entries.removeValue(forKey: id)
    }

    /// Drops what the server no longer lists as held (`hold`, server connseal.ts mintHolds).
    func prune(keep: Set<String>) {
        pruneExpired()
        for id in entries.keys where !keep.contains(id) {
            entries.removeValue(forKey: id)
        }
    }

    private func pruneExpired() {
        let now = Date()
        entries = entries.filter { $0.value.until > now }
    }

    /// Answers a server remint ask (from a silent push or foreground poll). If nothing is held (the app was restarted
    /// or the approval ended), sends an empty answer so the server ends the approval at once instead of timing out.
    func remint(id: String, api: API) async {
        pruneExpired()
        guard !inFlight.contains(id) else { return }
        inFlight.insert(id)
        defer { inFlight.remove(id) }
        guard let entry = entries[id] else {
            _ = try? await api.send("/api/vault/logins/\(id)/minted", method: "POST", body: [:], timeout: 20)
            return
        }
        do {
            let ans = try await ConnMint.mintHeld(entry.held)
            _ = try await api.send("/api/vault/logins/\(id)/minted", method: "POST", body: ans, timeout: 30)
        } catch {
            entries.removeValue(forKey: id)
            _ = try? await api.send("/api/vault/logins/\(id)/minted", method: "POST", body: [:], timeout: 20)
        }
    }
}
