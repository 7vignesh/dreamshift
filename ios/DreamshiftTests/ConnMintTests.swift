import CryptoKit
import XCTest
@testable import Dreamshift

/// Sealed connector sign-in minting on iOS (ConnMint.swift): vault key parsing, https endpoint guard, OAuth refresh
/// and rotation, moveTo resealing, reveal, and subsequent remint.
final class ConnMintTests: XCTestCase {
    private func b64url(_ d: Data) -> String {
        d.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }

    private func makeVault(person: String, slug: String) -> (token: String, priv: P256.KeyAgreement.PrivateKey, pub: String) {
        let priv = P256.KeyAgreement.PrivateKey()
        let obj: [String: String] = ["p": person, "v": slug, "k": b64url(priv.rawRepresentation)]
        let raw = try! JSONSerialization.data(withJSONObject: obj)
        return ("tdv_" + b64url(raw), priv, priv.publicKey.x963Representation.base64EncodedString())
    }

    private func sealBundle(_ bundle: [String: Any], pub: String, person: String, vault: String, item: String) throws -> SealedToken {
        let d = try JSONSerialization.data(withJSONObject: bundle)
        let rpk = try P256.KeyAgreement.PublicKey(x963Representation: Data(base64Encoded: pub)!)
        let s = try Sealing.sealRaw(d, to: rpk, aad: try PwCrypto.fieldAad(person: person, vault: vault, item: item, field: "value"))
        return SealedToken(v: Sealing.version, epk: s.epk.base64EncodedString(), box: s.box.base64EncodedString(), kid: PwCrypto.keyCode(pub))
    }

    private func dummyKeep() -> SealedToken {
        SealedToken(v: 2, epk: "AAAA", box: "BBBB", kid: "0000-0000-0000-0000")
    }

    // web/connmint.cases.json: the same cases as electron/connmint.test.cjs and Android's ConnMintTest.
    private func cases() throws -> [String: Any] {
        let url = try XCTUnwrap(Bundle(for: ConnMintTests.self).url(forResource: "connmint.cases", withExtension: "json"))
        return try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
    }

    private func asJson(_ b: [String: Any]) -> NSDictionary {
        var out = b
        out["files"] = (b["files"] as? [[String: Any]] ?? []).map { f -> [String: Any] in
            var g = f
            if let c = f["content"] as? String { g["content"] = (try? JSONSerialization.jsonObject(with: Data(c.utf8))) ?? c }
            return g
        }
        return out as NSDictionary
    }

    func testCasesCompatDateAndClearRotate() throws {
        let c = try cases()
        let iso = ISO8601DateFormatter()
        XCTAssertEqual(ConnMint.claimMintCompatUntil, try XCTUnwrap(iso.date(from: c["compatUntil"] as! String)).timeIntervalSince1970 * 1000)
        for k in c["clearRotate"] as! [[String: Any]] {
            let at = try XCTUnwrap(iso.date(from: k["at"] as! String)).timeIntervalSince1970 * 1000
            XCTAssertEqual(ConnMint.clearRotate(oldServer: k["oldServer"] as! Bool, now: at), k["expect"] as! Bool, k["name"] as! String)
        }
    }

    func testCasesRotate() throws {
        for k in try cases()["rotate"] as! [[String: Any]] {
            let got = ConnMint.RefreshResult(accessToken: "AT", expiresAt: 1, scope: nil, refreshToken: k["refreshToken"] as? String)
            let next = ConnMint.rotate(k["bundle"] as! [String: Any], got: got, clear: k["clear"] as! Bool)
            XCTAssertEqual(asJson(next), asJson(k["expect"] as! [String: Any]), k["name"] as! String)
        }
    }

    func testCasesClaimed() throws {
        for k in try cases()["claimed"] as! [[String: Any]] {
            let dec = { (o: Any) throws -> LoginMint in try JSONDecoder().decode(LoginMint.self, from: JSONSerialization.data(withJSONObject: o)) }
            let shown = try dec(k["shown"]!)
            let fresh = try (k["fresh"] is NSNull ? nil : dec(k["fresh"]!))
            if let e = k["expect"] as? [String: Any] {
                let at = try ConnMint.claimed(shown: shown, fresh: fresh)
                XCTAssertEqual(at.mint.vault, e["vault"] as? String, k["name"] as! String)
                XCTAssertEqual(at.mint.item, e["item"] as? String, k["name"] as! String)
                XCTAssertEqual(at.moved, e["moved"] as? Bool, k["name"] as! String)
            } else {
                XCTAssertThrowsError(try ConnMint.claimed(shown: shown, fresh: fresh), k["name"] as! String)
            }
        }
    }

