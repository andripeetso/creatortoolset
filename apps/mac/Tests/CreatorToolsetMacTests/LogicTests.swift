import Foundation
import XCTest
@testable import CreatorToolsetMac

final class LogicTests: XCTestCase {
    func testSiteAddressNeedsHttpOrHttps() {
        XCTAssertEqual(siteURL(from: " https://tools.example.com/ ")?.absoluteString, "https://tools.example.com")
        XCTAssertEqual(siteURL(from: "http://localhost:3000/x")?.absoluteString, "http://localhost:3000")
        XCTAssertNil(siteURL(from: "tools.example.com"))
        XCTAssertNil(siteURL(from: "file:///etc"))
        XCTAssertNil(siteURL(from: "http://tools.example.com"))   // the cookie goes by hand: never in clear
        XCTAssertNil(siteURL(from: "http://10.0.0.5:3000"))
    }

    func testCookiesOnlyGoToTheSiteAndItsSubdomains() {
        func cookie(_ domain: String) -> HTTPCookie {
            HTTPCookie(properties: [.domain: domain, .path: "/", .name: "cap_auth", .value: "x"])!
        }
        let site = URL(string: "https://example.com")!
        let kept = cookies(for: site, in: [cookie(".example.com"), cookie("api.example.com")])
        XCTAssertEqual(kept.map(\.domain), [".example.com"])
        XCTAssertEqual(cookies(for: site, in: [cookie("example.org"), cookie("notexample.com")]).count, 0)
    }

