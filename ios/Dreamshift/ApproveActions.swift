import CryptoKit
import LocalAuthentication
import SwiftUI

/// What each kind of approval does on Approve (Face ID) and Deny, in one place: the approval popup
/// (ApprovalPrompt.swift) and the pages in Settings (Protected, Your Mac) call the same code.
/// Every approve returns what to tell the person, or nil when Face ID was cancelled (nothing happened). `authed` runs the
/// moment Face ID or Touch ID passed, before the calls to Dreamshift: the popup then shows that it is being approved.
@MainActor
enum ApproveActions {
    /// The end of an approval made now: "09:30" today, else with its day ("tomorrow 09:30", "Wed 17 Dec 09:30"). Your
    /// computer can be opened for up to 24 h (MacGuardKey windows), and "until 09:30" for tomorrow morning read as an
    /// approval that was already over (web/approval.ts clock, Android Approve.time).
    static func untilText(minutes: Int, now: Date = Date()) -> String {
        let end = now.addingTimeInterval(Double(minutes * 60))
        guard Calendar.current.isDate(end, inSameDayAs: now) else { return RemindTime.text(end.timeIntervalSince1970 * 1000) }
        return end.formatted(Date.FormatStyle(date: .omitted, time: .shortened).locale(L10n.shared.locale))
    }

    typealias Note = (ok: Bool, text: String)

    // MARK: Protected connectors (server/vault.ts)