    func testVaultKeyParsesAndRejectsInvalid() throws {
        let v = makeVault(person: "alice", slug: "connector-sign-ins")
        let parsed = try ConnMint.vaultKey(v.token)
        XCTAssertEqual(parsed.person, "alice")
        XCTAssertEqual(parsed.vault, "connector-sign-ins")
        XCTAssertEqual(parsed.publicKey, v.pub)
        XCTAssertThrowsError(try ConnMint.vaultKey("not-a-token"))
    }

    func testHttpsUrlRejectsInsecureAndCredentials() {
        XCTAssertNotNil(ConnMint.httpsUrl("https://oauth2.googleapis.com/token"))
        XCTAssertNil(ConnMint.httpsUrl("http://oauth2.googleapis.com/token"))
        XCTAssertNil(ConnMint.httpsUrl("https://user:pass@example.com/token"))
        XCTAssertNil(ConnMint.httpsUrl("ftp://example.com/token"))
    }

    func testOlderServerWritesTheTokenFileTooAndKeepsItOnRemint() async throws {
        let v = makeVault(person: "alice", slug: "connector-sign-ins")
        let item = "aaaaaaaaaaaaaaaaaaaaaaaaaa"
        let bundle: [String: Any] = [
            "v": 1,
            "files": [["env": "WORKSPACE_MCP_CREDENTIALS_DIR", "content": "{\"refresh_token\":\"RT-1\",\"token\":\"OLD\"}"]],
            "mint": ["kind": "oauth", "tokenUrl": "https://login.provider.example/token", "clientId": "cid-1", "refreshToken": "RT-1"],
        ]
        let box = try sealBundle(bundle, pub: v.pub, person: "alice", vault: "connector-sign-ins", item: item)
        let mint = LoginMint(vault: "connector-sign-ins", item: item, box: box, keep: dummyKeep(), name: "Google (alice)")
        final class Counter: @unchecked Sendable { var n = 0 }
        let counter = Counter()
        // The provider rotates the refresh token at every refresh.
        let fetch: ConnMint.Fetch = { _ in
            counter.n += 1
            return (try JSONSerialization.data(withJSONObject: ["access_token": "AT-\(counter.n)", "expires_in": 3600, "refresh_token": "RT-\(counter.n + 1)"]), 200, nil)
        }
        let opened = { (a: [String: Any]) throws -> [String: Any] in
            let r = try XCTUnwrap(a["resealed"] as? [String: Any])
            let d = try Sealing.openRaw(v: r["v"] as? Int ?? 0, epk: r["epk"] as? String ?? "", box: r["box"] as? String ?? "", recipient: v.priv.publicKey.x963Representation, aad: try PwCrypto.fieldAad(person: "alice", vault: "connector-sign-ins", item: item, field: "value")) { try v.priv.sharedSecretFromKeyAgreement(with: $0) }
            return try XCTUnwrap(JSONSerialization.jsonObject(with: d) as? [String: Any])
        }
        let fileRt = { (b: [String: Any]) -> String? in
            let c = ((b["files"] as? [[String: Any]])?.first?["content"] as? String) ?? ""
            return (try? JSONSerialization.jsonObject(with: Data(c.utf8)) as? [String: Any])?["refresh_token"] as? String
        }
        // The claim brought no sign-in (an older server), before CLAIM_MINT_COMPAT_UNTIL.
        let clear = ConnMint.clearRotate(oldServer: true, now: 1_798_761_600_000)
        XCTAssertTrue(clear)
        let res = try await ConnMint.mintFromAsk(person: "alice", mint: mint, vaultToken: v.token, clear: clear, fetch: fetch, now: 1_000_000)
        let first = try opened(res.answer)
        XCTAssertEqual((first["mint"] as? [String: Any])?["refreshToken"] as? String, "RT-2")
        XCTAssertEqual(fileRt(first), "RT-2")
        let held = try XCTUnwrap(res.held)
        XCTAssertTrue(held.clear)
        let second = try opened(try await ConnMint.mintHeld(held, fetch: fetch, now: 2_000_000))
        XCTAssertEqual((second["mint"] as? [String: Any])?["refreshToken"] as? String, "RT-3")
        XCTAssertEqual(fileRt(second), "RT-3", "the remint makes the same choice")
    }

