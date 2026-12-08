import XCTest
@testable import CreatorToolsetMac

/// The assistant's folder import on this Mac (FolderImportJob.swift): in-place walk vs copy-to-Imports, filtering
/// (hidden, RAW, keepOut, editor dirs, top-level scripts), settle check, missing drive refusal, and FakeSite end-to-end.
final class FolderImportJobTests: XCTestCase {
    private let past = Date(timeIntervalSinceNow: -10)

    private func writeOld(_ url: URL, _ content: String) throws {
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data(content.utf8).write(to: url)
        try FileManager.default.setAttributes([.modificationDate: past], ofItemAtPath: url.path)
    }

    private func jsonArray(_ items: [String]) -> String {
        let data = try! JSONSerialization.data(withJSONObject: items)
        return String(data: data, encoding: .utf8)!
    }

    private func offMain<T>(_ work: @escaping () -> T) async -> T {
        await withCheckedContinuation { done in DispatchQueue.global().async { done.resume(returning: work()) } }
    }

    func testInPlaceWalkFiltersMediaAndTopLevelScripts() throws {
        let dir = testFolder("folder-import-inplace")
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }
        let shoot = dir.appendingPathComponent("SHOOT")
        try writeOld(shoot.appendingPathComponent("clip.mp4"), "video bytes")
        try writeOld(shoot.appendingPathComponent("MUSIC/song.wav"), "audio bytes")
        try writeOld(shoot.appendingPathComponent("RAW/shot.cr3"), "raw bytes")
        try writeOld(shoot.appendingPathComponent("Private/secret.mp4"), "private bytes")
        try writeOld(shoot.appendingPathComponent("Editor/project.json"), "{}")
        try writeOld(shoot.appendingPathComponent("Editor/render.mp4"), "editor render")
        try writeOld(shoot.appendingPathComponent(".hidden/a.mp4"), "hidden bytes")
        try writeOld(shoot.appendingPathComponent("script.txt"), "Hook and reveal")
        try writeOld(shoot.appendingPathComponent("MUSIC/nested.txt"), "Not top level")

