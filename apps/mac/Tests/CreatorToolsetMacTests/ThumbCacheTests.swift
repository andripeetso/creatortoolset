import Foundation
import XCTest
@testable import CreatorToolsetMac

// The Media Library thumb cache (ThumbCache.swift): only a server's thumb or sprite path reaches the server, and a kept
// file belongs to one server, one account and one path with its query.
final class ThumbCacheTests: XCTestCase {
    private let thumb = "/api/library/media/v1-abc/thumb?t=7&v=4096"

    func testAThumbAddressRoundTripsItsPathAndQuery() throws {
        let url = ThumbCache.url(target: thumb)
        XCTAssertEqual(url.scheme, "ctlocal")
        XCTAssertEqual(url.host, "thumb")
        XCTAssertEqual(ThumbCache.target(from: url), thumb)
        XCTAssertNil(ThumbCache.target(from: URL(string: "ctlocal://media/\(String(url.path.dropFirst()))")!))
    }

    func testOnlyAMediaLibraryThumbOrSpriteIsAccepted() {
        XCTAssertTrue(ThumbCache.accepts("/api/library/media/v1-abc/sprite"))
        XCTAssertTrue(ThumbCache.accepts(thumb))
        XCTAssertTrue(ThumbCache.accepts("/api/review/assets/3f2a-b_c/v/12/thumb?c=1763840000000"))
        XCTAssertTrue(ThumbCache.accepts("/api/review/assets/3f2a-b_c/v/12/sprite?c=1763840000000"))
        for bad in [
            "/api/review/assets/a1/v/1/play",
            "/api/review/assets/a1/v/x/thumb",
            "/api/review/assets/a1/v/1/thumb/extra",
            "/api/review/trash/a1/v/1/thumb",
            "/api/review/assets/../v/1/thumb",
            "/api/library/media/v1/play",
            "/api/library/media/v1/source",
            "/api/library/media//thumb",
            "/api/library/media/v1/thumb/extra",
            "/api/library/media/v1/thumb/../../admin",
            "/api/users/v1/thumb",
            "https://evil.example/api/library/media/v1/thumb",
            "/api/library/media/v1/thumb?x=<script>",
            "/api/library/media/v1/thumb?a=b#frag",
        ] {
            XCTAssertFalse(ThumbCache.accepts(bad), bad)
        }
    }

    func testAReviewThumbIsKeptOnlyWhenTheServerSaysItNeverChanges() {
        let review = "/api/review/assets/a1/v/1/thumb?c=1"
        XCTAssertTrue(ThumbCache.keeps(target: review, status: 200, cacheControl: "private, max-age=31536000, immutable"))
        XCTAssertFalse(ThumbCache.keeps(target: review, status: 200, cacheControl: "private, max-age=3600"))
        XCTAssertFalse(ThumbCache.keeps(target: review, status: 200, cacheControl: nil))
        XCTAssertTrue(ThumbCache.keeps(target: thumb, status: 200, cacheControl: nil))
        XCTAssertFalse(ThumbCache.keeps(target: thumb, status: 404, cacheControl: nil))
    }

    func testTheSameServerAccountAndPathShareOneFile() throws {
        let dir = URL(fileURLWithPath: "/tmp/thumbs-test")
        let server = URL(string: "https://studio.example.com/library?x=1")!
        let origin = try XCTUnwrap(ThumbCache.origin(server))
        XCTAssertEqual(origin.absoluteString, "https://studio.example.com")
        let a = ThumbCache.file(in: dir, origin: origin, account: "tinyacrobatics", target: thumb)
        XCTAssertEqual(a, ThumbCache.file(in: dir, origin: origin, account: "tinyacrobatics", target: thumb))
        XCTAssertNotEqual(a, ThumbCache.file(in: dir, origin: origin, account: "otheraccount", target: thumb))
        XCTAssertNotEqual(a, ThumbCache.file(in: dir, origin: origin, account: "tinyacrobatics", target: "/api/library/media/v1-abc/thumb?t=7&v=5000"))
        XCTAssertNotEqual(a, ThumbCache.file(in: dir, origin: URL(string: "https://other.example.com")!, account: "tinyacrobatics", target: thumb))
        XCTAssertEqual(a.deletingLastPathComponent().path, dir.path)
    }

    func testARedirectOffTheServerGoesWithoutTheCookies() {
        let server = URL(string: "https://studio.example.com/api/library/media/v1/thumb")!
        var next = URLRequest(url: URL(string: "https://bucket.example.net/signed?x=1")!)
        next.setValue("session=secret", forHTTPHeaderField: "Cookie")
        XCTAssertNil(ThumbCache.followed(next, from: server).value(forHTTPHeaderField: "Cookie"))
        next.url = URL(string: "https://studio.example.com:8443/elsewhere")!
        XCTAssertNil(ThumbCache.followed(next, from: server).value(forHTTPHeaderField: "Cookie"))
        next.url = URL(string: "https://studio.example.com/api/library/media/v1/thumb?v=2")!
        XCTAssertEqual(ThumbCache.followed(next, from: server).value(forHTTPHeaderField: "Cookie"), "session=secret")
    }