    func testMintRefreshRotationAndRemint() async throws {
        let v = makeVault(person: "alice", slug: "connector-sign-ins")
        let item = "aaaaaaaaaaaaaaaaaaaaaaaaaa"
        let bundle: [String: Any] = [
            "v": 1,
            "def": "abcd1234",
            "logins": ["refreshToken": "RT-1", "accessToken": "OLD"],
            "files": [
                ["env": "WORKSPACE_MCP_CREDENTIALS_DIR", "content": "{\"refresh_token\":\"RT-1\",\"token\":\"OLD\"}"],
            ],
            "mint": [
                "kind": "oauth",
                "tokenUrl": "https://login.provider.example/token",
                "clientId": "cid-1",
                "refreshToken": "RT-1",
                "scope": "mail.read",
                "account": "alice@example.com",
            ],
        ]
        let box = try sealBundle(bundle, pub: v.pub, person: "alice", vault: "connector-sign-ins", item: item)
        let mint = LoginMint(vault: "connector-sign-ins", item: item, box: box, keep: dummyKeep(), name: "Google (alice)")

        final class Counter: @unchecked Sendable { var n = 0; var rts: [String] = [] }
        let counter = Counter()
        let fetch: ConnMint.Fetch = { req in
            let body = String(data: req.httpBody ?? Data(), encoding: .utf8) ?? ""
            if let rt = body.split(separator: "&").first(where: { $0.hasPrefix("refresh_token=") }) {
                counter.rts.append(String(rt.dropFirst("refresh_token=".count)))
            }
            counter.n += 1
            let resp: [String: Any] = counter.n == 1
                ? ["access_token": "AT-1", "expires_in": 3600, "refresh_token": "RT-2"]
                : ["access_token": "AT-2", "expires_in": 1800]
            return (try JSONSerialization.data(withJSONObject: resp), 200, nil)
        }

        let res = try await ConnMint.mintFromAsk(person: "alice", mint: mint, vaultToken: v.token, fetch: fetch, now: 1_000_000)
        let minted = try XCTUnwrap(res.answer["minted"] as? [String: Any])
        XCTAssertEqual(minted["accessToken"] as? String, "AT-1")
        XCTAssertEqual(minted["account"] as? String, "alice@example.com")
        XCTAssertEqual(res.answer["def"] as? String, "abcd1234")
        XCTAssertEqual(counter.rts, ["RT-1"])

        // Resealed box opens with the vault key and carries the rotated refresh token.
        let resealed = try XCTUnwrap(res.answer["resealed"] as? [String: Any])
        let opened = try Sealing.openRaw(
            v: resealed["v"] as? Int ?? 0,
            epk: resealed["epk"] as? String ?? "",
            box: resealed["box"] as? String ?? "",
            recipient: v.priv.publicKey.x963Representation,
            aad: try PwCrypto.fieldAad(person: "alice", vault: "connector-sign-ins", item: item, field: "value")
        ) { try v.priv.sharedSecretFromKeyAgreement(with: $0) }
        let again = try XCTUnwrap(JSONSerialization.jsonObject(with: opened) as? [String: Any])
        XCTAssertEqual((again["mint"] as? [String: Any])?["refreshToken"] as? String, "RT-2")
        // A newer server: only the mint part changes, the kit writes the sign-in when it goes back in the clear.
        XCTAssertEqual((again["logins"] as? [String: Any])?["refreshToken"] as? String, "RT-1")

        // Remint uses the rotated refresh token without resealing again when provider doesn't rotate.
        let held = try XCTUnwrap(res.held)
        let re = try await ConnMint.mintHeld(held, fetch: fetch, now: 2_000_000)
        XCTAssertEqual((re["minted"] as? [String: Any])?["accessToken"] as? String, "AT-2")
        XCTAssertNil(re["resealed"])
        XCTAssertEqual(counter.rts, ["RT-1", "RT-2"])
    }

