import Foundation
import XCTest
@testable import CreatorToolsetMac

final class ReviewCacheTests: XCTestCase {
    func testAcceptsOnlyReviewAssetPlayPaths() {
        XCTAssertTrue(ReviewCache.accepts("/api/review/assets/129e4c8b-5360/v/1/play"))
        XCTAssertTrue(ReviewCache.accepts("/api/review/assets/a_1-b/v/12/play?c=1763840000000"))
        for bad in [
            "/api/review/assets/a1/v/1/thumb",
            "/api/review/assets/a1/v/1/download",
            "/api/review/assets/a1/v/x/play",
            "/api/review/assets/../v/1/play",
            "/api/review/assets/a1/v/1/play/extra",
            "/api/library/media/v1/play",
            "https://evil.example/api/review/assets/a1/v/1/play",
            "/api/review/assets/a1/v/1/play?c=<script>",
            "/api/review/assets/a1/v/1/play?a=1#frag",
        ] {
            XCTAssertFalse(ReviewCache.accepts(bad), bad)
        }
    }

    func testFilePathLivesUnderAccountReviewsFolderAndSeparatesTargets() {
        let acctA = URL(fileURLWithPath: "/tmp/proxies/admin", isDirectory: true)
        let acctB = URL(fileURLWithPath: "/tmp/proxies/other", isDirectory: true)
        let t1 = "/api/review/assets/a1/v/1/play?c=100"
        let t2 = "/api/review/assets/a1/v/1/play?c=200"
        let f1 = ReviewCache.file(in: acctA, target: t1)
        let f2 = ReviewCache.file(in: acctA, target: t2)
        let fOther = ReviewCache.file(in: acctB, target: t1)
        XCTAssertEqual(f1.deletingLastPathComponent().path, "/tmp/proxies/admin/.reviews")
        XCTAssertTrue(f1.lastPathComponent.hasPrefix("dl-"))
        XCTAssertEqual(f1.pathExtension, "mp4")
        XCTAssertNotEqual(f1, f2)
        XCTAssertNotEqual(f1, fOther)
    }

    func testMakeRoomEvictsOldestReviewsAndRespectsFloorAndKeep() throws {
        let tmp = FileManager.default.temporaryDirectory.appendingPathComponent("review-cache-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tmp) }
        try FileManager.default.createDirectory(at: tmp, withIntermediateDirectories: true)

        let old = tmp.appendingPathComponent("old.mp4")
        let mid = tmp.appendingPathComponent("mid.mp4")
        let fresh = tmp.appendingPathComponent("fresh.mp4")
        try Data(repeating: 1, count: 100).write(to: old)
        try Data(repeating: 2, count: 100).write(to: mid)
        try Data(repeating: 3, count: 100).write(to: fresh)
        try FileManager.default.setAttributes([.modificationDate: Date(timeIntervalSinceNow: -300)], ofItemAtPath: old.path)
        try FileManager.default.setAttributes([.modificationDate: Date(timeIntervalSinceNow: -200)], ofItemAtPath: mid.path)
        try FileManager.default.setAttributes([.modificationDate: Date(timeIntervalSinceNow: -100)], ofItemAtPath: fresh.path)

        // When even evicting everything wouldn't satisfy the floor, nothing is deleted and false is returned.
        XCTAssertFalse(ReviewCache.makeRoom(in: tmp, needed: 500, floor: 1000, cap: 10_000, free: { _ in 1100 }))
        XCTAssertTrue(FileManager.default.fileExists(atPath: old.path))

        // Cap exceeded by 120 bytes: evicts old (100) and mid (100), keeps fresh.
        XCTAssertTrue(ReviewCache.makeRoom(in: tmp, needed: 50, floor: 100, cap: 230, keep: fresh, free: { _ in 10_000 }))
        XCTAssertFalse(FileManager.default.fileExists(atPath: old.path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: mid.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: fresh.path))
    }

    func testEnsureReturnsReadyWhenCachedAndIdleWhenCheckOnly() throws {
        let tmp = FileManager.default.temporaryDirectory.appendingPathComponent("review-ensure-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tmp) }
        let origin = URL(string: "https://studio.example.com")!
        let target = "/api/review/assets/a1/v/1/play?c=100"
        let cache = ReviewCache()

        XCTAssertEqual(
            cache.ensure(accountFolder: tmp, origin: origin, target: target, expectedBytes: 10, cookies: [], checkOnly: true),
            .idle
        )

        let dest = ReviewCache.file(in: tmp, target: target)
        try FileManager.default.createDirectory(at: dest.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data(repeating: 7, count: 32).write(to: dest)

        XCTAssertEqual(
            cache.ensure(accountFolder: tmp, origin: origin, target: target, expectedBytes: 32, cookies: [], checkOnly: true),
            .ready(path: dest.path)
        )
    }

    func testAcceptsOnlyMp4MovContentTypesAndSweepsStalePartFiles() throws {
        XCTAssertTrue(ReviewCache.acceptsContentType("video/mp4"))
        XCTAssertTrue(ReviewCache.acceptsContentType("video/quicktime; charset=binary"))
        XCTAssertTrue(ReviewCache.acceptsContentType("application/octet-stream"))
        XCTAssertTrue(ReviewCache.acceptsContentType(nil))
        XCTAssertFalse(ReviewCache.acceptsContentType("video/webm"))
        XCTAssertFalse(ReviewCache.acceptsContentType("text/html; charset=utf-8"))
        XCTAssertFalse(ReviewCache.acceptsContentType("application/json"))

        let tmp = FileManager.default.temporaryDirectory.appendingPathComponent("review-part-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tmp) }
        try FileManager.default.createDirectory(at: tmp, withIntermediateDirectories: true)

        let stalePart = tmp.appendingPathComponent("dl-stale.mp4.part")
        let activePart = tmp.appendingPathComponent("dl-active.mp4.part")
        let freshPart = tmp.appendingPathComponent("dl-fresh.mp4.part")
        try Data(repeating: 1, count: 50).write(to: stalePart)
        try Data(repeating: 2, count: 50).write(to: activePart)
        try Data(repeating: 3, count: 50).write(to: freshPart)
        try FileManager.default.setAttributes([.modificationDate: Date(timeIntervalSinceNow: -1200)], ofItemAtPath: stalePart.path)
        try FileManager.default.setAttributes([.modificationDate: Date(timeIntervalSinceNow: -1200)], ofItemAtPath: activePart.path)
        try FileManager.default.setAttributes([.modificationDate: Date(timeIntervalSinceNow: -30)], ofItemAtPath: freshPart.path)

        XCTAssertTrue(ReviewCache.makeRoom(in: tmp, needed: 0, floor: 0, cap: 10_000, activePart: activePart, free: { _ in 10_000 }))
        XCTAssertFalse(FileManager.default.fileExists(atPath: stalePart.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: activePart.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: freshPart.path))
    }
}
