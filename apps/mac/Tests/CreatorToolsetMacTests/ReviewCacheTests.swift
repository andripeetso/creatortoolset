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
        try FileManager.default.setAttributes([.modificationDate: Date(timeIntervalSinceNow: -(ReviewCache.stalePartAge + 60))], ofItemAtPath: stalePart.path)
        try FileManager.default.setAttributes([.modificationDate: Date(timeIntervalSinceNow: -(ReviewCache.stalePartAge + 60))], ofItemAtPath: activePart.path)
        try FileManager.default.setAttributes([.modificationDate: Date(timeIntervalSinceNow: -30)], ofItemAtPath: freshPart.path)

        XCTAssertTrue(ReviewCache.makeRoom(in: tmp, needed: 0, floor: 0, cap: 10_000, activeParts: [activePart], free: { _ in 10_000 }))
        XCTAssertFalse(FileManager.default.fileExists(atPath: stalePart.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: activePart.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: freshPart.path))
    }

    func testOriginalCancelsOnlyItsOwnDownloadAfterLastPlayerLeaves() throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        let origin = URL(string: "https://studio.example.com")!
        let target = "/api/review/assets/a1/v/1/play?c=1"
        let started = expectation(description: "downloading")
        let stopped = expectation(description: "cancelled")
        StubReviewProtocol.reset { proto, _ in
            proto.onStop = { stopped.fulfill() }
            started.fulfill()
        }
        defer { StubReviewProtocol.reset(nil) }
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubReviewProtocol.self]
        let cache = ReviewCache(configuration: config)
        let a = UUID(), b = UUID()
        func state(_ player: UUID? = nil, start: Bool = false) -> ReviewCache.Status {
            cache.ensure(accountFolder: folder, origin: origin, target: target, expectedBytes: 100, cookies: [], checkOnly: !start, player: player)
        }
        XCTAssertEqual(state(a, start: true), .downloading(received: 0, total: 100))
        wait(for: [started], timeout: 5)
        XCTAssertEqual(state(b), .downloading(received: 0, total: 100))
        cache.release(target: target, player: a, local: true)
        cache.release(target: target + "2", player: b, local: true)
        cache.release(target: target, player: UUID(), local: true)
        XCTAssertEqual(state(), .downloading(received: 0, total: 100))
        cache.release(target: target, player: b, local: false)
        wait(for: [stopped], timeout: 5)
        XCTAssertEqual(state(), .idle)
    }

    func testSwitchingVideosMidDownloadCleansUpCancelledPartFile() throws {
        let tmp = FileManager.default.temporaryDirectory.appendingPathComponent("review-switch-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tmp) }
        let origin = URL(string: "https://studio.example.com")!
        let targetA = "/api/review/assets/a1/v/1/play?c=1"
        let targetB = "/api/review/assets/a1/v/2/play?c=2"

        let aStarted = expectation(description: "A started streaming")
        let aStopped = expectation(description: "A cancelled")
        let payloadB = Data(repeating: 0x42, count: 64)

        StubReviewProtocol.reset { proto, req in
            let url = req.url!
            if url.path.contains("/v/1/") {
                let resp = HTTPURLResponse(
                    url: url,
                    statusCode: 200,
                    httpVersion: "HTTP/1.1",
                    headerFields: ["Content-Type": "video/mp4", "Content-Length": "100000"]
                )!
                proto.client?.urlProtocol(proto, didReceive: resp, cacheStoragePolicy: .notAllowed)
                proto.client?.urlProtocol(proto, didLoad: Data(repeating: 0x41, count: 128))
                aStarted.fulfill()
                // Hold open until cancelled when switching to targetB.
                proto.onStop = { aStopped.fulfill() }
            } else {
                let resp = HTTPURLResponse(
                    url: url,
                    statusCode: 200,
                    httpVersion: "HTTP/1.1",
                    headerFields: ["Content-Type": "video/mp4", "Content-Length": "\(payloadB.count)"]
                )!
                proto.client?.urlProtocol(proto, didReceive: resp, cacheStoragePolicy: .notAllowed)
                proto.client?.urlProtocol(proto, didLoad: payloadB)
                proto.client?.urlProtocolDidFinishLoading(proto)
            }
        }
        defer { StubReviewProtocol.reset(nil) }

        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubReviewProtocol.self]
        let cache = ReviewCache(configuration: config)

        let s1 = cache.ensure(accountFolder: tmp, origin: origin, target: targetA, expectedBytes: 100_000, cookies: [])
        if case .downloading = s1 {} else { XCTFail("expected downloading, got \(s1)") }
        wait(for: [aStarted], timeout: 5)

        // Wait briefly so task A writes its initial chunk to its `.part` file.
        let reviewsDir = tmp.appendingPathComponent(".reviews", isDirectory: true)
        let deadline = Date().addingTimeInterval(3)
        while Date() < deadline {
            let files = (try? FileManager.default.contentsOfDirectory(atPath: reviewsDir.path)) ?? []
            if files.contains(where: { $0.hasSuffix(".part") }) { break }
            Thread.sleep(forTimeInterval: 0.02)
        }

        // Switch to targetB while A is mid-download.
        _ = cache.ensure(accountFolder: tmp, origin: origin, target: targetB, expectedBytes: Int64(payloadB.count), cookies: [])
        wait(for: [aStopped], timeout: 5)

        // Wait for targetB to become ready and for all `.part` files to disappear.
        let destB = ReviewCache.file(in: tmp, target: targetB)
        let doneDeadline = Date().addingTimeInterval(5)
        while Date() < doneDeadline {
            let files = (try? FileManager.default.contentsOfDirectory(atPath: reviewsDir.path)) ?? []
            if FileManager.default.fileExists(atPath: destB.path), !files.contains(where: { $0.hasSuffix(".part") }) {
                break
            }
            Thread.sleep(forTimeInterval: 0.02)
        }

        let remaining = (try? FileManager.default.contentsOfDirectory(atPath: reviewsDir.path)) ?? []
        XCTAssertFalse(remaining.contains(where: { $0.hasSuffix(".part") }), "leaked .part files: \(remaining)")
        XCTAssertFalse(FileManager.default.fileExists(atPath: ReviewCache.file(in: tmp, target: targetA).path))
        XCTAssertEqual(try Data(contentsOf: destB), payloadB)
    }

    func testTruncatedDownloadIsRejectedAndNotSavedAsMp4() throws {
        let tmp = FileManager.default.temporaryDirectory.appendingPathComponent("review-trunc-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tmp) }
        let origin = URL(string: "https://studio.example.com")!
        let target = "/api/review/assets/a1/v/3/play?c=3"

        StubReviewProtocol.reset { proto, req in
            let resp = HTTPURLResponse(
                url: req.url!,
                statusCode: 200,
                httpVersion: "HTTP/1.1",
                headerFields: ["Content-Type": "video/mp4", "Content-Length": "100"]
            )!
            proto.client?.urlProtocol(proto, didReceive: resp, cacheStoragePolicy: .notAllowed)
            // Deliver only 40 of 100 promised bytes, then finish cleanly.
            proto.client?.urlProtocol(proto, didLoad: Data(repeating: 0x55, count: 40))
            proto.client?.urlProtocolDidFinishLoading(proto)
        }
        defer { StubReviewProtocol.reset(nil) }

        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubReviewProtocol.self]
        let cache = ReviewCache(configuration: config)

        _ = cache.ensure(accountFolder: tmp, origin: origin, target: target, expectedBytes: 100, cookies: [])

        let deadline = Date().addingTimeInterval(5)
        var finalStatus: ReviewCache.Status = .idle
        while Date() < deadline {
            finalStatus = cache.ensure(accountFolder: tmp, origin: origin, target: target, expectedBytes: 100, cookies: [], checkOnly: true)
            if case .error = finalStatus { break }
            Thread.sleep(forTimeInterval: 0.02)
        }

        XCTAssertEqual(finalStatus, .error("incomplete download"))
        XCTAssertFalse(FileManager.default.fileExists(atPath: ReviewCache.file(in: tmp, target: target).path))
        let reviewsDir = tmp.appendingPathComponent(".reviews", isDirectory: true)
        let remaining = (try? FileManager.default.contentsOfDirectory(atPath: reviewsDir.path)) ?? []
        XCTAssertFalse(remaining.contains(where: { $0.hasSuffix(".part") }), "leaked .part: \(remaining)")
    }

    func testResumablePartFileResumesWith206RangeAfterSwitch() throws {
        let tmp = FileManager.default.temporaryDirectory.appendingPathComponent("review-resume-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tmp) }
        let origin = URL(string: "https://studio.example.com")!
        let targetA = "/api/review/assets/a1/v/10/play?c=10"
        let targetB = "/api/review/assets/a1/v/11/play?c=11"

        let fullA = Data((0..<200).map { UInt8($0 & 0xff) })
        let fullB = Data(repeating: 0x77, count: 64)
        let aFirstStarted = expectation(description: "A initial chunk sent")
        let aFirstStopped = expectation(description: "A cancelled on switch")
        let rangeLock = NSLock()
        var seenRangeOnResume: String?

        StubReviewProtocol.reset { proto, req in
            let url = req.url!
            if url.path.contains("/v/10/") {
                if let range = req.value(forHTTPHeaderField: "Range") {
                    rangeLock.withLock { seenRangeOnResume = range }
                    let tail = fullA.subdata(in: 80..<fullA.count)
                    let resp = HTTPURLResponse(
                        url: url,
                        statusCode: 206,
                        httpVersion: "HTTP/1.1",
                        headerFields: [
                            "Content-Type": "video/mp4",
                            "Accept-Ranges": "bytes",
                            "Content-Range": "bytes 80-199/200",
                            "Content-Length": "\(tail.count)",
                        ]
                    )!
                    proto.client?.urlProtocol(proto, didReceive: resp, cacheStoragePolicy: .notAllowed)
                    proto.client?.urlProtocol(proto, didLoad: tail)
                    proto.client?.urlProtocolDidFinishLoading(proto)
                } else {
                    let resp = HTTPURLResponse(
                        url: url,
                        statusCode: 200,
                        httpVersion: "HTTP/1.1",
                        headerFields: [
                            "Content-Type": "video/mp4",
                            "Accept-Ranges": "bytes",
                            "Content-Length": "\(fullA.count)",
                        ]
                    )!
                    proto.client?.urlProtocol(proto, didReceive: resp, cacheStoragePolicy: .notAllowed)
                    proto.client?.urlProtocol(proto, didLoad: fullA.subdata(in: 0..<80))
                    aFirstStarted.fulfill()
                    proto.onStop = { aFirstStopped.fulfill() }
                }
            } else {
                let resp = HTTPURLResponse(
                    url: url,
                    statusCode: 200,
                    httpVersion: "HTTP/1.1",
                    headerFields: ["Content-Type": "video/mp4", "Content-Length": "\(fullB.count)"]
                )!
                proto.client?.urlProtocol(proto, didReceive: resp, cacheStoragePolicy: .notAllowed)
                proto.client?.urlProtocol(proto, didLoad: fullB)
                proto.client?.urlProtocolDidFinishLoading(proto)
            }
        }
        defer { StubReviewProtocol.reset(nil) }

        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubReviewProtocol.self]
        let cache = ReviewCache(configuration: config)

        _ = cache.ensure(accountFolder: tmp, origin: origin, target: targetA, expectedBytes: Int64(fullA.count), cookies: [])
        wait(for: [aFirstStarted], timeout: 5)

        let destA = ReviewCache.file(in: tmp, target: targetA)
        let partA = ReviewCache.partFile(for: destA)
        let partDeadline = Date().addingTimeInterval(3)
        while Date() < partDeadline {
            if let attrs = try? FileManager.default.attributesOfItem(atPath: partA.path),
               (attrs[.size] as? NSNumber)?.intValue == 80 { break }
            Thread.sleep(forTimeInterval: 0.02)
        }

        // Switch to targetB; resumable .part for targetA should stay on disk.
        _ = cache.ensure(accountFolder: tmp, origin: origin, target: targetB, expectedBytes: Int64(fullB.count), cookies: [])
        wait(for: [aFirstStopped], timeout: 5)

        let destB = ReviewCache.file(in: tmp, target: targetB)
        let bDeadline = Date().addingTimeInterval(5)
        while Date() < bDeadline && !FileManager.default.fileExists(atPath: destB.path) {
            Thread.sleep(forTimeInterval: 0.02)
        }
        XCTAssertTrue(FileManager.default.fileExists(atPath: partA.path))

        // Switch back to targetA: must send Range: bytes=80- and assemble the exact 200-byte file.
        _ = cache.ensure(accountFolder: tmp, origin: origin, target: targetA, expectedBytes: Int64(fullA.count), cookies: [])
        let aDeadline = Date().addingTimeInterval(5)
        while Date() < aDeadline && !FileManager.default.fileExists(atPath: destA.path) {
            Thread.sleep(forTimeInterval: 0.02)
        }

        XCTAssertEqual(rangeLock.withLock { seenRangeOnResume }, "bytes=80-")
        XCTAssertEqual(try Data(contentsOf: destA), fullA)
        XCTAssertFalse(FileManager.default.fileExists(atPath: partA.path))
    }

    func testResumedDownloadChainsCapped206RangeChunksToCompletion() throws {
        let tmp = FileManager.default.temporaryDirectory.appendingPathComponent("review-capped-206-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tmp) }
        let origin = URL(string: "https://studio.example.com")!
        let target = "/api/review/assets/a1/v/12/play?c=12"
        let full = Data((0..<220).map { UInt8(($0 * 7) & 0xff) })
        let dest = ReviewCache.file(in: tmp, target: target)
        let part = ReviewCache.partFile(for: dest)
        try FileManager.default.createDirectory(at: dest.deletingLastPathComponent(), withIntermediateDirectories: true)
        try full.subdata(in: 0..<50).write(to: part)

        let rangesLock = NSLock()
        var ranges: [String] = []
        let chunkCap = 60

        StubReviewProtocol.reset { proto, req in
            let url = req.url!
            let range = req.value(forHTTPHeaderField: "Range") ?? ""
            rangesLock.withLock { ranges.append(range) }
            let start = Int(range.replacingOccurrences(of: "bytes=", with: "").replacingOccurrences(of: "-", with: "")) ?? 0
            let end = min(full.count - 1, start + chunkCap - 1)
            let slice = full.subdata(in: start..<(end + 1))
            let resp = HTTPURLResponse(
                url: url,
                statusCode: 206,
                httpVersion: "HTTP/1.1",
                headerFields: [
                    "Content-Type": "video/mp4",
                    "Accept-Ranges": "bytes",
                    "Content-Range": "bytes \(start)-\(end)/\(full.count)",
                    "Content-Length": "\(slice.count)",
                ]
            )!
            proto.client?.urlProtocol(proto, didReceive: resp, cacheStoragePolicy: .notAllowed)
            proto.client?.urlProtocol(proto, didLoad: slice)
            proto.client?.urlProtocolDidFinishLoading(proto)
        }
        defer { StubReviewProtocol.reset(nil) }

        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubReviewProtocol.self]
        let cache = ReviewCache(configuration: config)

        let status = cache.ensure(accountFolder: tmp, origin: origin, target: target, expectedBytes: Int64(full.count), cookies: [])
        if case .downloading(let received, _) = status {
            XCTAssertEqual(received, 50)
        } else {
            XCTFail("expected downloading, got \(status)")
        }

        let deadline = Date().addingTimeInterval(5)
        while Date() < deadline && !FileManager.default.fileExists(atPath: dest.path) {
            Thread.sleep(forTimeInterval: 0.02)
        }

        XCTAssertEqual(rangesLock.withLock { ranges }, ["bytes=50-", "bytes=110-", "bytes=170-"])
        XCTAssertEqual(try Data(contentsOf: dest), full)
        XCTAssertFalse(FileManager.default.fileExists(atPath: part.path))
    }

    func testNetworkDropPreservesResumablePartFileEvenBeforeHeaders() throws {
        let tmp = FileManager.default.temporaryDirectory.appendingPathComponent("review-drop-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tmp) }
        let origin = URL(string: "https://studio.example.com")!
        let target = "/api/review/assets/a1/v/13/play?c=13"
        let full = Data((0..<160).map { UInt8(($0 * 3) & 0xff) })
        let dest = ReviewCache.file(in: tmp, target: target)
        let part = ReviewCache.partFile(for: dest)
        try FileManager.default.createDirectory(at: dest.deletingLastPathComponent(), withIntermediateDirectories: true)
        try full.subdata(in: 0..<60).write(to: part)

        // First attempt fails before response headers (pre-header network drop); `.part` must stay on disk.
        StubReviewProtocol.reset { proto, _ in
            proto.client?.urlProtocol(proto, didFailWithError: URLError(.networkConnectionLost))
        }
        defer { StubReviewProtocol.reset(nil) }

        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubReviewProtocol.self]
        let cache = ReviewCache(configuration: config)

        _ = cache.ensure(accountFolder: tmp, origin: origin, target: target, expectedBytes: Int64(full.count), cookies: [])
        let errDeadline = Date().addingTimeInterval(5)
        var status: ReviewCache.Status = .idle
        while Date() < errDeadline {
            status = cache.ensure(accountFolder: tmp, origin: origin, target: target, expectedBytes: Int64(full.count), cookies: [], checkOnly: true)
            if case .error = status { break }
            Thread.sleep(forTimeInterval: 0.02)
        }
        if case .error = status {} else { XCTFail("expected error, got \(status)") }
        XCTAssertEqual(try Data(contentsOf: part), full.subdata(in: 0..<60))

        // A fresh ReviewCache instance (simulating retry after cooldown) resumes from byte 60 and completes.
        StubReviewProtocol.reset { proto, req in
            let tail = full.subdata(in: 60..<full.count)
            let resp = HTTPURLResponse(
                url: req.url!,
                statusCode: 206,
                httpVersion: "HTTP/1.1",
                headerFields: [
                    "Content-Type": "video/mp4",
                    "Accept-Ranges": "bytes",
                    "Content-Range": "bytes 60-159/160",
                    "Content-Length": "\(tail.count)",
                ]
            )!
            proto.client?.urlProtocol(proto, didReceive: resp, cacheStoragePolicy: .notAllowed)
            proto.client?.urlProtocol(proto, didLoad: tail)
            proto.client?.urlProtocolDidFinishLoading(proto)
        }
        let retryCache = ReviewCache(configuration: config)
        _ = retryCache.ensure(accountFolder: tmp, origin: origin, target: target, expectedBytes: Int64(full.count), cookies: [])
        let doneDeadline = Date().addingTimeInterval(5)
        while Date() < doneDeadline && !FileManager.default.fileExists(atPath: dest.path) {
            Thread.sleep(forTimeInterval: 0.02)
        }
        XCTAssertEqual(try Data(contentsOf: dest), full)
        XCTAssertFalse(FileManager.default.fileExists(atPath: part.path))
    }

    func testPrefetchCachesItemsInBackground() throws {
        let tmp = FileManager.default.temporaryDirectory.appendingPathComponent("review-prefetch-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tmp) }
        let origin = URL(string: "https://studio.example.com")!
        let t1 = "/api/review/assets/a1/v/21/play?c=21"
        let t2 = "/api/review/assets/a1/v/22/play?c=22"
        let body1 = Data(repeating: 0x31, count: 48)
        let body2 = Data(repeating: 0x32, count: 64)

        StubReviewProtocol.reset { proto, req in
            let url = req.url!
            let payload = url.path.contains("/v/21/") ? body1 : body2
            let resp = HTTPURLResponse(
                url: url,
                statusCode: 200,
                httpVersion: "HTTP/1.1",
                headerFields: ["Content-Type": "video/mp4", "Accept-Ranges": "bytes", "Content-Length": "\(payload.count)"]
            )!
            proto.client?.urlProtocol(proto, didReceive: resp, cacheStoragePolicy: .notAllowed)
            proto.client?.urlProtocol(proto, didLoad: payload)
            proto.client?.urlProtocolDidFinishLoading(proto)
        }
        defer { StubReviewProtocol.reset(nil) }

        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubReviewProtocol.self]
        let cache = ReviewCache(configuration: config)

        cache.prefetch(
            accountFolder: tmp,
            origin: origin,
            items: [
                // far bigger than the disk: skipped, and the ones after it still cache
                ReviewCache.PrefetchItem(target: "/api/review/assets/a1/v/20/play?c=20", expectedBytes: Int64.max / 4),
                ReviewCache.PrefetchItem(target: t1, expectedBytes: Int64(body1.count)),
                ReviewCache.PrefetchItem(target: t2, expectedBytes: Int64(body2.count)),
            ],
            cookies: []
        )

        let f1 = ReviewCache.file(in: tmp, target: t1)
        let f2 = ReviewCache.file(in: tmp, target: t2)
        let deadline = Date().addingTimeInterval(5)
        while Date() < deadline {
            if FileManager.default.fileExists(atPath: f1.path) && FileManager.default.fileExists(atPath: f2.path) {
                break
            }
            Thread.sleep(forTimeInterval: 0.02)
        }

        XCTAssertEqual(try Data(contentsOf: f1), body1)
        XCTAssertEqual(try Data(contentsOf: f2), body2)
        XCTAssertFalse(FileManager.default.fileExists(atPath: ReviewCache.file(in: tmp, target: "/api/review/assets/a1/v/20/play?c=20").path))
    }
}

private final class StubReviewProtocol: URLProtocol {
    private static let lock = NSLock()
    private static var handler: ((StubReviewProtocol, URLRequest) -> Void)?
    var onStop: (() -> Void)?

    static func reset(_ h: ((StubReviewProtocol, URLRequest) -> Void)?) {
        lock.withLock { handler = h }
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let h = Self.lock.withLock { Self.handler }
        h?(self, request)
    }

    override func stopLoading() {
        let cb = onStop
        onStop = nil
        cb?()
    }
}