    func testSignInSealedWithoutMintBuildsItFromTheTokenFileAndResealsIt() async throws {
        // As seals before the device minted left it: no `mint`, only the kit's Google token file with its client.
        let v = makeVault(person: "alice", slug: "connector-sign-ins")
        let item = "cccccccccccccccccccccccccc"
        let file: [String: Any] = ["token": "OLD", "refresh_token": "RT-old", "token_uri": "https://login.provider.example/token", "client_id": "cid-g", "client_secret": "cs-g", "scopes": ["mail.read", "mail.send"]]
        let content = String(decoding: try JSONSerialization.data(withJSONObject: file), as: UTF8.self)
        let bundle: [String: Any] = ["v": 1, "def": "abcd1234", "files": [["env": "WORKSPACE_MCP_CREDENTIALS_DIR", "name": "alice@example.com.json", "content": content]]]
        let box = try sealBundle(bundle, pub: v.pub, person: "alice", vault: "connector-sign-ins", item: item)
        let mint = LoginMint(vault: "connector-sign-ins", item: item, box: box, keep: dummyKeep(), name: "Google (alice)")

        final class Seen: @unchecked Sendable { var body = ""; var url = "" }
        let seen = Seen()
        let fetch: ConnMint.Fetch = { req in
            seen.body = String(data: req.httpBody ?? Data(), encoding: .utf8) ?? ""
            seen.url = req.url?.absoluteString ?? ""
            return (try JSONSerialization.data(withJSONObject: ["access_token": "AT-1", "expires_in": 3600]), 200, nil)
        }
        let res = try await ConnMint.mintFromAsk(person: "alice", mint: mint, vaultToken: v.token, fetch: fetch, now: 1_000_000)
        XCTAssertEqual((res.answer["minted"] as? [String: Any])?["accessToken"] as? String, "AT-1")
        XCTAssertEqual((res.answer["minted"] as? [String: Any])?["account"] as? String, "alice@example.com")
        XCTAssertEqual(seen.url, "https://login.provider.example/token")
        XCTAssertTrue(seen.body.contains("refresh_token=RT-old"))
        XCTAssertTrue(seen.body.contains("client_id=cid-g"))
        XCTAssertTrue(seen.body.contains("client_secret=cs-g"))

        // Sealed again with its new mint part, so the next approval does not need the fallback.
        let resealed = try XCTUnwrap(res.answer["resealed"] as? [String: Any])
        let opened = try Sealing.openRaw(
            v: resealed["v"] as? Int ?? 0,
            epk: resealed["epk"] as? String ?? "",
            box: resealed["box"] as? String ?? "",
            recipient: v.priv.publicKey.x963Representation,
            aad: try PwCrypto.fieldAad(person: "alice", vault: "connector-sign-ins", item: item, field: "value")
        ) { try v.priv.sharedSecretFromKeyAgreement(with: $0) }
        let again = try XCTUnwrap(JSONSerialization.jsonObject(with: opened) as? [String: Any])
        let m = try XCTUnwrap(again["mint"] as? [String: Any])
        XCTAssertEqual(m["kind"] as? String, "oauth")
        XCTAssertEqual(m["refreshToken"] as? String, "RT-old")
        XCTAssertEqual(m["scope"] as? String, "mail.read mail.send")

        // A bundle with nothing to refresh with still says so.
        XCTAssertNil(ConnMint.mintOfBundle(["v": 1, "files": [["env": "WORKSPACE_MCP_CREDENTIALS_DIR", "content": "{\"token\":\"x\"}"]]]))
    }

    func testMoveToResealsIntoTargetVaultAndRevealReturnsBundle() async throws {
        let oldV = makeVault(person: "alice", slug: "keys-asks-you")
        let newV = makeVault(person: "alice", slug: "connector-sign-ins")
        let oldItem = "aaaaaaaaaaaaaaaaaaaaaaaaaa"
        let newItem = "bbbbbbbbbbbbbbbbbbbbbbbbbb"
        let bundle: [String: Any] = [
            "v": 1,
            "def": "def1",
            "mint": ["kind": "static", "accessToken": "STATIC-1"],
        ]
        let box = try sealBundle(bundle, pub: oldV.pub, person: "alice", vault: "keys-asks-you", item: oldItem)

        // Move to new vault
        let moveMint = LoginMint(
            vault: "keys-asks-you", item: oldItem, box: box, keep: dummyKeep(), name: "Slack",
            moveTo: LoginMintMoveTo(vault: "connector-sign-ins", item: newItem, keep: dummyKeep()),
            reveal: nil
        )
        let moved = try await ConnMint.mintFromAsk(person: "alice", mint: moveMint, vaultToken: oldV.token, targetToken: newV.token, now: 1_000_000)
        XCTAssertEqual((moved.answer["minted"] as? [String: Any])?["accessToken"] as? String, "STATIC-1")
        let resealed = try XCTUnwrap(moved.answer["resealed"] as? [String: Any])
        let opened = try Sealing.openRaw(
            v: resealed["v"] as? Int ?? 0,
            epk: resealed["epk"] as? String ?? "",
            box: resealed["box"] as? String ?? "",
            recipient: newV.priv.publicKey.x963Representation,
            aad: try PwCrypto.fieldAad(person: "alice", vault: "connector-sign-ins", item: newItem, field: "value")
        ) { try newV.priv.sharedSecretFromKeyAgreement(with: $0) }
        let decoded = try XCTUnwrap(JSONSerialization.jsonObject(with: opened) as? [String: Any])
        XCTAssertEqual(decoded["def"] as? String, "def1")

        // Reveal returns bundle without refreshing or holding
        let revealMint = LoginMint(vault: "keys-asks-you", item: oldItem, box: box, keep: dummyKeep(), name: "Slack", moveTo: nil, reveal: true)
        let rev = try await ConnMint.mintFromAsk(person: "alice", mint: revealMint, vaultToken: oldV.token, now: 1_000_000)
        XCTAssertNil(rev.held)
        XCTAssertTrue((rev.answer["revealed"] as? String)?.contains("STATIC-1") == true)
    }

