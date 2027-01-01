import XCTest
@testable import CreatorToolset

/// Answers as the server's library does, and records every request with the workspace it named.
private final class LibraryServer: URLProtocol {
    struct Asked: Equatable {
        let method: String
        let host: String?
        let path: String
        let query: String?
        let workspace: String?
        let origin: String?
        var body: [String: Any] = [:]
        var bytes = Data()
        static func == (a: Asked, b: Asked) -> Bool {
            (a.method, a.path, a.query, a.workspace, a.origin) == (b.method, b.path, b.query, b.workspace, b.origin)
        }
    }
    nonisolated(unsafe) static var asked: [Asked] = []
    nonisolated(unsafe) static var answer: (URLRequest) -> (Int, [String: String], String) = { _ in (404, [:], "{}") }

    static func session() -> URLSessionConfiguration {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [LibraryServer.self]
        return config
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let url = request.url!
        let bytes = Self.bytes(request)
        Self.asked.append(Asked(method: request.httpMethod ?? "GET", host: url.host, path: url.path, query: url.query,
                                workspace: request.value(forHTTPHeaderField: WorkspacePick.header),
                                origin: request.value(forHTTPHeaderField: "x-ct-origin"), body: (try? JSONSerialization.jsonObject(with: bytes)) as? [String: Any] ?? [:],
                                bytes: bytes))
        let (status, headers, body) = Self.answer(request)
        var all = headers
        all["Content-Type"] = "application/json"
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: all)!,
                            cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}

    /// A body as sent: the loading system hands it over as a stream.
    private static func bytes(_ request: URLRequest) -> Data {
        var data = request.httpBody ?? Data()
        if data.isEmpty, let stream = request.httpBodyStream {
            stream.open()
            defer { stream.close() }
            var buffer = [UInt8](repeating: 0, count: 4096)
            while stream.hasBytesAvailable {
                let n = stream.read(&buffer, maxLength: buffer.count)
                if n <= 0 { break }
                data.append(buffer, count: n)
            }
        }
        return data
    }
}

/// The phone's uploads go to the workspace each clip was queued in, through POST /api/library/here/uploads.
@MainActor
final class LibraryHereUploadTests: XCTestCase {
    private let server = Server(url: URL(string: "https://here-uploads.example.test/")!, username: "sam")
    private var folder: URL!
    private var transfers: [Transfers] = []
    private var made: [UUID] = []

