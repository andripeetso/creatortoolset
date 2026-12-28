import XCTest
import WebKit
import AVFoundation
@testable import CreatorToolset

/// Where the connection system and the workspaces meet: the app's own pick of computer, pairing links that never
/// connect by themselves, one change line per server, and media tickets for what can't sign each request.
@MainActor
final class PhoneIntegrateTests: XCTestCase {
    private func computer(_ id: String, _ status: AccountComputer.Status, linkedAt: Double? = nil) -> AccountComputer {
        AccountComputer(id: id, name: id, endpoint: URL(string: "https://\(id).connect.example/"), status: status, linkedAt: linkedAt)
    }

    // MARK: the app picks the computer

    func testOfflineDropOutAndTheOnlyOneLeftIsPicked() {
        let list = [computer("a", .offline, linkedAt: 9), computer("b", .online, linkedAt: 1)]
        XCTAssertEqual(AccountServers.pick(list, answersHere: ["a"], lastUsed: "a"), "b")
        XCTAssertNil(AccountServers.pick([computer("a", .offline)], answersHere: [], lastUsed: nil))
        XCTAssertNil(AccountServers.pick([], answersHere: [], lastUsed: nil))
    }

    func testTheOneOnThisNetworkThenTheLastUsedThenTheNewest() {
        let list = [computer("a", .online, linkedAt: 1), computer("b", .online, linkedAt: 3), computer("c", .online, linkedAt: 2)]
        XCTAssertEqual(AccountServers.pick(list, answersHere: ["c"], lastUsed: "a"), "c")
        // two answer here: that doesn't tell, the last used does
        XCTAssertEqual(AccountServers.pick(list, answersHere: ["a", "c"], lastUsed: "a"), "a")
        XCTAssertEqual(AccountServers.pick(list, answersHere: [], lastUsed: "a"), "a")
        // the last used is offline or unknown: the newest link
        XCTAssertEqual(AccountServers.pick(list, answersHere: [], lastUsed: "gone"), "b")
        XCTAssertEqual(AccountServers.pick(list, answersHere: [], lastUsed: nil), "b")
    }

    func testAListOnlyWhenItTrulyCantTell() {
        // linked at the same moment, or no dates: no guess
        XCTAssertNil(AccountServers.pick([computer("a", .online, linkedAt: 5), computer("b", .online, linkedAt: 5)], answersHere: [], lastUsed: nil))
        XCTAssertNil(AccountServers.pick([computer("a", .online), computer("b", .online, linkedAt: 5)], answersHere: [], lastUsed: nil))
    }

    // MARK: pairing links

    func testPairingLinksAreReadFromEveryShape() throws {
        let web = try XCTUnwrap(PairingLinks.target(URL(string: "https://mac-1.connect.example/#token=abcdefghjkmn")!))
        XCTAssertEqual(web.origin.absoluteString, "https://mac-1.connect.example/")
        XCTAssertEqual(web.code, "ABCDEFGHJKMN")
        let encoded = "https%3A%2F%2Fmac-1.connect.example%2F%23token%3DABCDEFGHJKMN"
        let app = try XCTUnwrap(PairingLinks.target(URL(string: "creatortoolset://pair?pairingUrl=\(encoded)")!))
        XCTAssertEqual(app, web)
        XCTAssertEqual(PairingLinks.target(URL(string: "https://example.test/?token=ABCDEFGHJKMN")!)?.code, "ABCDEFGHJKMN")
        // not pairing links: the account's own sign-in callbacks, a page, a link with no code
        XCTAssertNil(PairingLinks.target(URL(string: "creatortoolset://account?code=x")!))
        XCTAssertNil(PairingLinks.target(URL(string: "https://creatortoolset.com/pricing")!))
        XCTAssertNil(PairingLinks.target(URL(string: "https://creatortoolset.com/#token=")!))
    }

