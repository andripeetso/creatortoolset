import ActivityKit
import XCTest
@testable import CreatorToolset

final class UploadProgressTests: XCTestCase {
    private func file(_ state: UploadItem.State, id: UUID = UUID(), size: Int64 = 100) -> UploadItem {
        UploadItem(id: id, filename: "private.mov", size: size, server: "private-server", state: state)
    }

    func testQueueProgressIncludesFinishedFilesAndOriginalsStillInPhotos() throws {
        var batch = UploadBatch()
        let first = file(.sending), second = file(.preparing, size: 0)
        let old = file(.done)
        let initial = try XCTUnwrap(batch.status([old, first, second, file(.picked)], live: [first.id: 60]))
        XCTAssertEqual(initial.phase, .sending)
        XCTAssertEqual(initial.percent, 30)
        XCTAssertEqual(initial.remaining, 2)
        XCTAssertFalse(String(decoding: try JSONEncoder().encode(initial), as: UTF8.self).contains("private"))

        let done = file(.done, id: first.id)
        let preparing = try XCTUnwrap(batch.status([old, done, second], live: [:]))
        XCTAssertEqual(preparing.phase, .preparing)
        XCTAssertEqual(preparing.percent, 50)
        let sending = file(.sending, id: second.id)
        let almost = try XCTUnwrap(batch.status([done, sending], live: [sending.id: 100]))
        XCTAssertEqual(almost.phase, .finishing)
        XCTAssertEqual(almost.percent, 99)
        XCTAssertNil(batch.status([done, file(.done, id: second.id)], live: [:]))
        XCTAssertFalse(batch.failed)
        XCTAssertEqual(batch.status([done, file(.sending)], live: [:])?.percent, 0)
    }

    func testRetriesRemovalAndFailure() {
        var batch = UploadBatch()
        var clip = file(.sending)
        clip.sent = 40
        clip.nextAttemptAt = .distantFuture
        XCTAssertEqual(batch.status([clip], live: [:])?.phase, .waiting)
        clip.nextAttemptAt = nil
        XCTAssertEqual(batch.status([clip], live: [:])?.percent, 40)
        XCTAssertNil(batch.status([file(.failed, id: clip.id)], live: [:]))
        XCTAssertTrue(batch.failed)
        XCTAssertNotNil(batch.status([clip], live: [:]))
        XCTAssertNil(batch.status([], live: [:]))
    }

    @MainActor
    func testLiveActivityFollowsTheQueueAndEndsOnRemoval() async throws {
        guard ActivityAuthorizationInfo().areActivitiesEnabled, UIApplication.shared.applicationState == .active,
              Activity<UploadActivity>.activities.isEmpty else { throw XCTSkip("Live Activities unavailable or already in use") }
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        let store = UploadStore(file: folder.appendingPathComponent("queue.json"))
        let engine = UploadEngine(transfers: Transfers(configuration: .ephemeral), store: store)
        defer { engine.transfers.session.invalidateAndCancel() }
        let display = UploadProgress(engine: engine)
        let clip = file(.sending)
        store.add(clip)
        display.begin(userInitiated: false)
        display.begin(userInitiated: false)
        let activities = Activity<UploadActivity>.activities
        XCTAssertEqual(activities.count, 1)
        let activity = try XCTUnwrap(activities.first)
        store.update(clip.id) { $0.sent = 42 }
        await display.flush()
        // ActivityKit publishes changes to other handles asynchronously, even after update returns.
        func current() -> Activity<UploadActivity>? { Activity<UploadActivity>.activities.first { $0.id == activity.id } }
        for _ in 0..<100 where current()?.content.state.percent != 42 { try await Task.sleep(for: .milliseconds(30)) }
        XCTAssertEqual(current()?.content.state.percent, 42)
        store.remove(clip.id)
        await display.flush()
        await store.persist()
        for _ in 0..<100 where current() != nil { try await Task.sleep(for: .milliseconds(30)) }
        XCTAssertNil(current())
    }
}