    func testUniqueURLNeverReplacesAFile() throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        try Data().write(to: folder.appendingPathComponent("clip.mp4"))
        XCTAssertEqual(uniqueURL(in: folder, named: "clip.mp4").lastPathComponent, "clip (2).mp4")
        XCTAssertEqual(uniqueURL(in: folder, named: "notes").lastPathComponent, "notes")
    }

    func testFirstRunShowsNothingThenOnlyNewUnreadNotes() {
        let old = note(id: "old")
        let read = note(id: "read", read: true)
        let new = note(id: "new")
        XCTAssertEqual(freshNotes([old, read, new], seen: nil).count, 0)
        XCTAssertEqual(freshNotes([old, read, new], seen: ["old"]).map(\.id), ["new"])
        XCTAssertEqual(rememberedIDs([new, old], seen: ["gone"]), ["new", "old", "gone"])
    }

    // 2026-11-20: a burst of notes (cuts filed at once, an inbox seen again) posted a banner each
    func testSeveralFreshNotesAreOneNotification() {
        XCTAssertNil(macNote([]))
        XCTAssertEqual(macNote([note(id: "a")])?.ids, ["a"])
        let cuts = (1...28).map { note(id: "c\($0)", kind: "ready", name: $0 < 3 ? "Reel" : "Cut \($0)", href: "/review/\($0)") }
        let one = macNote(cuts)
        XCTAssertEqual(one?.title, "28 videos wait for your review")
        XCTAssertEqual(one?.body, "Reel, Cut 3, Cut 4 and 24 more")
        XCTAssertEqual(one?.href, "/review")
        XCTAssertEqual(one?.ids.count, 28)
        XCTAssertEqual(macNote([note(id: "a"), note(id: "b")])?.title, "2 new notifications")
        XCTAssertEqual(macNote([note(id: "a", kind: "ready", name: "Reel")])?.title, "Reel: a new cut to review")
    }

    private func note(id: String, read: Bool? = nil, kind: String = "comment", name: String = "Launch cut", href: String = "/review/x") -> ReviewNote {
        ReviewNote(id: id, kind: kind, by: "Ada", name: name, text: nil, href: href, read: read)
    }

    func testSmallWindowGrowsToMostOfTheScreenOnce() {
        let laptop = CGRect(x: 0, y: 25, width: 1512, height: 920)
        let grown = grownWindowFrame(current: CGRect(x: 100, y: 100, width: 960, height: 640), screen: laptop)!
        XCTAssertEqual(grown.width, 1285)
        XCTAssertEqual(grown.height, 782)
        XCTAssertEqual(grown.midX, laptop.midX, accuracy: 1)
        XCTAssertNil(grownWindowFrame(current: CGRect(x: 0, y: 0, width: 1300, height: 800), screen: laptop)) // their own size stays
        let big = roomyWindowFrame(screen: CGRect(x: 0, y: 0, width: 3000, height: 1800))
        XCTAssertEqual(big.size, CGSize(width: 1440, height: 920))
    }

    func testScreenshotFitsInTwoThousandPixels() {
        XCTAssertTrue(fittedSize(width: 3024, height: 1964) == (2000, 1299))
        XCTAssertTrue(fittedSize(width: 1000, height: 4000) == (500, 2000))
        XCTAssertTrue(fittedSize(width: 1440, height: 900) == (1440, 900))   // small enough: as it is
    }

    func testIsSiteAndOriginRequireMatchingSchemeHostAndPort() {
        let httpsSite = URL(string: "https://tools.example.com")!
        XCTAssertTrue(isSite(URL(string: "https://tools.example.com/review")!, httpsSite))
        XCTAssertTrue(isSite(URL(string: "https://TOOLS.EXAMPLE.COM:443/review")!, httpsSite))
        XCTAssertFalse(isSite(URL(string: "http://tools.example.com:443/review")!, httpsSite))
        XCTAssertFalse(isSite(URL(string: "http://tools.example.com/review")!, httpsSite))
        XCTAssertFalse(isSite(URL(string: "https://tools.example.com:8443/review")!, httpsSite))
        XCTAssertFalse(isSite(URL(string: "data:text/html,hi")!, httpsSite))

        XCTAssertTrue(isSiteOrigin(scheme: "https", host: "tools.example.com", port: 0, site: httpsSite))
        XCTAssertTrue(isSiteOrigin(scheme: "https", host: "tools.example.com", port: 443, site: httpsSite))
        XCTAssertFalse(isSiteOrigin(scheme: "http", host: "tools.example.com", port: 443, site: httpsSite))
        XCTAssertFalse(isSiteOrigin(scheme: "http", host: "tools.example.com", port: 80, site: httpsSite))
        XCTAssertFalse(isSiteOrigin(scheme: "https", host: "tools.example.com", port: 8443, site: httpsSite))

        let localSite = URL(string: "http://127.0.0.1:4123")!
        XCTAssertTrue(isSiteOrigin(scheme: "http", host: "127.0.0.1", port: 4123, site: localSite))
        XCTAssertFalse(isSiteOrigin(scheme: "http", host: "127.0.0.1", port: 9999, site: localSite))
        XCTAssertFalse(isSiteOrigin(scheme: "https", host: "127.0.0.1", port: 4123, site: localSite))
    }

    func testExportSaveQueueAndCompanionCameraURL() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("ct-export-queue-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let chosen = dir.appendingPathComponent("My Take.mp4")
        let cam = dir.appendingPathComponent("My Take (camera).mp4")
        XCTAssertEqual(companionCameraURL(for: chosen), cam)

        let single = exportSaveQueue(screenName: "Demo.mp4", url: chosen, reveal: true, cameraName: nil)
        XCTAssertEqual(single, [ExportPlace(name: "Demo.mp4", url: chosen, reveal: true, revealURLs: [chosen], replace: true)])

        let pair = exportSaveQueue(screenName: "Demo.mp4", url: chosen, reveal: true, cameraName: "Demo (camera).mp4")
        XCTAssertEqual(pair, [
            ExportPlace(name: "Demo.mp4", url: chosen, reveal: false, revealURLs: [], replace: true),
            ExportPlace(name: "Demo (camera).mp4", url: cam, reveal: true, revealURLs: [chosen, cam], replace: false),
        ])

        // If a companion camera file already exists, queue a non-colliding sibling instead of overwriting it.
        try Data("old".utf8).write(to: cam)
        let cam2 = dir.appendingPathComponent("My Take (camera) (2).mp4")
        let colliding = exportSaveQueue(screenName: "Demo.mp4", url: chosen, reveal: true, cameraName: "Demo (camera).mp4")
        XCTAssertEqual(colliding, [
            ExportPlace(name: "Demo.mp4", url: chosen, reveal: false, revealURLs: [], replace: true),
            ExportPlace(name: "Demo (camera).mp4", url: cam2, reveal: true, revealURLs: [chosen, cam2], replace: false),
        ])

        let json = #"{"name":"Demo.mp4","reveal":false,"cameraName":"Demo (camera).mp4","message":"Saves both"}"#
        let req = try JSONDecoder().decode(ExportSaveRequest.self, from: Data(json.utf8))
        XCTAssertEqual(req.name, "Demo.mp4")
        XCTAssertEqual(req.reveal, false)
        XCTAssertEqual(req.cameraName, "Demo (camera).mp4")
        XCTAssertEqual(req.message, "Saves both")
        XCTAssertNil(req.dir)

        // Send to Media Library: only the server's own Imports/ takes an .mp4 with no panel, and nothing there is replaced
        let imports = dir.appendingPathComponent("Source media/Imports").path
        let waiting = dir.appendingPathComponent("Footage/Imports").path
        try FileManager.default.createDirectory(atPath: imports, withIntermediateDirectories: true)
        let places = Places(diskList: { [PlaceDisk(path: "/", key: "system")] }, lookup: { _ in true })
        let ask = { (at: String, name: String) in Imports.exportFolder(at, name: name, destinations: [imports], waiting: [waiting], places: places) }
        let into = try XCTUnwrap(ask("\(imports)/Demo", "Demo.mp4"))
        XCTAssertNil(into.error)
        XCTAssertFalse(FileManager.default.fileExists(atPath: into.folder.path), "asking makes nothing: a stopped export leaves no folder")
        XCTAssertNil(ask(dir.path, "Demo.mp4"))
        XCTAssertNil(ask("\(imports)/../Other", "Demo.mp4"))
        XCTAssertNil(ask("\(imports)/Demo", "../../Demo.mp4"))
        XCTAssertNil(ask("\(imports)/Demo", "Demo.command"), "the panel took only .mp4, so does this")
        // a Media folder not allowed on this Mac yet says so, as a copy into it does: no panel pointing somewhere else
        XCTAssertEqual(ask("\(waiting)/Demo", "Demo.mp4")?.error, "Allow Footage on this Mac in Settings → Folders first.")
        let kept = exportSaveQueue(screenName: "Demo.mp4", url: into.folder.appendingPathComponent("Demo.mp4"), reveal: false, cameraName: nil, replace: false)
        XCTAssertEqual(kept.map(\.replace), [false])
        // the folder is made with the file
        let store = ExportFileStore()
        let id = try store.open(place: kept[0])
        try store.write(id: id, data: Data("video".utf8))
        XCTAssertEqual(try String(contentsOf: store.close(id: id).url, encoding: .utf8), "video")
    }

    func testDesignExportUsesOnlyThePickedFolderAndKeepsExistingFiles() throws {
        let fm = FileManager.default
        let dir = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try fm.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: dir) }
        let folder = DesignExportFolder(url: dir)
        let store = ExportFileStore()
        XCTAssertNil(folder.place(for: "01.png", in: "previous"))
        for bad in ["../01.png", "/01.mp4", "sub/01.png", ".hidden.png", "01.command", "01\0.png"] {
            XCTAssertNil(folder.place(for: bad, in: folder.id))
        }
        for name in ["01.png", "02.mp4", "Slides.otio", "Slides.zip"] {
            let place = try XCTUnwrap(folder.place(for: name, in: folder.id))
            let id = try store.open(place: place, design: true)
            try store.write(id: id, data: Data("new".utf8))
            store.abortAll(screenOnly: true)
            try Data("old".utf8).write(to: place.url)
            let output = try store.close(id: id)
            XCTAssertEqual(output.url.deletingLastPathComponent(), dir)
            XCTAssertEqual(try Data(contentsOf: place.url), Data("old".utf8))
            XCTAssertEqual(try Data(contentsOf: output.url), Data("new".utf8))
        }
        try fm.removeItem(at: dir)
        let missing = try XCTUnwrap(folder.place(for: "01.png", in: folder.id))
        XCTAssertThrowsError(try store.open(place: missing, design: true))
        XCTAssertFalse(fm.fileExists(atPath: dir.path))
    }

    func testExportFileStoreWritesAtomicallyReplacesAndCleansUpOnAbort() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("ct-export-store-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let store = ExportFileStore()
        let screenURL = dir.appendingPathComponent("Take (zoomed).mp4")
        try Data("stale".utf8).write(to: screenURL)

        var queue = exportSaveQueue(screenName: "Take (zoomed).mp4", url: screenURL, reveal: true, cameraName: "Take (camera).mp4")
        // a name that was never asked for gets no place: never the screen's or the camera's
        XCTAssertNil(takeExportPlace(named: "Other.mp4", from: &queue))
        XCTAssertEqual(queue.count, 2)
        let first = try XCTUnwrap(takeExportPlace(named: "Take (zoomed).mp4", from: &queue))
        let id1 = try store.open(place: first)
        try store.write(id: id1, base64: Data("hello ".utf8).base64EncodedString())
        try store.write(id: id1, base64: Data("world".utf8).base64EncodedString())
        // Destination still holds old data until close moves the .part file atomically
        XCTAssertEqual(try Data(contentsOf: screenURL), Data("stale".utf8))
        let saved1 = try store.close(id: id1)
        XCTAssertEqual(saved1.url, screenURL)
        XCTAssertEqual(try Data(contentsOf: screenURL), Data("hello world".utf8))

        // Companion camera does not clobber a file that appeared while rendering
        let second = try XCTUnwrap(takeExportPlace(named: "Take (camera).mp4", from: &queue))
        try Data("existing-cam".utf8).write(to: second.url)
        let id2 = try store.open(place: second)
        try store.write(id: id2, base64: Data("new-cam".utf8).base64EncodedString())
        let saved2 = try store.close(id: id2)
        XCTAssertNotEqual(saved2.url, second.url)
        XCTAssertEqual(try Data(contentsOf: second.url), Data("existing-cam".utf8))
        XCTAssertEqual(try Data(contentsOf: saved2.url), Data("new-cam".utf8))
        XCTAssertEqual(saved2.revealURLs, [screenURL, saved2.url])

        // Abort removes the temporary .part file without creating the final file
        let abortedURL = dir.appendingPathComponent("Aborted.mp4")
        let id3 = try store.open(place: ExportPlace(name: "Aborted.mp4", url: abortedURL, reveal: true, revealURLs: [abortedURL], replace: true))
        try store.write(id: id3, base64: Data("partial".utf8).base64EncodedString())
        store.abort(id: id3)
        XCTAssertFalse(FileManager.default.fileExists(atPath: abortedURL.path))
        let leftover = try FileManager.default.contentsOfDirectory(atPath: dir.path).filter { $0.hasSuffix(".part") }
        XCTAssertTrue(leftover.isEmpty)
    }
}
