import ActivityKit
import XCTest
@testable import CreatorToolset

/// A pick of many camera-roll clips holds at most `UploadEngine.copiesAtOnce` copies on the phone, and the saved queue
/// neither keeps every finished clip nor is rewritten at every chunk.
@MainActor
final class UploadLimitsTests: XCTestCase {
    /// Takes every request and never answers.
    private final class NeverAnswers: URLProtocol {
        override class func canInit(with request: URLRequest) -> Bool { true }
        override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
        override func startLoading() {}
        override func stopLoading() {}
    }

    private var folder: URL!
    private var transfers: Transfers!
    /// Refuses at once: a clip's step after its copy waits to be tried again, holding its copy.
    private let server = Server(url: URL(string: "http://127.0.0.1:9/")!, username: "sam")
    private var made: [UUID] = []

    override func setUp() async throws {
        folder = FileManager.default.temporaryDirectory.appendingPathComponent("upload-limits-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [NeverAnswers.self]
        transfers = Transfers(configuration: config)
        Servers.shared.add(server, cookie: nil)
    }

    override func tearDown() async throws {
        Servers.shared.remove(server.id)
        transfers.session.invalidateAndCancel()
        for id in made {
            try? FileManager.default.removeItem(at: AppFiles.upload(id))
            AppFiles.removeSlices(of: id)
        }
        try? FileManager.default.removeItem(at: folder)
    }

    private var file: URL { folder.appendingPathComponent("uploads.json") }

    /// The queue as a run of the app finds it in `file`, copying a clip out of "Photos" as a small file. A copy is
    /// never made while three are held.
    private func engine() -> UploadEngine {
        let engine = UploadEngine(transfers: transfers, store: UploadStore(file: file))
        engine.copyOut = { [unowned self] _, to in
            XCTAssertLessThan(copies(), UploadEngine.copiesAtOnce, "a copy made while three are held")
            try Data("tinyacrobatics".utf8).write(to: to)
            return (14, "IMG_0001.MOV")
        }
        return engine
    }

    /// Camera-roll clips, their route decided already (so the step after the copy is this server's upload start).
    private func clips(_ n: Int, state: UploadItem.State = .picked) -> [UploadItem] {
        (0 ..< n).map {
            var clip = UploadItem(asset: "A/L0/\($0)", filename: "IMG_\($0).MOV", isVideo: true, capturedAt: nil, server: server.id,
                                  state: state)
            clip.route = .library
            made.append(clip.id)
            return clip
        }
    }

    private func hasCopy(_ id: UUID) -> Bool { FileManager.default.fileExists(atPath: AppFiles.upload(id).path) }
    private func copies() -> Int { made.filter(hasCopy).count }

    private func wait(_ what: String, _ done: () -> Bool) async throws {
        for _ in 0 ..< 250 where !done() { try await Task.sleep(for: .milliseconds(20)) }
        XCTAssertTrue(done(), what)
    }

    private func saved() throws -> [UploadItem] {
        UploadStore.disk.sync {}
        return try JSONDecoder().decode([UploadItem].self, from: Data(contentsOf: file))
    }

    func testFilesImportMakesAnIndependentCopyAndCleansUpAnEmptyFile() throws {
        let source = folder.appendingPathComponent("clip.mov")
        let id = UUID(), empty = UUID()
        made += [id, empty]
        try Data("clip".utf8).write(to: source)
        XCTAssertEqual(try AppFiles.copySelection(source, id: id), 4)
        try Data().write(to: source)
        XCTAssertEqual(try Data(contentsOf: AppFiles.upload(id)), Data("clip".utf8))
        XCTAssertThrowsError(try AppFiles.copySelection(source, id: empty))
        XCTAssertFalse(hasCopy(empty))
    }

    func testFilesImportAddsOnlyGoodCopiesInOneWrite() async throws {
        let engine = engine()
        let good = folder.appendingPathComponent("clip.mov")
        let empty = folder.appendingPathComponent("empty.mov")
        try Data("clip".utf8).write(to: good)
        try Data().write(to: empty)
        let start = engine.store.writes
        var progress: [Int] = []
        let problem = await engine.importFiles([good, empty, good], server: server) {
            XCTAssertTrue(engine.store.items.isEmpty)
            progress.append($0)
        }
        made += engine.store.items.map(\.id)
        XCTAssertEqual(progress, [1, 2, 3])
        XCTAssertTrue(problem?.contains("empty.mov") == true)
        XCTAssertEqual(engine.store.writes, start + 1)
        XCTAssertEqual(engine.store.items.map(\.size), [4, 4])
        XCTAssertEqual(copies(), 2)
        XCTAssertEqual(try saved(), engine.store.items)
    }

    func testCancelledFilesImportDoesNotQueuePartOfTheSelection() async throws {
        let engine = engine()
        let source = folder.appendingPathComponent("clip.mov")
        try Data("clip".utf8).write(to: source)
        let before = try Set(FileManager.default.contentsOfDirectory(atPath: AppFiles.uploads.path))
        let task = Task {
            await engine.importFiles([source, source], server: server) { n in
                if n == 2 { withUnsafeCurrentTask { $0?.cancel() } }
            }
        }
        _ = await task.value
        XCTAssertTrue(engine.store.items.isEmpty)
        XCTAssertEqual(try Set(FileManager.default.contentsOfDirectory(atPath: AppFiles.uploads.path)), before)
    }

    func testSwitchingWorkspaceDiscardsAnUnfinishedImport() async throws {
        let engine = engine()
        let source = folder.appendingPathComponent("clip.mov")
        try Data("clip".utf8).write(to: source)
        let original = engine.workspace(on: server.id)
        defer { WorkspacePick.set(original, server: server.id, username: server.username) }
        let before = try Set(FileManager.default.contentsOfDirectory(atPath: AppFiles.uploads.path))
        let problem = await engine.importFiles([source, source], server: server) { n in
            if n == 2 { WorkspacePick.set("ws-b", server: server.id, username: server.username) }
        }
        XCTAssertNotNil(problem)
        XCTAssertTrue(engine.store.items.isEmpty)
        XCTAssertEqual(try Set(FileManager.default.contentsOfDirectory(atPath: AppFiles.uploads.path)), before)
    }

    func testOneQueueSaveForAnEntireSelection() throws {
        let store = UploadStore(file: file)
        let picked = clips(100)
        var failed = clips(1, state: .failed)[0]
        failed.attempts = 4
        failed.note = "Retry"
        var edit = clips(1)[0]
        edit.edit = UUID()
        let active = clips(1, state: .sending)[0]
        store.add(picked + [failed, edit, active])
        let start = store.writes
        XCTAssertTrue(store.prepareUploads(blur: false, server: server.id, workspace: nil))
        XCTAssertFalse(store.prepareUploads(blur: false, server: server.id, workspace: nil))
        XCTAssertEqual(store.writes, start + 1)
        XCTAssertTrue(store.items.prefix(100).allSatisfy { $0.state == .preparing && $0.blur == false })
        let retry = try XCTUnwrap(store.item(failed.id))
        XCTAssertEqual(retry.state, .preparing)
        XCTAssertEqual(retry.attempts, 0)
        XCTAssertNil(retry.note)
        XCTAssertNil(retry.blur)
        XCTAssertEqual(store.item(edit.id), edit)
        XCTAssertEqual(store.item(active.id), active)
        XCTAssertEqual(try saved(), store.items)
    }

    func testInterruptedPhotoExportNeverPublishesAPartialOriginal() async throws {
        let engine = engine()
        let clip = clips(1)[0]
        engine.store.add(clip)
        engine.copyOut = { _, destination in
            try Data("partial".utf8).write(to: destination)
            XCTAssertFalse(self.hasCopy(clip.id))
            throw URLError(.networkConnectionLost)
        }
        engine.uploadAll()
        await engine.reconcile()
        XCTAssertFalse(hasCopy(clip.id))
        XCTAssertNotNil(engine.store.item(clip.id)?.nextAttemptAt)
    }

    func testExportMovedBeforeQueueWasSavedIsRecovered() async throws {
        let clip = clips(1, state: .preparing)[0]
        try JSONEncoder().encode([clip]).write(to: file)
        try Data("unexpected".utf8).write(to: AppFiles.upload(clip.id))
        let engine = engine()
        await engine.reconcile()
        XCTAssertEqual(engine.store.item(clip.id)?.size, 14)
        XCTAssertEqual(try Data(contentsOf: AppFiles.upload(clip.id)), Data("tinyacrobatics".utf8))
    }

    func testBatchProgressSurvivesRelaunchAndHistoryCleanup() async throws {
        let store = UploadStore(file: file)
        let selection = clips(40)
        store.add(selection)
        XCTAssertTrue(store.prepareUploads(blur: nil, server: server.id, workspace: nil))
        for item in selection.prefix(36) { store.move(item.id, to: .done) { $0.finishedAt = Date() } }
        await store.persist()
        let restored = engine()
        var batch = UploadBatch()
        let status = batch.status(restored.store.items, live: [:])
        XCTAssertEqual(status?.remaining, 4)
        XCTAssertEqual(status?.percent, 90)
    }

    func testProcessingRetriesWhileInactiveThenCancelStopsTheTransferOnce() async throws {
        let engine = engine()
        engine.checkInterval = 0.05
        var clip = clips(1, state: .preparing)[0]
        clip.nextAttemptAt = Date().addingTimeInterval(0.3)
        engine.store.add(clip)
        var expire: (() -> Void)?
        var outcomes: [Bool] = []
        let display = UploadProgress(engine: engine) { _, _, start, stop in
            expire = stop
            start(.init(report: { _ in }, finish: { outcomes.append($0) }))
        }
        display.begin(userInitiated: true)
        engine.setActive(false)
        try await wait("retry ran without reopening") { self.hasCopy(clip.id) }
        await engine.reconcile()
        engine.store.update(clip.id) { $0.uploadId = "saved"; $0.nextAttemptAt = nil }
        engine.startPatch(clip.id, from: 0)
        let task = try XCTUnwrap(transfers.onTheWay[clip.id])
        try XCTUnwrap(expire)()
        expire?()
        await display.flush()
        XCTAssertEqual(outcomes, [false])
        XCTAssertNil(transfers.onTheWay[clip.id])
        XCTAssertNotEqual(task.state, .running)
        XCTAssertTrue(hasCopy(clip.id))
        XCTAssertEqual(try saved().first?.state, .failed)
        XCTAssertEqual(engine.store.item(clip.id)?.uploadId, "saved")
        XCTAssertNil(engine.nextPreparation())
    }

    func testRefusalFallsBackAndAnotherUploadCanGetProcessingTime() async throws {
        guard ActivityAuthorizationInfo().areActivitiesEnabled, Activity<UploadActivity>.activities.isEmpty else {
            throw XCTSkip("Live Activities unavailable or already in use")
        }
        let engine = engine()
        var clip = clips(1, state: .preparing)[0]
        clip.nextAttemptAt = .distantFuture
        engine.store.add(clip)
        var requests = 0
        var outcomes: [Bool] = []
        let display = UploadProgress(engine: engine) { _, _, start, _ in
            requests += 1
            if requests == 1 { throw CancellationError() }
            start(.init(report: { _ in }, finish: { outcomes.append($0) }))
        }
        display.begin(userInitiated: true)
        XCTAssertEqual(Activity<UploadActivity>.activities.count, 1)
        display.begin(userInitiated: true)
        display.begin(userInitiated: true)
        XCTAssertEqual(requests, 2)
        await display.flush()
        engine.store.move(clip.id, to: .done)
        XCTAssertEqual(outcomes, [true])
    }

    func testTenPickedClipsHoldThreeCopiesAndTheRestWaitInPhotos() async throws {
        let engine = engine()
        let picked = clips(10)
        engine.store.add(picked)
        engine.uploadAll()
        await engine.reconcile()
        try await wait("three copies") { copies() == 3 }
        func waiting() -> [UploadItem] { picked.filter { !hasCopy($0.id) }.compactMap { engine.store.item($0.id) }.filter { $0.state == .preparing } }
        XCTAssertEqual(waiting().count, 7)
        let due = Date().addingTimeInterval(120)
        for item in picked.prefix(3) { engine.store.update(item.id) { $0.nextAttemptAt = due } }
        XCTAssertEqual(engine.nextPreparation(), due)
        var batch = UploadBatch()
        XCTAssertEqual(batch.status(engine.store.items, live: [:])?.phase, .waiting)
        XCTAssertTrue(waiting().allSatisfy { $0.assetId != nil }, "the rest are Photos references")

        // one lands: the next is copied
        let first = try XCTUnwrap(picked.first { hasCopy($0.id) }).id
        engine.landed(first, duplicate: false)
        try await wait("the next one copied") { copies() == 3 && waiting().count == 6 }
        XCTAssertEqual(engine.store.item(first)?.state, .done)

        // one fails for good: its copy goes, and the next is copied
        let second = try XCTUnwrap(picked.first { hasCopy($0.id) && $0.id != first }).id
        engine.fail(second, "The server refused it")
        try await wait("the next one copied after a failure") { copies() == 3 && waiting().count == 5 }
        XCTAssertEqual(engine.store.item(second)?.state, .failed)
    }

    func testARelaunchResumesTheClipsWaitingInPhotos() async throws {
        // what a run that stopped left: five clips on their way, none copied yet
        let waiting = clips(5, state: .preparing)
        try JSONEncoder().encode(waiting).write(to: file)

        let engine = engine()
        await engine.reconcile()
        try await wait("three copies after the relaunch") { copies() == 3 }
        let still = try saved().filter { !hasCopy($0.id) }
        XCTAssertEqual(still.count, 2)
        XCTAssertTrue(still.allSatisfy { $0.state == .preparing && $0.assetId != nil }, "still saved as references")
    }

    func testFinishedClipsLeaveTheSavedQueue() async throws {
        let now = Date()
        func done(_ age: TimeInterval, edit: UUID? = nil) -> UploadItem {
            var item = UploadItem(id: UUID(), filename: "a.mov", size: 10, server: server.id, state: .done)
            item.finishedAt = now.addingTimeInterval(-age)
            item.edit = edit
            return item
        }
        let recent = (0 ..< 35).map { done(Double($0)) }
        let old = done(2 * 86_400)
        let editClip = done(2 * 86_400, edit: UUID())
        let failed = UploadItem(id: UUID(), filename: "b.mov", size: 10, server: server.id, state: .failed)
        try JSONEncoder().encode(recent + [old, editClip, failed]).write(to: file)

        // on launch: the 30 newest of the last day stay for Activity, a New edit's clip and a failed one stay
        let engine = engine()
        let kept = Set(try saved().map(\.id))
        XCTAssertEqual(kept, Set(recent.prefix(30).map(\.id) + [editClip.id, failed.id]))

        // the last clip on its way lands: an older finished one goes, the one that landed stays
        let older = done(2 * 86_400)
        let sending = UploadItem(id: UUID(), filename: "c.mov", size: 10, server: server.id, state: .sending)
        engine.store.add([older, sending])
        engine.landed(sending.id, duplicate: false)
        let after = Set(try saved().map(\.id))
        XCTAssertFalse(after.contains(older.id))
        XCTAssertTrue(after.contains(sending.id))
    }

    func testChunkProgressIsWrittenAtMostOnceAWindow() async throws {
        let store = UploadStore(file: file)
        store.throttle = 0.3
        var item = UploadItem(id: UUID(), filename: "a.mov", size: 1000, server: "s", state: .sending)
        item.uploadId = "u1"
        store.add(item)
        let start = store.writes
        for n in 1 ... 50 {
            store.move(item.id, to: .sending) { $0.sent = Int64(n * 10) }
            store.update(item.id) {
                $0.attempts = 0
                $0.note = nil
            }
        }
        XCTAssertEqual(store.writes, start, "progress waits for the window")
        try await Task.sleep(for: .milliseconds(500))
        XCTAssertEqual(store.writes, start + 1, "one write for the window")
        XCTAssertEqual(try saved().first?.sent, 500)

        // anything else is written at once
        store.update(item.id) { $0.uploadId = "u2" }
        XCTAssertEqual(store.writes, start + 2)
        store.move(item.id, to: .finishing)
        XCTAssertEqual(store.writes, start + 3)
        // progress held back is written as the app goes to the background
        store.update(item.id) { $0.sent = 1000 }
        store.flush()
        XCTAssertEqual(store.writes, start + 4)
        XCTAssertEqual(try saved().first?.sent, 1000)
    }
}
