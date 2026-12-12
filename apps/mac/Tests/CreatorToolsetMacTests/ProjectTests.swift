import Foundation
import WebKit
import XCTest
@testable import CreatorToolsetMac

/// A scheme task that only writes down what it is told, and on which thread.
private final class WrittenTask: NSObject, WKURLSchemeTask {
    let request: URLRequest
    let done: XCTestExpectation
    private(set) var calls: [String] = []
    private(set) var offMain = 0
    private(set) var bytes = 0
    private(set) var status = 0
    /// whether the end came in the same hop to the main thread as the response (a block queued there in between has not run)
    private(set) var oneHop = false
    private var turned = false

    init(_ url: URL, _ done: XCTestExpectation, range: String? = nil) {
        var request = URLRequest(url: url)
        request.setValue(range, forHTTPHeaderField: "Range")
        self.request = request
        self.done = done
    }

    private func note(_ what: String) {
        calls.append(what)
        if !Thread.isMainThread { offMain += 1 }
    }
    func didReceive(_ response: URLResponse) {
        note("response")
        status = (response as? HTTPURLResponse)?.statusCode ?? 0
        DispatchQueue.main.async { self.turned = true }
    }
    func didReceive(_ data: Data) { note("data"); bytes += data.count }
    func didFinish() { note("finish"); oneHop = !turned; done.fulfill() }
    func didFailWithError(_ error: Error) { note("fail"); done.fulfill() }
}

final class ProjectTests: XCTestCase {
    // Scratch in CT_SCRATCH_DIR (an external disk) or the temporary folder; each test removes its own folder.
    private var root: URL!