    /// A thumb not kept is fetched and answered without a crash: the answer reaches WebKit on the main thread from a
    /// queue, never by a main.sync made on the main thread (which traps).
    func testAThumbNotKeptIsFetchedAndAnswered() {
        let site = FakeSite()
        site.answer = { _ in (200, "jpeg") }
        let scheme = ProjectScheme(root: { FileManager.default.temporaryDirectory })
        let task = FakeTask(ThumbCache.url(target: thumb))
        scheme.live[ObjectIdentifier(task)] = task
        let done = expectation(description: "answered")
        task.ended = { done.fulfill() }
        DispatchQueue.global().async {
            scheme.thumb(task.request.url!, target: self.thumb, origin: site.url, cookies: { [] }, account: nil, task: task)
        }
        wait(for: [done], timeout: 5)
        XCTAssertEqual(task.status, 200)
        XCTAssertEqual(task.bytes, 4)
        XCTAssertTrue(task.finished)
        // Signed-out / unknown-account responses are never marked immutable in WebKit's memory cache.
        XCTAssertNil(task.headers["Cache-Control"])
    }

    func testImmutableHeaderOnlyAppliesToVersionedLibraryThumbsWithKnownAccount() {
        XCTAssertTrue(ThumbCache.isWebCacheImmutable(target: thumb, account: "tinyacrobatics"))
        XCTAssertTrue(ThumbCache.isWebCacheImmutable(target: "/api/library/media/v1/thumb?v=9", account: "tinyacrobatics"))
        XCTAssertFalse(ThumbCache.isWebCacheImmutable(target: thumb, account: nil))
        XCTAssertFalse(ThumbCache.isWebCacheImmutable(target: "/api/library/media/v1/thumb", account: "tinyacrobatics"))
        XCTAssertFalse(ThumbCache.isWebCacheImmutable(target: "/api/review/assets/a1/v/1/thumb?v=1", account: "tinyacrobatics"))
    }

    /// A freshly read cache file does not rewrite its mtime on every scroll hit, while a stale (>1h) file renews it.
    func testReadThrottlesModificationDateWrites() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("thumb-mtime-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let file = dir.appendingPathComponent("a.jpg")
        try ThumbCache.write(Data([1, 2, 3]), to: file)

        let fresh = Date().addingTimeInterval(-120)
        try FileManager.default.setAttributes([.modificationDate: fresh], ofItemAtPath: file.path)
        XCTAssertEqual(ThumbCache.read(file), Data([1, 2, 3]))
        let afterFresh = try XCTUnwrap(FileManager.default.attributesOfItem(atPath: file.path)[.modificationDate] as? Date)
        XCTAssertEqual(afterFresh.timeIntervalSince1970, fresh.timeIntervalSince1970, accuracy: 2.0)

        let stale = Date().addingTimeInterval(-7200)
        try FileManager.default.setAttributes([.modificationDate: stale], ofItemAtPath: file.path)
        XCTAssertEqual(ThumbCache.read(file), Data([1, 2, 3]))
        let afterStale = try XCTUnwrap(FileManager.default.attributesOfItem(atPath: file.path)[.modificationDate] as? Date)
        XCTAssertGreaterThan(afterStale.timeIntervalSince(stale), 3600)
    }

    /// FetchGate serves queued waiters newest-first (LIFO) and drops cancelled waiters cleanly without leaking slots.
    func testFetchGatePrioritizesNewestAndDropsCancelledWaiters() async {
        let gate = ThumbCache.FetchGate(limit: 1)
        let first = await gate.acquire()
        XCTAssertTrue(first)

        let order = OrderLog()
        let t1 = Task {
            let ok = await gate.acquire()
            if ok { order.append(1); await gate.release() }
        }
        let t2 = Task {
            let ok = await gate.acquire()
            if ok { order.append(2); await gate.release() }
        }
        let t3 = Task {
            let ok = await gate.acquire()
            if ok { order.append(3); await gate.release() }
        }
        // Let all three waiters queue behind the held slot.
        try? await Task.sleep(nanoseconds: 30_000_000)
        // Cancel the middle waiter before releasing: it must exit without ever acquiring.
        t2.cancel()
        try? await Task.sleep(nanoseconds: 20_000_000)
        await gate.release()
        await t1.value
        await t2.value
        await t3.value
        XCTAssertEqual(order.values, [3, 1])

        // Slot must be free again after all tasks finish.
        let again = await gate.acquire()
        XCTAssertTrue(again)
        await gate.release()
    }

    /// Stopping a scheme task cancels its attached fetch Task immediately so scrolled-past thumbnails stop fetching.
    func testStoppingLiveTaskCancelsAttachedWork() async {
        let scheme = ProjectScheme(root: { FileManager.default.temporaryDirectory })
        let task = FakeTask(ThumbCache.url(target: thumb))
        let id = ObjectIdentifier(task)
        scheme.live[id] = task
        let cancelled = expectation(description: "work cancelled")
        let job = Task {
            do {
                try await Task.sleep(nanoseconds: 5_000_000_000)
            } catch is CancellationError {
                cancelled.fulfill()
            } catch {}
        }
        scheme.live.attach(job, to: id)
        scheme.live[id] = nil
        await fulfillment(of: [cancelled], timeout: 2)
    }
}

private final class OrderLog: @unchecked Sendable {
    private let lock = NSLock()
    private var items: [Int] = []
    func append(_ n: Int) { lock.withLock { items.append(n) } }
    var values: [Int] { lock.withLock { items } }
}