    func testALinkOpensAddFilledInAndConnectsNothing() {
        let links = PairingLinks.shared
        let before = Connections.shared.servers
        StubServer.reset()
        XCTAssertTrue(links.open(URL(string: "https://evil.example/#token=ABCDEFGHJKMN")!))
        XCTAssertEqual(links.pending?.origin.host(), "evil.example")
        XCTAssertEqual(links.pending?.code, "ABCDEFGHJKMN")
        // nothing saved and nothing asked: the person confirms on the Add screen
        XCTAssertEqual(Connections.shared.servers, before)
        XCTAssertTrue(StubServer.asked.isEmpty)
        XCTAssertFalse(links.open(URL(string: "https://creatortoolset.com/docs")!))
        links.pending = nil
    }

    // MARK: one change line per server

    func testTheScreensReadTheSupervisorsLineOfTheServerInUse() async {
        let mac = ServerEntry(serverId: "mac", label: "Mac", routes: [.paired(URL(string: "https://mac.example/")!)],
                              home: URL(string: "https://mac.example/")!)
        let box = ServerEntry(serverId: "box", label: "Box", routes: [.paired(URL(string: "https://box.example/")!)],
                              home: URL(string: "https://box.example/")!)
        let connections = Connections(saved: ServerRegistry.Saved(servers: [mac, box], currentKey: mac.key), live: false)
        var reader = connections.events().makeAsyncIterator()
        XCTAssertEqual(connections.listenerCount, 1)
        connections.deliver("box", ServerEvents.Event(name: "change", data: "{\"topic\":\"chats\"}"))   // not in use: not told
        connections.deliver("mac", ServerEvents.Event(name: "change", data: "{\"topic\":\"review\"}"))
        let first = await reader.next()
        XCTAssertEqual(first?.field("topic"), "review")
        // another server in use: every reader reads again
        connections.use(key: box.key)
        let second = await reader.next()
        XCTAssertEqual(second?.name, "hello")
        connections.deliver("box", ServerEvents.Event(name: "change", data: "{\"topic\":\"chats\"}"))
        let third = await reader.next()
        XCTAssertEqual(third?.field("topic"), "chats")
    }

    func testTheAppsSyncReadersOpenNoLineOfTheirOwn() {
        guard Connections.shared.live else { return }
        let before = Connections.shared.listenerCount
        var stream: AsyncStream<ServerEvents.Event>? = ServerEvents.stream("/api/sync/events")
        XCTAssertEqual(Connections.shared.listenerCount, before + 1)
        XCTAssertNotNil(stream)
        stream = nil
    }

    // MARK: media tickets