    override func setUp() async throws {
        folder = FileManager.default.temporaryDirectory.appendingPathComponent("library-here-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        Servers.shared.add(server, cookie: nil)
        // a route checked already, so requests go to the server's address
        let entry = try XCTUnwrap(Connections.shared.entry(key: server.id))
        Connections.shared.connected(entry.serverId, route: entry.routes[0])
        LibraryServer.asked = []
        var n = 0
        LibraryServer.answer = { request in
            let path = request.url!.path
            switch (request.httpMethod ?? "GET", path) {
            case ("GET", "/api/library"):
                return (200, [:], #"{"libraries":[{"id":"lib_a","settings":{"upload":"all"}}],"uploadTakes":0}"#)
            case ("POST", "/api/library/here/uploads"):
                n += 1
                return (201, [:], #"{"id":"u\#(n)","offset":0,"chunkSize":1000}"#)
            case ("PATCH", _):
                return (204, ["Upload-Offset": "14"], "")
            case ("POST", _) where path.hasSuffix("/finish"):
                return (200, [:], #"{"assetId":"a","versionId":"v"}"#)
            default:
                return (404, [:], #"{"error":"Not found"}"#)
            }
        }
    }

    override func tearDown() async throws {
        WorkspacePick.set(nil, server: server.id, username: "sam")
        Servers.shared.remove(server.id)
        for t in transfers { t.session.invalidateAndCancel() }
        for id in made {
            try? FileManager.default.removeItem(at: AppFiles.upload(id))
            AppFiles.removeSlices(of: id)
        }
        try? FileManager.default.removeItem(at: folder)
    }

    private var file: URL { folder.appendingPathComponent("uploads.json") }

    private func engine() -> UploadEngine {
        let t = Transfers(configuration: LibraryServer.session())
        transfers.append(t)
        let engine = UploadEngine(transfers: t, store: UploadStore(file: file))
        engine.session = URLSession(configuration: LibraryServer.session())
        return engine
    }

    private func pick(_ workspace: String) { WorkspacePick.set(workspace, server: server.id, username: "sam") }

    /// Three files from Files, queued while `workspace` is picked (their route decided, so the next step is the start).
    private func queue(_ engine: UploadEngine, in workspace: String) throws -> [UUID] {
        pick(workspace)
        return try (0 ..< 3).map { n in
            let id = UUID()
            made.append(id)
            try Data("tinyacrobatics".utf8).write(to: AppFiles.upload(id))
            engine.add(id: id, filename: "clip\(n).mov", size: 14, server: server)
            engine.store.update(id) { $0.route = .library }
            return id
        }
    }

    private func wait(_ what: String, _ done: () -> Bool) async throws {
        for _ in 0 ..< 250 where !done() { try await Task.sleep(for: .milliseconds(20)) }
        XCTAssertTrue(done(), what)
    }

    func testBackgroundWakeDoesNotWaitForAnUnrelatedPhoto() async throws {
        let engine = engine()
        var item = UploadItem(asset: "A/L0/1", filename: "clip.mov", isVideo: true, capturedAt: nil, server: server.id)
        item.route = .library
        made.append(item.id)
        engine.store.add(item)
        var resumeCopy: CheckedContinuation<Void, Never>?
        engine.copyOut = { _, file in
            await withCheckedContinuation { resumeCopy = $0 }
            try Data("tinyacrobatics".utf8).write(to: file)
            return (14, "clip.mov")
        }
        engine.uploadAll()
        try await wait("copy started") { resumeCopy != nil }
        engine.setActive(false)
        var stateAtCompletion: UploadItem.State?
        engine.transfers.backgroundCompletion = {
            stateAtCompletion = engine.store.item(item.id)?.state
        }
        engine.transfers.urlSessionDidFinishEvents(forBackgroundURLSession: engine.transfers.session)
        try await wait("background wake handled") { stateAtCompletion != nil }
        XCTAssertEqual(stateAtCompletion, .preparing)
        resumeCopy?.resume()
        try await wait("clip landed") { engine.store.item(item.id)?.state == .done }
        XCTAssertEqual(LibraryServer.asked.filter { $0.method == "PATCH" }.count, 1)
    }

    private func sending(_ engine: UploadEngine) throws -> UUID {
        let id = UUID()
        made.append(id)
        try Data("tinyacrobatics".utf8).write(to: AppFiles.upload(id))
        var item = UploadItem(id: id, filename: "clip.mov", size: 14, server: server.id, state: .sending)
        item.uploadId = "u1"
        item.chunkSize = 5
        engine.store.add(item)
        engine.setActive(false)
        return id
    }

    func testWholeFileAndChunkFallbackWhileInactive() async throws {
        let previous = LibraryServer.answer
        defer { LibraryServer.answer = previous }
        for limit in [false, true] {
            var offsets: [Int] = []
            LibraryServer.answer = { request in
                guard request.httpMethod == "PATCH" else { return previous(request) }
                let at = Int(request.value(forHTTPHeaderField: "Upload-Offset") ?? "") ?? -1
                offsets.append(at)
                if limit && offsets.count == 1 { return (413, [:], "") }
                let next = limit ? min(at + 5, 14) : 14
                return (204, ["Upload-Offset": String(next)], "")
            }
            let engine = engine()
            let id = try sending(engine)
            LibraryServer.asked = []
            engine.startPatch(id, from: 0)
            XCTAssertFalse(FileManager.default.fileExists(atPath: AppFiles.slice(TransferStep(itemId: id, kind: .patch)).path))
            try await wait("finished without a foreground timer") { engine.store.item(id)?.state == .done }
            XCTAssertEqual(offsets, limit ? [0, 0, 5, 10] : [0])
            XCTAssertEqual(engine.store.item(id)?.chunked == true, limit)
            let bodies = LibraryServer.asked.filter { $0.method == "PATCH" }.map { String(decoding: $0.bytes, as: UTF8.self) }
            XCTAssertEqual(bodies, limit ? ["tinyacrobatics", "tinya", "croba", "tics"] : ["tinyacrobatics"])
        }
    }

    func testInterruptedUploadAsksForOffsetAndSendsOnlyTheRemainingBytes() async throws {
        let engine = engine()
        let id = try sending(engine)
        let previous = LibraryServer.answer
        defer { LibraryServer.answer = previous }
        LibraryServer.answer = { request in
            if request.httpMethod == "GET" { return (200, ["Upload-Offset": "4"], "") }
            return previous(request)
        }
        var request = URLRequest(url: server.url.appendingPathComponent("api/library/uploads/u1"))
        request.httpMethod = "PATCH"
        request.allowsCellularAccess = false
        engine.transferFinished(TransferStep(itemId: id, kind: .patch), response: nil, body: Data(),
                                error: URLError(.networkConnectionLost), request: request)
        let retry = try XCTUnwrap(engine.transfers.onTheWay[id])
        XCTAssertTrue(retry is URLSessionDownloadTask)
        XCTAssertEqual(retry.originalRequest?.httpMethod, "GET")
        XCTAssertEqual(retry.originalRequest?.allowsCellularAccess, false)
        XCTAssertEqual(retry.earliestBeginDate, engine.store.item(id)?.nextAttemptAt)
        try await wait("resumed while inactive") { engine.store.item(id)?.state == .done }
        XCTAssertEqual(LibraryServer.asked.map(\.method), ["GET", "PATCH", "POST"])
        XCTAssertEqual(LibraryServer.asked.filter { $0.method == "PATCH" }.map(\.bytes), [Data("acrobatics".utf8)])
    }

    func testOffsetCheckWithoutProgressKeepsTheRetryCount() async throws {
        let engine = engine()
        let id = try sending(engine)
        engine.store.update(id) { $0.attempts = 2 }
        engine.perform(.send(from: 0), id)
        XCTAssertEqual(engine.store.item(id)?.attempts, 2)
        try await wait("upload finished") { engine.store.item(id)?.state == .done }
    }

    func testLowSpaceUsesSmallSlicesAndKeepsTheOriginalUntilFinished() async throws {
        let engine = engine()
        let id = try sending(engine)
        engine.availableBytes = { 500_000_010 }
        let previous = LibraryServer.answer
        defer { LibraryServer.answer = previous }
        LibraryServer.answer = { request in
            if request.httpMethod == "PATCH" {
                let offset = Int(request.value(forHTTPHeaderField: "Upload-Offset") ?? "") ?? -1
                return (204, ["Upload-Offset": String(min(14, offset + 5))], "")
            }
            return previous(request)
        }
        engine.startPatch(id, from: 0)
        XCTAssertEqual(try Data(contentsOf: AppFiles.upload(id)), Data("tinyacrobatics".utf8))
        try await wait("sent in small pieces") { engine.store.item(id)?.state == .done }
        let patches = LibraryServer.asked.filter { $0.method == "PATCH" }.map(\.bytes)
        XCTAssertEqual(patches.map(\.count), [5, 5, 4])
        XCTAssertEqual(patches.reduce(Data(), +), Data("tinyacrobatics".utf8))
        XCTAssertNil(engine.store.item(id)?.chunked, "temporary storage pressure must not permanently limit the upload")
    }

    func testExpiredTicketIsReplacedWithoutWaitingForForeground() async throws {
        let entry = try XCTUnwrap(Connections.shared.entry(key: server.id))
        let route = try XCTUnwrap(entry.activeRoute)
        XCTAssertTrue(ServerRegistry.setCredential(entry.serverId, routeId: route.id, Credential(kind: .dpop, token: "cts_test")))
        let engine = engine()
        let id = try sending(engine)
        let previous = LibraryServer.answer
        defer { LibraryServer.answer = previous }
        var tickets = 0
        LibraryServer.answer = { request in
            if request.url?.path == "/api/auth/media-ticket/upload" {
                tickets += 1
                return (200, [:], #"{"ticket":"ctm_\#(tickets)"}"#)
            }
            if request.value(forHTTPHeaderField: "X-CT-Ticket") == "ctm_1" { return (401, [:], "") }
            return previous(request)
        }
        engine.startPatch(id, from: 0)
        try await wait("new ticket and finish") { engine.store.item(id)?.state == .done }
        XCTAssertEqual(tickets, 3)
    }

    /// The last PATCH completed while locked. iOS must not get its callback until the finish has a ticket,
    /// the background session has its file and the queue on disk says finishing.
    func testBackgroundCompletionWaitsForFinishTicket() async throws {
        let entry = try XCTUnwrap(Connections.shared.entry(key: server.id))
        let route = try XCTUnwrap(entry.activeRoute)
        XCTAssertTrue(ServerRegistry.setCredential(entry.serverId, routeId: route.id, Credential(kind: .dpop, token: "cts_test")))
        let engine = engine()
        let id = try sending(engine)
        let previous = LibraryServer.answer
        let ticket = DispatchSemaphore(value: 0)
        let finish = DispatchSemaphore(value: 0)
        defer { ticket.signal(); finish.signal(); LibraryServer.answer = previous }
        LibraryServer.answer = { request in
            if request.url?.path == "/api/auth/media-ticket/upload" {
                _ = ticket.wait(timeout: .now() + 5)
                return (200, [:], #"{"ticket":"ctm_test"}"#)
            }
            if request.url?.path.hasSuffix("/finish") == true { _ = finish.wait(timeout: .now() + 5) }
            return previous(request)
        }
        engine.startFinish(id)
        var completed = false
        engine.finishEvents(for: [id]) { completed = true }
        var expired = 0
        engine.finishEvents(for: [id]) { expired += 1 }
        engine.expireHandoff()
        XCTAssertTrue(completed)
        XCTAssertEqual(expired, 1)
        completed = false
        engine.finishEvents(for: [id]) { completed = true }
        try await Task.sleep(for: .milliseconds(100))
        XCTAssertFalse(completed)
        ticket.signal()
        try await wait("iOS callback") { completed }
        let task = try XCTUnwrap(engine.transfers.onTheWay[id])
        XCTAssertEqual(task.originalRequest?.value(forHTTPHeaderField: "X-CT-Ticket"), "ctm_test")
        XCTAssertEqual(UploadStore(file: file).item(id)?.state, .finishing)
        finish.signal()
        try await wait("finish accepted") { engine.store.item(id)?.state == .done }
        XCTAssertEqual(expired, 1)
    }

    private func assertAllInA(_ ids: [UUID], _ engine: UploadEngine) throws {
        XCTAssertEqual(ids.compactMap { engine.store.item($0)?.state }, [.done, .done, .done])
        let starts = LibraryServer.asked.filter { $0.path == "/api/library/here/uploads" }
        XCTAssertEqual(starts.count, 3, "each started through here/uploads")
        XCTAssertTrue(starts.allSatisfy { $0.method == "POST" && $0.origin == "phone" }, "the phone's own send")
        XCTAssertEqual(LibraryServer.asked.filter { $0.method == "PATCH" }.count, 3)
        XCTAssertEqual(LibraryServer.asked.filter { $0.path.hasSuffix("/finish") }.count, 3)
        XCTAssertFalse(LibraryServer.asked.contains { $0.path.hasPrefix("/api/library/lib_a/") }, "never into a library by id")
        let wrong = LibraryServer.asked.filter { $0.workspace != "ws-a" }
        XCTAssertTrue(wrong.isEmpty, "every request names A: \(wrong)")
    }

    func testClipsQueuedInAWorkspaceLandThereAfterASwitch() async throws {
        let engine = engine()
        let ids = try queue(engine, in: "ws-a")
        pick("ws-b")
        XCTAssertEqual(engine.api(for: try XCTUnwrap(engine.store.item(ids[0])))?.workspace, "ws-a")
        engine.uploadAll()
        await engine.reconcile()
        try await wait("all three landed") { ids.allSatisfy { engine.store.item($0)?.state == .done } }
        try assertAllInA(ids, engine)
    }

    func testBlurSwitchOnlyAppliesToTheDisplayedWorkspace() async throws {
        let engine = engine()
        let first = try queue(engine, in: "ws-a")
        let second = try queue(engine, in: "ws-b")
        engine.uploadAll(blur: false, server: server.id)
        await engine.reconcile()
        try await wait("both batches landed") { (first + second).allSatisfy { engine.store.item($0)?.state == .done } }
        let starts = LibraryServer.asked.filter { $0.path == "/api/library/here/uploads" }
        let a = starts.filter { $0.workspace == "ws-a" }
        let b = starts.filter { $0.workspace == "ws-b" }
        XCTAssertEqual(a.count, 3)
        XCTAssertEqual(b.count, 3)
        XCTAssertTrue(a.allSatisfy { $0.body["blur"] == nil })
        XCTAssertTrue(b.allSatisfy { $0.body["blur"] as? Bool == false })
    }

    /// Blur faces turned off on the Upload tab sends `blur: false` with each start of that server's clips, not with a
    /// clip queued on another server (its switch was never on screen); left on, the field is not sent.
    func testBlurOffIsSentOnlyWhenTurnedOff() async throws {
        let engine = engine()
        let other = Server(url: URL(string: "https://here-uploads-other.example.test/")!, username: "sam")
        Servers.shared.add(other, cookie: nil)
        defer { Servers.shared.remove(other.id) }
        let entry = try XCTUnwrap(Connections.shared.entry(key: other.id))
        Connections.shared.connected(entry.serverId, route: entry.routes[0])
        let elsewhere = UUID()
        made.append(elsewhere)
        try Data("tinyacrobatics".utf8).write(to: AppFiles.upload(elsewhere))
        engine.add(id: elsewhere, filename: "elsewhere.mov", size: 14, server: other)
        engine.store.update(elsewhere) { $0.route = .library }

        let off = try queue(engine, in: "ws-a")
        engine.uploadAll(blur: false, server: server.id)
        await engine.reconcile()
        try await wait("the four landed") { (off + [elsewhere]).allSatisfy { engine.store.item($0)?.state == .done } }
        let away = LibraryServer.asked.filter { $0.path == "/api/library/here/uploads" && $0.host == other.url.host }
        XCTAssertEqual(away.count, 1)
        XCTAssertNil(away.first?.body["blur"], "the other server's clip goes with its server's default")
        LibraryServer.asked.removeAll { $0.host == other.url.host }
        let on = try queue(engine, in: "ws-a")
        engine.uploadAll()
        await engine.reconcile()
        try await wait("the next three landed") { on.allSatisfy { engine.store.item($0)?.state == .done } }

        let starts = LibraryServer.asked.filter { $0.path == "/api/library/here/uploads" }
        XCTAssertEqual(starts.count, 6)
        XCTAssertEqual(starts.prefix(3).map { $0.body["blur"] as? Bool }, [false, false, false])
        XCTAssertTrue(starts.suffix(3).allSatisfy { $0.body["blur"] == nil }, "left on: the server's default")
        XCTAssertEqual(starts.first?.body["filename"] as? String, "clip0.mov")
    }

    /// The switch shows where uploads are blurred and the server lets this account keep files as filmed; an older
    /// server (no `mayKeepAsFilmed`) falls back to admins and an account not known yet.
    func testBlurSwitchShowsByTheServersAnswer() {
        let admin = ToolsetAccess.Me(username: "a", role: "admin", off: nil)
        let member = ToolsetAccess.Me(username: "m", role: "member", off: nil)
        typealias S = UploadEngine.BlurSwitch
        XCTAssertFalse(S(blurs: false, mayKeepAsFilmed: true).shows(me: admin), "nothing to turn off")
        XCTAssertTrue(S(blurs: true, mayKeepAsFilmed: true).shows(me: member), "the server's yes wins over the role")
        XCTAssertFalse(S(blurs: true, mayKeepAsFilmed: false).shows(me: admin), "the server's no wins over the role")
        XCTAssertTrue(S(blurs: true).shows(me: admin))
        XCTAssertTrue(S(blurs: true).shows(me: nil))
        XCTAssertFalse(S(blurs: true).shows(me: member))
    }

    /// The start body by itself: false only, never true; what the phone made stays in it.
    func testStartBodyCarriesBlurOnlyWhenOff() {
        var item = UploadItem(id: UUID(), filename: "a.mov", size: 5, server: "s")
        XCTAssertNil(UploadEngine.startBody(item, made: ["quick": "q"])["blur"])
        item.blur = false
        let body = UploadEngine.startBody(item, made: ["quick": "q"])
        XCTAssertEqual(body["blur"] as? Bool, false)
        XCTAssertEqual(body["quick"] as? String, "q")
        XCTAssertEqual(body["size"] as? Int64, 5)
    }

    /// Where the Blur faces switch shows: a library with Blur faces on (an older server's answer reads as off).
    func testBlurFacesIsReadFromTheLibrarysSettings() throws {
        func read(_ json: String) throws -> Bool? {
            try JSONDecoder().decode(UploadEngine.Libraries.self, from: Data(json.utf8)).libraries.first?.settings?.blurFaces
        }
        XCTAssertEqual(try read(#"{"libraries":[{"id":"l","settings":{"upload":"none","blurFaces":true}}]}"#), true)
        XCTAssertNil(try read(#"{"libraries":[{"id":"l","settings":{"upload":"all"}}]}"#))
        XCTAssertNil(try read(#"{"libraries":[{"id":"l","settings":{"upload":true}}]}"#))
        let keep = { (json: String) in try JSONDecoder().decode(UploadEngine.Libraries.self, from: Data(json.utf8)).libraries.first?.mayKeepAsFilmed }
        XCTAssertEqual(try keep(#"{"libraries":[{"id":"l","mayKeepAsFilmed":true}]}"#), true)
        XCTAssertNil(try keep(#"{"libraries":[{"id":"l"}]}"#), "an older server")
    }

    func testARelaunchKeepsEachClipsWorkspace() async throws {
        let ids = try queue(engine(), in: "ws-a")
        UploadStore.disk.sync {}
        pick("ws-b")

        // the next run of the app reads the queue from disk
        let again = engine()
        XCTAssertEqual(ids.compactMap { again.store.item($0)?.workspace }, ["ws-a", "ws-a", "ws-a"])
        again.uploadAll()
        await again.reconcile()
        try await wait("all three landed after the relaunch") { ids.allSatisfy { again.store.item($0)?.state == .done } }
        try assertAllInA(ids, again)
    }

    func testARefusedStartShowsItsOneLine() async throws {
        for (status, body, line) in [
            (403, #"{"error":"This account can't add footage to that workspace","code":"forbidden"}"#, "This account can't add footage to that workspace"),
            (409, #"{"error":"This workspace's uploads go somewhere else","code":"conflict","target":"store"}"#, "This workspace's uploads go somewhere else"),
        ] {
            let previous = LibraryServer.answer
            LibraryServer.answer = { request in
                request.url!.path == "/api/library/here/uploads" ? (status, [:], body) : previous(request)
            }
            defer { LibraryServer.answer = previous }
            let engine = engine()
            let id = try queue(engine, in: "ws-a")[0]
            engine.retry(id)
            await engine.reconcile()
            try await wait("\(status): failed") { engine.store.item(id)?.state == .failed }
            XCTAssertEqual(engine.store.item(id)?.note, line, "\(status)")
        }
    }

    /// On a server with the studio plug-in, each clip goes where its own workspace's uploads go (GET /api/upload-target
    /// in that workspace), asked once per workspace; a refusal fails the clip with the server's line.
    func testEachClipGoesWhereItsWorkspaceSends() async throws {
        let previous = LibraryServer.answer
        LibraryServer.answer = { request in
            switch (request.url!.path, request.value(forHTTPHeaderField: WorkspacePick.header)) {
            case ("/api/plugins", _): return (200, [:], #"{"plugins":[{"id":"\#(Studio.plugin)"}]}"#)
            case ("/api/upload-target", "ws-a"): return (200, [:], #"{"target":"catalog"}"#)
            case ("/api/upload-target", "ws-b"): return (200, [:], #"{"target":"library"}"#)
            case ("/api/upload-target", _):
                return (403, [:], #"{"error":"This account can't add footage to that workspace","code":"forbidden"}"#)
            default: return previous(request)
            }
        }
        defer { LibraryServer.answer = previous }
        let engine = engine()
        func clip(in workspace: String) throws -> UUID {
            pick(workspace)
            let id = UUID()
            made.append(id)
            try Data("tinyacrobatics".utf8).write(to: AppFiles.upload(id))
            engine.add(id: id, filename: "clip.mov", size: 14, server: server)
            return id
        }
        let a = try clip(in: "ws-a"), b1 = try clip(in: "ws-b"), b2 = try clip(in: "ws-b"), c = try clip(in: "ws-c")
        pick("ws-a")

        for id in [b1, b2] {
            engine.store.move(id, to: .preparing)
            await engine.prepare(id)
        }
        try await wait("both B clips landed") { [b1, b2].allSatisfy { engine.store.item($0)?.state == .done } }
        XCTAssertEqual([b1, b2].compactMap { engine.store.item($0)?.route }, [.library, .library])
        let starts = LibraryServer.asked.filter { $0.path == "/api/library/here/uploads" }
        XCTAssertEqual(starts.map(\.workspace), ["ws-b", "ws-b"], "into B's own library, with B's header")
        XCTAssertEqual(LibraryServer.asked.filter { $0.path == "/api/upload-target" }.map(\.workspace), ["ws-b"],
                       "asked once for B, not per clip")

        let aItem = try XCTUnwrap(engine.store.item(a))
        let aRoute = try await engine.route(for: aItem, api: try XCTUnwrap(engine.api(for: aItem)))
        XCTAssertEqual(aRoute, .catalog, "A's clip goes to the catalog")

        engine.store.move(c, to: .preparing)
        await engine.prepare(c)
        XCTAssertEqual(engine.store.item(c)?.state, .failed)
        XCTAssertEqual(engine.store.item(c)?.note, "This account can't add footage to that workspace")
        XCTAssertFalse(LibraryServer.asked.contains { $0.path == "/api/library/here/uploads" && $0.workspace != "ws-b" })
    }
}

/// The phone's Media Library asks the server for its folders and searches as the website's page does.
final class LibraryListingTests: XCTestCase {
    private let session = URLSession(configuration: LibraryServer.session())
    private var api: API {
        var api = API(server: URL(string: "https://listing.example.test/")!, cookie: nil)
        api.workspace = "ws-a"
        return api
    }
    private let asset = #"{"id":"a1","kind":"video","title":"Beach day","versionId":"v1","thumbUrl":"/api/library/media/v1/thumb","state":"ready"}"#

    override func setUp() {
        LibraryServer.asked = []
        let asset = asset
        LibraryServer.answer = { request in
            switch request.url!.path {
            case "/api/library": return (200, [:], #"{"libraries":[{"id":"lib_a","name":"Library"},{"id":"lib_b","name":"Other"}]}"#)
            case "/api/library/lib_a/collections":
                return (200, [:], """
                {"collections":[
                  {"id":"fin","name":"Finals","parentId":null,"kind":"manual","createdBy":"sam","count":4},
                  {"id":"s1","name":"Sunny","parentId":null,"kind":"smart","query":{"q":"sun","kind":["video"],"limit":60},"createdBy":"sam"},
                  {"id":"f2","name":"b-roll","parentId":null,"kind":"manual","createdBy":"sam","count":2},
                  {"id":"f1","name":"Acro","parentId":null,"kind":"manual","createdBy":"sam","count":0},
                  {"id":"f3","name":"Beach","parentId":"f2","kind":"manual","createdBy":"sam"},
                  {"id":"f4","name":"Lost","parentId":"gone","kind":"manual","createdBy":"sam"}
                ]}
                """)
            case "/api/library/lib_a/assets": return (200, [:], #"{"items":[\#(asset)],"next":"c2"}"#)
            case "/api/library/lib_a/search": return (200, [:], #"[{"asset":\#(asset),"seconds":3,"snippet":"sun"},{"asset":\#(asset)}]"#)
            default: return (404, [:], "{}")
            }
        }
    }

    func testFoldersAreReadAndShownAsOnThePage() async throws {
        let read = try await LibraryListing.library(api, session: session)
        let library = try XCTUnwrap(read)
        XCTAssertEqual(library.id, "lib_a")
        XCTAssertEqual(library.name, "Library")
        let all = try await LibraryListing.folders(api, library: library.id, session: session)
        XCTAssertFalse(all.contains { $0.id == "fin" }, "Finals is its own tool")
        // folders first, then saved searches, A to Z; one whose parent is gone shows at the top
        XCTAssertEqual(LibraryListing.foldersAt(all, open: nil, search: "").map(\.id), ["f1", "f2", "f4", "s1"])
        XCTAssertEqual(LibraryListing.foldersAt(all, open: "f2", search: "").map(\.id), ["f3"])
        // searching: every folder below the open one whose name matches
        XCTAssertEqual(LibraryListing.foldersAt(all, open: nil, search: "bea").map(\.id), ["f3"])
        XCTAssertEqual(LibraryListing.foldersAt(all, open: "f1", search: "bea").map(\.id), [])
        XCTAssertEqual(LibraryListing.trail(all, to: "f3").map(\.name), ["b-roll", "Beach"])
        XCTAssertEqual(LibraryServer.asked.map(\.path), ["/api/library", "/api/library/lib_a/collections"])
        XCTAssertEqual(LibraryServer.asked.map(\.workspace), ["ws-a", "ws-a"], "in the screen's own workspace")
    }

    @MainActor
    func testMediaUsesTheVerifiedConnectionWithoutChangingWorkspace() throws {
        let home = URL(string: "http://127.0.0.1:43127/")!
        let route = Route.paired(home)
        var entry = ServerEntry(serverId: "test-library", label: "Studio", routes: [route], username: "tiny", home: home)
        var initial = API.connected(entry)
        initial.workspace = "ws-a"
        XCTAssertTrue(initial.unrouted)
        entry.activeRouteId = route.id
        var verified = API.connected(entry)
        verified.workspace = "ws-a"
        let api = try XCTUnwrap(LibraryBrowse.client(for: initial, current: verified))
        XCTAssertFalse(api.unrouted)
        XCTAssertEqual(api.url("/api/library").host, home.host)
        XCTAssertEqual(api.request("/api/library").value(forHTTPHeaderField: WorkspacePick.header), "ws-a")
        var other = verified
        other.workspace = "ws-b"
        XCTAssertNil(LibraryBrowse.client(for: initial, current: other))
        other = verified
        other.key = "another"
        XCTAssertNil(LibraryBrowse.client(for: initial, current: other))
        other = verified
        other.username = "other"
        XCTAssertNil(LibraryBrowse.client(for: initial, current: other))
    }

    func testClipsAndSearchAskTheServer() async throws {
        let all = try await LibraryListing.folders(api, library: "lib_a", session: session)
        func folder(_ id: String) -> LibraryFolder? { all.first { $0.id == id } }
        LibraryServer.asked = []

        // the top lists the clips in no folder; a folder its own, a page at a time
        let top = try await LibraryListing.page(api, library: "lib_a", open: nil, search: "", session: session)
        XCTAssertEqual(top.items.map(\.title), ["Beach day"])
        XCTAssertEqual(top.next, "c2")
        let another = Asset(id: "next", kind: "video", title: "Waves", versionId: "v2", thumbUrl: nil, state: "ready")
        let overlap = LibraryListing.Page(items: top.items + [another, another], next: nil)
        XCTAssertEqual(overlap.appending(to: top.items).map(\.id), top.items.map(\.id) + ["next"])
        _ = try await LibraryListing.page(api, library: "lib_a", open: folder("f2"), search: " ", cursor: "c2", session: session)
        // words: the server's search, in the open folder; a saved search runs its own words and kind with the typed ones
        let found = try await LibraryListing.page(api, library: "lib_a", open: folder("f2"), search: "a+b", session: session)
        XCTAssertEqual(found.items.map(\.id), ["a1"], "one card per clip")
        XCTAssertNil(found.next)
        _ = try await LibraryListing.page(api, library: "lib_a", open: folder("s1"), search: "", session: session)

        XCTAssertEqual(LibraryServer.asked.map { "\($0.path)?\($0.query ?? "")" }, [
            "/api/library/lib_a/assets?limit=60&unfiled=1",
            "/api/library/lib_a/assets?limit=60&collectionId=f2&cursor=c2",
            "/api/library/lib_a/search?q=a%2Bb&collectionId=f2",
            "/api/library/lib_a/search?q=sun&kind=video",
        ])
        XCTAssertTrue(LibraryServer.asked.allSatisfy { $0.workspace == "ws-a" })
    }
}
