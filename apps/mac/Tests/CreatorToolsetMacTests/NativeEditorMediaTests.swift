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

    func testParseBakedEditFileAcceptsValidPathsAndRejectsTraversal() {
        let valid: [(String, String, String, String)] = [
            ("baked/v1/effect_1.webm", "v1", "effect_1.webm", "webm"),
            ("baked/v9/scene-1.mp4", "v9", "scene-1.mp4", "mp4"),
            ("baked/m12/voice_stem.wav", "m12", "voice_stem.wav", "wav"),
        ]
        for (input, variant, filename, ext) in valid {
            let parsed = NativeEditorMedia.parseBakedEditFile(input)
            XCTAssertEqual(parsed?.variant, variant, input)
            XCTAssertEqual(parsed?.filename, filename, input)
            XCTAssertEqual(parsed?.ext, ext, input)
        }

        let invalid = [
            "",
            "baked/v0/a.mp4",
            "baked/v10/a.mp4",
            "baked/v1/.hidden.mp4",
            "baked/v1/..secret.mp4",
            "baked/v1/sub/a.mp4",
            "baked/v1/a.mov",
            "baked/v1/.mp4",
            "cards/v1/c1.mp4",
        ]
        for bad in invalid {
            XCTAssertNil(NativeEditorMedia.parseBakedEditFile(bad), "expected nil for \(bad.debugDescription)")
        }
    }

    func testResolveSourceDownloadsBakedLayerClipsAndCachesLocally() async throws {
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
            .value: "sess_baked_1",
        ]))
        let site = Site(base: fake.url, cookies: [cookie])

        let webmBytes = Data([0x1A, 0x45, 0xDF, 0xA3]) + Data(repeating: 0x44, count: 124)
        let wavBytes = Data("RIFF".utf8) + Data(repeating: 0x55, count: 124)
        fake.bytes = { req in
            switch req.path {
            case "/api/editor/ed_9/baked/v1/effect_1.webm": return webmBytes
            case "/api/editor/ed_9/baked/v1/voice_1.wav": return wavBytes
            default: return nil
            }
        }

        let rawWebmPath = await NativeEditorMedia.resolveSource(
            key: "b1",
            source: ["versionId": "b1", "file": "baked/v1/effect_1.webm", "mediaKind": "video"],
            site: site,
            editId: "ed_9",
            cacheRoot: cacheRoot,
            places: places,
            proxyFolder: proxyDir.path
        )
        let webmPath = try XCTUnwrap(rawWebmPath)
        XCTAssertTrue(webmPath.hasSuffix(".webm"), webmPath)
        XCTAssertEqual(try Data(contentsOf: URL(fileURLWithPath: webmPath)), webmBytes)

        let rawWavPath = await NativeEditorMedia.resolveSource(
            key: "b2",
            source: ["versionId": "b2", "file": "baked/v1/voice_1.wav", "mediaKind": "audio"],
            site: site,
            editId: "ed_9",
            cacheRoot: cacheRoot,
            places: places,
            proxyFolder: proxyDir.path
        )
        let wavPath = try XCTUnwrap(rawWavPath)
        XCTAssertTrue(wavPath.hasSuffix(".wav"), wavPath)
        XCTAssertEqual(try Data(contentsOf: URL(fileURLWithPath: wavPath)), wavBytes)

        XCTAssertEqual(
            fake.requests.map(\.path),
            ["/api/editor/ed_9/baked/v1/effect_1.webm", "/api/editor/ed_9/baked/v1/voice_1.wav"]
        )

        // Second lookup hits disk cache with zero new HTTP requests
        let cached = await NativeEditorMedia.resolveSource(
            key: "b1",
            source: ["versionId": "b1", "file": "baked/v1/effect_1.webm", "mediaKind": "video"],
            site: site,
            editId: "ed_9",
            cacheRoot: cacheRoot,
            places: places,
            proxyFolder: proxyDir.path
        )
        XCTAssertEqual(cached, webmPath)
        XCTAssertEqual(fake.requests.count, 2)
    }

    func testResolveSourceInvalidatesBakedCacheWhenRevChanges() async throws {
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
            .value: "sess_baked_rev",
        ]))
        let site = Site(base: fake.url, cookies: [cookie])

        let v1Bytes = Data("ftypmp42".utf8) + Data(repeating: 0x11, count: 120)
        let v2Bytes = Data("ftypmp42".utf8) + Data(repeating: 0x22, count: 120)
        fake.bytes = { req in
            switch req.path {
            case "/api/editor/ed_10/baked/v1/scene_1.mp4?r=a1b2c3d4e5f6": return v1Bytes
            case "/api/editor/ed_10/baked/v1/scene_1.mp4?r=ff0011223344": return v2Bytes
            default: return nil
            }
        }

        // First fetch downloads rev a1b2c3d4e5f6
        let rawPath1 = await NativeEditorMedia.resolveSource(
            key: "b1",
            source: ["versionId": "b1", "file": "baked/v1/scene_1.mp4", "rev": "a1b2c3d4e5f6", "mediaKind": "video"],
            site: site,
            editId: "ed_10",
            cacheRoot: cacheRoot,
            places: places,
            proxyFolder: proxyDir.path
        )
        let path1 = try XCTUnwrap(rawPath1)
        XCTAssertEqual(try Data(contentsOf: URL(fileURLWithPath: path1)), v1Bytes)
        XCTAssertEqual(fake.requests.count, 1)

        // Same rev hits disk cache with 0 extra HTTP requests
        let rawCached1 = await NativeEditorMedia.resolveSource(
            key: "b1",
            source: ["versionId": "b1", "file": "baked/v1/scene_1.mp4", "rev": "a1b2c3d4e5f6", "mediaKind": "video"],
            site: site,
            editId: "ed_10",
            cacheRoot: cacheRoot,
            places: places,
            proxyFolder: proxyDir.path
        )
        let cached1 = try XCTUnwrap(rawCached1)
        XCTAssertEqual(cached1, path1)
        XCTAssertEqual(fake.requests.count, 1)

        // Changed rev after re-materialization fetches fresh bytes (1 new HTTP request) and returns updated content
        let rawPath2 = await NativeEditorMedia.resolveSource(
            key: "b1",
            source: ["versionId": "b1", "file": "baked/v1/scene_1.mp4", "rev": "ff0011223344", "mediaKind": "video"],
            site: site,
            editId: "ed_10",
            cacheRoot: cacheRoot,
            places: places,
            proxyFolder: proxyDir.path
        )
        let path2 = try XCTUnwrap(rawPath2)
        XCTAssertNotEqual(path2, path1)
        XCTAssertEqual(try Data(contentsOf: URL(fileURLWithPath: path2)), v2Bytes)
        XCTAssertEqual(fake.requests.count, 2)
        XCTAssertEqual(
            fake.requests.map(\.path),
            [
                "/api/editor/ed_10/baked/v1/scene_1.mp4?r=a1b2c3d4e5f6",
                "/api/editor/ed_10/baked/v1/scene_1.mp4?r=ff0011223344",
            ]
        )
    }
}
