import Foundation
import XCTest
@testable import CreatorToolsetMac

/// The account server, stubbed: each request is answered from `routes` by its path, and remembered.
final class StubServer: URLProtocol {
    nonisolated(unsafe) static var routes: [String: (Int, String)] = [:]
    nonisolated(unsafe) static var seen: [URLRequest] = []

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        Self.seen.append(request)
        let (code, body) = Self.routes[request.url?.path ?? ""] ?? (404, "")
        var headers = ["Content-Type": "application/json"]
        if code == 302 { headers["Location"] = "https://appleid.example.com/auth" }
        let response = HTTPURLResponse(url: request.url!, statusCode: code, httpVersion: "HTTP/1.1", headerFields: headers)!
        if code == 302 {
            // the client's no-redirect delegate turns this down, so the 302 itself comes back
            client?.urlProtocol(self, wasRedirectedTo: URLRequest(url: URL(string: headers["Location"]!)!), redirectResponse: response)
        }
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

final class AccountTests: XCTestCase {
    private var client: AccountClient {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubServer.self]
        return AccountClient(server: URL(string: "https://accounts.example.com")!, session: URLSession(configuration: config))
    }

    override func setUp() {
        StubServer.routes = [:]
        StubServer.seen = []
    }

    func testAccountCodeComesOnlyFromTheAccountLink() {
        XCTAssertEqual(accountCode(from: URL(string: "creatortoolset://account?code=abc123")!), "abc123")
        XCTAssertEqual(accountCode(from: URL(string: "CreatorToolset://Account?state=x&code=a%2Fb")!), "a/b")
        XCTAssertNil(accountCode(from: URL(string: "creatortoolset://account")!))
        XCTAssertNil(accountCode(from: URL(string: "creatortoolset://account?code=")!))
        XCTAssertNil(accountCode(from: URL(string: "creatortoolset://review/abc?code=abc123")!))
        XCTAssertNil(accountCode(from: URL(string: "https://accounts.example.com/account?code=abc123")!))
        XCTAssertTrue(isConnectDone(URL(string: "creatortoolset://connect")!))
        XCTAssertFalse(isConnectDone(URL(string: "creatortoolset://review/connect")!))
        XCTAssertFalse(isConnectDone(URL(string: "https://creatortoolset.com/connect")!))
    }

    func testAccountServerSetting() {
        XCTAssertEqual(accountServerURL(nil), defaultAccountServer)   // never set
        XCTAssertNil(accountServerURL(""))                       // empty: no account step
        XCTAssertNil(accountServerURL("  "))
        XCTAssertEqual(accountServerURL("https://accounts.example.com/x")?.absoluteString, "https://accounts.example.com")
        XCTAssertNil(accountServerURL("http://accounts.example.com"))   // http only for this Mac
    }

