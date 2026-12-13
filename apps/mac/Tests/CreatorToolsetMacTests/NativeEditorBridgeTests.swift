import Darwin
import Foundation
import XCTest
@testable import CreatorToolsetMac

/// Lightweight loopback JSON-lines TCP server mimicking FilmCraft's `control_server.rs`
/// (`craft-control-protocol`) for deterministic unit & integration tests.
final class MockControlServer: @unchecked Sendable {
    struct ReceivedCall {
        let token: String
        let method: String
        let params: [String: Any]
    }

    let port: UInt16
    let expectedToken: String
    private let fd: Int32
    private let lock = NSLock()
    private var recorded: [ReceivedCall] = []
    private var handler: (ReceivedCall) -> [String: Any]

    init(token: String, handler: @escaping (ReceivedCall) -> [String: Any] = { _ in ["ok": true, "result": [:]] }) {
        self.expectedToken = token
        self.handler = handler
        let fd = socket(AF_INET, SOCK_STREAM, 0)
        self.fd = fd
        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_addr.s_addr = inet_addr("127.0.0.1")
        var len = socklen_t(MemoryLayout<sockaddr_in>.size)
        _ = withUnsafeMutablePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(fd, $0, len) }
        }
        _ = withUnsafeMutablePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { getsockname(fd, $0, &len) }
        }
        self.port = UInt16(bigEndian: addr.sin_port)
        listen(fd, 32)
        Thread { [self] in
            while true {
                let c = accept(fd, nil, nil)
                if c < 0 { break }
                Thread { [self] in serve(c) }.start()
            }
        }.start()
    }

    deinit { close(fd) }

    var calls: [ReceivedCall] {
        lock.lock()
        defer { lock.unlock() }
        return recorded
    }

    func setHandler(_ next: @escaping (ReceivedCall) -> [String: Any]) {
        lock.lock()
        handler = next
        lock.unlock()
    }

    private func serve(_ c: Int32) {
        defer { close(c) }
        var yes: Int32 = 1
        setsockopt(c, SOL_SOCKET, SO_NOSIGPIPE, &yes, socklen_t(MemoryLayout<Int32>.size))
        var wait = timeval(tv_sec: 2, tv_usec: 0)
        setsockopt(c, SOL_SOCKET, SO_RCVTIMEO, &wait, socklen_t(MemoryLayout<timeval>.size))

        var data = Data()
        var buf = [UInt8](repeating: 0, count: 65536)
        while data.count < 4 * 1024 * 1024 {
            let n = recv(c, &buf, buf.count, 0)
            if n <= 0 { break }
            data.append(buf, count: n)
            if data.contains(UInt8(ascii: "\n")) { break }
        }
        guard let nl = data.firstIndex(of: UInt8(ascii: "\n")),
              let obj = (try? JSONSerialization.jsonObject(with: Data(data[..<nl]))) as? [String: Any] else {
            return
        }
        let token = obj["token"] as? String ?? ""
        let method = obj["method"] as? String ?? ""
        let params = obj["params"] as? [String: Any] ?? [:]
        let call = ReceivedCall(token: token, method: method, params: params)

        lock.lock()
        recorded.append(call)
        let respond = handler
        lock.unlock()

        let replyObj: [String: Any]
        if token != expectedToken {
            replyObj = ["ok": false, "error": "unauthorized"]
        } else {
            replyObj = respond(call)
        }
        guard var replyData = try? JSONSerialization.data(withJSONObject: replyObj) else { return }
        replyData.append(UInt8(ascii: "\n"))
        replyData.withUnsafeBytes { _ = send(c, $0.baseAddress, replyData.count, 0) }
    }
}

final class NativeEditorBridgeTests: XCTestCase {

    // MARK: - 1. Token generation & validation

    func testTokenGenerationProducesUnique64LowercaseHex() throws {
        let t1 = try NativeEditorRPC.generateToken()
        let t2 = try NativeEditorRPC.generateToken()
        XCTAssertEqual(t1.count, 64)
        XCTAssertEqual(t2.count, 64)
        XCTAssertNotEqual(t1, t2)
        XCTAssertTrue(NativeEditorRPC.isValidToken(t1))
        XCTAssertTrue(t1.allSatisfy { ($0 >= "0" && $0 <= "9") || ($0 >= "a" && $0 <= "f") })

        XCTAssertFalse(NativeEditorRPC.isValidToken(""))
        XCTAssertFalse(NativeEditorRPC.isValidToken(String(repeating: "a", count: 63)))
        XCTAssertFalse(NativeEditorRPC.isValidToken(String(repeating: "a", count: 65)))
        XCTAssertFalse(NativeEditorRPC.isValidToken(String(repeating: "g", count: 64)))
    }

    // MARK: - 2. Ask recognition & parsing