    /// Face ID reads the sign-in; it mints an access token at the provider (read only, or with writing), which goes to Dreamshift.
    static func connector(api: API, _ g: VaultGrant, _ page: VaultPage, authed: @MainActor () -> Void = {}) async -> Note? {
        // A connector whose key or sign-in stays on the server: Face ID, then the approval alone (nothing to mint).
        if let acc = page.accounts.first(where: { $0.id == g.account }), acc.isServerConnector {
            let name = acc.connector ?? g.account
            let reason = (g.mode == "write" ? tr("Read and write access to {name} for {n} min", ["name": name, "n": g.minutes]) : tr("Read access to {name} for {n} min", ["name": name, "n": g.minutes])) + ": \(g.reason)"
            do {
                try await LAContext().evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason)
            } catch { return nil }
            authed()
            do {
                _ = try await api.send("/api/vault/grants/\(g.id)/approve", method: "POST", body: [:], timeout: 20)
                return (true, tr("Approved until {time}.", ["time": untilText(minutes: g.minutes)]))
            } catch { return await failed(api: api, path: "/api/vault/grants/\(g.id)", error) }
        }
        guard let acc = page.accounts.first(where: { $0.id == g.account }), let p = page.providers.first(where: { $0.id == acc.provider }) else {
            // The server knows the account, but not as a sign-in this app can open (a kind of connector newer than this
            // build): say to update the app, not that the account is missing.
            let known = page.accounts.contains { $0.id == g.account }
            return await failed(api: api, path: "/api/vault/grants/\(g.id)", APIError.http(0, known ? tr("This request needs a newer Dreamshift app. Update the app and try again.") : tr("This account is not set up on this phone.")))
        }
        do {
            let write = g.mode == "write"
            let refresh = try await VaultKeychain.read(acc, reason: (write ? tr("Read and write access to {name} for {n} min", ["name": acc.connector ?? acc.email, "n": g.minutes]) : tr("Read access to {name} for {n} min", ["name": acc.connector ?? acc.email, "n": g.minutes])) + ": \(g.reason)")
            authed()
            // A read approval asks for this app's own read scopes, never the server's, and refuses a token with more.
            let scope = try write ? (p.access?["write"] ?? p.accessScope["read"] ?? "") : VaultOAuth.readScopes(p.id).joined(separator: " ")
            var t: VaultOAuth.Token
            do {
                t = try await VaultOAuth.token(p, ["grant_type": "refresh_token", "refresh_token": refresh, "scope": scope])
            } catch {
                // Writing may fall back to the sign-in's scopes (a provider that cannot narrow); reading never does.
                if p.id == "microsoft" || !write { throw error }
                t = try await VaultOAuth.token(p, ["grant_type": "refresh_token", "refresh_token": refresh])
            }
            if !write && !VaultOAuth.onlyReads(p.id, t.scope) { throw APIError.http(0, VaultOAuth.moreThanRead(p)) }
            if let rotated = t.refresh_token, rotated != refresh { try? VaultKeychain.save(rotated, for: acc) }
            guard let access = t.access_token else { throw APIError.http(0, tr("The provider gave no access token.")) }
            _ = try await api.send("/api/vault/grants/\(g.id)/approve", method: "POST", body: ["accessToken": access, "expiresIn": t.expires_in ?? 3600, "scope": t.scope ?? scope], timeout: 20)
            return (true, tr("Approved until {time}.", ["time": untilText(minutes: g.minutes)]))
        } catch VaultKeychain.Failure.cancelled {
            return nil
        } catch { return await failed(api: api, path: "/api/vault/grants/\(g.id)", error) }
    }

    // MARK: Website logins, cards and 1Password changes (server/sitelogins.ts, server/itemlogins.ts)

    /// The text Face ID shows for a login request.
    static func loginReason(_ g: LoginGrantItem) -> String {
        if let s = g.shown {
            if s.kind == "logins-change" { return "\(ShownChange.lines(s)?.first ?? tr("Change in 1Password")): \(s.reason)" }
            if let c = s.card { return tr("Pay on {sites} with {card}", ["sites": (s.sites ?? []).joined(separator: ", ") + (c.amount.isEmpty ? "" : " (\(c.amount))"), "card": s.items?.first.map(itemLabel) ?? tr("a card")]) + ": \(s.reason)" }
            return tr("Login for {sites}", ["sites": (s.sites ?? []).joined(separator: ", ")]) + " (\(Set((s.items ?? []).map { s.vaultName($0.vault) }).sorted().joined(separator: ", "))\(g.opens.isEmpty ? "" : "; " + tr("opens {vaults}", ["vaults": g.opens.joined(separator: ", ")]))): \(s.reason)"
        }
        if let m = g.mint {
            if m.reveal == true { return tr("Hand {name} back to the server?", ["name": m.name]) + " " + tr("Its sign-in goes back to the server, readable by it.") }
            return tr("Use {sites}?", ["sites": g.sites.joined(separator: ", ")]) + " \(g.reason)"
        }
        if g.kind == "secret" { return tr("Use {sites}?", ["sites": g.sites.joined(separator: ", ")]) + " \(g.reason)" }
        return g.kind == "card" ? tr("Pay on {sites} with {card}", ["sites": g.sites.joined(separator: ", ") + (g.amount.map { " (\($0))" } ?? ""), "card": g.items.first?.title ?? tr("a card")]) + ": \(g.reason)" : tr("Login for {sites}", ["sites": g.sites.joined(separator: ", ")]) + " (" + tr("opens {vaults}", ["vaults": g.opens.joined(separator: ", ")]) + "): \(g.reason)"
    }

    /// A change is approved only from its signed text; one the server sends without one cannot be shown truly.
    static func loginCannotShow(_ g: LoginGrantItem) -> Bool {
        g.kind == "change" && (g.shown == nil || g.shown.flatMap { $0.kind == "logins-change" ? ShownChange.lines($0) : nil } == nil)
    }

    /// Face ID once, then each sealed token of the request opens here and goes to Dreamshift for this request only.
    static func login(api: API, _ g: LoginGrantItem, _ page: WebLoginsPage, authed: @MainActor () -> Void = {}) async -> Note? {
        // A token this phone knows as an item vault's (or its own token of a vault it added) never goes to Dreamshift,
        // whatever the request says: only on-request tokens are handed over (docs/logins.md).
        ItemVaults.learn(page)
        if let slug = ItemVaults.refused(page.person, Array((g.sealed ?? [:]).keys)) {
            return await failed(api: api, path: "/api/vault/logins/\(g.id)", APIError.http(0, tr("This request asks for the token of {vault}, which never leaves this phone. Refused.", ["vault": g.vaultNames?[slug] ?? slug])))
        }
        let ctx = LAContext()
        let shown = g.shown
        let reason = loginReason(g)
        ctx.localizedReason = reason
        do {
            try await ctx.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason)
        } catch { return nil }
        authed()
        do {
            var body: [String: Any] = ["rev": g.rev ?? 1]
            var afterChange: [String] = []
            if g.kind == "change" {
                guard let s = shown, ShownChange.lines(s) != nil, let text = g.signText else { throw APIError.http(0, tr("This change has no text to sign: update Dreamshift on the server.")) }
                if let mine = try await changeHere(s, g, page: page, ctx: ctx) {
                    // Made here with this phone's own token: only the outcome goes to Dreamshift.
                    body["result"] = mine
                    // The list shows the change at once (the Mac may be offline): this phone reads it again.
                    if mine["ok"] as? Bool == true {
                        afterChange = (try? JSONSerialization.jsonObject(with: Data((s.change ?? "").utf8)) as? [String: Any]).map { c in [c["vault"] as? String, c["to"] as? String].compactMap { $0 } } ?? []
                    }
                } else {
                    // No token for this vault on this phone: the paired Mac checks this signature and runs exactly it.
                    body["text"] = text
                    body["signature"] = try MacGuardKey.sign(data: shownBytes(text), context: ctx)
                }
            } else if let mint = g.mint {
                var tokens: [String: String] = [:]
                for (slug, s) in g.sealed ?? [:] {
                    guard let s else { throw APIError.http(0, tr("{vault} is not set up for this phone: run the setup on the computer again.", ["vault": g.vaultNames?[slug] ?? slug])) }
                    tokens[slug] = try LoginsKey.open(s, .release, person: page.person, vault: slug, context: ctx)
                }
                let vaultToken = try LoginsKey.open(mint.keep, .keep, person: page.person, vault: mint.vault, context: ctx)
                let targetToken = try mint.moveTo.map { try LoginsKey.open($0.keep, .keep, person: page.person, vault: $0.vault, context: ctx) }
                // Claim before refreshing so only one device uses a rotating refresh token. If another device claimed it
                // first, return without calling /fail (which would abort the other device's approval).
                let claim: Data
                do {
                    claim = try await api.send("/api/vault/logins/\(g.id)/claim", method: "POST", body: ["rev": g.rev ?? 1], timeout: 20)
                } catch {
                    return (false, error.localizedDescription)
                }
                // The sign-in as it is now: an approval of it just before may have rotated its refresh token.
                let fresh = try ConnMint.claimAnswer(claim)
                let at = try ConnMint.claimed(shown: mint, fresh: fresh)
                let minted = try await ConnMint.mintFromAsk(person: page.person, mint: at.mint, vaultToken: at.moved ? (targetToken ?? "") : vaultToken, targetToken: at.moved ? nil : targetToken, clear: ConnMint.clearRotate(oldServer: fresh == nil))
                if let held = minted.held { await MintHolder.shared.hold(g.id, held, minutes: g.minutes) }
                body["tokens"] = tokens
                body["mint"] = minted.answer
            } else {
                var tokens: [String: String] = [:]
                // Only the vaults the card named (`opens` is drawn from these same boxes).
                for (slug, s) in g.sealed ?? [:] {
                    guard let s else { throw APIError.http(0, tr("{vault} is not set up for this phone: run the setup on the computer again.", ["vault": g.vaultNames?[slug] ?? slug])) }
                    tokens[slug] = try LoginsKey.open(s, .release, person: page.person, vault: slug, context: ctx)
                }
                // One item per approval: this phone reads exactly the signed items from 1Password itself (its own token
                // of their vault) and checks each against what was shown.
                var items: [String: Any] = [:]
                var opened: [String: String] = [:]
                var missing = false
                for i in shown?.items ?? [] {
                    guard let st = g.itemTokens?[i.vault], let name = shown?.vaults[i.vault]?.name else { missing = true; continue }
                    let token = try opened[i.vault] ?? LoginsKey.open(st, .keep, person: page.person, vault: i.vault, context: ctx)
                    opened[i.vault] = token
                    let got = try await OnePassword.shared.read(token: token, vault: name, id: i.id)
                    items["\(i.vault)/\(i.id)"] = try LoginsKey.checked(got, i, card: shown?.card != nil)
                }
                opened.removeAll()
                if missing, shown != nil, let text = g.signText {
                    // Items of a vault this phone has no token for: the paired Mac reads them (it checks the signature).
                    body["text"] = text
                    if let sig = try? MacGuardKey.sign(data: shownBytes(text), context: ctx) { body["signature"] = sig }
                }
                if tokens.isEmpty && items.isEmpty && body["signature"] == nil { throw APIError.http(0, tr("This phone has no token for these logins yet: run the logins setup on the computer (--item, or --phone for vaults set up before).")) }
                body["tokens"] = tokens
                body["items"] = items
            }
            let data = try await api.send("/api/vault/logins/\(g.id)/approve", method: "POST", body: body, timeout: 90)
            if !afterChange.isEmpty { _ = await syncLists(api: api, page: page, only: afterChange, ctx: ctx) }
            let result = body["result"] as? [String: Any]
            body.removeAll()
            guard let reply = try? JSONDecoder().decode(LoginApprovalResult.self, from: data) else {
                return (false, tr("Approval not confirmed."))
            }
            if g.kind == "change" {
                if let r = result, r["ok"] as? Bool != true {
                    return (false, tr("1Password refused the change: {error}", ["error": r["error"] as? String ?? tr("unknown")]))
                }
                if reply.used { return (true, tr("Done in 1Password.")) }
                return reply.grant.state == "approving" ? (true, tr("Approved. Your computer makes the change.")) : (false, tr("The change could not be handed to the computer."))
            }
            if g.mint?.reveal == true {
                return (reply.grant.state == "active" || reply.grant.state == "ended") ? (true, tr("Handed back to the server.")) : (false, tr("Could not hand the sign-in back to the server."))
            }
            return reply.note(kind: g.kind, minutes: g.minutes)
        } catch { return await failed(api: api, path: "/api/vault/logins/\(g.id)", error) }
    }

    /// Makes a signed change here, when this phone has the token of every vault it touches: the change as the text
    /// names it, the values it names only by hash (checked against those hashes), and the item still as shown.
    /// nil: no token here (the paired Mac makes it instead).
    private static func changeHere(_ s: Shown, _ g: LoginGrantItem, page: WebLoginsPage, ctx: LAContext) async throws -> [String: Any]? {
        guard let text = s.change, var change = try JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any], let vault = change["vault"] as? String else { return nil }
        let slugs = [vault] + ((change["op"] as? String) == "move" ? [change["to"] as? String ?? ""] : [])
        var vaults: [String: [String: String]] = [:]
        for slug in slugs {
            guard let st = g.itemTokens?[slug], let name = s.vaults[slug]?.name else { return nil }
            vaults[slug] = ["token": try LoginsKey.open(st, .keep, person: page.person, vault: slug, context: ctx), "name": name]
        }
        var secrets: [String: String] = [:]
        if var f = change["fields"] as? [String: Any] {
            // The same hash as the server's secretHash (server/itemlogins.ts): domain-separated per kind.
            let hex = { (kind: String, v: String) in SHA256.hash(data: Data("taskdesk-logins/\(kind)/v1\n\(v)".utf8)).map { String(format: "%02x", $0) }.joined() }
            for (field, key) in [("password", "passwordSha256"), ("otp", "otpSha256")] {
                guard let want = f[key] as? String else { continue }
                guard let v = g.changeSecrets?[field], hex(field, v) == want else { throw APIError.http(0, tr("The change's {field} does not match what was signed. Nothing was changed.", ["field": field])) }
                secrets[field] = v
                f.removeValue(forKey: key)
            }
            change["fields"] = f
        }
        let before: [String: Any]? = s.before.map { ["title": $0.title] }
        defer { vaults.removeAll() }
        return try await OnePassword.shared.change(vaults: vaults, change: change, secrets: secrets, before: before)
    }

    /// Reads the lists of the vaults this iPhone holds a token for and sends them to Dreamshift (with a context that
    /// already passed Face ID). One line per vault.
    static func syncLists(api: API, page: WebLoginsPage, only: [String]?, ctx: LAContext) async -> (ok: Bool, lines: [String]) {
        guard let tokens = page.listTokens else { return (true, []) }
        var lines: [String] = []
        var ok = true
        for slug in tokens.keys.sorted() where only?.contains(slug) ?? true {
            guard let box = tokens[slug], let v = page.vaults.first(where: { $0.slug == slug }) else { continue }
            do {
                let token = try LoginsKey.open(box, .keep, person: page.person, vault: slug, context: ctx)
                let r = try await sendList(api: api, person: page.person, slug: slug, name: v.name, token: token)
                if let f = r.failed { ok = false; lines.append("\(v.name): " + (plural("1 login, some not read yet ({error})", "{n} logins, some not read yet ({error})", r.items, ["error": String(f.prefix(80))]))) } else { lines.append("\(v.name): " + (plural("1 login", "{n} logins", r.items))) }
            } catch {
                ok = false
                lines.append("\(v.name): \(error.localizedDescription)")
            }
        }
        return (ok, lines)
    }

    // MARK: SMS codes (server/smscode.ts)

    static func sms(api: API, _ r: SMSRequest, code: String, typed: Bool, sender: String?, authed: @MainActor () -> Void = {}) async -> Note? {
        let ctx = LAContext()
        do {
            guard try await ctx.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: tr("Send the SMS code to {site}", ["site": r.site]) + ": \(r.reason)") else { return nil }
        } catch { return nil }
        authed()
        do {
            var body: [String: Any] = ["code": code, "via": typed ? "typed" : "automation"]
            if let sender { body["sender"] = sender }
            _ = try await api.send("/api/vault/sms/\(r.id)/approve", method: "POST", body: body, timeout: 20)
            SMSInbox.remove(code)
            return (true, tr("Sent. The agent types it into {host}.", ["host": r.host]))
        } catch { return (false, error.localizedDescription) }
    }

    // MARK: Your Mac (server/macguard.ts)

    static func mac(api: API, _ g: MacGrantItem, authed: @MainActor () -> Void = {}) async -> Note? {
        do {
            let window = MacGuardKey.window
            let text = MacGuardKey.grantText(g, window: window)
            let reason = (window == 0 ? tr("Let the server use your computer ({scope}) for this step", ["scope": g.scopeText]) : tr("Open your computer to the server for all chats for {time}", ["time": MacGuardKey.windowText(window)])) + ": \(g.reason)"
            let signature = try await MacGuardKey.sign(text, reason: reason)
            authed()
            _ = try await api.send("/api/vault/mac/\(g.id)/approve", method: "POST", body: ["text": text, "signature": signature], timeout: 40)
            return (true, window == 0 ? tr("Approved for this step.") : tr("Your computer is open for all chats until {time}.", ["time": untilText(minutes: window)]))
        } catch MacGuardKey.Failure.cancelled {
            return nil
        } catch { return (false, error.localizedDescription) }
    }

    // MARK: Failed (Face ID passed, the rest did not)

    /// Requests whose failure Dreamshift says can be tried again (not after a rate limit or a broken sign-in), by path.
    private(set) static var retryable: Set<String> = []

    /// Face ID passed but this phone could not do it (1Password, the network, the provider): Dreamshift ends the request
    /// with why (never a denial; the agent is told it may ask again) and returns the text to show, readable
    /// (server/vaulterrors.ts). Offline, the phone's own error.
    static func failed(api: API, path: String, _ error: Error) async -> Note {
        let raw = error.localizedDescription
        retryable.remove(path)
        guard let data = try? await api.send("\(path)/fail", method: "POST", body: ["error": raw], timeout: 20),
              let o = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return (false, raw) }
        if o["retry"] as? Bool != false { retryable.insert(path) }
        let text = ((o["grant"] as? [String: Any])?["error"] as? String) ?? raw
        return (false, text)
    }

    /// The person's "Try again" after a failure: Dreamshift opens the same request once more. Returns the new request's
    /// id, or the error to show.
    static func retry(api: API, path: String) async -> Result<String, Error> {
        do {
            let data = try await api.send("\(path)/retry", method: "POST", body: [:], timeout: 20)
            guard let id = ((try JSONSerialization.jsonObject(with: data) as? [String: Any])?["grant"] as? [String: Any])?["id"] as? String else {
                throw APIError.http(0, tr("Dreamshift did not open the request again."))
            }
            retryable.remove(path)
            return .success(id)
        } catch { return .failure(error) }
    }

    // MARK: Deny

    /// The deny call of each kind (no Face ID: saying no needs no proof).
    static func deny(api: API, path: String) async -> Note? {
        do {
            _ = try await api.send("\(path)/deny", method: "POST", body: [:], timeout: 20)
            return nil
        } catch { return (false, error.localizedDescription) }
    }
}