    func testADPoPSessionsBackgroundUploadCarriesAWriteTicketInAHeaderNotAProof() async throws {
        StubServer.reset()
        StubServer.answers["/api/auth/media-ticket/upload"] = (200, #"{"ticket":"ctm_abc","use":"upload","path":"/api/library/uploads/u1","write":true,"expiresAt":"x"}"#)
        var api = API(server: URL(string: "https://mac.example/")!, cookie: nil, workspace: "ws-a")
        api.credential = Credential(kind: .dpop, token: "cts_t")
        let request = api.request("/api/library/uploads/u1", method: "PATCH")
        XCTAssertNotNil(request.value(forHTTPHeaderField: "DPoP"))
        let later = try await api.background(request, prefix: "/api/library/uploads/u1", session: StubServer.session)
        // the ticket rides in a header, never in the URL (URLs end up in access logs)
        XCTAssertEqual(later.url, request.url)
        XCTAssertFalse(try XCTUnwrap(later.url?.absoluteString).contains("ctm_abc"))
        XCTAssertEqual(later.value(forHTTPHeaderField: "X-CT-Ticket"), "ctm_abc")
        XCTAssertNil(later.value(forHTTPHeaderField: "DPoP"))
        XCTAssertNil(later.value(forHTTPHeaderField: "Authorization"))
        XCTAssertEqual(later.value(forHTTPHeaderField: "X-CT-Workspace"), "ws-a")
        XCTAssertEqual(later.httpMethod, "PATCH")
        // the ticket was asked for that path, as an upload (writing), with the session's own signed request
        let asked = try XCTUnwrap(StubServer.bodies["/api/auth/media-ticket/upload"])
        let body = try JSONSerialization.jsonObject(with: Data(asked.utf8)) as? [String: Any]
        XCTAssertEqual(body?["write"] as? Bool, true)
        XCTAssertEqual(body?["path"] as? String, "/api/library/uploads/u1")

        // a Bearer session's request goes as it is (its token holds for days)
        api.credential = Credential(kind: .bearer, token: "cts_b")
        let bearer = api.request("/api/library/uploads/u1", method: "PATCH")
        StubServer.reset()
        let same = try await api.background(bearer, prefix: "/api/library/uploads/u1", session: StubServer.session)
        XCTAssertEqual(same, bearer)
        XCTAssertTrue(StubServer.asked.isEmpty)
    }

    func testWebSignInRetriesWithoutReplacingTheOpenPage() async {
        StubServer.reset()
        defer { StubServer.reset() }
        let route = "/api/auth/media-ticket/media"
        var api = API(server: URL(string: "https://mac.example/")!, cookie: nil)
        let local = WebSignIn()
        _ = await local.refresh(api, session: StubServer.session)
        XCTAssertTrue(local.ready)
        XCTAssertTrue(StubServer.asked.isEmpty)

        api.credential = Credential(kind: .bearer, token: "cts_test")
        let page = WebSignIn()
        let store = page.store
        XCTAssertFalse(store.isPersistent)
        StubServer.answers[route] = (502, "{}")
        let first = await page.refresh(api, session: StubServer.session)
        XCTAssertNil(first)
        XCTAssertFalse(page.ready)
        XCTAssertTrue(page.failed)

        StubServer.answers[route] = (200, #"{"ticket":"ctm_first"}"#)
        let next = await page.refresh(api, session: StubServer.session)
        XCTAssertEqual(next, .seconds(240))
        XCTAssertTrue(page.ready)
        XCTAssertFalse(page.failed)
        let otherCookies = await local.store.httpCookieStore.allCookies()
        XCTAssertTrue(otherCookies.isEmpty)

        StubServer.answers[route] = (502, "{}")
        let retry = await page.refresh(api, session: StubServer.session)
        XCTAssertEqual(retry, .seconds(10))
        XCTAssertTrue(page.ready)
        XCTAssertTrue(page.failed)
        StubServer.answers[route] = (200, #"{"ticket":"ctm_new"}"#)
        _ = await page.refresh(api, session: StubServer.session)
        XCTAssertTrue(page.store === store)
        XCTAssertFalse(page.failed)
        let cookies = await store.httpCookieStore.allCookies()
        XCTAssertEqual(cookies.map(\.value), ["ctm_new"])
    }

    func testAWebViewsTicketCookieStaysOnItsHost() throws {
        let https = try XCTUnwrap(MediaTicket.cookie("ctm_x", for: URL(string: "https://mac.example/")!))
        XCTAssertEqual(https.name, "ct_ticket")
        XCTAssertEqual(https.value, "ctm_x")
        XCTAssertEqual(https.domain, "mac.example")
        XCTAssertEqual(https.path, "/")
        XCTAssertTrue(https.isSecure)
        XCTAssertTrue(https.isHTTPOnly)
        XCTAssertEqual(https.sameSitePolicy, .sameSiteStrict)
        // a computer on the LAN is plain http: a secure cookie would never be sent there
        let lan = try XCTUnwrap(MediaTicket.cookie("ctm_x", for: URL(string: "http://10.0.0.20:43190/")!))
        XCTAssertFalse(lan.isSecure)
        XCTAssertTrue(lan.isHTTPOnly)
    }

    func testADPoPSessionsPlayerCarriesItsTicketAsACookieNeverInTheURL() throws {
        var api = API(server: URL(string: "https://mac.example/")!, cookie: nil, workspace: "ws-a")
        api.credential = Credential(kind: .dpop, token: "cts_t")
        XCTAssertTrue(api.player("/api/library/media/v1/play") is TicketPlayer)
        let asset = api.playerAsset("/api/library/media/v1/play", ticket: "ctm_play")
        XCTAssertEqual(asset.url.absoluteString, "https://mac.example/api/library/media/v1/play")
        let options = api.playerOptions(ticket: "ctm_play")
        let cookies = try XCTUnwrap(options[AVURLAssetHTTPCookiesKey] as? [HTTPCookie])
        let ticket = try XCTUnwrap(cookies.first { $0.name == "ct_ticket" })
        XCTAssertEqual(ticket.value, "ctm_play")
        XCTAssertEqual(ticket.domain, "mac.example")
        XCTAssertTrue(ticket.isHTTPOnly)
        // never in a header option (those are not scoped to the host) and never a stale proof
        XCTAssertEqual(options["AVURLAssetHTTPHeaderFieldsKey"] as? [String: String], ["X-CT-Workspace": "ws-a"])
        // a cookie session's player needs none
        XCTAssertFalse(API(server: URL(string: "https://mac.example/")!, cookie: "c").player("/x") is TicketPlayer)
    }

    // MARK: what a 401 says

    func testA401sCodeDecidesBetweenTryAgainAndSignedOut() {
        let paired = Route.paired(URL(string: "http://10.0.0.20:43190/")!)
        let account = Route.account(URL(string: "https://mac.connect.example/")!)
        XCTAssertFalse(ConnectionFailure.status(401, route: paired, code: "INVALID_DPOP").blocked)      // a fresh proof next time
        XCTAssertFalse(ConnectionFailure.status(401, route: account, code: "SESSION_EXPIRED").blocked)  // minted again
        XCTAssertTrue(ConnectionFailure.status(401, route: account, code: "SESSION_REVOKED").blocked)   // waits for the person
        XCTAssertTrue(ConnectionFailure.status(401, route: paired, code: "SESSION_REVOKED").blocked)
        XCTAssertTrue(ConnectionFailure.status(401, route: paired, code: "INVALID_TOKEN").blocked)
        XCTAssertEqual(ConnectionFailure.status(401, route: paired, code: "SESSION_REVOKED").detail,
                       "This device was signed out on the computer. Pair it again.")
    }

    func testARevokedAccountComputerSaysSignedOutUntilSignInAgain() {
        let url = URL(string: "https://mac-r.connect.example/")!
        let mac = ServerEntry(serverId: "mac-revoked", label: "Mac", routes: [.account(url)], home: url)
        let connections = Connections(saved: ServerRegistry.Saved(servers: [mac], currentKey: mac.key), live: false)
        ServerRegistry.setCredential(mac.serverId, routeId: Route.accountId, Credential(kind: .dpop, token: "cts_r"))
        defer { ServerRegistry.forgetCredentials(mac) }
        connections.lineRefused(mac.serverId, route: mac.routes[0], status: 401, code: "INVALID_DPOP")
        XCTAssertNotNil(ServerRegistry.credential(mac.serverId, route: mac.routes[0]))   // only the proof was off
        XCTAssertNil(connections.entry(mac.serverId)?.signedOut)
        connections.lineRefused(mac.serverId, route: mac.routes[0], status: 401, code: "SESSION_REVOKED")
        XCTAssertNil(ServerRegistry.credential(mac.serverId, route: mac.routes[0]))
        let revoked = connections.entry(mac.serverId)!
        XCTAssertEqual(revoked.signedOut, true)   // still saved, never retried by itself
        XCTAssertEqual(ConnectionWords.status(revoked, ConnectionState(phase: .blocked)), "Signed out")
        connections.signInAgain(mac.serverId)   // the next try mints a session through the account
        XCTAssertNil(connections.entry(mac.serverId)?.signedOut)
        XCTAssertEqual(connections.servers.count, 1)
    }

    func testARevokedPairedComputerSaysSignedOutAndPairingAgainClearsIt() {
        let lan = URL(string: "http://10.0.0.21:43190/")!
        let box = ServerEntry(serverId: "box-revoked", label: "Edit box", routes: [.paired(lan)], home: lan)
        let connections = Connections(saved: ServerRegistry.Saved(servers: [box], currentKey: box.key), live: false)
        ServerRegistry.setCredential(box.serverId, routeId: box.routes[0].id, Credential(kind: .bearer, token: "ctp_r"))
        defer { ServerRegistry.forgetCredentials(box) }
        connections.lineRefused(box.serverId, route: box.routes[0], status: 401, code: "SESSION_REVOKED")
        XCTAssertNil(ServerRegistry.credential(box.serverId, route: box.routes[0]))
        XCTAssertEqual(connections.entry(box.serverId)?.signedOut, true)
        // Sign in again opens Add with its address; the pairing that follows saves it signed in again
        connections.add(serverId: box.serverId, label: box.label, route: .paired(lan), credential: nil, username: nil)
        XCTAssertNil(connections.entry(box.serverId)?.signedOut)
    }

    func testAPairedRouteRevokedOnAnAccountComputerLeavesItConnectedThroughTheAccount() {
        let lan = URL(string: "http://10.0.0.22:43190/")!
        let tunnel = URL(string: "https://mac-p.connect.example/")!
        let mac = ServerEntry(serverId: "mac-paired-revoked", label: "Mac", routes: [.paired(lan), .account(tunnel)], home: lan)
        let connections = Connections(saved: ServerRegistry.Saved(servers: [mac], currentKey: mac.key), live: false)
        connections.lineRefused(mac.serverId, route: mac.routes[0], status: 401, code: "SESSION_REVOKED")
        XCTAssertNil(connections.entry(mac.serverId)?.signedOut)
    }

    func testOnlyComputersOffTheAccountCanBeRemovedFromThePhone() {
        let lan = URL(string: "http://10.0.0.23:43190/")!
        let tunnel = URL(string: "https://mac-a.connect.example/")!
        XCTAssertTrue(ServerEntry(serverId: "a", label: "A", routes: [.account(tunnel)], home: tunnel).onAccount)
        XCTAssertTrue(ServerEntry(serverId: "b", label: "B", routes: [.paired(lan), .account(tunnel)], home: lan).onAccount)
        XCTAssertFalse(ServerEntry(serverId: "c", label: "C", routes: [.paired(lan)], home: lan).onAccount)
    }

    func testAnAccountComputerAddedLaterNeverTakesThePlaceOfTheOneShown() {
        let lan = URL(string: "http://10.0.0.24:43190/")!
        let shown = ServerEntry(serverId: "shown", label: "Shown", routes: [.paired(lan)], home: lan)
        let connections = Connections(saved: ServerRegistry.Saved(servers: [shown], currentKey: shown.key), live: false)
        connections.add(serverId: "later", label: "Later", route: .account(URL(string: "https://later.connect.example/")!),
                        credential: nil, username: nil, shown: false)
        XCTAssertEqual(connections.current?.serverId, "shown")
        XCTAssertEqual(connections.servers.count, 2)
        let empty = Connections(saved: ServerRegistry.Saved(), live: false)
        empty.add(serverId: "first", label: "First", route: .account(URL(string: "https://first.connect.example/")!),
                  credential: nil, username: nil, shown: false)
        XCTAssertEqual(empty.current?.serverId, "first")   // nothing was shown: it is
    }

    func testTheRowSaysAsleepWhenTheAccountSaysTheMacLetItsTunnelGo() {
        let tunnel = URL(string: "https://mac-s.connect.example/")!
        let mac = ServerEntry(serverId: "mac-s", label: "Mac", routes: [.account(tunnel)], home: tunnel)
        let asleep = AccountComputer(id: "mac-s", name: "Mac", endpoint: tunnel, status: .offline, offlineReason: "tunnel_released")
        XCTAssertEqual(ConnectionWords.status(mac, ConnectionState(phase: .backoff, attempt: 3), account: asleep), "Asleep")
        XCTAssertEqual(ConnectionWords.status(mac, ConnectionState(phase: .connected), account: asleep), "Connected")
        XCTAssertEqual(ConnectionWords.status(mac, ConnectionState(phase: .connected)), "Connected")
    }

    func testAnInvalidProofIsSentOnceMoreWithAFreshOneThenGivenUp() async {
        StubServer.reset()
        StubServer.answers["/api/review"] = (401, #"{"error":"This device's signature didn't match. Try again.","code":"INVALID_DPOP"}"#)
        var api = API(server: URL(string: "https://other.example/")!, cookie: nil)
        api.credential = Credential(kind: .dpop, token: "cts_d")
        do {
            _ = try await api.data(api.request("/api/review"), session: StubServer.session)
            XCTFail("a second refusal is thrown")
        } catch {
            XCTAssertEqual(error as? APIError, .signedOut)
        }
        XCTAssertEqual(StubServer.asked, ["/api/review", "/api/review"])
    }
}