    // MARK: - When a refresh is tried again (TokenRetry.swift, shared/oauth/tokenretry.cases.json)

    func testTokenRetrySharedCases() throws {
        let url = try XCTUnwrap(Bundle(for: ConnMintTests.self).url(forResource: "tokenretry.cases", withExtension: "json"))
        let cases = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
        for c in try XCTUnwrap(cases["failure"] as? [[String: Any]]) {
            let i = try XCTUnwrap(c["in"] as? [String: Any])
            let f = TokenRetry.Failure(status: (i["status"] as? NSNumber)?.intValue, error: i["error"] as? String, network: i["network"] as? Bool ?? false)
            XCTAssertEqual(TokenRetry.kind(f).rawValue, c["kind"] as? String, c["name"] as? String ?? "")
        }
        for c in try XCTUnwrap(cases["wait"] as? [[String: Any]]) {
            let got = TokenRetry.wait(tries: (c["tries"] as? NSNumber)?.intValue ?? 0, retryAfter: c["retryAfter"] as? String, elapsedMs: (c["elapsedMs"] as? NSNumber)?.doubleValue ?? 0)
            XCTAssertEqual(got, (c["ms"] as? NSNumber)?.doubleValue, c["name"] as? String ?? "")
        }
        for c in try XCTUnwrap(cases["text"] as? [[String: Any]]) {
            let kind = try XCTUnwrap(TokenRetry.Kind(rawValue: c["kind"] as? String ?? ""))
            XCTAssertEqual(TokenRetry.text(kind, why: c["why"] as? String ?? ""), c["text"] as? String)
        }
    }

    private let googleMint: [String: Any] = ["kind": "oauth", "tokenUrl": "https://oauth2.example.com/token", "clientId": "cid", "refreshToken": "RT-1"]

    func testProviderBlipIsTriedAgain() async throws {
        final class Calls: @unchecked Sendable { var n = 0; var slept: [Double] = [] }
        let calls = Calls()
        let fetch: ConnMint.Fetch = { _ in
            calls.n += 1
            if calls.n == 1 { return (try JSONSerialization.data(withJSONObject: ["error": "internal_failure"]), 500, nil) }
            return (try JSONSerialization.data(withJSONObject: ["access_token": "AT-1", "expires_in": 3600]), 200, nil)
        }
        let got = try await ConnMint.refresh(googleMint, fetch: fetch, now: 1000, sleep: { calls.slept.append($0) })
        XCTAssertEqual(got.accessToken, "AT-1")
        XCTAssertEqual(calls.n, 2)
        XCTAssertEqual(calls.slept, [500])
    }

    func testLastingOutageAndRefusals() async throws {
        final class Calls: @unchecked Sendable { var n = 0 }
        func failing(_ status: Int, _ error: String) -> (Calls, ConnMint.Fetch) {
            let c = Calls()
            return (c, { _ in c.n += 1; return (try JSONSerialization.data(withJSONObject: ["error": error]), status, nil) })
        }
        let (down, downFetch) = failing(503, "temporarily_unavailable")
        do {
            _ = try await ConnMint.refresh(googleMint, fetch: downFetch, sleep: { _ in })
            XCTFail("an outage must fail")
        } catch {
            XCTAssertEqual(error.localizedDescription, "The provider had a temporary problem (temporarily_unavailable). Try again in a moment.")
        }
        XCTAssertEqual(down.n, 3)
        let (gone, goneFetch) = failing(400, "invalid_grant")
        do {
            _ = try await ConnMint.refresh(googleMint, fetch: goneFetch, sleep: { _ in })
            XCTFail("an ended sign-in must fail")
        } catch {
            XCTAssertTrue(error.localizedDescription.contains("sign the connector in again"))
        }
        XCTAssertEqual(gone.n, 1)
    }
}