    func testAskRecognitionAndPayloadValidation() throws {
        XCTAssertTrue(isNativeEditorAsk("native-editor:status"))
        XCTAssertTrue(isNativeEditorAsk("native-editor:focus"))
        XCTAssertTrue(isNativeEditorAsk("native-editor:close"))
        XCTAssertTrue(isNativeEditorAsk("native-editor:nle-state"))
        XCTAssertTrue(isNativeEditorAsk("native-editor:save"))
        XCTAssertTrue(isNativeEditorAsk("native-editor:prune-unused"))
        XCTAssertTrue(isNativeEditorAsk("native-editor:open:{}"))
        let prefix = #"native-editor:appearance:{"editId":"e1","draftName":"v1","system":true,"accent":"#
        XCTAssertTrue(isNativeEditorAsk(prefix + "[1,2,3]}"))
        guard case .appearance(let look) = nativeEditorAsk(prefix + "[1,2,3]}") else { return XCTFail("Expected appearance") }
        XCTAssertEqual(look.accent, [1, 2, 3])
        XCTAssertTrue(look.system)
        XCTAssertNil(nativeEditorAsk(prefix + "[255,256,0]}"))
        XCTAssertNil(nativeEditorAsk(prefix + "[1,2]}"))
        XCTAssertTrue(isNativeEditorAsk("native-editor:relink:{}"))
        XCTAssertTrue(isNativeEditorAsk("native-editor:nle-state:{}"))
        XCTAssertTrue(isNativeEditorAsk("native-editor:nle-look:{}"))
        XCTAssertTrue(isNativeEditorAsk("native-editor:nle-run:{}"))

        XCTAssertFalse(isNativeEditorAsk("state"))
        XCTAssertFalse(isNativeEditorAsk("native-editor:open"))
        XCTAssertFalse(isNativeEditorAsk("native-editor:delete"))

        if case .pruneUnused = nativeEditorAsk("native-editor:prune-unused") {
            // ok
        } else {
            XCTFail("Expected valid .pruneUnused ask")
        }

        // Valid open
        if case .open(let editId, let draftName, let serverUrl, _, let rect) = nativeEditorAsk(
            #"native-editor:open:{"editId":"edit_01","draftName":"draft-2","serverUrl":"http://127.0.0.1:4100"}"#
        ) {
            XCTAssertEqual(editId, "edit_01")
            XCTAssertEqual(draftName, "draft-2")
            XCTAssertEqual(serverUrl, "http://127.0.0.1:4100")
            XCTAssertNil(rect)
        } else {
            XCTFail("Expected valid .open ask")
        }

        // Reject path traversal / bad IDs
        XCTAssertNil(nativeEditorAsk(#"native-editor:open:{"editId":"../etc","draftName":"v1"}"#))
        XCTAssertNil(nativeEditorAsk(#"native-editor:open:{"editId":"edit_1","draftName":"a/b"}"#))
        XCTAssertNil(nativeEditorAsk(#"native-editor:open:not-json"#))

        // Valid relink
        if case .relink(let localKey, let versionId, _) = nativeEditorAsk(
            #"native-editor:relink:{"localKey":"loc_1","versionId":"ver_99","source":{"name":"A.mp4"}}"#
        ) {
            XCTAssertEqual(localKey, "loc_1")
            XCTAssertEqual(versionId, "ver_99")
        } else {
            XCTFail("Expected valid .relink ask")
        }
        XCTAssertNil(nativeEditorAsk(#"native-editor:relink:{"localKey":"loc_1","versionId":"../bad","source":{}}"#))

        // Valid nle-state with and without options
        if case .nleState(let opts) = nativeEditorAsk("native-editor:nle-state") {
            XCTAssertNil(opts)
        } else {
            XCTFail("Expected .nleState(nil)")
        }
        if case .nleState(let opts) = nativeEditorAsk(#"native-editor:nle-state:{"from_s":5.0,"include":["details"]}"#) {
            XCTAssertEqual(opts?["from_s"] as? Double, 5.0)
        } else {
            XCTFail("Expected .nleState(options)")
        }
        XCTAssertNil(nativeEditorAsk("native-editor:nle-state:not-json"))

        // Valid nle-look
        if case .nleLook(let params) = nativeEditorAsk(#"native-editor:nle-look:{"at":[1.5,3.0],"max_width":640}"#) {
            XCTAssertEqual((params["at"] as? [Double])?.count, 2)
            XCTAssertEqual(params["max_width"] as? Int, 640)
        } else {
            XCTFail("Expected .nleLook")
        }
        XCTAssertNil(nativeEditorAsk("native-editor:nle-look:[]"))

        // Valid nle-run
        if case .nleRun(let commands, let resolvedSources, let audioContext) = nativeEditorAsk(
            #"native-editor:nle-run:{"commands":[{"op":"cut","at":1.5}],"resolvedSources":{"v1":{"name":"clip.mp4"}},"audioContext":{"speechSpans":[[0,2]]}}"#
        ) {
            XCTAssertEqual(commands.count, 1)
            XCTAssertEqual(resolvedSources?["v1"]?["name"] as? String, "clip.mp4")
            XCTAssertNotNil(audioContext?["speechSpans"])
        } else {
            XCTFail("Expected valid .nleRun ask")
        }
        XCTAssertNil(nativeEditorAsk(#"native-editor:nle-run:{"commands":"not-array"}"#))
    }

    // MARK: - 3. JSON-lines framing, auth, timeout math, & startup retry

    func testSocketTimeoutMath() {
        let half = NativeEditorRPC.socketTimeoutValue(0.25)
        XCTAssertEqual(half.tv_sec, 0)
        XCTAssertEqual(half.tv_usec, 250_000)

        let fractional = NativeEditorRPC.socketTimeoutValue(1.5)
        XCTAssertEqual(fractional.tv_sec, 1)
        XCTAssertEqual(fractional.tv_usec, 500_000)

        let clamped = NativeEditorRPC.socketTimeoutValue(0.0)
        XCTAssertEqual(clamped.tv_sec, 0)
        XCTAssertEqual(clamped.tv_usec, 50_000)

        let negative = NativeEditorRPC.socketTimeoutValue(-5.0)
        XCTAssertEqual(negative.tv_sec, 0)
        XCTAssertEqual(negative.tv_usec, 50_000)

        let whole = NativeEditorRPC.socketTimeoutValue(30.0)
        XCTAssertEqual(whole.tv_sec, 30)
        XCTAssertEqual(whole.tv_usec, 0)

        let carry = NativeEditorRPC.socketTimeoutValue(1.999_999_9)
        XCTAssertEqual(carry.tv_sec, 2)
        XCTAssertEqual(carry.tv_usec, 0)
    }

    func testLibraryQueryEscaping() {
        let path = NativeEditorBridge.libraryAssetsPath(libraryId: "lib_1", query: "Q&A=1+2;3", cursor: "cur+a&b=c;d")
        XCTAssertTrue(path.hasPrefix("/api/library/lib_1/assets?"))
        XCTAssertTrue(path.contains("q=Q%26A%3D1%2B2%3B3"), "Unexpected escaped path: \(path)")
        XCTAssertTrue(path.contains("cursor=cur%2Ba%26b%3Dc%3Bd"), "Unexpected escaped path: \(path)")
    }

    func testRedirectStrippingDelegateStripsHeadersCrossOriginOnly() throws {
        let delegate = RedirectStrippingDelegate(baseScheme: "https", baseHost: "app.example.com", basePort: nil)
        XCTAssertEqual(delegate.baseScheme, "https")
        XCTAssertEqual(delegate.baseHost, "app.example.com")
        XCTAssertEqual(delegate.baseEffectivePort, 443)

        let session = URLSession(configuration: .ephemeral)
        defer { session.invalidateAndCancel() }
        let dummyResponse = try XCTUnwrap(HTTPURLResponse(
            url: URL(string: "https://app.example.com/api/library/media/v1/play")!,
            statusCode: 302,
            httpVersion: "HTTP/1.1",
            headerFields: nil
        ))
        let dummyTask = session.dataTask(with: URL(string: "https://app.example.com/")!)

        func redirect(_ urlString: String) -> URLRequest? {
            var req = URLRequest(url: URL(string: urlString)!)
            req.setValue("ct_session=secret", forHTTPHeaderField: "Cookie")
            req.setValue("ws_1", forHTTPHeaderField: "X-CT-Workspace")
            req.setValue("bytes=0-10", forHTTPHeaderField: "Range")
            var out: URLRequest?
            delegate.urlSession(session, task: dummyTask, willPerformHTTPRedirection: dummyResponse, newRequest: req) {
                out = $0
            }
            return out
        }

        // Same origin (implicit default port 443 and explicit :443) preserves Cookie & X-CT-Workspace
        for sameOriginURL in [
            "https://app.example.com/other",
            "https://app.example.com:443/other",
        ] {
            let out = redirect(sameOriginURL)
            XCTAssertEqual(out?.value(forHTTPHeaderField: "Cookie"), "ct_session=secret", sameOriginURL)
            XCTAssertEqual(out?.value(forHTTPHeaderField: "X-CT-Workspace"), "ws_1", sameOriginURL)
            XCTAssertEqual(out?.value(forHTTPHeaderField: "Range"), "bytes=0-10", sameOriginURL)
        }

        // HTTPS -> HTTP downgrade, different port on same host, and cross-host redirect all strip Cookie & X-CT-Workspace
        for crossOriginURL in [
            "http://app.example.com/other",
            "https://app.example.com:8443/other",
            "https://s3.amazonaws.com/bucket",
        ] {
            let out = redirect(crossOriginURL)
            XCTAssertNil(out?.value(forHTTPHeaderField: "Cookie"), crossOriginURL)
            XCTAssertNil(out?.value(forHTTPHeaderField: "X-CT-Workspace"), crossOriginURL)
            XCTAssertEqual(out?.value(forHTTPHeaderField: "Range"), "bytes=0-10", crossOriginURL)
        }
    }

    func testJSONLinesFramingAndStartupRetry() async throws {
        let token = try NativeEditorRPC.generateToken()
        let encoded = try NativeEditorRPC.encodeRequest(token: token, method: "ct.nle.state", params: ["a": 1])
        XCTAssertEqual(encoded.last, UInt8(ascii: "\n"))
        let body = Data(encoded.dropLast())
        XCTAssertFalse(body.contains(UInt8(ascii: "\n")))
        let parsed = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])
        XCTAssertEqual(parsed["token"] as? String, token)
        XCTAssertEqual(parsed["method"] as? String, "ct.nle.state")

        let okResult = try NativeEditorRPC.decodeReply(Data(#"{"ok":true,"result":{"fps":30}}"#.utf8))
        XCTAssertEqual((okResult as? [String: Any])?["fps"] as? Int, 30)

        XCTAssertThrowsError(try NativeEditorRPC.decodeReply(Data(#"{"ok":false,"error":"bad params"}"#.utf8))) { err in
            XCTAssertEqual(err as? NativeEditorRPCError, .remoteError("bad params"))
        }

        // Mock server rejects wrong token
        var attempts = 0
        let attemptLock = NSLock()
        let server = MockControlServer(token: token) { call in
            if call.method == "ct.session.open" {
                attemptLock.lock()
                attempts += 1
                let count = attempts
                attemptLock.unlock()
                if count < 3 {
                    return ["ok": false, "error": "FilmCraft is still starting; send the request again"]
                }
                return ["ok": true, "result": ["opened": true, "attempt": count]]
            }
            return ["ok": true, "result": ["echo": call.method]]
        }

        do {
            _ = try await NativeEditorRPC.call(port: server.port, token: String(repeating: "0", count: 64), method: "ui.focus")
            XCTFail("Expected unauthorized error")
        } catch let err as NativeEditorRPCError {
            XCTAssertEqual(err, .remoteError("unauthorized"))
        }

        // Startup retry succeeds on 3rd attempt
        let result = try await NativeEditorRPC.callWithStartupRetry(
            port: server.port,
            token: token,
            method: "ct.session.open",
            params: ["editId": "ed1"],
            startupBudget: 5,
            backoff: 0.02
        )
        XCTAssertEqual((result as? [String: Any])?["opened"] as? Bool, true)
        XCTAssertEqual((result as? [String: Any])?["attempt"] as? Int, 3)
    }

    // MARK: - 4. NativeEditorMedia security, ProxyCache, edit-owned card files, cache eviction, & authenticated download

    func testMediaResolutionSecurityGateProxyCardFilesAndCacheEviction() async throws {
        let dir = testFolder("native-editor-media")
        defer { try? FileManager.default.removeItem(at: dir) }

        let serverA = URL(string: "http://127.0.0.1:4100")!
        let serverB = URL(string: "http://127.0.0.1:4200")!
        XCTAssertEqual(NativeEditorMedia.serverHash(for: serverA).count, 16)
        XCTAssertEqual(NativeEditorMedia.serverHash(for: serverA), NativeEditorMedia.serverHash(for: serverA))
        XCTAssertNotEqual(NativeEditorMedia.serverHash(for: serverA), NativeEditorMedia.serverHash(for: serverB))

        XCTAssertTrue(NativeEditorMedia.isValidVersionID("ver_abc-123"))
        XCTAssertFalse(NativeEditorMedia.isValidVersionID("../escape"))
        XCTAssertFalse(NativeEditorMedia.isValidVersionID("a/b"))
        XCTAssertFalse(NativeEditorMedia.isValidVersionID("a.mp4"))

        XCTAssertEqual(NativeEditorMedia.fileExtension(forContentType: "video/quicktime; charset=utf-8"), "mov")
        XCTAssertEqual(NativeEditorMedia.fileExtension(forContentType: "audio/wav"), "wav")
        XCTAssertEqual(NativeEditorMedia.fileExtension(forContentType: "application/octet-stream", mediaKind: "audio"), "m4a")
        XCTAssertEqual(NativeEditorMedia.fileExtension(forContentType: nil, isThumb: true), "jpg")

        // Local file gate: ungranted path rejected, granted path accepted
        let grantedDir = dir.appendingPathComponent("granted", isDirectory: true)
        let secretDir = dir.appendingPathComponent("secret", isDirectory: true)
        try FileManager.default.createDirectory(at: grantedDir, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: secretDir, withIntermediateDirectories: true)
        let allowedClip = grantedDir.appendingPathComponent("take1.mp4")
        let secretClip = secretDir.appendingPathComponent("private.mp4")
        try Data("fake-mp4".utf8).write(to: allowedClip)
        try Data("secret".utf8).write(to: secretClip)

        let parts = dir.path.split(separator: "/")
        let drive = parts.first == "Volumes" && parts.count > 1
            ? [PlaceDisk(path: "/Volumes/\(parts[1])", key: "drive", name: String(parts[1]))]
            : []
        let places = Places(diskList: { [PlaceDisk(path: "/", key: "system")] + drive }, lookup: { _ in true })
        XCTAssertNil(NativeEditorMedia.resolveLocalOriginal(secretClip.path, server: serverA, extraGranted: [grantedDir.path], places: places))
        let resolvedLocal = NativeEditorMedia.resolveLocalOriginal(allowedClip.path, server: serverA, extraGranted: [grantedDir.path], places: places)
        XCTAssertEqual(resolvedLocal, allowedClip.resolvingSymlinksInPath().path)

        // ProxyCache hit skips HTTP download
        let fake = FakeSite()
        let cookie = try XCTUnwrap(HTTPCookie(properties: [
            .domain: "127.0.0.1",
            .path: "/",
            .name: "ct_session",
            .value: "sess_test_123",
        ]))
        let site = Site(base: fake.url, cookies: [cookie])
        let proxyDir = dir.appendingPathComponent("proxies", isDirectory: true)
        try FileManager.default.createDirectory(at: proxyDir, withIntermediateDirectories: true)
        let proxyFile = proxyDir.appendingPathComponent("ver_proxy.mp4")
        try Data("proxy-bytes".utf8).write(to: proxyFile)

        let cacheRoot = dir.appendingPathComponent("cache", isDirectory: true)
        let proxyHit = await NativeEditorMedia.resolveSource(
            key: "ver_proxy",
            source: ["versionId": "ver_proxy", "mediaKind": "video"],
            site: site,
            cacheRoot: cacheRoot,
            places: places,
            proxyFolder: proxyDir.path
        )
        XCTAssertEqual(proxyHit, proxyFile.path)
        XCTAssertTrue(fake.requests.isEmpty)

        // Authenticated download fallback + atomic POSIX rename + cache reuse + edit-owned card file
        let videoBytes = Data(repeating: 0x42, count: 512)
        let thumbBytes = Data(repeating: 0xFF, count: 128)
        let cardBytes = Data(repeating: 0x89, count: 256)
        fake.bytes = { req in
            if req.path == "/api/library/media/ver_dl/play" { return videoBytes }
            if req.path == "/api/library/media/ver_dl/thumb" { return thumbBytes }
            if req.path == "/api/editor/ed_1/files/title-card.png" { return cardBytes }
            return nil
        }

        let downloaded = await NativeEditorMedia.resolveSource(
            key: "ver_dl",
            source: ["versionId": "ver_dl", "mediaKind": "video"],
            site: site,
            cacheRoot: cacheRoot,
            places: places,
            proxyFolder: proxyDir.path
        )
        let downloadedPath = try XCTUnwrap(downloaded)
        XCTAssertTrue(downloadedPath.hasSuffix("ver_dl.mp4"))
        XCTAssertEqual(try Data(contentsOf: URL(fileURLWithPath: downloadedPath)), videoBytes)
        XCTAssertEqual(fake.requests.count, 1)
        XCTAssertEqual(fake.requests[0].headers["cookie"], "ct_session=sess_test_123")

        // No leftover .part files
        let cacheDir = NativeEditorMedia.cacheDirectory(for: fake.url, cacheRoot: cacheRoot)
        let entries = try FileManager.default.contentsOfDirectory(atPath: cacheDir.path)
        XCTAssertFalse(entries.contains { $0.hasSuffix(".part") })

        // Second resolve hits disk cache with zero new HTTP requests
        let cachedAgain = await NativeEditorMedia.resolveSource(
            key: "ver_dl",
            source: ["versionId": "ver_dl", "mediaKind": "video"],
            site: site,
            cacheRoot: cacheRoot,
            places: places,
            proxyFolder: proxyDir.path
        )
        XCTAssertEqual(cachedAgain, downloadedPath)
        XCTAssertEqual(fake.requests.count, 1)

        // Edit-owned card file (`source["file"]` without `versionId`) downloads from `/api/editor/<editId>/files/<file>`
        let cardPath = await NativeEditorMedia.resolveSource(
            key: "card_1",
            source: ["file": "title-card.png", "mediaKind": "image"],
            site: site,
            editId: "ed_1",
            cacheRoot: cacheRoot,
            places: places,
            proxyFolder: proxyDir.path
        )
        let resolvedCardPath = try XCTUnwrap(cardPath)
        XCTAssertTrue(resolvedCardPath.hasSuffix(".png"))
        XCTAssertEqual(try Data(contentsOf: URL(fileURLWithPath: resolvedCardPath)), cardBytes)

        // Thumbnail download
        let thumbs = await NativeEditorMedia.resolveThumbs(versionIds: ["ver_dl"], site: site, cacheRoot: cacheRoot)
        let thumbPath = try XCTUnwrap(thumbs["ver_dl"])
        XCTAssertTrue(thumbPath.hasSuffix("ver_dl.thumb.jpg"))
        XCTAssertEqual(try Data(contentsOf: URL(fileURLWithPath: thumbPath)), thumbBytes)

        // Cache eviction removes stale .part files (>1h) and oldest-accessed files over byte budget
        let evictRoot = dir.appendingPathComponent("evict", isDirectory: true)
        let srvDir = evictRoot.appendingPathComponent("abcd1234", isDirectory: true)
        try FileManager.default.createDirectory(at: srvDir, withIntermediateDirectories: true)
        let stalePart = srvDir.appendingPathComponent("stale.123.part")
        let freshPart = srvDir.appendingPathComponent("fresh.456.part")
        let oldest = srvDir.appendingPathComponent("old.mp4")
        let newest = srvDir.appendingPathComponent("new.mp4")
        try Data(repeating: 1, count: 100).write(to: stalePart)
        try Data(repeating: 2, count: 100).write(to: freshPart)
        try Data(repeating: 3, count: 600).write(to: oldest)
        try Data(repeating: 4, count: 600).write(to: newest)
        let now = Date()
        try FileManager.default.setAttributes([.modificationDate: now.addingTimeInterval(-7200)], ofItemAtPath: stalePart.path)
        try FileManager.default.setAttributes([.modificationDate: now.addingTimeInterval(-60)], ofItemAtPath: freshPart.path)
        try FileManager.default.setAttributes([.modificationDate: now.addingTimeInterval(-3600)], ofItemAtPath: oldest.path)
        try FileManager.default.setAttributes([.modificationDate: now.addingTimeInterval(-10)], ofItemAtPath: newest.path)

        NativeEditorMedia.evictCache(in: evictRoot, maxBytes: 800, stalePartAge: 3600, now: now)
        XCTAssertFalse(FileManager.default.fileExists(atPath: stalePart.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: freshPart.path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: oldest.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: newest.path))
    }

    // MARK: - 5. End-to-end NativeEditorBridge routing, save, relink, prune, library_drop, & event poll

    @MainActor
    func testBridgeSessionOpenSaveRelinkNlePruneAndEventPoll() async throws {
        let dir = testFolder("native-editor-bridge")
        defer { try? FileManager.default.removeItem(at: dir) }

        let fake = FakeSite()
        let cookie = try XCTUnwrap(HTTPCookie(properties: [
            .domain: "127.0.0.1",
            .path: "/",
            .name: "ct_session",
            .value: "bridge_cookie",
        ]))
        var activeSite = Site(base: fake.url, cookies: [cookie])

        let clipBytes = Data(repeating: 0x2A, count: 256)
        let takeBytes = Data(repeating: 0x3B, count: 256)
        let dropBytes = Data(repeating: 0x5C, count: 256)
        var failNextSave = false
        var failNextLibrarySearch = false
        var failNextFetchTakes = false

        fake.bytes = { req in
            if req.path == "/api/library/media/ver_1/play" { return clipBytes }
            if req.path == "/api/library/media/ver_2/play" { return takeBytes }
            if req.path == "/api/library/media/ver_drop/play" { return dropBytes }
            if req.path == "/api/library/media/ver_relinked/play" { return takeBytes }
            return nil
        }
        fake.answer = { req in
            if req.method == "GET", req.path == "/api/editor/ed_1/drafts/v1/native-bundle" {
                return (200, #"""
                {
                  "editId": "ed_1",
                  "editName": "Demo Edit",
                  "draftName": "v1",
                  "title": "Draft 1",
                  "workspaceId": "tenant_home_1",
                  "projectId": "ws_1",
                  "readOnly": false,
                  "draft": {
                    "timeline": {
                      "version": 1,
                      "sources": {
                        "ver_1": { "versionId": "ver_1", "mediaKind": "video", "name": "Intro.mp4" },
                        "loc_1": { "local": true, "mediaKind": "video", "name": "Local.mp4" }
                      },
                      "tracks": []
                    }
                  },
                  "versions": [{ "name": "v1", "title": "Draft 1", "active": true }],
                  "takesIndex": [],
                  "chatId": null,
                  "libraries": [{ "id": "lib_1", "name": "Main Library" }]
                }
                """#)
            }
            if req.method == "PUT", req.path == "/api/editor/ed_1/drafts/v1/timeline" {
                if failNextSave { return (409, #"{"error":"Draft was modified on another computer"}"#) }
                return (200, #"{"id":"ed_1","updatedAt":"2026-11-29T00:00:00Z"}"#)
            }
            if req.method == "GET", req.path == "/api/editor/ed_1/takes/line_1" {
                if failNextFetchTakes { return (500, #"{"error":"takes unavailable"}"#) }
                return (200, #"""
                {
                  "line": "line_1",
                  "text": "Welcome back",
                  "takes": [{ "versionId": "ver_2", "in": 0, "out": 2.5 }],
                  "sources": {
                    "ver_2": { "versionId": "ver_2", "mediaKind": "video", "name": "Take2.mp4" }
                  }
                }
                """#)
            }
            if req.method == "GET", req.path.hasPrefix("/api/library/lib_1/assets") {
                if failNextLibrarySearch { return (503, #"{"error":"library indexing"}"#) }
                return (200, #"""
                {
                  "items": [{
                    "id": "asset_2",
                    "versionId": "ver_2",
                    "title": "Intro B-Roll.mp4",
                    "kind": "video",
                    "durationS": 14.25,
                    "width": 1920,
                    "height": 1080,
                    "fps": 29.97,
                    "thumbUrl": "/api/library/media/ver_2/thumb"
                  }],
                  "next": null
                }
                """#)
            }
            if req.method == "GET", req.path == "/api/editor/ed_1/clips/ver_drop" {
                return (200, #"""
                {
                  "source": {
                    "versionId": "ver_drop",
                    "mediaKind": "video",
                    "name": "B-Roll.mp4",
                    "file_path": "/should/be/stripped.mp4",
                    "proxy_path": "/should/be/stripped_proxy.mp4"
                  },
                  "sound": false
                }
                """#)
            }
            return (200, "{}")
        }

        let token = try NativeEditorRPC.generateToken()
        var queuedEvents: [[String: Any]] = []
        let eventLock = NSLock()
        var failNextNleState = false

        let control = MockControlServer(token: token) { call in
            switch call.method {
            case "ct.session.open":
                return ["ok": true, "result": ["opened": true]]
            case "ui.focus":
                return ["ok": true, "result": [:]]
            case "ct.nle.state":
                if failNextNleState {
                    return ["ok": false, "error": "no active sequence"]
                }
                return ["ok": true, "result": ["duration": 42.5, "playhead": 10.0]]
            case "ct.nle.run":
                let cmds = call.params["commands"] as? [Any] ?? []
                return ["ok": true, "result": ["applied": cmds.count]]
            case "ct.relink":
                return ["ok": true, "result": ["relinked": true, "localCount": 0]]
            case "ct.sources.prune_unused":
                return ["ok": true, "result": ["pruned": 1, "localCount": 0]]
            case "ct.session.export_edj":
                return [
                    "ok": true,
                    "result": [
                        "edj": [
                            "version": 1,
                            "sources": ["ver_1": ["versionId": "ver_1", "name": "Intro.mp4"]],
                            "tracks": [],
                        ],
                        "localCount": 3,
                    ],
                ]
            case "ct.session.mark_saved":
                return ["ok": true, "result": ["dirty": false, "localCount": 3]]
            case "ct.events.poll":
                eventLock.lock()
                let batch = queuedEvents
                queuedEvents = []
                eventLock.unlock()
                return ["ok": true, "result": ["events": batch]]
            case "ct.takes.set", "ct.library.set", "ct.library.insert", "ct.session.close":
                return ["ok": true, "result": [:]]
            default:
                return ["ok": false, "error": "unknown method \(call.method)"]
            }
        }

        let bridge = NativeEditorBridge()
        bridge.mediaCacheRoot = dir.appendingPathComponent("cache", isDirectory: true)
        bridge.getSite = { activeSite }
        bridge.getBaseURL = { activeSite.base }

        var dispatchedEvents: [[String: Any]] = []
        var showedMainWindow = 0
        bridge.dispatchEvent = { dispatchedEvents.append($0) }
        bridge.onShowMainWindow = { showedMainWindow += 1 }
        bridge.attachForTesting(port: control.port, token: token)

        // 1. Open session: ignores JS-supplied serverUrl, enriches mediaMap ONLY (no mutation of draft.timeline.sources)
        // a page from before the editor was drawn in the window names no slot: refused, so it offers its own editor
        let unseen = await bridge.handleAsk(#"native-editor:open:{"editId":"ed_1","draftName":"v1"}"#)
        XCTAssertEqual(unseen["ok"] as? Bool, false)
        XCTAssertNil(bridge.activeEditId)
        let openReply = await bridge.handleAsk(
            #"native-editor:open:{"editId":"ed_1","draftName":"v1","serverUrl":"https://evil.example","rect":{"visible":true,"x":0,"y":96,"width":1200,"height":700,"interactive":true,"holes":[]}}"#
        )
        XCTAssertEqual(openReply["ok"] as? Bool, true)
        XCTAssertEqual(bridge.activeEditId, "ed_1")
        XCTAssertEqual(bridge.activeDraftName, "v1")
        XCTAssertEqual(bridge.activeLibraryId, "lib_1")
        XCTAssertEqual(bridge.localCount, 1)
        bridge.stopPolling() // test pollOnce deterministically

        let openCall = try XCTUnwrap(control.calls.first { $0.method == "ct.session.open" })
        XCTAssertEqual(openCall.params["serverUrl"] as? String, fake.url.absoluteString)
        let edjParam = try XCTUnwrap(openCall.params["edj"] as? [String: Any])
        XCTAssertEqual(edjParam["version"] as? Int, 1)
        let edjSources = try XCTUnwrap(edjParam["sources"] as? [String: [String: Any]])
        XCTAssertNil(edjSources["ver_1"]?["file_path"], "file_path must not be mutated into timeline sources")
        XCTAssertNil(edjSources["ver_1"]?["proxy_path"], "proxy_path must not be mutated into timeline sources")
        let mediaMap = try XCTUnwrap(openCall.params["mediaMap"] as? [String: [String: Any]])
        let ver1Binding = try XCTUnwrap(mediaMap["ver_1"])
        let ver1Path = try XCTUnwrap(ver1Binding["file_path"] as? String)
        XCTAssertTrue(FileManager.default.fileExists(atPath: ver1Path))
        XCTAssertNil(openCall.params["media_paths"])

        // 2. Status reflects running session
        let status = await bridge.handleAsk("native-editor:status")
        XCTAssertEqual(status["running"] as? Bool, true)
        XCTAssertEqual(status["open"] as? Bool, true)
        XCTAssertEqual(status["editId"] as? String, "ed_1")
        XCTAssertEqual(status["draftName"] as? String, "v1")
        XCTAssertEqual(status["dirty"] as? Bool, false)
        XCTAssertEqual(status["localCount"] as? Int, 1)

        // 3. NLE state & run wrap replies in { ok: true, result } and { ok: false, error }
        let nleState = await bridge.handleAsk("native-editor:nle-state")
        XCTAssertEqual(nleState["ok"] as? Bool, true)
        let nleStateResult = try XCTUnwrap(nleState["result"] as? [String: Any])
        XCTAssertEqual(nleStateResult["duration"] as? Double, 42.5)

        failNextNleState = true
        let nleStateErr = await bridge.handleAsk("native-editor:nle-state")
        XCTAssertEqual(nleStateErr["ok"] as? Bool, false)
        XCTAssertEqual(nleStateErr["error"] as? String, "no active sequence")
        failNextNleState = false

        let nleRun = await bridge.handleAsk(#"native-editor:nle-run:{"commands":[{"op":"cut","at":3.0},{"op":"trim"}]}"#)
        XCTAssertEqual(nleRun["ok"] as? Bool, true)
        let nleRunResult = try XCTUnwrap(nleRun["result"] as? [String: Any])
        XCTAssertEqual(nleRunResult["applied"] as? Int, 2)

        // 4. Relink resolves new media & passes file_path ONLY at top level (not inside source)
        let relink = await bridge.handleAsk(
            #"native-editor:relink:{"localKey":"local_1","versionId":"ver_relinked","source":{"mediaKind":"video","file_path":"/stale"}}"#
        )
        XCTAssertEqual(relink["ok"] as? Bool, true)
        let relinkCall = try XCTUnwrap(control.calls.first { $0.method == "ct.relink" })
        XCTAssertEqual(relinkCall.params["localKey"] as? String, "local_1")
        XCTAssertEqual(relinkCall.params["versionId"] as? String, "ver_relinked")
        let relinkSource = try XCTUnwrap(relinkCall.params["source"] as? [String: Any])
        XCTAssertNil(relinkSource["file_path"])
        XCTAssertNil(relinkSource["proxy_path"])
        let relinkedPath = try XCTUnwrap(relinkCall.params["file_path"] as? String)
        XCTAssertTrue(FileManager.default.fileExists(atPath: relinkedPath))

        // 5. Prune unused sources calls ct.sources.prune_unused and updates localCount
        let pruneReply = await bridge.handleAsk("native-editor:prune-unused")
        XCTAssertEqual(pruneReply["ok"] as? Bool, true)
        XCTAssertEqual(pruneReply["pruned"] as? Int, 1)
        XCTAssertEqual(bridge.localCount, 0)
        XCTAssertTrue(control.calls.contains { $0.method == "ct.sources.prune_unused" })

        // 6. Event polling: dirty, point_chat, fetch_takes, library_search (with Q&A escaping + AssetCard mapping), library_drop
        eventLock.withLock {
            queuedEvents = [
                ["type": "dirty", "dirty": true, "localCount": 2],
                ["type": "point_chat", "t": 12.5],
                ["type": "fetch_takes", "line": "line_1"],
                ["type": "library_search", "query": "Q&A"],
                ["type": "library_drop", "versionId": "ver_drop"],
            ]
        }

        await bridge.pollOnce()
        await bridge.waitForEventTasks()

        XCTAssertTrue(bridge.isDirty)
        XCTAssertEqual(bridge.localCount, 2)
        XCTAssertEqual(showedMainWindow, 1)
        XCTAssertTrue(dispatchedEvents.contains { ($0["type"] as? String) == "dirty" && ($0["dirty"] as? Bool) == true })
        XCTAssertTrue(dispatchedEvents.contains { ($0["type"] as? String) == "point_chat" && ($0["t"] as? Double) == 12.5 })

        // Verify X-CT-Workspace header is sent on library/editor HTTP calls and thumbnails come only for listed library clips
        let libReq = try XCTUnwrap(fake.requests.first { $0.path.hasPrefix("/api/library/lib_1/assets") })
        XCTAssertTrue(libReq.path.contains("q=Q%26A"), "Expected properly escaped Q&A query, got \(libReq.path)")
        XCTAssertEqual(libReq.headers["x-ct-workspace"], "ws_1")
        let thumbPaths = Set(fake.requests.map(\.path).filter { $0.hasSuffix("/thumb") })
        XCTAssertTrue(thumbPaths.isSubset(of: ["/api/library/media/ver_2/thumb"]), "Only the Media Library panel's clips get thumbnails, got \(thumbPaths)")

        // Verify ct.takes.set uses top-level mediaMap and does NOT mutate takes.sources
        let takesSet = try XCTUnwrap(control.calls.first { $0.method == "ct.takes.set" })
        let takesMediaMap = try XCTUnwrap(takesSet.params["mediaMap"] as? [String: [String: Any]])
        XCTAssertNotNil(takesMediaMap["ver_2"]?["file_path"] as? String)
        let takesSources = try XCTUnwrap(takesSet.params["sources"] as? [String: [String: Any]])
        XCTAssertNil(takesSources["ver_2"]?["file_path"])
        XCTAssertNil(takesSet.params["media_paths"])

        // Verify ct.library.set maps real AssetCard fields (title->name, kind->mediaKind, durationS->duration, width->w, height->h, fps, id->assetId)
        let libSet = try XCTUnwrap(control.calls.first { $0.method == "ct.library.set" })
        let libItems = try XCTUnwrap(libSet.params["items"] as? [[String: Any]])
        XCTAssertEqual(libItems.count, 1)
        XCTAssertEqual(libItems[0]["versionId"] as? String, "ver_2")
        XCTAssertEqual(libItems[0]["assetId"] as? String, "asset_2")
        XCTAssertEqual(libItems[0]["name"] as? String, "Intro B-Roll.mp4")
        XCTAssertEqual(libItems[0]["mediaKind"] as? String, "video")
        XCTAssertEqual(libItems[0]["duration"] as? Double, 14.25)
        XCTAssertEqual(libItems[0]["w"] as? Int, 1920)
        XCTAssertEqual(libItems[0]["h"] as? Int, 1080)
        XCTAssertEqual(libItems[0]["fps"] as? Double, 29.97)
        XCTAssertNil(libItems[0]["thumb_path"])

        // Verify library_drop fetched /clips/ver_drop, stripped source file_path/proxy_path, and called ct.library.insert
        let insertCall = try XCTUnwrap(control.calls.first { $0.method == "ct.library.insert" })
        XCTAssertEqual(insertCall.params["versionId"] as? String, "ver_drop")
        XCTAssertEqual(insertCall.params["hasAudio"] as? Bool, false)
        let insertSource = try XCTUnwrap(insertCall.params["source"] as? [String: Any])
        XCTAssertEqual(insertSource["name"] as? String, "B-Roll.mp4")
        XCTAssertNil(insertSource["file_path"])
        XCTAssertNil(insertSource["proxy_path"])
        let insertFilePath = try XCTUnwrap(insertCall.params["file_path"] as? String)
        XCTAssertTrue(FileManager.default.fileExists(atPath: insertFilePath))

        // 7. Error paths STILL call ct.library.set / ct.takes.set with error so Rust clears loading spinners
        failNextLibrarySearch = true
        failNextFetchTakes = true
        eventLock.withLock {
            queuedEvents = [
                ["type": "library_search", "query": "broken"],
                ["type": "fetch_takes", "line": "line_1"],
            ]
        }
        await bridge.pollOnce()
        await bridge.waitForEventTasks()

        let libErrorSet = try XCTUnwrap(control.calls.last { $0.method == "ct.library.set" })
        XCTAssertEqual((libErrorSet.params["items"] as? [Any])?.count, 0)
        XCTAssertEqual(libErrorSet.params["error"] as? String, "library indexing")

        let takesErrorSet = try XCTUnwrap(control.calls.last { $0.method == "ct.takes.set" })
        XCTAssertEqual(takesErrorSet.params["line"] as? String, "line_1")
        XCTAssertEqual((takesErrorSet.params["takes"] as? [Any])?.count, 0)
        XCTAssertEqual(takesErrorSet.params["error"] as? String, "takes unavailable")

        // 8. Save succeeds -> PUTs timeline with NO file_path/proxy_path, calls ct.session.mark_saved, syncs localCount, emits `saved` with filed: null
        let saveReply = await bridge.handleAsk("native-editor:save")
        XCTAssertEqual(saveReply["ok"] as? Bool, true)
        XCTAssertFalse(bridge.isDirty)
        XCTAssertEqual(bridge.localCount, 3)

        let putReq = try XCTUnwrap(fake.requests.first { $0.method == "PUT" && $0.path == "/api/editor/ed_1/drafts/v1/timeline" })
        let putBodyString = String(decoding: putReq.body, as: UTF8.self)
        XCTAssertFalse(putBodyString.contains("file_path"))
        XCTAssertFalse(putBodyString.contains("proxy_path"))

        let markSavedCall = try XCTUnwrap(control.calls.first { $0.method == "ct.session.mark_saved" })
        XCTAssertTrue(markSavedCall.params["filed"] is NSNull)

        let savedEvent = try XCTUnwrap(dispatchedEvents.last { ($0["type"] as? String) == "saved" })
        XCTAssertEqual(savedEvent["editId"] as? String, "ed_1")
        XCTAssertEqual(savedEvent["localCount"] as? Int, 3)
        XCTAssertTrue(savedEvent["filed"] is NSNull)

        // 9. Save failure surfaces the server's JSON error message (not generic "the site answered 409")
        failNextSave = true
        let failedSave = await bridge.handleAsk("native-editor:save")
        XCTAssertEqual(failedSave["ok"] as? Bool, false)
        XCTAssertEqual(failedSave["error"] as? String, "Draft was modified on another computer")
        let saveErrEvent = try XCTUnwrap(dispatchedEvents.last { ($0["type"] as? String) == "save_error" })
        XCTAssertEqual(saveErrEvent["error"] as? String, "Draft was modified on another computer")
        failNextSave = false

        // 10. Server switch mismatch refuses save
        activeSite = Site(base: URL(string: "http://127.0.0.1:9999")!, cookies: [])
        let wrongServerSave = await bridge.handleAsk("native-editor:save")
        XCTAssertEqual(wrongServerSave["ok"] as? Bool, false)
        activeSite = Site(base: fake.url, cookies: [cookie])

        // 11. Close sends ct.session.close, clears session, emits `closed`
        let closeReply = await bridge.handleAsk("native-editor:close")
        XCTAssertEqual(closeReply["ok"] as? Bool, true)
        XCTAssertTrue(bridge.isRunning, "the editor outlives a draft: only quitting ends it")
        XCTAssertNil(bridge.activeEditId)
        XCTAssertNil(bridge.sessionServerBase)
        XCTAssertTrue(control.calls.contains { $0.method == "ct.session.close" })
        XCTAssertTrue(dispatchedEvents.contains { ($0["type"] as? String) == "closed" && ($0["editId"] as? String) == "ed_1" })

        // 12. The page opens a draft here only when the status says the editor is drawn in this window
        let closedStatus = await bridge.handleAsk("native-editor:status")
        XCTAssertEqual(closedStatus["embedded"] as? Bool, true)
        XCTAssertEqual(closedStatus["open"] as? Bool, false)

        // 13. Quitting ends the editor
        bridge.terminateSynchronously()
        XCTAssertFalse(bridge.isRunning)
    }

    @MainActor
    func testLibrarySearchStaleGuardThumbsFilterAndCacheRoot() async throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("bridge-lib-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let cacheRoot = dir.appendingPathComponent("isolated-cache", isDirectory: true)
        let fake = FakeSite()
        fake.answer = { req in
            if req.method == "GET", req.path.hasPrefix("/api/library/lib_1/assets") {
                if req.path.contains("cursor=bad_page") {
                    return (503, #"{"error":"page failed"}"#)
                }
                if req.path.contains("q=slow") {
                    // Delay the older search so the newer search finishes first
                    Thread.sleep(forTimeInterval: 0.25)
                    return (200, #"""
                    { "items": [{ "id": "a_old", "versionId": "ver_old", "title": "Old.mp4", "kind": "video", "thumbUrl": "/api/library/media/ver_old/thumb" }], "next": null }
                    """#)
                }
                return (200, #"""
                {
                  "items": [
                    { "id": "a_vid", "versionId": "ver_vid", "title": "Video.mp4", "kind": "video", "thumbUrl": "/api/library/media/ver_vid/thumb" },
                    { "id": "a_aud", "versionId": "ver_aud", "title": "Music.wav", "kind": "audio" }
                  ],
                  "next": "bad_page"
                }
                """#)
            }
            if req.method == "GET", req.path.hasSuffix("/thumb") {
                return (200, "fake-jpeg-bytes")
            }
            return (200, "{}")
        }

        let token = try NativeEditorRPC.generateToken()
        var queuedEvents: [[String: Any]] = []
        let eventLock = NSLock()
        let control = MockControlServer(token: token) { call in
            switch call.method {
            case "ct.events.poll":
                let batch = eventLock.withLock {
                    let out = queuedEvents
                    queuedEvents = []
                    return out
                }
                return ["ok": true, "result": ["events": batch]]
            case "ct.library.set", "ct.library.thumbs":
                return ["ok": true, "result": [:]]
            default:
                return ["ok": true, "result": [:]]
            }
        }

        let bridge = NativeEditorBridge()
        bridge.mediaCacheRoot = cacheRoot
        let site = Site(base: fake.url, cookies: [])
        bridge.getSite = { site }
        bridge.getBaseURL = { fake.url }
        bridge.attachForTesting(port: control.port, token: token, editId: "ed_1", draftName: "v1", libraryId: "lib_1", serverBase: fake.url)

        // Fire slow search followed immediately by fresh search: slow response must be dropped
        eventLock.withLock {
            queuedEvents = [
                ["type": "library_search", "query": "slow"],
                ["type": "library_search", "query": "fast"],
            ]
        }
        await bridge.pollOnce()
        await bridge.waitForEventTasks()

        let setCalls = control.calls.filter { $0.method == "ct.library.set" }
        XCTAssertEqual(setCalls.count, 1, "stale `slow` search must not overwrite `fast` results")
        XCTAssertEqual(setCalls[0].params["query"] as? String, "fast")

        let thumbReqs = Set(fake.requests.map(\.path).filter { $0.hasSuffix("/thumb") })
        XCTAssertEqual(thumbReqs, ["/api/library/media/ver_vid/thumb"], "audio/no-thumbUrl items must not fetch /thumb, and stale search must not fetch thumbs")

        let thumbCall = try XCTUnwrap(control.calls.first { $0.method == "ct.library.thumbs" })
        let thumbsMap = try XCTUnwrap(thumbCall.params["thumbs"] as? [String: String])
        let savedPath = try XCTUnwrap(thumbsMap["ver_vid"])
        XCTAssertTrue(savedPath.hasPrefix(cacheRoot.path), "thumbnails must be written under bridge.mediaCacheRoot, got \(savedPath)")

        // Append error includes append: true so Rust keeps loaded items
        eventLock.withLock {
            queuedEvents = [["type": "library_search", "query": "fast", "cursor": "bad_page"]]
        }
        await bridge.pollOnce()
        await bridge.waitForEventTasks()
        let appendErr = try XCTUnwrap(control.calls.last { $0.method == "ct.library.set" })
        XCTAssertEqual(appendErr.params["append"] as? Bool, true)
        XCTAssertEqual(appendErr.params["error"] as? String, "page failed")
    }

    @MainActor
    func testLocalOriginalsResolveViaPlacesAcrossLibrariesWithoutServerProxy() async throws {
        let dir = testFolder("native-editor-places-local")
        defer { try? FileManager.default.removeItem(at: dir) }

        let suite = "native-editor-places-\(UUID().uuidString)"
        let savedDefaults = MediaFiles.defaults
        MediaFiles.defaults = UserDefaults(suiteName: suite)!
        defer {
            MediaFiles.defaults = savedDefaults
            UserDefaults().removePersistentDomain(forName: suite)
        }

        let footageDir = dir.appendingPathComponent("Footage", isDirectory: true)
        try FileManager.default.createDirectory(at: footageDir, withIntermediateDirectories: true)

        func makeLocalClip(_ name: String, bytes: Int) throws -> URL {
            let url = footageDir.appendingPathComponent(name)
            try Data(repeating: 0x11, count: bytes).write(to: url)
            return url
        }

        let clipLib1 = try makeLocalClip("broll_lib1.mp4", bytes: 320)
        let clipLib2 = try makeLocalClip("broll_lib2.mp4", bytes: 440)
        let takeLocal = try makeLocalClip("take_local.mp4", bytes: 280)
        let dropLocal = try makeLocalClip("drop_local.mp4", bytes: 360)
        let relinkLocal = try makeLocalClip("relink_local.mp4", bytes: 400)

        let fake = FakeSite()
        let serverKey = MediaFiles.serverKey(fake.url)
        // Folder grant is scoped to `proj_1` (NOT tenant `tenant_1`), matching real serverFolders.
        MediaFiles.setServerFolders(
            [.init(id: "f_footage", path: footageDir.path, workspaces: ["proj_1"], use: "media")],
            server: serverKey
        )
        MediaFiles.allow(footageDir.path, server: serverKey)

        func jsonString(_ obj: Any) -> String {
            let data = (try? JSONSerialization.data(withJSONObject: obj)) ?? Data("{}".utf8)
            return String(decoding: data, as: UTF8.self)
        }

        fake.answer = { req in
            if req.method == "GET", req.path.hasPrefix("/api/library/media/"), req.path.hasSuffix("/play") {
                return (409, #"{"error":"Not ready"}"#)
            }
            if req.method == "GET", req.path == "/api/editor/ed_local/drafts/v1/native-bundle" {
                return (200, #"""
                {
                  "editId": "ed_local",
                  "editName": "Local First Edit",
                  "draftName": "v1",
                  "title": "Draft 1",
                  "workspaceId": "tenant_1",
                  "projectId": "proj_1",
                  "readOnly": false,
                  "draft": {
                    "timeline": {
                      "version": 1,
                      "sources": {
                        "ver_lib1": { "versionId": "ver_lib1", "mediaKind": "video", "name": "broll_lib1.mp4" },
                        "ver_lib2": { "versionId": "ver_lib2", "mediaKind": "video", "name": "broll_lib2.mp4" }
                      },
                      "tracks": []
                    }
                  },
                  "versions": [{ "name": "v1", "title": "Draft 1", "active": true }],
                  "takesIndex": [],
                  "chatId": null,
                  "libraries": [
                    { "id": "lib_1", "name": "Primary Library" },
                    { "id": "lib_2", "name": "Secondary Library" }
                  ]
                }
                """#)
            }
            if req.method == "GET", req.path.hasPrefix("/api/library/lib_1/places?") {
                let all: [String: [String: Any]] = [
                    "ver_lib1": ["tries": [clipLib1.path], "bytes": 320],
                    "ver_take": ["tries": [takeLocal.path], "bytes": 280],
                    "ver_drop": ["tries": [dropLocal.path], "bytes": 360],
                    "ver_relink": ["tries": [relinkLocal.path], "bytes": 400],
                ]
                return (200, jsonString(["versions": all]))
            }
            if req.method == "GET", req.path.hasPrefix("/api/library/lib_2/places?") {
                let all: [String: [String: Any]] = [
                    "ver_lib2": ["tries": [clipLib2.path], "bytes": 440],
                ]
                return (200, jsonString(["versions": all]))
            }
            if req.method == "GET", req.path == "/api/editor/ed_local/takes/line_1" {
                return (200, #"""
                {
                  "line": "line_1",
                  "text": "Local take",
                  "takes": [{ "versionId": "ver_take", "in": 0, "out": 2.0 }],
                  "sources": {
                    "ver_take": { "versionId": "ver_take", "mediaKind": "video", "name": "take_local.mp4" }
                  }
                }
                """#)
            }
            if req.method == "GET", req.path == "/api/editor/ed_local/clips/ver_drop" {
                return (200, #"""
                {
                  "source": {
                    "versionId": "ver_drop",
                    "mediaKind": "video",
                    "name": "drop_local.mp4"
                  },
                  "sound": true
                }
                """#)
            }
            return (200, "{}")
        }

        let token = try NativeEditorRPC.generateToken()
        var queuedEvents: [[String: Any]] = []
        let eventLock = NSLock()
        let control = MockControlServer(token: token) { call in
            switch call.method {
            case "ct.events.poll":
                let batch = eventLock.withLock {
                    let out = queuedEvents
                    queuedEvents = []
                    return out
                }
                return ["ok": true, "result": ["events": batch]]
            default:
                return ["ok": true, "result": [:]]
            }
        }

        let parts = dir.path.split(separator: "/")
        let drive = parts.first == "Volumes" && parts.count > 1
            ? [PlaceDisk(path: "/Volumes/\(parts[1])", key: "drive", name: String(parts[1]))]
            : []
        let places = Places(diskList: { [PlaceDisk(path: "/", key: "system")] + drive }, lookup: { _ in true })

        let bridge = NativeEditorBridge()
        bridge.mediaCacheRoot = dir.appendingPathComponent("cache", isDirectory: true)
        bridge.places = places
        bridge.deviceIdForServer = { _ in "dev_test_mac" }
        let site = Site(base: fake.url, cookies: [])
        bridge.getSite = { site }
        bridge.getBaseURL = { fake.url }
        bridge.attachForTesting(port: control.port, token: token)

        // 1. Open session: resolves clips across lib_1 and lib_2 directly to local originals using projectId grants
        let openReply = await bridge.handleAsk(
            #"native-editor:open:{"editId":"ed_local","draftName":"v1","rect":{"visible":true,"x":0,"y":96,"width":1200,"height":700,"interactive":true,"holes":[]}}"#
        )
        XCTAssertEqual(openReply["ok"] as? Bool, true)
        bridge.stopPolling()

        let openCall = try XCTUnwrap(control.calls.first { $0.method == "ct.session.open" })
        let mediaMap = try XCTUnwrap(openCall.params["mediaMap"] as? [String: [String: Any]])
        XCTAssertEqual(mediaMap["ver_lib1"]?["file_path"] as? String, clipLib1.resolvingSymlinksInPath().path)
        XCTAssertEqual(mediaMap["ver_lib2"]?["file_path"] as? String, clipLib2.resolvingSymlinksInPath().path)
        XCTAssertEqual(bridge.activeLibraryIds, ["lib_1", "lib_2"])

        let placesReqs = fake.requests.filter { $0.method == "GET" && $0.path.contains("/places?") }
        XCTAssertFalse(placesReqs.isEmpty)
        for req in placesReqs {
            XCTAssertEqual(req.headers["x-ct-workspace"], "proj_1", "projectId must take precedence over tenant workspaceId")
        }

        // 2. fetch_takes and library_drop also resolve directly to local originals via Places
        eventLock.withLock {
            queuedEvents = [
                ["type": "fetch_takes", "line": "line_1"],
                ["type": "library_drop", "versionId": "ver_drop"],
            ]
        }
        await bridge.pollOnce()
        await bridge.waitForEventTasks()

        let takesCall = try XCTUnwrap(control.calls.first { $0.method == "ct.takes.set" })
        let takesMediaMap = try XCTUnwrap(takesCall.params["mediaMap"] as? [String: [String: Any]])
        XCTAssertEqual(takesMediaMap["ver_take"]?["file_path"] as? String, takeLocal.resolvingSymlinksInPath().path)

        let insertCall = try XCTUnwrap(control.calls.first { $0.method == "ct.library.insert" })
        XCTAssertEqual(insertCall.params["file_path"] as? String, dropLocal.resolvingSymlinksInPath().path)

        // 3. relink resolves directly to local original via Places
        let relinkReply = await bridge.handleAsk(
            #"native-editor:relink:{"localKey":"loc_1","versionId":"ver_relink","source":{"mediaKind":"video"}}"#
        )
        XCTAssertEqual(relinkReply["ok"] as? Bool, true)
        let relinkCall = try XCTUnwrap(control.calls.first { $0.method == "ct.relink" })
        XCTAssertEqual(relinkCall.params["file_path"] as? String, relinkLocal.resolvingSymlinksInPath().path)

        // 4. Local originals on this Mac must NEVER require server-hosted /play proxies
        let playReqs = fake.requests.filter { $0.path.hasPrefix("/api/library/media/") && $0.path.hasSuffix("/play") }
        XCTAssertTrue(playReqs.isEmpty, "Expected zero /play requests for local originals, got \(playReqs.map(\.path))")

        bridge.terminateSynchronously()
    }

    @MainActor
    func testMissingProjectIdLibraryDiscoveryAndAnsweredPlacesShortCircuit() async throws {
        let dir = testFolder("native-editor-places-fallbacks")
        defer { try? FileManager.default.removeItem(at: dir) }

        let suite = "native-editor-fallbacks-\(UUID().uuidString)"
        let savedDefaults = MediaFiles.defaults
        MediaFiles.defaults = UserDefaults(suiteName: suite)!
        defer {
            MediaFiles.defaults = savedDefaults
            UserDefaults().removePersistentDomain(forName: suite)
        }

        let footageDir = dir.appendingPathComponent("Footage", isDirectory: true)
        try FileManager.default.createDirectory(at: footageDir, withIntermediateDirectories: true)
        let localClip = footageDir.appendingPathComponent("clip_local.mp4")
        let dropClip = footageDir.appendingPathComponent("clip_drop.mp4")
        try Data(repeating: 0x22, count: 200).write(to: localClip)
        try Data(repeating: 0x33, count: 240).write(to: dropClip)

        let fake = FakeSite()
        let serverKey = MediaFiles.serverKey(fake.url)
        // Folder is scoped to a brand projectId (`proj_1`), NOT the tenant account id (`tenant_home_1`).
        MediaFiles.setServerFolders(
            [.init(id: "f_proj", path: footageDir.path, workspaces: ["proj_1"], use: "media")],
            server: serverKey
        )
        MediaFiles.allow(footageDir.path, server: serverKey)

        func jsonString(_ obj: Any) -> String {
            let data = (try? JSONSerialization.data(withJSONObject: obj)) ?? Data("{}".utf8)
            return String(decoding: data, as: UTF8.self)
        }

        fake.answer = { req in
            if req.method == "GET", req.path.hasPrefix("/api/library/media/"), req.path.hasSuffix("/play") {
                return (409, #"{"error":"Not ready"}"#)
            }
            if req.method == "GET", req.path == "/api/editor/ed_legacy/drafts/v1/native-bundle" {
                // Legacy edit: has tenant workspaceId, NO projectId, and NO inline libraries.
                return (200, #"""
                {
                  "editId": "ed_legacy",
                  "editName": "Legacy Edit",
                  "draftName": "v1",
                  "title": "Draft 1",
                  "workspaceId": "tenant_home_1",
                  "readOnly": false,
                  "draft": {
                    "timeline": {
                      "version": 1,
                      "sources": {
                        "ver_here": { "versionId": "ver_here", "mediaKind": "video", "name": "clip_local.mp4" },
                        "ver_away": { "versionId": "ver_away", "mediaKind": "video", "name": "unplugged.mp4" }
                      },
                      "tracks": []
                    }
                  },
                  "versions": [{ "name": "v1", "title": "Draft 1", "active": true }],
                  "takesIndex": [],
                  "chatId": null,
                  "libraries": []
                }
                """#)
            }
            if req.method == "GET", req.path == "/api/library" {
                return (200, #"{"libraries":[{"id":"lib_1","name":"Main"},{"id":"lib_2","name":"Archive"}]}"#)
            }
            if req.method == "GET", req.path.hasPrefix("/api/library/lib_1/places?") {
                return (200, jsonString([
                    "versions": [
                        "ver_here": ["tries": [localClip.path], "bytes": 200],
                        "ver_away": ["tries": ["/Volumes/UnpluggedDrive/unplugged.mp4"], "bytes": 500],
                        "ver_drop": ["tries": [dropClip.path], "bytes": 240],
                    ],
                ]))
            }
            if req.method == "GET", req.path == "/api/editor/ed_legacy/clips/ver_drop" {
                return (200, #"{"source":{"versionId":"ver_drop","mediaKind":"video","name":"clip_drop.mp4"},"sound":true}"#)
            }
            return (200, "{}")
        }

        let token = try NativeEditorRPC.generateToken()
        var queuedEvents: [[String: Any]] = []
        let eventLock = NSLock()
        let control = MockControlServer(token: token) { call in
            if call.method == "ct.events.poll" {
                let batch = eventLock.withLock {
                    let out = queuedEvents
                    queuedEvents = []
                    return out
                }
                return ["ok": true, "result": ["events": batch]]
            }
            return ["ok": true, "result": [:]]
        }

        let parts = dir.path.split(separator: "/")
        let drive = parts.first == "Volumes" && parts.count > 1
            ? [PlaceDisk(path: "/Volumes/\(parts[1])", key: "drive", name: String(parts[1]))]
            : []
        let places = Places(diskList: { [PlaceDisk(path: "/", key: "system")] + drive }, lookup: { _ in true })

        let bridge = NativeEditorBridge()
        bridge.mediaCacheRoot = dir.appendingPathComponent("cache", isDirectory: true)
        bridge.places = places
        bridge.deviceIdForServer = { _ in "dev_test_mac" }
        let site = Site(base: fake.url, cookies: [])
        bridge.getSite = { site }
        bridge.getBaseURL = { fake.url }
        bridge.attachForTesting(port: control.port, token: token)

        // 1. Open without projectId: must NOT fall back to tenant `workspaceId`, so project-scoped local folder still resolves.
        let openReply = await bridge.handleAsk(
            #"native-editor:open:{"editId":"ed_legacy","draftName":"v1","rect":{"visible":true,"x":0,"y":96,"width":1200,"height":700,"interactive":true,"holes":[]}}"#
        )
        XCTAssertEqual(openReply["ok"] as? Bool, true)
        bridge.stopPolling()

        XCTAssertNil(bridge.activeWorkspaceId, "tenant workspaceId must never become activeWorkspaceId")
        XCTAssertEqual(bridge.activeLibraryIds, ["lib_1", "lib_2"])
        let openCall = try XCTUnwrap(control.calls.first { $0.method == "ct.session.open" })
        let mediaMap = try XCTUnwrap(openCall.params["mediaMap"] as? [String: [String: Any]])
        XCTAssertEqual(mediaMap["ver_here"]?["file_path"] as? String, localClip.resolvingSymlinksInPath().path)

        // 2. lib_1 already answered `ver_away` (as away), so lib_2 must NOT be queried for it.
        let lib2PlacesReqs = fake.requests.filter { $0.method == "GET" && $0.path.hasPrefix("/api/library/lib_2/places?") }
        XCTAssertTrue(lib2PlacesReqs.isEmpty, "Already-answered versions must not re-query secondary libraries")

        // 3. Subsequent library_drop reuses cached activeLibraryIds without calling GET /api/library again.
        eventLock.withLock {
            queuedEvents = [["type": "library_drop", "versionId": "ver_drop"]]
        }
        await bridge.pollOnce()
        await bridge.waitForEventTasks()

        let insertCall = try XCTUnwrap(control.calls.first { $0.method == "ct.library.insert" })
        XCTAssertEqual(insertCall.params["file_path"] as? String, dropClip.resolvingSymlinksInPath().path)
        let libraryListReqs = fake.requests.filter { $0.method == "GET" && $0.path == "/api/library" }
        XCTAssertEqual(libraryListReqs.count, 1, "Discovered libraries should be cached once on session open")

        bridge.terminateSynchronously()
    }

    @MainActor
    func testNleStateOptionsLookAndRunSourceBindings() async throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("bridge-nle-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let fake = FakeSite()
        fake.answer = { req in
            if req.method == "GET", req.path == "/api/library/media/ver_ext/play" {
                return (200, "fake-video-bytes")
            }
            return (200, "{}")
        }

        let token = try NativeEditorRPC.generateToken()
        let control = MockControlServer(token: token) { call in
            switch call.method {
            case "ct.nle.state":
                return ["ok": true, "result": ["fps": 30, "echo": call.params]]
            case "ct.nle.look":
                return ["ok": true, "result": ["images": [["text": "1.0s", "jpeg": "/9j/abc"]], "frames": [["t": 1.0]]]]
            case "ct.nle.run":
                return ["ok": true, "result": ["applied": (call.params["commands"] as? [Any])?.count ?? 0]]
            default:
                return ["ok": true, "result": [:]]
            }
        }

        let bridge = NativeEditorBridge()
        bridge.mediaCacheRoot = dir.appendingPathComponent("cache", isDirectory: true)
        let site = Site(base: fake.url, cookies: [])
        bridge.getSite = { site }
        bridge.attachForTesting(port: control.port, token: token, editId: "ed_1", draftName: "v1", libraryId: "lib_1", serverBase: fake.url)

        // 1. nle-state forwards options to ct.nle.state
        let stReply = await bridge.handleAsk(#"native-editor:nle-state:{"from_s":2.0,"to_s":8.0,"include":["details","words"]}"#)
        XCTAssertEqual(stReply["ok"] as? Bool, true)
        let stCall = try XCTUnwrap(control.calls.last { $0.method == "ct.nle.state" })
        XCTAssertEqual(stCall.params["from_s"] as? Double, 2.0)
        XCTAssertEqual(stCall.params["to_s"] as? Double, 8.0)

        // 2. nle-look forwards params to ct.nle.look
        let lookReply = await bridge.handleAsk(#"native-editor:nle-look:{"at":[1.0],"max_width":480}"#)
        XCTAssertEqual(lookReply["ok"] as? Bool, true)
        let lookCall = try XCTUnwrap(control.calls.last { $0.method == "ct.nle.look" })
        XCTAssertEqual(lookCall.params["max_width"] as? Int, 480)

        // 3. nle-run resolves resolvedSources via NativeEditorMedia -> sourceBindings (stripping local disk keys from source) and forwards audioContext
        let runReply = await bridge.handleAsk(
            #"native-editor:nle-run:{"commands":[{"id":"placeClip","params":{"src":"ver_ext","track":"V2","at":1.0}}],"resolvedSources":{"ver_ext":{"name":"broll.mp4","versionId":"ver_ext","file_path":"/stale/path"}},"audioContext":{"speechSpans":[[0.0,3.5]]}}"#
        )
        XCTAssertEqual(runReply["ok"] as? Bool, true)
        let runCall = try XCTUnwrap(control.calls.last { $0.method == "ct.nle.run" })
        let bindings = try XCTUnwrap(runCall.params["sourceBindings"] as? [String: [String: Any]])
        let extBinding = try XCTUnwrap(bindings["ver_ext"])
        let extSrc = try XCTUnwrap(extBinding["source"] as? [String: Any])
        XCTAssertNil(extSrc["file_path"], "local disk path must be stripped from source")
        let resolvedPath = try XCTUnwrap(extBinding["file_path"] as? String)
        XCTAssertTrue(FileManager.default.fileExists(atPath: resolvedPath))
        let audioCtx = try XCTUnwrap(runCall.params["audioContext"] as? [String: Any])
        XCTAssertNotNil(audioCtx["speechSpans"])

        bridge.terminateSynchronously()
    }

    func testStripLocalMediaKeysStripsDiskKeysAndSanitizesPath() {
        let dirty: [String: Any] = [
            "versionId": "ver_1",
            "name": "Clip.mp4",
            "file_path": "/Users/alice/Movies/Clip.mp4",
            "proxy_path": "/Users/alice/Caches/Clip_proxy.mp4",
            "filePath": "/Users/alice/Movies/Clip.mp4",
            "proxyPath": "/Users/alice/Caches/Clip_proxy.mp4",
            "local": true,
            "localPath": "/Users/alice/Movies/Clip.mp4",
            "localProxyPath": "/Users/alice/Caches/Clip_proxy.mp4",
            "local_path": "/Users/alice/Movies/Clip.mp4",
            "local_proxy_path": "/Users/alice/Caches/Clip_proxy.mp4",
            "thumb_path": "/Users/alice/Caches/Clip.jpg",
            "thumbPath": "/Users/alice/Caches/Clip.jpg",
            "path": "/Users/alice/Private/Footage/Clip.mp4",
        ]
        let clean = NativeEditorBridge.stripLocalMediaKeys(from: dirty)
        XCTAssertEqual(clean["versionId"] as? String, "ver_1")
        XCTAssertEqual(clean["name"] as? String, "Clip.mp4")
        XCTAssertEqual(clean["path"] as? String, "Clip.mp4")
        for forbidden in [
            "file_path", "proxy_path", "filePath", "proxyPath",
            "local", "localPath", "localProxyPath", "local_path", "local_proxy_path",
            "thumb_path", "thumbPath",
        ] {
            XCTAssertNil(clean[forbidden], "Expected \(forbidden) to be stripped")
        }

        let degenerate = NativeEditorBridge.stripLocalMediaKeys(from: ["path": "/"])
        XCTAssertNil(degenerate["path"], "Degenerate root path must be removed")
    }

    @MainActor
    func testNleRunFailsClosedWithoutMatchingSiteAndEnforcesDownloadDeadline() async throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("bridge-nle-guards-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let fake = FakeSite()
        fake.answer = { req in
            if req.method == "GET", req.path == "/api/library/media/ver_slow/play" {
                Thread.sleep(forTimeInterval: 1.0)
                return (200, "slow-video-bytes")
            }
            return (200, "{}")
        }

        let token = try NativeEditorRPC.generateToken()
        let control = MockControlServer(token: token) { _ in
            return ["ok": true, "result": ["applied": 1]]
        }

        let bridge = NativeEditorBridge()
        bridge.mediaCacheRoot = dir.appendingPathComponent("cache", isDirectory: true)
        let site = Site(base: fake.url, cookies: [])
        let wrongSite = Site(base: URL(string: "http://127.0.0.1:1")!, cookies: [])
        var currentSite = wrongSite
        bridge.getSite = { currentSite }
        bridge.attachForTesting(port: control.port, token: token, editId: "ed_1", draftName: "v1", libraryId: "lib_1", serverBase: fake.url)

        // 1. Mismatched server -> siteForSession() is nil -> fail closed without calling ct.nle.run
        let mismatchReply = await bridge.handleAsk(
            #"native-editor:nle-run:{"commands":[{"id":"placeClip","params":{"src":"ver_slow"}}],"resolvedSources":{"ver_slow":{"name":"slow.mp4","versionId":"ver_slow"}}}"#
        )
        XCTAssertEqual(mismatchReply["ok"] as? Bool, false)
        XCTAssertTrue(control.calls.filter { $0.method == "ct.nle.run" }.isEmpty, "ct.nle.run must not fire when siteForSession() is nil")

        // 2. Slow download exceeds nleRunDeadlineSeconds -> races & aborts promptly without calling ct.nle.run
        currentSite = site
        bridge.nleRunDeadlineSeconds = 0.25
        let t0 = Date()
        let timeoutReply = await bridge.handleAsk(
            #"native-editor:nle-run:{"commands":[{"id":"placeClip","params":{"src":"ver_slow"}}],"resolvedSources":{"ver_slow":{"name":"slow.mp4","versionId":"ver_slow"}}}"#
        )
        let elapsed = Date().timeIntervalSince(t0)
        XCTAssertEqual(timeoutReply["ok"] as? Bool, false)
        XCTAssertTrue((timeoutReply["error"] as? String)?.localizedCaseInsensitiveContains("timed out") == true)
        XCTAssertLessThan(elapsed, 0.75, "nleRun should abort near the deadline rather than waiting for the slow download")
        XCTAssertTrue(control.calls.filter { $0.method == "ct.nle.run" }.isEmpty, "ct.nle.run must not run after download timeout")

        bridge.terminateSynchronously()
    }

    @MainActor
    func testSessionGenerationChangeSuppressesStaleSaveErrorsAndNleRun() async throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("bridge-gen-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let fake = FakeSite()
        fake.answer = { req in
            if req.method == "PUT", req.path == "/api/editor/ed_1/drafts/v1/timeline" {
                Thread.sleep(forTimeInterval: 0.25)
                return (500, #"{"error":"stale save boom"}"#)
            }
            if req.method == "GET", req.path == "/api/library/media/ver_delay/play" {
                Thread.sleep(forTimeInterval: 0.25)
                return (200, "video-bytes")
            }
            return (200, "{}")
        }

        let token = try NativeEditorRPC.generateToken()
        let control = MockControlServer(token: token) { call in
            switch call.method {
            case "ct.session.export_edj":
                return ["ok": true, "result": ["edj": ["version": 1, "sources": [:], "tracks": []]]]
            case "ct.session.close":
                return ["ok": true, "result": [:]]
            default:
                return ["ok": true, "result": ["applied": 1]]
            }
        }

        let bridge = NativeEditorBridge()
        bridge.mediaCacheRoot = dir.appendingPathComponent("cache", isDirectory: true)
        let site = Site(base: fake.url, cookies: [])
        bridge.getSite = { site }
        var dispatchedEvents: [[String: Any]] = []
        bridge.dispatchEvent = { dispatchedEvents.append($0) }
        bridge.attachForTesting(port: control.port, token: token, editId: "ed_1", draftName: "v1", libraryId: "lib_1", serverBase: fake.url)

        // Start a save that will fail after 250ms, and close the session mid-flight to bump sessionGeneration.
        let saveTask = Task { @MainActor in
            await bridge.saveSession()
        }
        try await Task.sleep(nanoseconds: 50_000_000)
        _ = await bridge.handleAsk("native-editor:close")
        let saveReply = await saveTask.value

        XCTAssertEqual(saveReply["ok"] as? Bool, false)
        XCTAssertEqual(saveReply["error"] as? String, "Editor session changed.")
        XCTAssertFalse(
            dispatchedEvents.contains { ($0["type"] as? String) == "save_error" },
            "Stale save failure from closed session must not emit save_error to the next session"
        )

        // Re-attach and confirm nleRun aborts without calling ct.nle.run if sessionGeneration changes mid-download.
        bridge.attachForTesting(port: control.port, token: token, editId: "ed_2", draftName: "v1", libraryId: "lib_1", serverBase: fake.url)
        let runTask = Task { @MainActor in
            await bridge.handleAsk(
                #"native-editor:nle-run:{"commands":[{"id":"placeClip","params":{"src":"ver_delay"}}],"resolvedSources":{"ver_delay":{"name":"clip.mp4","versionId":"ver_delay"}}}"#
            )
        }
        try await Task.sleep(nanoseconds: 50_000_000)
        _ = await bridge.handleAsk("native-editor:close")
        let runReply = await runTask.value

        XCTAssertEqual(runReply["ok"] as? Bool, false)
        XCTAssertEqual(runReply["error"] as? String, "Editor session changed.")
        XCTAssertTrue(control.calls.filter { $0.method == "ct.nle.run" }.isEmpty, "ct.nle.run must not fire after session changed mid-download")

        bridge.terminateSynchronously()
    }

    @MainActor
    func testLocalFirstWakingNetworkDiskCrossWorkspaceAndNoPlayForLocalOnly() async throws {
        let dir = testFolder("native-editor-local-first-smb")
        defer { try? FileManager.default.removeItem(at: dir) }

        let suite = "native-editor-local-first-\(UUID().uuidString)"
        let savedDefaults = MediaFiles.defaults
        MediaFiles.defaults = UserDefaults(suiteName: suite)!
        defer {
            MediaFiles.defaults = savedDefaults
            UserDefaults().removePersistentDomain(forName: suite)
        }

        let footageDir = dir.appendingPathComponent("Footage", isDirectory: true)
        try FileManager.default.createDirectory(at: footageDir, withIntermediateDirectories: true)
        let rushesClip = footageDir.appendingPathComponent("rushes.mp4")
        try Data(repeating: 0x44, count: 512).write(to: rushesClip)
        let otherServerDir = dir.appendingPathComponent("OtherServer", isDirectory: true)
        try FileManager.default.createDirectory(at: otherServerDir, withIntermediateDirectories: true)
        let otherServerClip = otherServerDir.appendingPathComponent("foreign.mp4")
        try Data(repeating: 0x55, count: 256).write(to: otherServerClip)

        let fake = FakeSite()
        let serverKey = MediaFiles.serverKey(fake.url)
        // Granted folder belongs to another workspace (`proj_other`) on the same server.
        MediaFiles.setServerFolders(
            [.init(id: "f_other_ws", path: footageDir.path, workspaces: ["proj_other"], use: "media")],
            server: serverKey
        )
        MediaFiles.allow(footageDir.path, server: serverKey)
        // Folder granted only to a different server must stay blocked.
        MediaFiles.setServerFolders(
            [.init(id: "f_foreign", path: otherServerDir.path, workspaces: ["*"], use: "media")],
            server: "other.tinyacrobatics.test"
        )
        MediaFiles.allow(otherServerDir.path, server: "other.tinyacrobatics.test")

        func jsonString(_ obj: Any) -> String {
            let data = (try? JSONSerialization.data(withJSONObject: obj)) ?? Data("{}".utf8)
            return String(decoding: data, as: UTF8.self)
        }

        fake.answer = { req in
            if req.method == "GET", req.path.hasPrefix("/api/library/media/"), req.path.hasSuffix("/play") {
                return (409, #"{"error":"Not ready"}"#)
            }
            if req.method == "GET", req.path == "/api/editor/ed_smb/drafts/v1/native-bundle" {
                return (200, #"""
                {
                  "editId": "ed_smb",
                  "editName": "Tiny Acrobatics Edit",
                  "draftName": "v1",
                  "title": "Draft 1",
                  "workspaceId": "tenant_1",
                  "projectId": "proj_current",
                  "readOnly": false,
                  "draft": {
                    "timeline": {
                      "version": 1,
                      "sources": {
                        "ver_rushes": { "versionId": "ver_rushes", "mediaKind": "video", "name": "rushes.mp4" },
                        "ver_unplugged": { "versionId": "ver_unplugged", "mediaKind": "video", "name": "offline.mp4" },
                        "ver_foreign": { "versionId": "ver_foreign", "mediaKind": "video", "name": "foreign.mp4" }
                      },
                      "tracks": []
                    }
                  },
                  "versions": [{ "name": "v1", "title": "Draft 1", "active": true }],
                  "takesIndex": [],
                  "chatId": null,
                  "libraries": [{ "id": "lib_1", "name": "Main Library" }]
                }
                """#)
            }
            if req.method == "GET", req.path.hasPrefix("/api/library/lib_1/places?") {
                return (200, jsonString([
                    "versions": [
                        "ver_rushes": ["tries": [rushesClip.path], "bytes": 512, "proxy": NSNull()],
                        "ver_unplugged": ["tries": ["/Volumes/UnpluggedNAS/offline.mp4"], "bytes": 900, "proxy": NSNull()],
                        "ver_foreign": ["tries": [otherServerClip.path], "bytes": 256, "proxy": NSNull()],
                    ],
                ]))
            }
            return (200, "{}")
        }

        var shareReachable = false
        let realDir = try XCTUnwrap(MediaFiles.realPath(dir.path))
        let places = Places(
            diskList: { [PlaceDisk(path: "/", key: "system"), PlaceDisk(path: realDir, key: "smb://office-nas/footage", network: true, name: "footage", server: "office-nas")] },
            lookup: { _ in shareReachable }
        )
        // Mark the network share away beforehand (simulating an earlier >2 s SMB hiccup).
        XCTAssertFalse(places.answers(realDir, fresh: true))
        XCTAssertTrue(places.isAway(mount: realDir))
        // Share is reachable again when the user opens the draft.
        shareReachable = true

        let token = try NativeEditorRPC.generateToken()
        let control = MockControlServer(token: token) { _ in ["ok": true, "result": [:]] }

        let bridge = NativeEditorBridge()
        bridge.mediaCacheRoot = dir.appendingPathComponent("cache", isDirectory: true)
        bridge.places = places
        bridge.deviceIdForServer = { _ in "dev_test_mac" }
        let site = Site(base: fake.url, cookies: [])
        bridge.getSite = { site }
        bridge.getBaseURL = { fake.url }
        bridge.attachForTesting(port: control.port, token: token)

        let openReply = await bridge.handleAsk(
            #"native-editor:open:{"editId":"ed_smb","draftName":"v1","rect":{"visible":true,"x":0,"y":96,"width":1200,"height":700,"interactive":true,"holes":[]}}"#
        )
        XCTAssertEqual(openReply["ok"] as? Bool, true)
        bridge.stopPolling()

        let openCall = try XCTUnwrap(control.calls.first { $0.method == "ct.session.open" })
        let mediaMap = try XCTUnwrap(openCall.params["mediaMap"] as? [String: [String: Any]])
        // 1. Waking network disk + cross-workspace grant on same server resolves directly to local original.
        XCTAssertEqual(mediaMap["ver_rushes"]?["file_path"] as? String, rushesClip.resolvingSymlinksInPath().path)
        // 2. Unplugged local-only clip and other-server folder remain unresolved locally.
        XCTAssertNil(mediaMap["ver_unplugged"])
        XCTAssertNil(mediaMap["ver_foreign"])
        // 3. ZERO /play requests were made for any local-only (proxy: null) clip.
        let playReqs = fake.requests.filter { $0.path.hasPrefix("/api/library/media/") && $0.path.hasSuffix("/play") }
        XCTAssertTrue(playReqs.isEmpty, "Local-only (proxy: null) clips must never hit /play, got \(playReqs.map(\.path))")

        bridge.terminateSynchronously()
    }

    /// Two clips here and not allowed: the person is asked for the folder of the one nothing else plays (no server
    /// copy), never for the one the server holds a copy of. A No leaves it unread; an Allow has it read where it is.
    @MainActor
    func testAsksForAFolderOnlyForAClipNothingElsePlays() async throws {
        let dir = testFolder("native-editor-ask-access")
        defer { try? FileManager.default.removeItem(at: dir) }
        let suite = "native-editor-ask-access-\(UUID().uuidString)"
        let savedDefaults = MediaFiles.defaults
        MediaFiles.defaults = UserDefaults(suiteName: suite)!
        defer {
            MediaFiles.defaults = savedDefaults
            UserDefaults().removePersistentDomain(forName: suite)
        }
        let only = dir.appendingPathComponent("Only/local.mp4"), held = dir.appendingPathComponent("Held/held.mp4")
        for (url, bytes) in [(only, 512), (held, 256)] {
            try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
            try Data(repeating: 0x44, count: bytes).write(to: url)
        }
        let fake = FakeSite()
        fake.answer = { req in
            if req.method == "GET", req.path.hasPrefix("/api/library/media/"), req.path.hasSuffix("/play") { return (409, #"{"error":"Not ready"}"#) }
            if req.method == "GET", req.path == "/api/editor/ed_ask/drafts/v1/native-bundle" {
                return (200, #"""
                {
                  "editId": "ed_ask", "editName": "Tiny Acrobatics Edit", "draftName": "v1", "title": "Draft 1",
                  "workspaceId": "tenant_1", "projectId": "proj_current", "readOnly": false,
                  "draft": { "timeline": { "version": 1, "tracks": [], "sources": {
                    "ver_only": { "versionId": "ver_only", "mediaKind": "video", "name": "local.mp4" },
                    "ver_held": { "versionId": "ver_held", "mediaKind": "video", "name": "held.mp4" }
                  } } },
                  "versions": [{ "name": "v1", "title": "Draft 1", "active": true }],
                  "takesIndex": [], "chatId": null, "libraries": [{ "id": "lib_1", "name": "Main Library" }]
                }
                """#)
            }
            if req.method == "GET", req.path.hasPrefix("/api/library/lib_1/places?") {
                let versions: [String: Any] = [
                    "ver_only": ["tries": [only.path], "bytes": 512, "proxy": NSNull()],
                    "ver_held": ["tries": [held.path], "bytes": 256, "proxy": ["bytes": 10]],
                ]
                return (200, String(decoding: (try? JSONSerialization.data(withJSONObject: ["versions": versions])) ?? Data("{}".utf8), as: UTF8.self))
            }
            return (200, "{}")
        }
        // the system disk and, for a test folder on an external drive, that drive (its access panel opens at the drive)
        let parts = dir.path.split(separator: "/")
        let drive = parts.first == "Volumes" && parts.count > 1 ? [PlaceDisk(path: "/Volumes/\(parts[1])", key: "drive", name: String(parts[1]))] : []

        /// Opens the edit in an editor of its own; the media it was handed, and what the person was asked for.
        func opened(allow: Bool) async throws -> (media: [String: [String: Any]], asked: [String]) {
            let token = try NativeEditorRPC.generateToken()
            let control = MockControlServer(token: token) { _ in ["ok": true, "result": [:]] }
            let bridge = NativeEditorBridge()
            bridge.mediaCacheRoot = dir.appendingPathComponent("cache", isDirectory: true)
            bridge.places = Places(diskList: { [PlaceDisk(path: "/", key: "system")] + drive }, lookup: { _ in true })
            bridge.deviceIdForServer = { _ in "dev_test_mac" }
            let site = Site(base: fake.url, cookies: [])
            bridge.getSite = { site }
            bridge.getBaseURL = { fake.url }
            var asked: [String] = []
            bridge.askFolder = { folder, server in
                asked.append(folder)
                if allow { MediaFiles.allowRead(folder, server: server) }
                return allow
            }
            bridge.attachForTesting(port: control.port, token: token)
            let reply = await bridge.handleAsk(
                #"native-editor:open:{"editId":"ed_ask","draftName":"v1","rect":{"visible":true,"x":0,"y":96,"width":1200,"height":700,"interactive":true,"holes":[]}}"#
            )
            XCTAssertEqual(reply["ok"] as? Bool, true)
            bridge.stopPolling()
            defer { bridge.terminateSynchronously() }
            let call = try XCTUnwrap(control.calls.first { $0.method == "ct.session.open" })
            return (call.params["mediaMap"] as? [String: [String: Any]] ?? [:], asked)   // none is handed over when nothing was read
        }

        let no = try await opened(allow: false)
        XCTAssertEqual(no.asked.count, 1, "asked for the one clip nothing else plays, not for the one the server holds")
        XCTAssertNil(no.media["ver_only"])
        let yes = try await opened(allow: true)
        XCTAssertEqual(yes.asked.count, 1)
        XCTAssertNotNil(yes.media["ver_only"]?["file_path"])
    }

    @MainActor
    func testProvidedBundleEnforcesWorkspaceIsolationAndLocalStagedWakesAwayShare() async throws {
        let dir = testFolder("native-editor-ws-iso")
        let wsADir = dir.appendingPathComponent("ws-a-share", isDirectory: true)
        let wsBDir = dir.appendingPathComponent("ws-b-local", isDirectory: true)
        try FileManager.default.createDirectory(at: wsADir, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: wsBDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let suite = "native-editor-ws-iso-\(UUID().uuidString)"
        let savedDefaults = MediaFiles.defaults
        MediaFiles.defaults = UserDefaults(suiteName: suite)!
        defer {
            MediaFiles.defaults = savedDefaults
            UserDefaults().removePersistentDomain(forName: suite)
        }

        let wsAClip = wsADir.appendingPathComponent("staged.mp4")
        let wsBClip = wsBDir.appendingPathComponent("secret.mp4")
        try Data(repeating: 0x31, count: 256).write(to: wsAClip)
        try Data(repeating: 0x32, count: 256).write(to: wsBClip)

        let fake = FakeSite()
        let serverKey = MediaFiles.serverKey(fake.url)
        MediaFiles.setServerFolders([
            .init(id: "f_a", path: wsADir.path, workspaces: ["ws_a"], use: "media"),
            .init(id: "f_b", path: wsBDir.path, workspaces: ["ws_b"], use: "media"),
        ], server: serverKey)
        MediaFiles.allow(wsADir.path, server: serverKey)
        MediaFiles.allow(wsBDir.path, server: serverKey)

        fake.answer = { req in
            if req.method == "GET", req.path.hasPrefix("/api/library/lib_1/places?") {
                return (200, #"{"versions":{}}"#)
            }
            return (404, "{}")
        }

        var shareReachable = false
        let realWsADir = try XCTUnwrap(MediaFiles.realPath(wsADir.path))
        let places = Places(
            diskList: { [PlaceDisk(path: "/", key: "system"), PlaceDisk(path: realWsADir, key: "smb://office-nas/ws-a", network: true, name: "ws-a", server: "office-nas")] },
            lookup: { _ in shareReachable }
        )
        XCTAssertFalse(places.answers(realWsADir, fresh: true))
        XCTAssertTrue(places.isAway(mount: realWsADir))
        shareReachable = true

        let token = try NativeEditorRPC.generateToken()
        let control = MockControlServer(token: token) { _ in ["ok": true, "result": [:]] }

        let bridge = NativeEditorBridge()
        bridge.mediaCacheRoot = dir.appendingPathComponent("cache", isDirectory: true)
        bridge.places = places
        bridge.deviceIdForServer = { _ in "dev_test_mac" }
        let site = Site(base: fake.url, cookies: [])
        bridge.getSite = { site }
        bridge.getBaseURL = { fake.url }
        bridge.getWorkspace = { "ws_a" }
        bridge.attachForTesting(port: control.port, token: token)

        let payload: [String: Any] = [
            "editId": "ed_ws_iso",
            "draftName": "v1",
            "rect": ["visible": true, "x": 0, "y": 96, "width": 1200, "height": 700, "interactive": true, "holes": []],
            "bundle": [
                "editId": "ed_ws_iso",
                "draftName": "v1",
                "projectId": "ws_a",
                "libraries": [["id": "lib_1", "name": "Main"]],
                "places": ["ver_smuggled": wsBClip.path],
                "draft": [
                    "timeline": [
                        "version": 1,
                        "sources": [
                            "local_ok": ["local": true, "localPath": wsAClip.path, "mediaKind": "video"],
                            "local_other_ws": ["local": true, "localPath": wsBClip.path, "mediaKind": "video"],
                            "card_other_ws": ["file": "card.mp4", "file_path": wsBClip.path, "mediaKind": "video"],
                            "ver_smuggled": ["versionId": "ver_smuggled", "mediaKind": "video"],
                        ],
                        "tracks": [],
                    ],
                ],
            ],
        ]
        let payloadData = try JSONSerialization.data(withJSONObject: payload)
        let ask = "native-editor:open:" + String(decoding: payloadData, as: UTF8.self)

        let openReply = await bridge.handleAsk(ask)
        XCTAssertEqual(openReply["ok"] as? Bool, true)
        bridge.stopPolling()

        let openCall = try XCTUnwrap(control.calls.first { $0.method == "ct.session.open" })
        let mediaMap = try XCTUnwrap(openCall.params["mediaMap"] as? [String: [String: Any]])
        // Local-staged clip in ws_a wakes the away network share and resolves.
        XCTAssertEqual(mediaMap["local_ok"]?["file_path"] as? String, wsAClip.resolvingSymlinksInPath().path)
        XCTAssertFalse(places.isAway(mount: realWsADir))
        // Page-supplied paths pointing into ws_b (localPath, file_path, bundle["places"]) are rejected.
        XCTAssertNil(mediaMap["local_other_ws"])
        XCTAssertNil(mediaMap["card_other_ws"])
        XCTAssertNil(mediaMap["ver_smuggled"])

        bridge.terminateSynchronously()
    }

    func testIsOwnFolderHostRestrictsThisComputerToLoopback() {
        let local127 = LocalServer.currentURL
        let tunnel = URL(string: "http://127.0.0.1:9000")!
        let remote = URL(string: "https://studio.example.com")!

        // Exact device match is allowed on both local and remote servers
        XCTAssertTrue(NativeEditorBridge.isOwnFolderHost("mac_1", device: "mac_1", siteBase: local127))
        XCTAssertTrue(NativeEditorBridge.isOwnFolderHost("mac_1", device: "mac_1", siteBase: remote))

        // "this-computer" only matches loopback servers, never a remote server
        XCTAssertTrue(NativeEditorBridge.isOwnFolderHost("this-computer", device: "mac_1", siteBase: local127))
        // a tunnelled server on another 127.0.0.1 port is not This Mac's server
        XCTAssertFalse(NativeEditorBridge.isOwnFolderHost("this-computer", device: "mac_1", siteBase: tunnel))
        XCTAssertFalse(NativeEditorBridge.isOwnFolderHost("this-computer", device: "mac_1", siteBase: remote))

        // Other device ids are never matched
        XCTAssertFalse(NativeEditorBridge.isOwnFolderHost("mac_other", device: "mac_1", siteBase: local127))
        XCTAssertFalse(NativeEditorBridge.isOwnFolderHost("mac_other", device: "mac_1", siteBase: remote))
    }
}