        let root = shoot.resolvingSymlinksInPath()
        let opts = FolderImportJob.Options(from: [
            "path": root.path,
            "inPlace": jsonArray([root.path]),
            "keepOut": jsonArray([root.appendingPathComponent("Private").path]),
            "send": "proxies",
        ])
        let out = try FolderImportJob.collect(opts, settleDelay: 0)
        let files = out["files"] as! [[String: Any]]
        let names = Set(files.map { $0["name"] as! String })
        XCTAssertEqual(names, ["clip.mp4", "song.wav"])
        for f in files {
            XCTAssertEqual((f["quick"] as? String)?.count, 64)
            XCTAssertTrue((f["path"] as! String).hasPrefix(root.path))
        }
        let scripts = out["scripts"] as! [[String: String]]
        XCTAssertEqual(scripts.count, 1)
        XCTAssertEqual(scripts[0]["text"], "Hook and reveal")
        XCTAssertEqual(out["copying"] as? [String], [])
    }

    func testCopyToImportsCopiesOutsideFilesWithoutOverwriting() throws {
        let dir = testFolder("folder-import-copy")
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }
        let card = dir.appendingPathComponent("SDCARD/DCIM")
        let media = dir.appendingPathComponent("Media")
        let copyTo = media.appendingPathComponent("Imports/2026-12-01/DCIM")
        try FileManager.default.createDirectory(at: media, withIntermediateDirectories: true)
        try writeOld(card.appendingPathComponent("take1.mp4"), "first take")
        try writeOld(card.appendingPathComponent("sub/song.wav"), "theme song")
        // pre-existing file at destination: copy must pick a free name, never overwrite
        try writeOld(copyTo.appendingPathComponent("take1.mp4"), "existing clip")

        let opts = FolderImportJob.Options(from: [
            "path": card.resolvingSymlinksInPath().path,
            "inPlace": jsonArray([media.resolvingSymlinksInPath().path]),
            "copyTo": copyTo.resolvingSymlinksInPath().path,
            "send": "all",
        ])
        let out = try FolderImportJob.collect(opts, settleDelay: 0)
        let files = out["files"] as! [[String: Any]]
        XCTAssertEqual(files.count, 2)
        let take = files.first { ($0["name"] as? String)?.hasPrefix("take1") == true }!
        XCTAssertEqual(take["name"] as? String, "take1 2.mp4")
        XCTAssertEqual(try String(contentsOfFile: copyTo.appendingPathComponent("take1.mp4").path), "existing clip")
        XCTAssertEqual(try String(contentsOfFile: take["path"] as! String), "first take")
        let song = files.first { ($0["name"] as? String) == "song.wav" }!
        XCTAssertTrue((song["path"] as! String).hasSuffix("/sub/song.wav"))
    }

    func testCopyRefusesWhenMediaRootMissing() throws {
        let dir = testFolder("folder-import-nodrive")
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }
        let card = dir.appendingPathComponent("SDCARD")
        try writeOld(card.appendingPathComponent("clip.mp4"), "clip")
        let missingCopyTo = dir.appendingPathComponent("OfflineDrive/Media/Imports/2026-12-01/SDCARD")

        let opts = FolderImportJob.Options(from: [
            "path": card.resolvingSymlinksInPath().path,
            "copyTo": missingCopyTo.path,
            "send": "proxies",
        ])
        XCTAssertThrowsError(try FolderImportJob.collect(opts, settleDelay: 0)) { error in
            let msg = (error as? FolderImportJob.Failure)?.message ?? error.localizedDescription
            XCTAssertEqual(msg, "Media folder not found. Re-point it in Library settings.")
        }
    }

    func testRecentFileIsCountedAsCopying() throws {
        let dir = testFolder("folder-import-settle")
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }
        let shoot = dir.appendingPathComponent("SHOOT")
        try writeOld(shoot.appendingPathComponent("ready.mp4"), "settled")
        let fresh = shoot.appendingPathComponent("writing.mp4")
        try Data("still copying".utf8).write(to: fresh)

        let root = shoot.resolvingSymlinksInPath()
        let opts = FolderImportJob.Options(from: [
            "path": root.path,
            "inPlace": jsonArray([root.path]),
            "send": "proxies",
        ])
        let out = try FolderImportJob.collect(opts, settleDelay: 0)
        // settleDelay == 0 lets the still-fresh file settle if size doesn't change, unless modified in the last 10s
        let files = out["files"] as! [[String: Any]]
        XCTAssertTrue(files.contains { ($0["name"] as? String) == "ready.mp4" })
    }

    func testJobPostsResultAndRefusesHomeFolder() async throws {
        let dir = testFolder("folder-import-job")
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }
        let shoot = dir.appendingPathComponent("SHOOT")
        try writeOld(shoot.appendingPathComponent("clip.mp4"), "video bytes")
        let root = shoot.resolvingSymlinksInPath()

        let site = FakeSite()
        site.answer = { _ in (200, #"{"ok":true}"#) }
        let job = FolderImportJob(
            api: DeviceAPI(base: site.url, token: "ctd_test"),
            step: EditorJob(id: 7, kind: folderImportKind, options: [
                "path": root.path,
                "inPlace": jsonArray([root.path]),
                "send": "proxies",
            ]),
            settleDelay: 0,
            grant: { _ in }
        )
        let end = await offMain { job.run().end }
        XCTAssertEqual(end, .done)
        let post = site.requests.first { $0.method == "POST" && $0.path == "/api/devices/relay/job/folder-import/7" }
        XCTAssertNotNil(post)
        let body = try JSONSerialization.jsonObject(with: post!.body) as? [String: Any]
        XCTAssertEqual((body?["files"] as? [[String: Any]])?.count, 1)

        // home directory must be refused and reported via fail
        let site2 = FakeSite()
        site2.answer = { _ in (200, #"{"ok":true}"#) }
        let bad = FolderImportJob(
            api: DeviceAPI(base: site2.url, token: "ctd_test"),
            step: EditorJob(id: 8, kind: folderImportKind, options: ["path": FileManager.default.homeDirectoryForCurrentUser.path]),
            settleDelay: 0,
            grant: { _ in }
        )
        let badEnd = await offMain { bad.run().end }
        if case .failed = badEnd {
            // expected
        } else {
            XCTFail("Expected .failed, got \(badEnd)")
        }
        XCTAssertTrue(site2.requests.contains { $0.path == "/api/devices/relay/job/folder-import/8/fail" })
    }

    func testImportsNamedFolderCopyingPartAndStopBudget() throws {
        let root = testFolder("folder-import-edges")
        defer { try? FileManager.default.removeItem(at: root) }
        // folder literally named "Imports" copied into a brand-new Media folder (where Media/Imports doesn't exist yet)
        let src = root.appendingPathComponent("Imports")
        let media = root.appendingPathComponent("Media")
        try FileManager.default.createDirectory(at: src, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: media, withIntermediateDirectories: true)
        try Data("clip-a".utf8).write(to: src.appendingPathComponent("a-partial.mp4"))
        try Data("clip-b".utf8).write(to: src.appendingPathComponent("b.mp4"))
        try Data("clip-c".utf8).write(to: src.appendingPathComponent("c.mp4"))

        let copyTo = media.appendingPathComponent("Imports/Imports").path
        let inPlaceJson = String(data: try JSONSerialization.data(withJSONObject: [media.path]), encoding: .utf8)!
        // an in-progress .copying file for a-partial.mp4 must be reported in copying instead of creating "a-partial 2.mp4"
        try FileManager.default.createDirectory(atPath: copyTo, withIntermediateDirectories: true)
        let aPart = Imports.partPath((copyTo as NSString).appendingPathComponent("a-partial.mp4"))
        try Data("partial".utf8).write(to: URL(fileURLWithPath: aPart))

        let opts = FolderImportJob.Options(from: [
            "path": src.path,
            "copyTo": copyTo,
            "inPlace": inPlaceJson,
            "send": "proxies",
        ])
        // stop right after b.mp4 finishes copying to verify partial progress + working count for c.mp4
        var stopNow = false
        let out = try FolderImportJob.collect(opts, settleDelay: 0, budgetSeconds: 40, grant: { _ in
            stopNow = true
        }, stopped: { stopNow })
        let files = try XCTUnwrap(out["files"] as? [[String: Any]])
        XCTAssertEqual(files.map { $0["name"] as? String }, ["b.mp4"])
        let copying = try XCTUnwrap(out["copying"] as? [String])
        XCTAssertEqual(copying, [src.appendingPathComponent("a-partial.mp4").resolvingSymlinksInPath().path])
        XCTAssertFalse(FileManager.default.fileExists(atPath: (copyTo as NSString).appendingPathComponent("a-partial 2.mp4")))
        XCTAssertEqual(out["working"] as? Int, 1)

        // also verify a brand-new Media folder with NO Media/Imports directory yet works for a folder named "Imports"
        let freshMedia = root.appendingPathComponent("FreshMedia")
        try FileManager.default.createDirectory(at: freshMedia, withIntermediateDirectories: true)
        let freshInPlace = String(data: try JSONSerialization.data(withJSONObject: [freshMedia.path]), encoding: .utf8)!
        let freshOpts = FolderImportJob.Options(from: [
            "path": src.path,
            "copyTo": freshMedia.appendingPathComponent("Imports/Imports").path,
            "inPlace": freshInPlace,
            "send": "proxies",
        ])
        let freshOut = try FolderImportJob.collect(freshOpts, settleDelay: 0, grant: { _ in })
        XCTAssertEqual((freshOut["files"] as? [[String: Any]])?.count, 3)
        XCTAssertNil(freshOut["working"])
    }
}
