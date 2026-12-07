import Foundation
import XCTest
@testable import CreatorToolsetMac

final class NativeEditorMediaTests: XCTestCase {
    private func tempDir() -> URL {
        let dir = testFolder("native-editor-media")
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }
        return dir
    }

    func testParseCardEditFileAcceptsValidPathsAndRejectsTraversal() {
        let valid: [(String, String, String, String)] = [
            ("cards/v1/c1.mp4", "v1", "c1", "mp4"),
            ("cards/v9/c24.webm", "v9", "c24", "webm"),
            ("cards/m1/c9.mp4", "m1", "c9", "mp4"),
            ("cards/m99/c10.webm", "m99", "c10", "webm"),
            ("cards/m12/c19.mp4", "m12", "c19", "mp4"),
            ("cards/v2/c20.webm", "v2", "c20", "webm"),
        ]
        for (input, variant, card, ext) in valid {
            let parsed = NativeEditorMedia.parseCardEditFile(input)
            XCTAssertEqual(parsed?.variant, variant, input)
            XCTAssertEqual(parsed?.card, card, input)
            XCTAssertEqual(parsed?.ext, ext, input)
        }

        let invalid = [
            "",
            "title-card.png",
            "cards/v0/c1.mp4",
            "cards/v10/c1.mp4",
            "cards/m0/c1.mp4",
            "cards/m01/c1.mp4",
            "cards/m100/c1.mp4",
            "cards/v1/c0.mp4",
            "cards/v1/c01.mp4",
            "cards/v1/c25.mp4",
            "cards/v1/c99.mp4",
            "cards/v1/c1.mov",
            "cards/v1/c1.png",
            "cards/v1/c1.mp4\n",
            "/cards/v1/c1.mp4",
            "cards//v1/c1.mp4",
            "cards/../v1/c1.mp4",
            "cards/v1/../c1.mp4",
            "cards/v1/c1.mp4/extra",
            "cards/v1/c1.tar.mp4",
            "other/v1/c1.mp4",
        ]
        for bad in invalid {
            XCTAssertNil(NativeEditorMedia.parseCardEditFile(bad), "expected nil for \(bad.debugDescription)")
        }
    }

    func testEditCardCacheKeyIncludesRevisionForCacheBusting() {
        let base = NativeEditorMedia.editCardCacheKey(editId: "ed_1", file: "cards/v1/c1.webm")
        let nilRev = NativeEditorMedia.editCardCacheKey(editId: "ed_1", file: "cards/v1/c1.webm", rev: nil)
        let zeroRev = NativeEditorMedia.editCardCacheKey(editId: "ed_1", file: "cards/v1/c1.webm", rev: 0)
        let negRev = NativeEditorMedia.editCardCacheKey(editId: "ed_1", file: "cards/v1/c1.webm", rev: -1)
        let rev1 = NativeEditorMedia.editCardCacheKey(editId: "ed_1", file: "cards/v1/c1.webm", rev: 1)
        let rev2 = NativeEditorMedia.editCardCacheKey(editId: "ed_1", file: "cards/v1/c1.webm", rev: 2)

        XCTAssertEqual(base, nilRev)
        XCTAssertEqual(base, zeroRev)
        XCTAssertEqual(base, negRev)
        XCTAssertNotEqual(base, rev1)
        XCTAssertNotEqual(rev1, rev2)
        XCTAssertTrue(NativeEditorMedia.isValidVersionID(rev1))
        XCTAssertTrue(NativeEditorMedia.isValidVersionID(rev2))
    }

    func testResolveSourceDownloadsCardClipEndpointAndBustsCacheOnRev() async throws {
        let dir = tempDir()
        let cacheRoot = dir.appendingPathComponent("cache", isDirectory: true)
        let proxyDir = dir.appendingPathComponent("proxies", isDirectory: true)
        try FileManager.default.createDirectory(at: proxyDir, withIntermediateDirectories: true)
        let places = Places(diskList: { [] }, lookup: { _ in true })

        let fake = FakeSite()
        let cookie = try XCTUnwrap(HTTPCookie(properties: [
            .domain: "127.0.0.1",
            .path: "/",
            .name: "ct_session",
            .value: "sess_cards_1",
        ]))
        let site = Site(base: fake.url, cookies: [cookie])

        let mp4Bytes = Data(repeating: 0x11, count: 256)
        let webmV1Bytes = Data([0x1A, 0x45, 0xDF, 0xA3]) + Data(repeating: 0x22, count: 252)
        let webmV2Bytes = Data([0x1A, 0x45, 0xDF, 0xA3]) + Data(repeating: 0x33, count: 252)

        fake.bytes = { req in
            switch req.path {
            case "/api/editor/ed_1/cards/v1/c1/clip": return mp4Bytes
            case "/api/editor/ed_1/cards/m2/c12/clip?r=1": return webmV1Bytes
            case "/api/editor/ed_1/cards/m2/c12/clip?r=2": return webmV2Bytes
            default: return nil
            }
        }

        // 1. Opaque MP4 card (no rev), including server-stamped versionId: "card-c1", resolves via /api/editor/<editId>/cards/<variant>/<card>/clip (not /api/library/media/card-c1/play)
        let mp4Path = await NativeEditorMedia.resolveSource(
            key: "card-c1",
            source: ["versionId": "card-c1", "file": "cards/v1/c1.mp4", "mediaKind": "video"],
            site: site,
            editId: "ed_1",
            cacheRoot: cacheRoot,
            places: places,
            proxyFolder: proxyDir.path
        )
        let resolvedMP4 = try XCTUnwrap(mp4Path)
        XCTAssertTrue(resolvedMP4.hasSuffix(".mp4"), resolvedMP4)
        XCTAssertEqual(try Data(contentsOf: URL(fileURLWithPath: resolvedMP4)), mp4Bytes)
        XCTAssertEqual(fake.requests.map(\.path), ["/api/editor/ed_1/cards/v1/c1/clip"])

        // Re-resolving hits disk cache with zero new HTTP requests
        let cachedMP4 = await NativeEditorMedia.resolveSource(
            key: "card_v1_c1",
            source: ["file": "cards/v1/c1.mp4", "mediaKind": "video"],
            site: site,
            editId: "ed_1",
            cacheRoot: cacheRoot,
            places: places,
            proxyFolder: proxyDir.path
        )
        XCTAssertEqual(cachedMP4, resolvedMP4)
        XCTAssertEqual(fake.requests.count, 1)

        // 2. Transparent WebM card with rev=1 requests ?r=1 and keeps .webm fallback extension
        let webm1 = await NativeEditorMedia.resolveSource(
            key: "card_m2_c12",
            source: ["file": "cards/m2/c12.webm", "mediaKind": "video", "alpha": true, "rev": 1],
            site: site,
            editId: "ed_1",
            cacheRoot: cacheRoot,
            places: places,
            proxyFolder: proxyDir.path
        )
        let resolvedWebM1 = try XCTUnwrap(webm1)
        XCTAssertTrue(resolvedWebM1.hasSuffix(".webm"), resolvedWebM1)
        XCTAssertEqual(try Data(contentsOf: URL(fileURLWithPath: resolvedWebM1)), webmV1Bytes)
        XCTAssertEqual(fake.requests.last?.path, "/api/editor/ed_1/cards/m2/c12/clip?r=1")

        // 3. Redrawn card with rev=2 busts disk cache and downloads fresh bytes from ?r=2
        let webm2 = await NativeEditorMedia.resolveSource(
            key: "card_m2_c12",
            source: ["file": "cards/m2/c12.webm", "mediaKind": "video", "alpha": true, "rev": 2],
            site: site,
            editId: "ed_1",
            cacheRoot: cacheRoot,
            places: places,
            proxyFolder: proxyDir.path
        )
        let resolvedWebM2 = try XCTUnwrap(webm2)
        XCTAssertNotEqual(resolvedWebM2, resolvedWebM1)
        XCTAssertTrue(resolvedWebM2.hasSuffix(".webm"), resolvedWebM2)
        XCTAssertEqual(try Data(contentsOf: URL(fileURLWithPath: resolvedWebM2)), webmV2Bytes)
        XCTAssertEqual(fake.requests.last?.path, "/api/editor/ed_1/cards/m2/c12/clip?r=2")

        // 4. Invalid / traversal paths return nil without making any HTTP request
        let reqCountBefore = fake.requests.count
        let rejected = await NativeEditorMedia.resolveSource(
            key: "evil",
            source: ["file": "cards/v1/../c1.mp4", "mediaKind": "video"],
            site: site,
            editId: "ed_1",
            cacheRoot: cacheRoot,
            places: places,
            proxyFolder: proxyDir.path
        )
        XCTAssertNil(rejected)
        XCTAssertEqual(fake.requests.count, reqCountBefore)
    }

    func testResolveSourceReturnsNilAndLeavesNoCacheFilesOnCardClip404And500() async throws {
        let dir = tempDir()
        let cacheRoot = dir.appendingPathComponent("cache", isDirectory: true)
        let proxyDir = dir.appendingPathComponent("proxies", isDirectory: true)
        try FileManager.default.createDirectory(at: proxyDir, withIntermediateDirectories: true)
        let places = Places(diskList: { [] }, lookup: { _ in true })

        let fake = FakeSite()
        fake.answer = { req in
            switch req.path {
            case "/api/editor/ed_1/cards/v1/c1/clip":
                return (404, #"{"error":"Not found"}"#)
            case "/api/editor/ed_1/cards/m2/c2/clip?r=3":
                return (500, #"{"error":"Server error"}"#)
            default:
                return (200, "{}")
            }
        }
        let cookie = try XCTUnwrap(HTTPCookie(properties: [
            .domain: "127.0.0.1",
            .path: "/",
            .name: "ct_session",
            .value: "sess_cards_err",
        ]))
        let site = Site(base: fake.url, cookies: [cookie])

        let notFound = await NativeEditorMedia.resolveSource(
            key: "card-c1",
            source: ["file": "cards/v1/c1.mp4", "mediaKind": "video"],
            site: site,
            editId: "ed_1",
            cacheRoot: cacheRoot,
            places: places,
            proxyFolder: proxyDir.path
        )
        XCTAssertNil(notFound)

        let serverError = await NativeEditorMedia.resolveSource(
            key: "card-c2",
            source: ["file": "cards/m2/c2.webm", "mediaKind": "video", "alpha": true, "rev": 3],
            site: site,
            editId: "ed_1",
            cacheRoot: cacheRoot,
            places: places,
            proxyFolder: proxyDir.path
        )
        XCTAssertNil(serverError)

        XCTAssertEqual(
            fake.requests.map(\.path),
            ["/api/editor/ed_1/cards/v1/c1/clip", "/api/editor/ed_1/cards/m2/c2/clip?r=3"]
        )

        let cacheDir = NativeEditorMedia.cacheDirectory(for: fake.url, cacheRoot: cacheRoot)
        let entries = (try? FileManager.default.contentsOfDirectory(atPath: cacheDir.path)) ?? []
        XCTAssertTrue(entries.isEmpty, "HTTP 404/500 must leave zero cached or .part files, found \(entries)")
    }

    func testResolveSourcePrefersCachedOriginalBeforeProxyAndDownload() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("native-media-orig-\(UUID().uuidString)")
        let cacheRoot = root.appendingPathComponent("cache", isDirectory: true)
        let proxyDir = root.appendingPathComponent("proxy", isDirectory: true)
        try FileManager.default.createDirectory(at: proxyDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }

        let realProxyDir = try XCTUnwrap(MediaFiles.realPath(proxyDir.path))
        let mp4Header = Data([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6D, 0x70, 0x34, 0x32])
        let origFile = URL(fileURLWithPath: realProxyDir).appendingPathComponent("ver_off1.original")
        let proxyFile = URL(fileURLWithPath: realProxyDir).appendingPathComponent("ver_off1.mp4")
        try mp4Header.write(to: origFile)
        try mp4Header.write(to: proxyFile)

        let fake = FakeSite()
        fake.answer = { _ in (500, "{}") }
        let site = Site(base: fake.url, cookies: [])
        let places = Places(diskList: { [] }, lookup: { _ in true })

        let resolved = await NativeEditorMedia.resolveSourceMedia(
            key: "ver_off1",
            source: ["mediaKind": "video"],
            site: site,
            cacheRoot: cacheRoot,
            places: places,
            proxyFolder: realProxyDir
        )
        XCTAssertEqual(resolved?.filePath, origFile.path)
        XCTAssertEqual(resolved?.proxyPath, proxyFile.path)
        XCTAssertTrue(fake.requests.isEmpty, "Cached offline original must resolve locally with zero HTTP requests")
    }

    func testResolveThumbReusesSharedThumbCacheBeforeDownloading() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("native-thumb-shared-\(UUID().uuidString)")
        let cacheRoot = root.appendingPathComponent("cache", isDirectory: true)
        let thumbDir = root.appendingPathComponent("thumbs", isDirectory: true)
        let account = root.appendingPathComponent("proxies/alice", isDirectory: true).path
        defer { try? FileManager.default.removeItem(at: root) }

        let fake = FakeSite()
        fake.answer = { _ in (500, "{}") }
        let site = Site(base: fake.url, cookies: [])
        let origin = try XCTUnwrap(ThumbCache.origin(site.base))
        let shared = ThumbCache.file(in: thumbDir, origin: origin, account: account, target: "/api/library/media/ver_t1/thumb")
        try ThumbCache.write(Data([0xFF, 0xD8, 0xFF, 0xD9]), to: shared)

        let resolved = await NativeEditorMedia.resolveThumb(
            versionId: "ver_t1",
            site: site,
            cacheRoot: cacheRoot,
            thumbCacheDir: thumbDir,
            proxyFolder: account
        )
        XCTAssertEqual(resolved, shared.path)
        XCTAssertTrue(fake.requests.isEmpty, "Shared ThumbCache hit must not make any HTTP request")
    }
}