    override func setUpWithError() throws {
        let base = ProcessInfo.processInfo.environment["CT_SCRATCH_DIR"].map { URL(fileURLWithPath: $0) } ?? FileManager.default.temporaryDirectory
        root = base.appendingPathComponent("rec-project-tests/\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: root)
    }

    func testByteRange() {
        XCTAssertEqual(ProjectScheme.byteRange(header: "bytes=0-99", size: 1000), 0...99)
        XCTAssertEqual(ProjectScheme.byteRange(header: "bytes=900-", size: 1000), 900...999)
        XCTAssertEqual(ProjectScheme.byteRange(header: "bytes=0-", size: 20_000_000), 0...(8 << 20 - 1))
        XCTAssertEqual(ProjectScheme.byteRange(header: "bytes=-100", size: 1000), 900...999)
        XCTAssertEqual(ProjectScheme.byteRange(header: "bytes=-5000", size: 1000), 0...999)
        XCTAssertEqual(ProjectScheme.byteRange(header: "bytes=0-5000", size: 1000), 0...999)
        // malformed, unsatisfiable or multi-range headers are not answered
        XCTAssertNil(ProjectScheme.byteRange(header: nil, size: 1000))
        XCTAssertNil(ProjectScheme.byteRange(header: "bytes=1000-", size: 1000))
        XCTAssertNil(ProjectScheme.byteRange(header: "bytes=5-2", size: 1000))
        XCTAssertNil(ProjectScheme.byteRange(header: "bytes=0-1,5-6", size: 1000))
        XCTAssertNil(ProjectScheme.byteRange(header: "bytes=-0", size: 1000))
        XCTAssertNil(ProjectScheme.byteRange(header: "bytes=abc", size: 1000))
        XCTAssertNil(ProjectScheme.byteRange(header: "bytes=0-abc", size: 1000))
        XCTAssertNil(ProjectScheme.byteRange(header: "bytes=abc-100", size: 1000))
        XCTAssertNil(ProjectScheme.byteRange(header: "bytes=9223372036854775800-", size: 1000))
        XCTAssertEqual(ProjectScheme.byteRange(header: "bytes=9223372036854775800-", size: Int64.max), 9223372036854775800...(Int64.max - 1))
        XCTAssertNil(ProjectScheme.byteRange(header: "items=0-1", size: 1000))
        XCTAssertNil(ProjectScheme.byteRange(header: "bytes=0-1", size: 0))
    }

    func testMayCacheFailsClosedForUnknownVolumes() {
        let localDisk = PlaceDisk(path: "/Volumes/SSD", key: "disk:ssd", network: false)
        let nasDisk = PlaceDisk(path: "/Volumes/NAS", key: "smb://nas/share", network: true)
        XCTAssertTrue(ProjectScheme.mayCache("/Users/me/Movies/a.mov", disks: []))
        XCTAssertFalse(ProjectScheme.mayCache("/Volumes/FreshShare/a.mov", disks: []))
        XCTAssertTrue(ProjectScheme.mayCache("/Volumes/SSD/a.mov", disks: [localDisk, nasDisk]))
        XCTAssertFalse(ProjectScheme.mayCache("/Volumes/NAS/a.mov", disks: [localDisk, nasDisk]))
    }

    func testIDValidationAndPathRejection() throws {
        XCTAssertTrue(ProjectStore.isValidID("0123456789ab"))
        XCTAssertFalse(ProjectStore.isValidID("0123456789AB"))
        XCTAssertFalse(ProjectStore.isValidID("0123456789abc"))
        XCTAssertFalse(ProjectStore.isValidID("../../../etc"))
        XCTAssertNil(ProjectStore.project(id: "../../../etc", root: root))
        XCTAssertNil(ProjectStore.project(id: "0123456789ab", root: root))
        // only the listed file names are served
        XCTAssertNil(ProjectScheme.types["../project.json"])
        XCTAssertNil(ProjectScheme.types["screen.mov"])
    }

    func testCreateMarkReadyOpenRoundTrip() throws {
        let date = Date(timeIntervalSince1970: 1_800_000_000)
        var project = try LocalProject.create(in: root, at: date, workspace: "ws-client")
        XCTAssertEqual(project.state, "recording")
        XCTAssertEqual(project.workspace, "ws-client")
        XCTAssertTrue(project.folder.lastPathComponent.range(of: #"^\d{4}-\d{2}-\d{2} \d{2}\.\d{2}\.\d{2}\.ctrec$"#,
                                                             options: .regularExpression) != nil)
        XCTAssertTrue(ProjectStore.isValidID(project.id))
        XCTAssertTrue(ProjectStore.list(root: root).isEmpty, "a recording still in progress is not listed")

        try project.markReady(durationMs: 12_000, width: 3024, height: 1964, tracks: ["mic", "system"], camera: false)
        var reopened = try LocalProject.open(folder: project.folder)
        XCTAssertEqual(reopened.id, project.id)
        XCTAssertEqual(reopened.state, "ready")
        XCTAssertEqual(reopened.durationMs, 12_000)
        XCTAssertEqual(reopened.tracks, ["mic", "system"])
        XCTAssertEqual(reopened.workspace, "ws-client")
        XCTAssertEqual(reopened.listing["workspace"] as? String, "ws-client")

        try reopened.setWorkspace("ws-other")
        XCTAssertEqual(try LocalProject.open(folder: project.folder).workspace, "ws-other")
        // the temp folder is /var/… while the store resolves it to /private/var/…: compare resolved paths
        XCTAssertEqual(ProjectStore.project(id: project.id, root: root)?.folder.resolvingSymlinksInPath(), project.folder.resolvingSymlinksInPath())
        XCTAssertEqual(ProjectStore.list(root: root).map(\.id), [project.id])
    }

    func testWriteLookRejectsInvalidJSONAndLargeFiles() throws {
        let project = try LocalProject.create(in: root, at: Date())
        XCTAssertThrowsError(try project.writeLook(Data("{nope".utf8)))
        let longEdit = try JSONSerialization.data(withJSONObject: ["zooms": Array(repeating: ["start": 0, "end": 1], count: 16000)])
        XCTAssertGreaterThan(longEdit.count, 256 * 1024)
        try project.writeLook(longEdit)
        XCTAssertThrowsError(try project.writeLook(Data(count: LocalProject.maxLookBytes + 1))) { error in
            XCTAssertEqual(error as? LocalProjectError, .lookTooLarge)
        }
        XCTAssertEqual(try Data(contentsOf: project.lookURL), longEdit)
        try project.writeLook(Data(#"{"zoom":1.5}"#.utf8))
        XCTAssertTrue(FileManager.default.fileExists(atPath: project.lookURL.path))
    }

    func testAnOptionalKeyWriteFailureStillLetsTheRecordingFinish() throws {
        var project = try LocalProject.create(in: root, at: Date())
        var events = ScreenEvents()
        events.keys = [KeyBadge(t: 1, label: "⌘C", typing: false)]
        try FileManager.default.createDirectory(at: project.keysURL, withIntermediateDirectories: false)
        XCTAssertFalse(try project.writeEvents(events))
        try project.markReady(durationMs: 2000, width: 640, height: 360, tracks: [], camera: false)
        XCTAssertEqual(ProjectStore.list(root: root).first?.id, project.id)
        XCTAssertNil(try JSONDecoder().decode(ScreenEvents.self, from: Data(contentsOf: project.eventsURL)).keys)
        try FileManager.default.removeItem(at: project.eventsURL)
        try FileManager.default.createDirectory(at: project.eventsURL, withIntermediateDirectories: false)
        XCTAssertThrowsError(try project.writeEvents(events))
    }

    @MainActor
    func testOnlyMissingLookReturnsNotFound() throws {
        let project = try LocalProject.create(in: root, at: Date())
        let scheme = ProjectScheme(root: { self.root })
        func status() -> Int {
            let url = ProjectScheme.url(projectID: project.id, file: "screen-look.json")
            let task = WrittenTask(url, expectation(description: "look"))
            scheme.live[ObjectIdentifier(task)] = task
            scheme.serve(url, method: "GET", range: nil, root: root, granted: [], cache: nil, task: task)
            wait(for: [task.done], timeout: 1)
            return task.status
        }
        XCTAssertEqual(status(), 404)
        try project.writeLook(Data(#"{"keyboard":"off"}"#.utf8))
        try FileManager.default.setAttributes([.posixPermissions: 0], ofItemAtPath: project.lookURL.path)
        XCTAssertEqual(status(), 500)
    }

    func testListNewestFirst() throws {
        var older = try LocalProject.create(in: root, at: Date(timeIntervalSince1970: 1_800_000_000))
        var newer = try LocalProject.create(in: root, at: Date(timeIntervalSince1970: 1_800_000_060))
        try older.markReady(durationMs: 1, width: 2, height: 2, tracks: [], camera: false)
        try newer.markReady(durationMs: 1, width: 2, height: 2, tracks: [], camera: false)
        XCTAssertEqual(ProjectStore.list(root: root).map(\.id), [newer.id, older.id])
    }

    /// The crash of 0.21.0: an answer made on the main thread (a Task in the scheme runs there) did a main.sync from the
    /// main thread, which traps. It is made at once now, and still only while the task is live.
    @MainActor
    func testAnAnswerMadeOnTheMainThreadIsMadeAtOnce() {
        let scheme = ProjectScheme(root: { self.root })
        let task = WrittenTask(ProjectScheme.url(projectID: "p1", file: "screen.mp4"), expectation(description: "answered"))
        scheme.live[ObjectIdentifier(task)] = task
        scheme.serve(task.request.url!, method: "POST", range: nil, root: root, granted: [], cache: nil, task: task)
        wait(for: [task.done], timeout: 1)
        XCTAssertEqual(task.status, 405)
        XCTAssertEqual(task.calls, ["response", "finish"])
        XCTAssertNil(scheme.live[ObjectIdentifier(task)])
    }

    /// The freeze of 0.13.1 and before: answers were made from the reading thread under a lock that start and stop
    /// took too, and WebKit makes an answer from another thread wait for the main thread. Two requests at once (the
    /// editor plays the video and reads the pointer log) left each waiting for the other. Every answer is made on the
    /// main thread now, so two requests overlap, and a stopped one hears nothing more.
    @MainActor
    func testEveryAnswerIsMadeOnTheMainThreadAndRequestsOverlap() throws {
        let project = try LocalProject.create(in: root, at: Date())
        try Data(count: 9 << 20).write(to: project.screenURL)
        try project.writeEvents(Data(#"{"v":1,"width":2,"height":2,"moves":[],"clicks":[]}"#.utf8))
        let folder = root!
        let scheme = ProjectScheme(root: { folder })
        let web = WKWebView(frame: .zero)

        let video = WrittenTask(ProjectScheme.url(projectID: project.id, file: "screen.mp4"), expectation(description: "video"))
        let log = WrittenTask(ProjectScheme.url(projectID: project.id, file: "screen-events.json"), expectation(description: "log"))
        scheme.webView(web, start: video)
        scheme.webView(web, start: log)
        wait(for: [video.done, log.done], timeout: 10)
        XCTAssertEqual(video.calls, ["response", "data", "data", "data", "finish"])   // 9 MB in 4 MB pieces
        XCTAssertEqual(video.bytes, 9 << 20)
        XCTAssertEqual(log.calls, ["response", "data", "finish"])
        XCTAssertEqual(video.offMain + log.offMain, 0, "an answer made off the main thread waits for it inside WebKit")

        let unwanted = expectation(description: "stopped")
        unwanted.isInverted = true
        let stopped = WrittenTask(ProjectScheme.url(projectID: project.id, file: "screen.mp4"), unwanted)
        scheme.webView(web, start: stopped)
        scheme.webView(web, stop: stopped)
        wait(for: [unwanted], timeout: 0.5)
        XCTAssertEqual(stopped.calls, [])
    }

    /// A playing video asks for the same file about a hundred times a second: the folder lists are read once, not for
    /// each, and a file that is another one since goes back to the gate.
    @MainActor
    func testAFileTheGateLetThroughIsReadAgainWithoutAsking() throws {
        let footage = root.appendingPathComponent("Footage", isDirectory: true)
        try FileManager.default.createDirectory(at: footage, withIntermediateDirectories: true)
        let file = footage.appendingPathComponent("A001.MOV")
        try Data(count: 1000).write(to: file)
        let folder = root!
        var asked = 0, granted = [footage.path]
        let scheme = ProjectScheme(root: { folder }, granted: { _, _ in asked += 1; return granted })
        scheme.gateKept = 60
        let web = WKWebView(frame: .zero)
        func get(_ what: String) -> WrittenTask {
            let task = WrittenTask(MediaFiles.url(path: file.path), expectation(description: what), range: "bytes=0-9")
            scheme.webView(web, start: task)
            wait(for: [task.done], timeout: 10)
            return task
        }
        XCTAssertEqual(get("first").bytes, 10)
        XCTAssertEqual(get("again").bytes, 10)
        XCTAssertEqual(asked, 1)

        // another file under that name (written beside it and moved over), its folder no longer granted
        granted = []
        try Data(count: 500).write(to: file, options: .atomic)
        let replaced = get("replaced")
        XCTAssertEqual(replaced.status, 403)
        XCTAssertEqual(replaced.bytes, 0)
        XCTAssertEqual(asked, 2)

        // and with nothing kept, every request asks
        granted = [footage.path]
        scheme.gateKept = 0
        XCTAssertEqual(get("anew").bytes, 10)
        XCTAssertEqual(get("anew again").bytes, 10)
        XCTAssertEqual(asked, 4)
    }

    /// Revoking a folder grant or switching the signed-in account invalidates ProjectScheme's gate cache immediately,
    /// without waiting for the `gateKept` safety TTL to expire.
    @MainActor
    func testGateCacheInvalidatesImmediatelyOnGrantOrAccountChange() throws {
        let footage = root.appendingPathComponent("Footage", isDirectory: true)
        try FileManager.default.createDirectory(at: footage, withIntermediateDirectories: true)
        let file = footage.appendingPathComponent("A001.MOV")
        try Data(count: 1000).write(to: file)

        let suite = "project-scheme-invalidation-\(UUID().uuidString)"
        let savedDefaults = MediaFiles.defaults
        MediaFiles.defaults = UserDefaults(suiteName: suite)!
        let savedRelay = ProxyCache.relay
        let relayRoot = root.appendingPathComponent("relay", isDirectory: true)
        ProxyCache.relay = { _ in relayRoot }
        let serverURL = URL(string: "https://studio.example.test")!
        let serverKey = MediaFiles.serverKey(serverURL)
        defer {
            ProxyCache.remember(nil, for: serverURL)
            ProxyCache.relay = savedRelay
            MediaFiles.defaults = savedDefaults
            UserDefaults().removePersistentDomain(forName: suite)
        }

        let folder = root!
        var asked = 0
        var granted = [footage.path]
        let scheme = ProjectScheme(root: { folder }, granted: { _, _ in asked += 1; return granted })
        scheme.gateKept = 60
        let web = WKWebView(frame: .zero)
        func get(_ what: String) -> WrittenTask {
            let task = WrittenTask(MediaFiles.url(path: file.path), expectation(description: what), range: "bytes=0-9")
            scheme.webView(web, start: task)
            wait(for: [task.done], timeout: 10)
            return task
        }

        // Warm the cache; second request is served from cache without re-asking the gate.
        XCTAssertEqual(get("warm").status, 206)
        XCTAssertEqual(get("cached").status, 206)
        XCTAssertEqual(asked, 1)

        // Instance invalidation forces the next request through the gate immediately.
        granted = []
        scheme.invalidateGateCache()
        XCTAssertEqual(get("after-instance-invalidate").status, 403)
        XCTAssertEqual(asked, 2)

        // Folder removal via MediaFiles.remove immediately invalidates cached gate entries.
        granted = [footage.path]
        MediaFiles.add(footage.path, server: serverKey)
        XCTAssertEqual(get("warm-folder").status, 206)
        XCTAssertEqual(asked, 3)
        granted = []
        MediaFiles.remove(footage.path, server: serverKey)
        XCTAssertEqual(get("after-folder-remove").status, 403)
        XCTAssertEqual(asked, 4)

        // Account switch via ProxyCache.remember immediately invalidates cached gate entries.
        ProxyCache.remember("alice", for: serverURL)
        granted = [footage.path]
        XCTAssertEqual(get("warm-account").status, 206)
        XCTAssertEqual(asked, 5)
        granted = []
        ProxyCache.remember("bob", for: serverURL)
        XCTAssertEqual(get("after-account-switch").status, 403)
        XCTAssertEqual(asked, 6)
    }

    /// An empty file is a response with no piece, and a folder named as a file is not one.
    @MainActor
    func testAnEmptyFileAndAFolderNamedAsOne() throws {
        let project = try LocalProject.create(in: root, at: Date())
        try Data().write(to: project.screenURL)
        try FileManager.default.createDirectory(at: project.folder.appendingPathComponent("camera.mp4"), withIntermediateDirectories: true)
        let folder = root!
        let scheme = ProjectScheme(root: { folder })
        let web = WKWebView(frame: .zero)

        let empty = WrittenTask(ProjectScheme.url(projectID: project.id, file: "screen.mp4"), expectation(description: "empty"))
        let named = WrittenTask(ProjectScheme.url(projectID: project.id, file: "camera.mp4"), expectation(description: "folder"))
        scheme.webView(web, start: empty)
        scheme.webView(web, start: named)
        wait(for: [empty.done, named.done], timeout: 10)
        XCTAssertEqual(empty.status, 200)
        XCTAssertEqual(empty.calls, ["response", "finish"])
        XCTAssertEqual(named.status, 404)
        XCTAssertEqual(named.calls, ["response", "finish"])
    }

    /// ctlocal://media/: a granted file answers a range like a recording does; an ungranted one gets 403 and no bytes.
    @MainActor
    func testMediaHostServesOnlyGrantedFiles() throws {
        let footage = root.appendingPathComponent("Footage", isDirectory: true)
        try FileManager.default.createDirectory(at: footage, withIntermediateDirectories: true)
        try Data(count: 1000).write(to: footage.appendingPathComponent("A001.MOV"))
        try Data(count: 1000).write(to: root.appendingPathComponent("B001.mov"))
        let folder = root!, granted = [footage.path]
        let scheme = ProjectScheme(root: { folder }, granted: { _, _ in granted })
        let web = WKWebView(frame: .zero)

        let ok = WrittenTask(MediaFiles.url(path: footage.appendingPathComponent("A001.MOV").path), expectation(description: "ok"), range: "bytes=100-199")
        let refused = WrittenTask(MediaFiles.url(path: root.appendingPathComponent("B001.mov").path), expectation(description: "refused"))
        scheme.webView(web, start: ok)
        scheme.webView(web, start: refused)
        wait(for: [ok.done, refused.done], timeout: 10)
        XCTAssertEqual(ok.status, 206)
        XCTAssertEqual(ok.bytes, 100)
        XCTAssertTrue(ok.oneHop, "a playing video asks for some hundred small pieces a second: each is one hop to the main thread, not three")
        XCTAssertEqual(refused.status, 403)
        XCTAssertEqual(refused.calls, ["response", "finish"])
    }

    /// Rapid seeking and speed changes trigger bursts of cancelled byte-range tasks: stopped tasks bail out before
    /// reading or hopping to the main thread, and subsequent live requests finish cleanly.
    @MainActor
    func testBurstStartStopCancelsCleanlyWithoutBlockingLiveRequests() throws {
        let project = try LocalProject.create(in: root, at: Date())
        try Data(count: 6 << 20).write(to: project.screenURL)
        let folder = root!
        let scheme = ProjectScheme(root: { folder })
        let web = WKWebView(frame: .zero)

        var stopped: [WrittenTask] = []
        for i in 0..<40 {
            let unwanted = expectation(description: "stopped-\(i)")
            unwanted.isInverted = true
            let t = WrittenTask(ProjectScheme.url(projectID: project.id, file: "screen.mp4"), unwanted, range: "bytes=\(i * 65_536)-")
            scheme.webView(web, start: t)
            scheme.webView(web, stop: t)
            stopped.append(t)
        }

        let live = WrittenTask(ProjectScheme.url(projectID: project.id, file: "screen.mp4"), expectation(description: "live"), range: "bytes=0-1023")
        scheme.webView(web, start: live)
        wait(for: [live.done], timeout: 5)
        XCTAssertEqual(live.status, 206)
        XCTAssertEqual(live.bytes, 1024)
        XCTAssertEqual(live.offMain, 0)
        wait(for: stopped.map(\.done), timeout: 0.3)
        XCTAssertTrue(stopped.allSatisfy { $0.calls.isEmpty })
        XCTAssertTrue(scheme.live.isEmpty)
    }

    func testProjectLookupUsesCacheAndRecoversWhenFolderMovesOrDeletes() throws {
        ProjectStore.clearCache(for: root)
        let project = try LocalProject.create(in: root, at: Date())
        let scansAfterCreate = ProjectStore.scanCount

        // Create registers the project in the cache, so lookups avoid rescanning root.
        XCTAssertEqual(ProjectStore.project(id: project.id, root: root)?.folder, project.folder)
        XCTAssertEqual(ProjectStore.project(id: project.id, root: root)?.folder, project.folder)
        XCTAssertEqual(ProjectStore.scanCount, scansAfterCreate)

        // Rename the .ctrec folder externally: cached path misses, lookup rescans once and re-caches.
        let renamed = root.appendingPathComponent("Moved Recording.ctrec", isDirectory: true)
        try FileManager.default.moveItem(at: project.folder, to: renamed)
        let foundAfterMove = ProjectStore.project(id: project.id, root: root)
        XCTAssertEqual(foundAfterMove?.folder.resolvingSymlinksInPath(), renamed.resolvingSymlinksInPath())
        XCTAssertEqual(ProjectStore.scanCount, scansAfterCreate + 1)

        // Next lookup hits the updated cache without another directory scan.
        XCTAssertEqual(ProjectStore.project(id: project.id, root: root)?.id, project.id)
        XCTAssertEqual(ProjectStore.scanCount, scansAfterCreate + 1)

        // Deleting removes it cleanly.
        try foundAfterMove?.delete()
        XCTAssertNil(ProjectStore.project(id: project.id, root: root))
    }

    @MainActor
    func testAsyncGateRechecksMainActorStateAfterAwaitWhenInvalidatedMidFlight() throws {
        let proxyDir = root.appendingPathComponent("ProxyCacheAccount", isDirectory: true)
        try FileManager.default.createDirectory(at: proxyDir, withIntermediateDirectories: true)
        let clip = proxyDir.appendingPathComponent("A001.MOV")
        try Data("0123456789abcdef".utf8).write(to: clip)
        let folder = root!
        let url = MediaFiles.url(path: clip.path)

        let scheme = ProjectScheme(root: { folder }, granted: { _, _ in [] })
        scheme.gateKept = 60

        // 1. Direct `serve(..., ask:)` without `refreshAfterAsk`: if gate generation bumps while `ask()` is awaiting
        //    (e.g. account switch or folder revocation), the stale `ask()` reply is rejected with 403 and not cached.
        let entered1 = expectation(description: "ask-entered-1")
        var releaseAsk1: (() -> Void)?
        let inFlight1 = WrittenTask(url, expectation(description: "in-flight-1"), range: "bytes=0-3")
        scheme.live[ObjectIdentifier(inFlight1)] = inFlight1
        let startGen1 = ProjectScheme.currentGateGeneration
        let key = "local||\(url.path)"

        DispatchQueue.global(qos: .userInitiated).async {
            scheme.serve(
                url,
                method: "GET",
                range: "bytes=0-3",
                root: folder,
                granted: [],
                cache: nil,
                ask: {
                    await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
                        Task { @MainActor in
                            releaseAsk1 = { cont.resume() }
                            entered1.fulfill()
                        }
                    }
                    // Stale server check returns `proxyDir.path` after the account/gate changed.
                    return proxyDir.path
                },
                key: key,
                gen: startGen1,
                task: inFlight1
            )
        }

        wait(for: [entered1], timeout: 5)
        scheme.invalidateGateCache()
        releaseAsk1?()
        wait(for: [inFlight1.done], timeout: 5)
        XCTAssertEqual(inFlight1.status, 403, "invalidated generation during async ask must reply 403")

        // 2. With `@MainActor` `refreshAfterAsk` (as `webView(_:start:)` wires it): server navigation (`nil`) or
        //    signed-out `cache: nil` observed on `@MainActor` after `await` overrides the stale `ask()` result.
        let entered2 = expectation(description: "ask-entered-2")
        var releaseAsk2: (() -> Void)?
        var currentServerMatches = true
        var liveCache: String? = proxyDir.path
        let inFlight2 = WrittenTask(url, expectation(description: "in-flight-2"), range: "bytes=0-3")
        scheme.live[ObjectIdentifier(inFlight2)] = inFlight2
        let startGen2 = ProjectScheme.currentGateGeneration

        DispatchQueue.global(qos: .userInitiated).async {
            scheme.serve(
                url,
                method: "GET",
                range: "bytes=0-3",
                root: folder,
                granted: [],
                cache: nil,
                ask: {
                    await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
                        Task { @MainActor in
                            releaseAsk2 = { cont.resume() }
                            entered2.fulfill()
                        }
                    }
                    return proxyDir.path
                },
                refreshAfterAsk: {
                    guard currentServerMatches else { return nil }
                    return ProjectScheme.RefreshedGate(
                        root: folder,
                        granted: [],
                        cache: liveCache,
                        gen: ProjectScheme.currentGateGeneration
                    )
                },
                key: key,
                gen: startGen2,
                task: inFlight2
            )
        }

        wait(for: [entered2], timeout: 5)
        // Simulate window navigating to another server while `ask()` was awaiting.
        currentServerMatches = false
        liveCache = nil
        releaseAsk2?()
        wait(for: [inFlight2.done], timeout: 5)
        XCTAssertEqual(inFlight2.status, 403, "origin mismatch on @MainActor after await must reply 403")

        // Verify nothing was cached in `passed` from either rejected in-flight check.
        let web = WKWebView(frame: .zero)
        let followUp = WrittenTask(url, expectation(description: "follow-up"), range: "bytes=0-3")
        scheme.webView(web, start: followUp)
        wait(for: [followUp.done], timeout: 5)
        XCTAssertEqual(followUp.status, 403)
    }

    /// Closed-range video requests larger than `burstBytes` (16 MB) deliver all bytes in 4 MB chunks on the main thread
    /// and cancel cleanly mid-stream when WebKit stops an obsolete seek.
    @MainActor
    func testLargeClosedRangePacesAndStopsCleanlyOnCancel() throws {
        let project = try LocalProject.create(in: root, at: Date())
        try Data(count: 24 << 20).write(to: project.screenURL)
        let folder = root!
        let scheme = ProjectScheme(root: { folder })
        scheme.paceDelay = 0.005
        let web = WKWebView(frame: .zero)

        let full = WrittenTask(ProjectScheme.url(projectID: project.id, file: "screen.mp4"), expectation(description: "24mb"), range: "bytes=0-\((24 << 20) - 1)")
        scheme.webView(web, start: full)
        wait(for: [full.done], timeout: 5)
        XCTAssertEqual(full.status, 206)
        XCTAssertEqual(full.bytes, 24 << 20)
        XCTAssertEqual(full.offMain, 0)
        XCTAssertEqual(full.calls, ["response", "data", "data", "data", "data", "data", "data", "finish"])

        // Start a 24 MB read with a 100ms pace delay after the 16 MB burst, then stop it before the paced tail fires.
        scheme.paceDelay = 0.1
        let noFinish = expectation(description: "cancelled-before-finish")
        noFinish.isInverted = true
        let cancelled = WrittenTask(ProjectScheme.url(projectID: project.id, file: "screen.mp4"), noFinish, range: "bytes=0-\((24 << 20) - 1)")
        scheme.webView(web, start: cancelled)
        let burstWait = expectation(description: "burst-window")
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.04) {
            scheme.webView(web, stop: cancelled)
            burstWait.fulfill()
        }
        wait(for: [burstWait], timeout: 2)
        wait(for: [noFinish], timeout: 0.25)
        XCTAssertLessThanOrEqual(cancelled.bytes, 16 << 20, "stopping during pacing must prevent delivering the remaining chunks")
    }
}