    func testRelayTokenIsMintedFromTheSignIn() async throws {
        StubServer.routes["/api/account/relay-token"] = (200, #"{"token":"relay-1","expiresIn":3600}"#)
        let minted = try await client.relayToken("cta_tok")
        XCTAssertEqual(minted.token, "relay-1")
        XCTAssertEqual(minted.expiresIn, 3600)
        let sent = StubServer.seen.last!
        XCTAssertEqual(sent.httpMethod, "POST")
        XCTAssertEqual(sent.value(forHTTPHeaderField: "Authorization"), "Bearer cta_tok")
        StubServer.routes["/api/account/relay-token"] = (503, #"{"error":"Connect is not set up on this site"}"#)
        do { _ = try await client.relayToken("cta_tok"); XCTFail("a site without Connect gives no token") } catch {}
    }

    func testCodeExchange() async throws {
        StubServer.routes["/api/account/token"] = (200, #"{"token":"tok-1","name":"Sam Tiny","email":"sam@tinyacrobatics.com"}"#)
        let (token, profile) = try await client.exchange("abc123", verifier: "v-123")
        XCTAssertEqual(token, "tok-1")
        XCTAssertEqual(profile, AccountProfile(name: "Sam Tiny", email: "sam@tinyacrobatics.com"))
        let sent = StubServer.seen.last!
        XCTAssertEqual(sent.httpMethod, "POST")
        let body = sent.httpBody ?? sent.httpBodyStream.map { stream in
            stream.open(); defer { stream.close() }
            var data = Data(), buffer = [UInt8](repeating: 0, count: 1024)
            while stream.hasBytesAvailable { let n = stream.read(&buffer, maxLength: 1024); if n <= 0 { break }; data.append(buffer, count: n) }
            return data
        }
        XCTAssertEqual(try JSONDecoder().decode([String: String].self, from: body!), ["code": "abc123", "verifier": "v-123"])
    }

    func testLinkedSignInsComeWithTheAccount() async throws {
        StubServer.routes["/api/account/token"] = (200, #"{"token":"tok-3","name":"Sam","email":"sam@tinyacrobatics.com","provider":"google","logins":[{"provider":"github","email":"sam@gh.test","name":"sam"}]}"#)
        let (_, profile) = try await client.exchange("abc123", verifier: "v-123")
        XCTAssertEqual(profile.provider, "google")
        XCTAssertEqual(profile.logins, [AccountLogin(provider: "github", email: "sam@gh.test")])
        StubServer.routes["/api/account/link-start"] = (200, #"{"link":"ticket-1"}"#)
        let ticket = try await client.linkStart("cta_tok")
        XCTAssertEqual(ticket, "ticket-1")
        XCTAssertEqual(StubServer.seen.last?.value(forHTTPHeaderField: "Authorization"), "Bearer cta_tok")
        StubServer.routes["/api/account/logins/github"] = (200, #"{"name":"Sam","email":"sam@tinyacrobatics.com","provider":"google","logins":[]}"#)
        let after = try await client.unlink("github", token: "cta_tok")
        XCTAssertEqual(StubServer.seen.last?.httpMethod, "DELETE")
        XCTAssertEqual(after.logins, [])
    }

    func testPkcePair() {
        // challenge = base64url(SHA-256(verifier)) without padding; the expected value was computed independently
        // (Python hashlib + urlsafe_b64encode)
        let known = Pkce(verifier: "dBjftJeZ4CVP-mJ92K27uhbUJU1p1r_wW1gFWFOEjXk")
        XCTAssertEqual(known.challenge, "ngF5GsXcbwljx6u133FFr3Xht9xooA_DuaX_3QwODtc")
        let fresh = Pkce.make()
        XCTAssertEqual(fresh.verifier.count, 43)
        XCTAssertNil(fresh.verifier.rangeOfCharacter(from: CharacterSet(charactersIn: "+/=")))
        XCTAssertNotEqual(fresh.verifier, Pkce.make().verifier)
    }

    func testNoVerifiedEmailIsAnEmptyEmail() async throws {
        StubServer.routes["/api/account/token"] = (200, #"{"token":"tok-2","name":"Jo Tiny","email":null}"#)
        let (_, profile) = try await client.exchange("abc123", verifier: "v-123")
        XCTAssertEqual(profile, AccountProfile(name: "Jo Tiny", email: ""))
        XCTAssertEqual(try JSONDecoder().decode(AccountProfile.self, from: Data(#"{"name":"Jo Tiny","email":null}"#.utf8)).email, "")
    }

    func testUsedAndExpiredCodesAreRejectedWithTheServersWords() async {
        for (code, why) in [(400, "code already used"), (410, "code expired")] {
            StubServer.routes["/api/account/token"] = (code, #"{"error":"\#(why)"}"#)
            do {
                _ = try await client.exchange("abc123", verifier: "v-123")
                XCTFail("\(code) should fail")
            } catch {
                XCTAssertEqual(error as? AccountError, .codeRejected(why))
            }
        }
    }

    func testNotSetUp() async throws {
        // the sign-in page: 404 or 501 = not set up; its redirect to Apple = set up (not followed)
        for code in [404, 501] {
            StubServer.routes["/api/account/login/apple"] = (code, "")
            let off = try await client.isSetUp("apple")
            XCTAssertFalse(off)
        }
        // only the redirect to Apple or Google means sign-in is there: a site login's 401, a fork's app page (200) or an
        // error would show sign-in buttons that lead nowhere, with no way past the step
        for code in [200, 401, 403, 500] {
            StubServer.routes["/api/account/login/apple"] = (code, "")
            let no = try await client.isSetUp("apple")
            XCTAssertFalse(no, "\(code)")
        }
        StubServer.routes["/api/account/login/apple"] = (302, "")
        let on = try await client.isSetUp("apple")
        XCTAssertTrue(on)
        XCTAssertFalse(StubServer.seen.contains { $0.url?.host == "appleid.example.com" })
        XCTAssertEqual(client.loginURL("google", challenge: "c1").absoluteString, "https://accounts.example.com/api/account/login/google?app=1&challenge=c1")
        XCTAssertEqual(client.loginURL("github", challenge: "c1").absoluteString, "https://accounts.example.com/api/account/login/github?app=1&challenge=c1")
        XCTAssertEqual(client.loginURL("github", challenge: "c1", link: "t-1_x").absoluteString, "https://accounts.example.com/api/account/login/github?app=1&challenge=c1&link=t%2D1%5Fx")
        // the probe also carries a challenge (the server refuses an app sign-in start without one)
        XCTAssertTrue(StubServer.seen.contains { ($0.url?.query ?? "").contains("challenge=") })
        // past the sign-in page a 404 is a code it doesn't know: never a way around the account
        StubServer.routes["/api/account/token"] = (404, "")
        do {
            _ = try await client.exchange("abc123", verifier: "v-123")
            XCTFail("404 should fail")
        } catch {
            XCTAssertEqual(error as? AccountError, .codeRejected("the server answered 404"))
        }
    }

    /// A creatortoolset://account link with no sign-in started in this app is someone else's code: never swapped.
    @MainActor func testAccountLinkNeedsASignInInFlight() async {
        let saved = UserDefaults.standard.string(forKey: "accountServer")
        UserDefaults.standard.set("https://accounts.example.com", forKey: "accountServer")
        defer { UserDefaults.standard.set(saved, forKey: "accountServer") }
        let reply = await Account().link(code: "someone-elses-code")
        XCTAssertEqual(reply["state"], "error")
        XCTAssertTrue(reply["message"]?.contains("didn't come from this app") == true)
    }

    func testOfferedProvidersAreOnlyTheOnesWithKeys() async throws {
        // a provider the server has no keys for answers 404 or 501: no button for it
        StubServer.routes["/api/account/login/apple"] = (501, "")
        StubServer.routes["/api/account/login/google"] = (302, "")
        StubServer.routes["/api/account/login/github"] = (302, "")
        let up = try await client.offeredProviders()
        XCTAssertEqual(up, ["google", "github"])
        StubServer.routes["/api/account/login/google"] = (404, "")
        StubServer.routes["/api/account/login/github"] = (404, "")
        let none = try await client.offeredProviders()
        XCTAssertEqual(none, [])
    }

    /// Signed out on the default account server: the answer comes from the app's own list of proven sign-ins, with no
    /// call to that server (a call there would hang or fail in this test: nothing answers a request here). An empty list
    /// means no sign-in is offered, which setup reads as "no account screen".
    @MainActor func testASignedOutStatusAsksTheDefaultAccountServerNothing() async {
        XCTAssertTrue(Set(accountLive).isSubset(of: Set(accountProviders)))
        let account = Account()
        guard account.server?.absoluteString == defaultAccountServer.absoluteString, account.profile == nil else { return }   // this Mac's own setting, or a kept sign-in
        let started = Date()
        let reply = await account.status()
        XCTAssertLessThan(Date().timeIntervalSince(started), 1)
        if accountLive.isEmpty {
            XCTAssertEqual(reply["state"], "notSetUp")
        } else {
            XCTAssertEqual(reply, ["state": "signedOut", "providers": accountLive.joined(separator: ",")])
        }
        // signing out with nothing signed in is the same answer, and still no call
        let out = await account.signOut()
        XCTAssertEqual(out, reply)
    }

    func testAccountMessagesOnlyFromTheWindowsOwnPage() {
        XCTAssertEqual(accountAsk("status", mainFrame: true), "status")
        XCTAssertEqual(accountAsk("signout", mainFrame: true), "signout")
        XCTAssertEqual(accountAsk("offered", mainFrame: true), "offered")
        XCTAssertEqual(accountAsk("window", mainFrame: true), "window")
        XCTAssertNil(accountAsk("window", mainFrame: false))
        XCTAssertNil(accountAsk("signout", mainFrame: false))
        XCTAssertEqual(accountAsk("google", mainFrame: true), "google")
        XCTAssertEqual(accountAsk("github", mainFrame: true), "github")
        XCTAssertNil(accountAsk("microsoft", mainFrame: true))   // not a provider here
        XCTAssertNil(accountAsk("github", mainFrame: false))
        XCTAssertEqual(accountAsk("link:github", mainFrame: true), "link:github")
        XCTAssertEqual(accountAsk("unlink:apple", mainFrame: true), "unlink:apple")
        XCTAssertNil(accountAsk("link:microsoft", mainFrame: true))
        XCTAssertNil(accountAsk("unlink:github", mainFrame: false))
        XCTAssertNil(accountAsk("link:", mainFrame: true))
        XCTAssertEqual(accountError(from: URL(string: "creatortoolset://account?error=That%20sign-in%20is%20taken")!), "That sign-in is taken")
        XCTAssertNil(accountError(from: URL(string: "creatortoolset://account?code=x")!))
        XCTAssertNil(accountAsk("status", mainFrame: false))   // an embed inside the page
        XCTAssertNil(accountAsk("apple", mainFrame: false))
        XCTAssertNil(accountAsk("delete", mainFrame: true))
        XCTAssertNil(accountAsk(["status"], mainFrame: true))
    }

    func testMeSendsTheTokenAndSaysWhenItNoLongerWorks() async throws {
        StubServer.routes["/api/account/me"] = (200, #"{"name":"Sam Tiny","email":"sam@tinyacrobatics.com"}"#)
        let me = try await client.me("tok-1")
        XCTAssertEqual(me.email, "sam@tinyacrobatics.com")
        XCTAssertEqual(StubServer.seen.last?.value(forHTTPHeaderField: "Authorization"), "Bearer tok-1")
        StubServer.routes["/api/account/me"] = (401, "")
        do {
            _ = try await client.me("tok-1")
            XCTFail("401 should fail")
        } catch {
            XCTAssertEqual(error as? AccountError, .signedOut)
        }
    }

    func testAPackIsReadByTheAppForItsAlert() throws {
        let text = #"{"format":1,"id":"tiny","name":"  Tiny Home ","captionStyles":[{"name":"a"},{"name":"b"}],"instructions":{"captions.lines":"x"},"home":{"hidden":[]}}"#
        let pack = try XCTUnwrap(packToPublish(text))
        XCTAssertEqual(pack.name, "Tiny Home")
        XCTAssertEqual(pack.holds, "1 instruction, 2 caption styles, a Home layout")
        let body = try XCTUnwrap(JSONSerialization.jsonObject(with: pack.body) as? [String: Any])
        XCTAssertEqual(body["rights"] as? Bool, true)
        XCTAssertEqual((body["pack"] as? [String: Any])?["id"] as? String, "tiny")
        // not a pack: nothing to publish
        XCTAssertEqual(packToPublish("{\"name\":\"Two\\nlines\\u0007\"}")?.name, "Two lines")
        XCTAssertNil(packToPublish("[1,2]"))
        XCTAssertNil(packToPublish(#"{"id":"no-name"}"#))
        XCTAssertNil(packToPublish(#"{"name":"big","x":"\#(String(repeating: "a", count: 600_000))"}"#))
        let words = publishAlertText(name: "Tiny Home", holds: "a Home layout", host: "creatortoolset.com", who: "zoe@example.com")
        XCTAssertEqual(words.message, "Publish “Tiny Home” to Community?")
        XCTAssertEqual(words.detail, "It goes to creatortoolset.com for review, from your account zoe@example.com. It holds: a Home layout.")
    }

    func testSubmitSendsTheTokenAndSaysWhatTheCatalogSaid() async throws {
        let body = try XCTUnwrap(packToPublish(#"{"name":"Tiny"}"#)).body
        StubServer.routes["/api/pack-catalog/submit"] = (201, #"{"status":"pending"}"#)
        try await client.submit(body, token: "cta_x")
        XCTAssertEqual(StubServer.seen.last?.value(forHTTPHeaderField: "Authorization"), "Bearer cta_x")
        StubServer.routes["/api/pack-catalog/submit"] = (429, #"{"error":"You have 5 packs waiting for review.","problems":[]}"#)
        do { try await client.submit(body, token: "cta_x"); XCTFail("refused") } catch {
            XCTAssertEqual(error as? AccountError, .refused("You have 5 packs waiting for review."))
        }
        StubServer.routes["/api/pack-catalog/submit"] = (401, #"{"error":"Sign in to publish packs"}"#)
        do { try await client.submit(body, token: "cta_x"); XCTFail("signed out") } catch {
            XCTAssertEqual(error as? AccountError, .signedOut)
        }
    }

    func testKeychainKeepsAndForgetsTheToken() {
        let service = "com.creatortoolset.mac.account.tests"
        defer { DeviceVault.remove(for: "accounts.example.com", service: service) }
        XCTAssertTrue(DeviceVault.save("tok-1", for: "accounts.example.com", service: service))
        XCTAssertTrue(DeviceVault.save("tok-2", for: "accounts.example.com", service: service))   // replaces
        XCTAssertEqual(DeviceVault.token(for: "accounts.example.com", service: service), "tok-2")
        XCTAssertNil(DeviceVault.token(for: "other.example.com", service: service))
        DeviceVault.remove(for: "accounts.example.com", service: service)
        XCTAssertNil(DeviceVault.token(for: "accounts.example.com", service: service))
    }

    /// Two account servers on one host keep their own tokens; default ports are the same server.
    @MainActor func testAccountTokenIsKeptPerServerPort() {
        let a = URL(string: "https://accounts.example.com:8443")!
        let b = URL(string: "https://accounts.example.com:9443")!
        defer { Account.forgetToken(for: a); Account.forgetToken(for: b) }
        XCTAssertTrue(Account.keepToken("tok-a", for: a))
        XCTAssertTrue(Account.keepToken("tok-b", for: b))
        XCTAssertEqual(DeviceVault.token(for: a, service: Account.vault), "tok-a")
        XCTAssertEqual(DeviceVault.token(for: b, service: Account.vault), "tok-b")
        Account.forgetToken(for: a)
        XCTAssertNil(DeviceVault.token(for: a, service: Account.vault))
        XCTAssertEqual(DeviceVault.token(for: b, service: Account.vault), "tok-b")
        let plain = URL(string: "https://accounts.example.com")!
        let explicit = URL(string: "https://accounts.example.com:443")!
        defer { Account.forgetToken(for: plain) }
        XCTAssertTrue(Account.keepToken("tok-plain", for: plain))
        XCTAssertEqual(DeviceVault.token(for: explicit, service: Account.vault), "tok-plain")
    }

    /// A token from before host:port keying is found for the server on that host, and moves to its own key on save.
    @MainActor func testLegacyBareHostAccountTokenMigratesOnSave() {
        let url = URL(string: "https://legacy.example.com:8443")!
        defer { Account.forgetToken(for: url) }
        XCTAssertTrue(DeviceVault.save("tok-old", for: "legacy.example.com", service: Account.vault))
        XCTAssertEqual(DeviceVault.token(for: url, service: Account.vault), "tok-old")
        XCTAssertTrue(Account.keepToken("tok-new", for: url))
        XCTAssertEqual(DeviceVault.token(for: url, service: Account.vault), "tok-new")
        XCTAssertNil(DeviceVault.token(for: "legacy.example.com", service: Account.vault))
    }

    /// Forgetting the account's token clears its host:port item and the legacy bare-host item of that host.
    @MainActor func testForgetAccountTokenClearsScopedAndLegacyItems() {
        let url = URL(string: "https://forget.example.com:8443")!
        XCTAssertTrue(Account.keepToken("tok", for: url))
        XCTAssertTrue(DeviceVault.save("tok-legacy", for: "forget.example.com", service: Account.vault))
        Account.forgetToken(for: url)
        XCTAssertNil(DeviceVault.token(for: url, service: Account.vault))
        XCTAssertNil(DeviceVault.token(for: "forget.example.com", service: Account.vault))
    }
}
