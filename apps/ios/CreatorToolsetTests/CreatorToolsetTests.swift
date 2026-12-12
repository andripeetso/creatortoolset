import Security
import XCTest
@testable import CreatorToolset

final class RulesTests: XCTestCase {
    private let id = UUID()
    private func after(_ kind: TransferStep.Kind, _ status: Int, offset: Int64? = nil, etag: String? = nil,
                       body: String = "", part: Int = 0, network: Bool = false) -> NextAction {
        Rules.after(TransferStep(itemId: id, kind: kind, part: part), status: status, uploadOffset: offset, etag: etag,
                    size: 100, body: Data(body.utf8), networkError: network)
    }

    func testChunks() {
        XCTAssertEqual(after(.patch, 204, offset: 40), .send(from: 40))
        XCTAssertEqual(after(.patch, 204, offset: 100), .finish)
        XCTAssertEqual(after(.patch, 409, body: #"{"error":"Wrong offset","offset":64}"#), .send(from: 64))
        XCTAssertEqual(after(.patch, 404), .startOver("The server dropped the upload: sending it again"))
        XCTAssertEqual(after(.patch, 0, network: true), .retryLater("Waiting for a connection"))
        XCTAssertEqual(after(.patch, 401), .signedOut)
        XCTAssertEqual(after(.patch, 503), .retryLater("The server answered 503"))
    }

    func testBucketParts() {
        XCTAssertEqual(after(.part, 200, etag: "\"abc\"", part: 2), .partDone(2, etag: "\"abc\""))
        XCTAssertEqual(after(.part, 403, part: 2), .startOver("The upload link expired: sending it again"))
        // a part with no ETag is not done
        XCTAssertEqual(after(.part, 200, part: 1), .failed("The server answered 200"))
    }

    func testFinish() {
        XCTAssertEqual(after(.finish, 200, body: #"{"assetId":"a","versionId":"v"}"#), .done(duplicate: false))
        XCTAssertEqual(after(.finish, 202, body: #"{"assetId":"a","versionId":"v","processing":true,"delivery":true}"#), .done(duplicate: false))
        XCTAssertEqual(after(.finish, 202, body: #"{"assetId":null,"processing":true}"#), .failed("The server answered 202"))
        XCTAssertEqual(after(.finish, 503, body: #"{"error":"Checking the upload"}"#), .retryLater("Checking the upload"))
        XCTAssertEqual(after(.finish, 200, body: #"{"duplicateOf":"a"}"#), .done(duplicate: true))
        XCTAssertEqual(after(.finish, 409, body: #"{"error":"The upload is incomplete","offset":10}"#), .send(from: 10))
        XCTAssertEqual(after(.finish, 409, body: #"{"error":"Already finished","code":"conflict"}"#), .startOver("Checking that the server has it"))
        XCTAssertEqual(after(.finish, 413, body: #"{"error":"Too large"}"#), .failed("Too large"))
        XCTAssertEqual(after(.finish, 500, body: #"{"error":"disk"}"#), .startOver("disk"))
    }

    /// The library's Upload setting turned it away: the server's line as it is, never tried again by itself.
    func testARefusedUploadShowsTheLineAndStops() {
        let refused = #"{"error":"This library keeps its files on your computers. Add them from the Mac app, or from the computer that has them.","code":"upload_refused","message":"This library keeps its files on your computers. Add them from the Mac app, or from the computer that has them."}"#
        let line = "This library keeps its files on your computers. Add them from the Mac app, or from the computer that has them."
        XCTAssertEqual(after(.patch, 409, body: refused), .failed(line))
        XCTAssertEqual(after(.finish, 409, body: refused), .failed(line))
        XCTAssertFalse(APIError.refused(line).transient)
        XCTAssertEqual(APIError.refused(line).localizedDescription, line)
    }

    /// A start the server refuses (`api.send`, `api.get`) throws the line, not a 409 to try again.
    func testAPIDataThrowsTheRefusal() async throws {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [RefusesUploads.self]
        let session = URLSession(configuration: config)
        defer { session.invalidateAndCancel() }
        let api = API(server: URL(string: "https://tinyacrobatics.example")!, cookie: nil)
        do {
            _ = try await api.data(api.request("/api/library/l/uploads", method: "POST"), session: session)
            XCTFail("a refused upload went through")
        } catch let error as APIError {
            XCTAssertEqual(error, .refused("This library keeps its files on your computers. Add them from the Mac app, or from the computer that has them."))
        }
    }

    func testStepRoundTrip() {
        let step = TransferStep(itemId: id, kind: .patch, offset: 33554432, part: 0)
        XCTAssertEqual(TransferStep(encoded: step.encoded), step)
        XCTAssertNil(TransferStep(encoded: "nonsense"))
    }

    func testBackoff() {
        XCTAssertEqual(Rules.backoff(1), 10)
        XCTAssertEqual(Rules.backoff(3), 40)
        XCTAssertEqual(Rules.backoff(20), 600)
    }
}

final class SignInTests: XCTestCase {
    func testAddresses() {
        XCTAssertEqual(SignIn.parse("studio.example.com")?.origin.absoluteString, "https://studio.example.com/")
        XCTAssertEqual(SignIn.parse("192.0.2.20:43127")?.origin.absoluteString, "http://192.0.2.20:43127/")
        XCTAssertEqual(SignIn.parse("my-mac.local:43127")?.origin.absoluteString, "http://my-mac.local:43127/")
        XCTAssertEqual(SignIn.parse(" https://studio.example.com/library ")?.linkPath, nil)
        XCTAssertNil(SignIn.parse("not an address"))
        XCTAssertNil(SignIn.parse("ftp://example.com"))
    }

    func testSignInLink() {
        let target = SignIn.parse("http://192.0.2.20:43127/api/auth/link/AbC-123_x")
        XCTAssertEqual(target?.origin.absoluteString, "http://192.0.2.20:43127/")
        XCTAssertEqual(target?.linkPath, "/api/auth/link/AbC-123_x")
    }

    func testWebCookieIsSecureOnlyOnHttps() {
        XCTAssertEqual(API(server: URL(string: "http://192.0.2.20:43127/")!, cookie: "c").webCookie?.isSecure, false)
        XCTAssertEqual(API(server: URL(string: "https://studio.example.com/")!, cookie: "c").webCookie?.isSecure, true)
        XCTAssertNil(API(server: URL(string: "http://192.0.2.20:43127/")!, cookie: nil).webCookie)
    }

    func testCookieFromRedirect() {
        let response = HTTPURLResponse(url: URL(string: "https://studio.example.com/api/auth/link/x")!, statusCode: 302,
                                       httpVersion: nil,
                                       headerFields: ["Set-Cookie": "cap_auth=tinyacrobatics.abc; HttpOnly; Path=/; Max-Age=60; SameSite=Lax; Secure"])!
        XCTAssertEqual(SignIn.cookie(from: response), "tinyacrobatics.abc")
    }
}

/// The sign-ins live in the Keychain group the app shares with its Share extension.
final class KeychainTests: XCTestCase {
    func testASignInIsKeptAndRead() {
        let account = "test-\(UUID().uuidString)"
        XCTAssertTrue(Keychain.set(account, "tinyacrobatics.cookie"), "the Keychain refused the item (entitlements?)")
        XCTAssertEqual(Keychain.get(account), "tinyacrobatics.cookie")
        Keychain.set(account, nil)
        XCTAssertNil(Keychain.get(account))
    }

    func testMovingIntoTheSharedGroupKeepsEverySignIn() {
        let account = "test-\(UUID().uuidString)"
        Keychain.set(account, "kept")
        let defaults = UserDefaults(suiteName: "keychain-\(UUID().uuidString)")!
        Keychain.moveToSharedGroup(defaults: defaults)
        XCTAssertEqual(Keychain.get(account), "kept")
        XCTAssertTrue(defaults.bool(forKey: "keychainShared"))
        Keychain.set(account, nil)
    }

    /// What an app from before routes kept in the Keychain is still read, once, by the move to the registry.
    func testTheOldServerListIsReadForTheMove() throws {
        let server = Server(url: URL(string: "https://studio.example.test/")!, username: "sam")
        let saved = SavedServers(list: [server], currentId: server.id)
        let before = Keychain.get(SavedServers.account)
        defer { Keychain.set(SavedServers.account, before) }
        Keychain.set(SavedServers.account, String(data: try JSONEncoder().encode(saved), encoding: .utf8))
        XCTAssertEqual(SavedServers.read(), saved)
    }

    /// A value saved again is changed in place (the same item), never deleted and added: a refused add would lose it.
    func testASecondSaveUpdatesTheItemInPlace() throws {
        let account = "test-\(UUID().uuidString)"
        defer { Keychain.set(account, nil) }
        XCTAssertTrue(Keychain.set(account, "one"))
        let created = try XCTUnwrap(Self.created(account))
        Thread.sleep(forTimeInterval: 1.1)
        XCTAssertTrue(Keychain.set(account, "two"))
        XCTAssertEqual(Keychain.get(account), "two")
        XCTAssertEqual(Self.created(account), created)
    }

    private static func created(_ account: String) -> Date? {
        let q: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: "creator-toolset.server",
                                kSecAttrAccount as String: account, kSecReturnAttributes as String: true]
        var out: AnyObject?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess else { return nil }
        return (out as? [String: Any])?[kSecAttrCreationDate as String] as? Date
    }
}

/// Answers every request as the library's upload gate does under Upload "none".
private final class RefusesUploads: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let line = "This library keeps its files on your computers. Add them from the Mac app, or from the computer that has them."
        let body = try! JSONSerialization.data(withJSONObject: ["error": line, "code": "upload_refused", "message": line])
        let response = HTTPURLResponse(url: request.url!, statusCode: 409, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: body)
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}
