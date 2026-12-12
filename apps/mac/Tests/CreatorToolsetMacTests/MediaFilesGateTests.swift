import Foundation
import XCTest
@testable import CreatorToolsetMac

/// The gate's local-first cases: a drive not connected (409 disk_away), not granted (403), grants per server and
/// workspace from the folder pull, and a server's folder not granted until Allow on this Mac.
final class MediaFilesGateTests: XCTestCase {
    private var root: URL!
    private var suite: String!
    private var was: UserDefaults!

    override func setUpWithError() throws {
        let base = ProcessInfo.processInfo.environment["CT_SCRATCH_DIR"].map { URL(fileURLWithPath: $0) } ?? FileManager.default.temporaryDirectory
        root = base.appendingPathComponent("media-gate-tests/\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: root.appendingPathComponent("Footage"), withIntermediateDirectories: true)
        try Data("x".utf8).write(to: root.appendingPathComponent("Footage/a.mov"))
        suite = "media-gate-tests-\(UUID().uuidString)"
        was = MediaFiles.defaults
        MediaFiles.defaults = UserDefaults(suiteName: suite)!
    }

    override func tearDownWithError() throws {
        MediaFiles.defaults = was
        UserDefaults().removePersistentDomain(forName: suite)
        try? FileManager.default.removeItem(at: root)
    }

    /// The system disk and, for a scratch folder on an external drive, that drive.
    private var places: Places {
        let parts = root.path.split(separator: "/")
        let drive = parts.first == "Volumes" && parts.count > 1 ? [PlaceDisk(path: "/Volumes/\(parts[1])", key: "drive", name: String(parts[1]))] : []
        return Places(diskList: { [PlaceDisk(path: "/", key: "system")] + drive }, lookup: { _ in true })
    }

    private var footage: String { root.appendingPathComponent("Footage").path }
    private var file: String { root.appendingPathComponent("Footage/a.mov").path }

    func testDriveNotConnectedIs409WithItsName() {
        let away = Places(diskList: { [PlaceDisk(path: "/", key: "system")] }, lookup: { _ in true })
        let gate = MediaFiles.gate("/Volumes/Tiny Acrobatics/raw/a.mov", granted: ["/Volumes/Tiny Acrobatics/raw"], roots: [], places: away)
        XCTAssertEqual(gate, .diskAway("Tiny Acrobatics"))
    }

    func testNotGrantedIs403EvenWithItsDriveAway() {
        let away = Places(diskList: { [PlaceDisk(path: "/", key: "system")] }, lookup: { _ in true })
        XCTAssertEqual(MediaFiles.gate("/Volumes/Tiny Acrobatics/raw/a.mov", granted: ["/Volumes/Tiny Acrobatics/other"], roots: [], places: away), .status(403))
        XCTAssertEqual(MediaFiles.gate(file, granted: [], roots: [], places: places), .status(403))
    }

    func testGrantIsCheckedAgainstTheClipsWorkspace() {
        let s = "studio.example:443"
        MediaFiles.setServerFolders([.init(id: "f1", path: footage, workspaces: ["B"], use: "media")], server: s)
        XCTAssertTrue(MediaFiles.allow(footage, server: s))
        XCTAssertEqual(MediaFiles.gate(file, granted: MediaFiles.granted(server: s, workspace: "A"), roots: [], places: places), .status(403))
        if case .file = MediaFiles.gate(file, granted: MediaFiles.granted(server: s, workspace: "B"), roots: [], places: places) {} else { XCTFail("granted in B") }
        // "*": every workspace
        MediaFiles.setServerFolders([.init(id: "f1", path: footage, workspaces: ["*"], use: "media")], server: s)
        XCTAssertEqual(MediaFiles.granted(server: s, workspace: "A"), [footage])
        // another server's grant is not this one's
        XCTAssertEqual(MediaFiles.granted(server: "other.example", workspace: "A"), [])
    }

    func testServerFolderIsNotGrantedUntilAllowed() {
        let s = "127.0.0.1:43128"
        MediaFiles.setServerFolders([.init(id: "f1", path: footage, workspaces: ["*"], use: "media")], server: s)
        XCTAssertEqual(MediaFiles.granted(server: s, workspace: nil), [])
        XCTAssertEqual(MediaFiles.placeState(file, server: s, places: places).state, "needs_ok")
        XCTAssertEqual(MediaFiles.placeState(root.appendingPathComponent("elsewhere.mov").path, server: s, places: places).state, "not_granted")
        XCTAssertFalse(MediaFiles.allow(root.path, server: s))   // only a folder the server lists
        XCTAssertTrue(MediaFiles.allow(footage, server: s))
        XCTAssertEqual(MediaFiles.granted(server: s, workspace: nil), [footage])
        XCTAssertEqual(MediaFiles.placeState(file, server: s, places: places).state, "here")
        XCTAssertEqual(MediaFiles.placeState(root.appendingPathComponent("Footage/b.mov").path, server: s, places: places).state, "not_here")
    }

    func testPickingOnePhotoAllowsThatFileOnlyOnTheCurrentServer() throws {
        let photo = root.appendingPathComponent("Footage/photo.jpg")
        try Data("x".utf8).write(to: photo)
        XCTAssertEqual(MediaFiles.placeState(photo.path, server: "a.test", places: places).state, "not_granted")
        MediaFiles.grantPicked([photo], server: "a.test")
        XCTAssertEqual(MediaFiles.placeState(photo.path, server: "a.test", places: places).state, "here")
        XCTAssertEqual(MediaFiles.placeState(photo.path, server: "b.test", places: places).state, "not_granted")
        XCTAssertEqual(MediaFiles.placeState(file, server: "a.test", places: places).state, "not_granted")
    }

    func testPickedFolderNeedsNoOK() {
        MediaFiles.add(root.path, server: "s")   // an open panel or a drop on this Mac
        MediaFiles.setServerFolders([.init(id: "f1", path: footage, workspaces: ["*"], use: "media")], server: "s")
        XCTAssertTrue(MediaFiles.isAllowed(footage, server: "s"))
    }

    func testOnlyAPanelAllowIsAReadFolderAndRemoveTakesItAllOff() {
        let dropped = root.appendingPathComponent("Card").path
        MediaFiles.add(dropped, server: "s")                 // a drop: read what was given, copied on import
        MediaFiles.allowRead(root.path, server: "s")         // Allow folder in the open panel
        MediaFiles.grantPicked([URL(fileURLWithPath: file)], server: "s")   // a picked file alone is no folder
        XCTAssertEqual(MediaFiles.readList(server: "s")["folders"], [dropped, root.path])
        XCTAssertEqual(MediaFiles.readList(server: "s")["reads"], [root.path])
        MediaFiles.setServerFolders([.init(id: "f1", path: footage, workspaces: ["*"], use: "media")], server: "s")
        MediaFiles.remove(root.path, server: "s")
        XCTAssertEqual(MediaFiles.readList(server: "s")["reads"], [])
        XCTAssertFalse(MediaFiles.picks("s").contains(root.path))
        XCTAssertFalse(MediaFiles.isAllowed(footage, server: "s"))   // its pick no longer OKs the rows under it
    }

    /// Send to Editor of a recording where it is: that server reads its own video files, nothing beside them, and no
    /// other server does; thrown away, nothing of it is read any more.
    func testARecordingSentIsReadByThatServerUntilItIsThrownAway() throws {
        var project = try LocalProject.create(in: root, at: Date())
        project.camera = true
        let beside = project.folder.appendingPathComponent("other.mp4")
        for url in project.mediaURLs + [beside] { try Data("x".utf8).write(to: url) }
        let read = { (url: URL, server: String) -> Bool in
            if case .file = MediaFiles.gate(url.path, granted: MediaFiles.granted(server: server, workspace: nil), roots: [], places: self.places) { return true }
            return false
        }
        XCTAssertFalse(read(project.screenURL, "s"))   // listed where it is and never granted: the editor's MEDIA NOT FOUND
        MediaFiles.grantPicked(project.mediaURLs, server: "s")
        XCTAssertTrue(read(project.screenURL, "s"))
        XCTAssertTrue(read(project.cameraURL, "s"))
        XCTAssertFalse(read(beside, "s"))
        XCTAssertFalse(read(project.screenURL, "t"))
        MediaFiles.forget(project.mediaURLs.map(\.path))
        XCTAssertFalse(read(project.screenURL, "s"))
        XCTAssertEqual(MediaFiles.picks("s"), [])
    }

    /// A kind only the editor's decoder reads (a camera's .MTS) is no file for a page, and one for the editor inside
    /// the same granted folders, never outside them; a kind nobody named stays refused.
    func testTheEditorsOwnKindsAreReadOnlyInsideWhatWasGranted() throws {
        let clip = root.appendingPathComponent("Footage/00001.MTS").path, other = root.appendingPathComponent("Footage/notes.txt").path
        let outside = root.appendingPathComponent("Elsewhere/00002.mts").path
        try FileManager.default.createDirectory(atPath: root.appendingPathComponent("Elsewhere").path, withIntermediateDirectories: true)
        for path in [clip, other, outside] { try Data("x".utf8).write(to: URL(fileURLWithPath: path)) }
        let gate = { (path: String, also: [String: String]) in MediaFiles.gate(path, granted: [self.footage], roots: [], places: self.places, also: also) }
        XCTAssertEqual(gate(clip, [:]), .status(415))
        guard case .file(_, let type) = gate(clip, NativeEditorMedia.editorKinds) else { return XCTFail("the editor reads a granted .mts") }
        XCTAssertEqual(type, "video/mp2t")
        XCTAssertEqual(gate(outside, NativeEditorMedia.editorKinds), .status(403))
        XCTAssertEqual(gate(other, NativeEditorMedia.editorKinds), .status(415))
    }

    /// An SVG is a picture the library lists, so this Mac serves it, with the header that keeps any script in it from running.
    func testAnSvgIsServedAsAPictureThatRunsNoScript() {
        XCTAssertTrue(MediaFiles.isMedia("/a/logo.SVG"))
        XCTAssertEqual(MediaFiles.served("image/svg+xml")["Content-Security-Policy"]?.hasPrefix("sandbox"), true)
        XCTAssertEqual(MediaFiles.served("video/mp4"), [:])
    }

    func testUseWhereTheyAreReadsOnlyWhatThisMacWasGiven() {
        let card = root.appendingPathComponent("Card").path, loose = root.appendingPathComponent("Downloads/b.mov").path
        MediaFiles.grantDropped([["path": card, "folder": true]], server: "s")
        MediaFiles.grantPicked([URL(fileURLWithPath: loose)], server: "s")
        // a dropped folder's file: that folder; a picked file alone never widens to its folder; anything else: nothing
        XCTAssertEqual(MediaFiles.allowReadGiven([card + "/sub/a.mov", loose, file, "/etc/x.mov"], server: "s"), [card])
        XCTAssertEqual(MediaFiles.reads("s"), [card])
        XCTAssertNil(MediaFiles.readFolder(for: card + "/../x.mov", server: "s"))
        // a whole home folder is never read from one file picked in it
        MediaFiles.grantPicked([URL(fileURLWithPath: NSHomeDirectory() + "/c.mov")], server: "s")
        XCTAssertNil(MediaFiles.readFolder(for: NSHomeDirectory() + "/c.mov", server: "s"))
    }

    func testUseWhereTheyAreIsNotBlockedByGuardedFolders() {
        let card = root.appendingPathComponent("Card").path
        MediaFiles.setServerFolders([.init(id: "f1", path: card + "/Media", workspaces: ["*"], use: "media", guarded: ["Tiny"])], server: "other.test")
        MediaFiles.grantDropped([["path": card, "folder": true]], server: "s")
        XCTAssertEqual(MediaFiles.allowReadGiven([card + "/a.mov"], server: "s"), [card])
        XCTAssertEqual(MediaFiles.reads("s"), [card])
    }

    /// A pick made on server A is never read by server B's page: at the gate, the list it sees, or Import's scan.
    func testAPickMadeOnOneServerIsRefusedOnAnother() {
        MediaFiles.grantDropped([["path": footage, "folder": true]], server: "a.test")
        let onB = MediaFiles.granted(server: "b.test", workspace: nil)
        XCTAssertEqual(MediaFiles.granted(server: "a.test", workspace: nil), [footage])
        XCTAssertEqual(onB, [])
        XCTAssertEqual(MediaFiles.gate(file, granted: onB, roots: [], places: places), .status(403))
        XCTAssertEqual(MediaFiles.readList(server: "b.test")["folders"], [])
        XCTAssertEqual(MediaFiles.placeState(file, server: "b.test", places: places).state, "not_granted")
        if case .file = MediaFiles.gate(file, granted: MediaFiles.granted(server: "a.test", workspace: nil), roots: [], places: places) {} else { XCTFail("granted on A") }
        // the Media Library's scan, asked by each page for the same folder
        let answered = expectation(description: "scans answered")
        answered.expectedFulfillmentCount = 2
        Imports.shared.answer(#"import:scan:{"path":"\#(footage)"}"#, sources: [], server: "b.test") { reply in
            XCTAssertNotNil(reply["error"], "B's page must not list A's folder")
            answered.fulfill()
        }
        Imports.shared.answer(#"import:scan:{"path":"\#(footage)"}"#, sources: [], server: "a.test") { reply in
            XCTAssertNotNil(reply["files"], "A's page lists its own pick")
            answered.fulfill()
        }
        wait(for: [answered], timeout: 5)
    }

    /// Picks saved before servers were recorded (a bare list) are This Mac's own, whatever its port.
    func testPicksFromBeforeServersWereRecordedAreThisMacsOwn() {
        MediaFiles.defaults.set([footage], forKey: "mediaFolders")
        XCTAssertEqual(MediaFiles.picks("127.0.0.1:43127"), [footage])
        XCTAssertEqual(MediaFiles.picks("127.0.0.1:43999"), [footage])
        XCTAssertEqual(MediaFiles.picks("studio.example:443"), [])
    }

    func testGrantsAreReplacedOnPull() {
        let s = "s"
        let other = root.appendingPathComponent("Other").path
        MediaFiles.setServerFolders([.init(id: "f1", path: footage, workspaces: ["*"], use: "media"), .init(id: "f2", path: other, workspaces: ["*"], use: "media")], server: s)
        MediaFiles.allow(footage, server: s)
        MediaFiles.allow(other, server: s)
        MediaFiles.setServerFolders([.init(id: "f2", path: other, workspaces: ["*"], use: "media")], server: s)
        XCTAssertEqual(MediaFiles.granted(server: s, workspace: nil), [other])
        XCTAssertFalse(MediaFiles.isAllowed(footage, server: s))
        // listed again later: it needs the OK again
        MediaFiles.setServerFolders([.init(id: "f1", path: footage, workspaces: ["*"], use: "media")], server: s)
        XCTAssertEqual(MediaFiles.granted(server: s, workspace: nil), [])
    }

    func testPlaceStateDriveAway() {
        let s = "s"
        let path = "/Volumes/Tiny Acrobatics/raw"
        MediaFiles.setServerFolders([.init(id: "f1", path: path, workspaces: ["*"], use: "media")], server: s)
        MediaFiles.allow(path, server: s)
        let away = Places(diskList: { [PlaceDisk(path: "/", key: "system")] }, lookup: { _ in true })
        let r = MediaFiles.placeState(path + "/a.mov", server: s, places: away)
        XCTAssertEqual(r.state, "disk_away")
        XCTAssertEqual(r.disk, "Tiny Acrobatics")
    }

    /// A3: an empty answer ({"folders":[]}) keeps the last good list and every OK; a folder really removed still loses its OK.
    func testEmptyAnswerKeepsTheOKs() throws {
        let s = "studio.example:443"
        let listed = MediaFiles.ServerFolder(id: "f1", path: footage, workspaces: ["*"], use: "media")
        MediaFiles.setServerFolders([listed], server: s)
        XCTAssertTrue(MediaFiles.allow(footage, server: s))
        let empty = try XCTUnwrap(LocationAgent.folders(Data(#"{"folders":[]}"#.utf8)))
        XCTAssertEqual(MediaFiles.setServerFolders(empty, server: s), [listed])
        XCTAssertTrue(MediaFiles.isAllowed(footage, server: s))
        XCTAssertEqual(MediaFiles.granted(server: s, workspace: nil), [footage])
        MediaFiles.setServerFolders([.init(id: "f2", path: root.appendingPathComponent("Other").path, workspaces: ["*"], use: "media")], server: s)
        XCTAssertFalse(MediaFiles.isAllowed(footage, server: s))
    }

    /// OKs are keyed by folder id: a re-pull that changes the folder's workspaces keeps its OK; the store holds ids.
    func testOKsAreKeyedByFolderId() throws {
        let s = "s"
        MediaFiles.setServerFolders([.init(id: "f1", path: footage, workspaces: ["B"], use: "media")], server: s)
        XCTAssertTrue(MediaFiles.allow(footage, server: s))
        MediaFiles.setServerFolders([.init(id: "f1", path: footage, workspaces: ["*"], use: "media")], server: s)
        XCTAssertTrue(MediaFiles.isAllowed(footage, server: s))
        let stored = try JSONDecoder().decode([String: [String]].self, from: XCTUnwrap(MediaFiles.defaults.data(forKey: "allowedFolders")))
        XCTAssertEqual(stored, [s: ["f1"]])
    }

    /// Right after the update, before any pull: a folder OK'd by path (saved before the id key) still reads as allowed.
    func testPathKeyedOKReadsBeforeMigration() throws {
        let s = "s"
        MediaFiles.defaults.set(try JSONEncoder().encode([s: [footage]]), forKey: "allowedFolders")
        MediaFiles.defaults.set(try JSONEncoder().encode([s: [MediaFiles.ServerFolder(id: "f1", path: footage, workspaces: ["*"], use: "media")]]), forKey: "serverFolders")
        XCTAssertTrue(MediaFiles.isAllowed(footage, server: s))
        XCTAssertEqual(MediaFiles.granted(server: s, workspace: nil), [footage])
    }

    /// The OKs saved by path before the change become the folders' ids, once; a second pull changes nothing.
    func testPathKeyedOKsMigrateOnce() throws {
        let s = "s"
        let other = root.appendingPathComponent("Other").path
        MediaFiles.defaults.set(try JSONEncoder().encode([s: [footage]]), forKey: "allowedFolders")
        let list: [MediaFiles.ServerFolder] = [.init(id: "f1", path: footage, workspaces: ["*"], use: "media"), .init(id: "f2", path: other, workspaces: ["*"], use: "media")]
        MediaFiles.setServerFolders(list, server: s)
        XCTAssertTrue(MediaFiles.isAllowed(footage, server: s))
        XCTAssertFalse(MediaFiles.isAllowed(other, server: s))
        let once = MediaFiles.defaults.data(forKey: "allowedFolders")
        MediaFiles.setServerFolders(list, server: s)
        XCTAssertEqual(MediaFiles.defaults.data(forKey: "allowedFolders"), once)
        XCTAssertEqual(try JSONDecoder().decode([String: [String]].self, from: XCTUnwrap(once)), [s: ["f1"]])
    }

    /// The server collapses two rows of one path into one with a new id: the OK follows the path to the id that stays.
    func testOKFollowsItsPathWhenTheIdChanges() throws {
        let s = "s"
        MediaFiles.setServerFolders([.init(id: "44919794", path: footage, workspaces: ["*"], use: "media")], server: s)
        XCTAssertTrue(MediaFiles.allow(footage, server: s))
        MediaFiles.setServerFolders([.init(id: "cd303bbd", path: footage, workspaces: ["*"], use: "media")], server: s)
        XCTAssertTrue(MediaFiles.isAllowed(footage, server: s))
        XCTAssertEqual(MediaFiles.granted(server: s, workspace: nil), [footage])
        XCTAssertEqual(try JSONDecoder().decode([String: [String]].self, from: XCTUnwrap(MediaFiles.defaults.data(forKey: "allowedFolders"))), [s: ["cd303bbd"]])
    }

    /// placeState and serving take one grant list (granted(server:workspace:) and the root grants) and answer alike: a
    /// file inside a root grant on its share mounted again elsewhere, and a file in another workspace's folder.
    func testPlaceStateAndServingAgree() throws {
        let s = "studio.example:443"
        let mount = try XCTUnwrap(MediaFiles.realPath(root.path))
        let file = mount + "/Footage/a.mov"
        let places = Places(diskList: { [PlaceDisk(path: "/", key: "system"), PlaceDisk(path: mount, key: "smb://office-nas/footage")] }, lookup: { _ in true })
        let served = { (workspace: String?, roots: [MediaFiles.RootGrant]) -> Bool in
            if case .file = MediaFiles.gate(file, granted: MediaFiles.granted(server: s, workspace: workspace), roots: roots, places: places, firstRead: true) { return true }
            return false
        }
        // granted on the share when it was mounted at /Volumes/footage (a pick of this server); it is at `mount` now
        MediaFiles.add("/Volumes/footage/Footage", server: s)
        let rootGrant = [MediaFiles.RootGrant(path: "/Volumes/footage/Footage", root: "smb://office-nas/footage", rel: "Footage")]
        XCTAssertTrue(served(nil, rootGrant))
        XCTAssertEqual(MediaFiles.placeState(file, server: s, roots: rootGrant, places: places).state, "here")
        // a folder allowed on this Mac for workspace B: here and served in B, in neither for a clip of A
        MediaFiles.setServerFolders([.init(id: "f1", path: mount + "/Footage", workspaces: ["B"], use: "media")], server: s)
        XCTAssertTrue(MediaFiles.allow(mount + "/Footage", server: s))
        XCTAssertTrue(served("B", []))
        XCTAssertEqual(MediaFiles.placeState(file, server: s, workspace: "B", roots: [], places: places).state, "here")
        XCTAssertFalse(served("A", []))
        XCTAssertEqual(MediaFiles.placeState(file, server: s, workspace: "A", roots: [], places: places).state, "not_granted")
    }

    func testPlaceStateAllowsCacheAndLocalReviewFolder() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("place-cache-\(UUID().uuidString)")
        let cache = dir.appendingPathComponent("proxies/alice", isDirectory: true)
        let reviews = cache.appendingPathComponent(".reviews", isDirectory: true)
        try FileManager.default.createDirectory(at: reviews, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let preview = reviews.appendingPathComponent("ed1-v1-abc.mp4").path
        FileManager.default.createFile(atPath: preview, contents: Data("mp4".utf8))
        let places = Places(diskList: { [PlaceDisk(path: "/", key: "system")] }, lookup: { _ in true })
        let s = "studio.example.com"

        // Without cache grant, a cached Review preview reports not_granted
        XCTAssertEqual(MediaFiles.placeState(preview, server: s, roots: [], places: places).state, "not_granted")
        // With cache grant (ProxyCache.allowed), it reports here and the media gate serves it
        XCTAssertEqual(MediaFiles.placeState(preview, server: s, roots: [], cache: cache.path, places: places).state, "here")
        if case .file = MediaFiles.gate(preview, granted: [], roots: [], cache: cache.path, places: places) {
            // ok
        } else {
            XCTFail("Expected MediaFiles.gate to serve cached Review preview under .reviews/")
        }
        // With extraGranted (local server review folder), it also reports here
        XCTAssertEqual(MediaFiles.placeState(preview, server: "127.0.0.1:4173", roots: [], extraGranted: [reviews.path], places: places).state, "here")
        // ProjectScheme.localReviewFolder only grants This Mac's review folder to This Mac's own server (host and port)
        let mine = LocalServer.currentURL.appendingPathComponent("review/a")
        XCTAssertEqual(ProjectScheme.localReviewFolder(page: mine),
                       LocalServer.currentDataDir.appendingPathComponent("review").path)
        XCTAssertNil(ProjectScheme.localReviewFolder(page: URL(string: "http://localhost:\(LocalServer.currentPort)/review/a")))
        XCTAssertNil(ProjectScheme.localReviewFolder(page: URL(string: "http://127.0.0.1:9000/review/a")))
        XCTAssertNil(ProjectScheme.localReviewFolder(page: URL(string: "https://studio.example.com/review/a")))
        // ProjectScheme.extraGranted keeps placesState and defaultGranted in sync: assistant folder + local review (loopback only)
        let fakeHome = dir.appendingPathComponent("home", isDirectory: true)
        let localPage = mine
        let remotePage = URL(string: "https://studio.example.com/review/a")
        let localExtra = ProjectScheme.extraGranted(page: localPage, home: fakeHome)
        let remoteExtra = ProjectScheme.extraGranted(page: remotePage, home: fakeHome)
        XCTAssertEqual(localExtra.count, 2)
        XCTAssertTrue(localExtra.contains(LocalServer.currentDataDir.appendingPathComponent("review").path))
        XCTAssertEqual(remoteExtra.count, 1)
        XCTAssertFalse(remoteExtra.contains(LocalServer.currentDataDir.appendingPathComponent("review").path))
        XCTAssertEqual(remoteExtra.first, assistantFolderPath(server: MediaFiles.serverKey(remotePage), home: fakeHome))
    }

    func testCachedOriginalAllowedOnlyInsideProxyCache() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("orig-cache-\(UUID().uuidString)")
        let cache = dir.appendingPathComponent("proxies/alice", isDirectory: true)
        let outside = dir.appendingPathComponent("granted", isDirectory: true)
        try FileManager.default.createDirectory(at: cache, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: outside, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        // Minimal ISO BMFF / MP4 ftyp header so sniffMediaType identifies video/mp4
        let mp4Header = Data([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6D, 0x70, 0x34, 0x32])
        let inCache = cache.appendingPathComponent("ver_123.original").path
        let outFile = outside.appendingPathComponent("ver_123.original").path
        let escapingLink = cache.appendingPathComponent("ver_escape.original").path
        try mp4Header.write(to: URL(fileURLWithPath: inCache))
        try mp4Header.write(to: URL(fileURLWithPath: outFile))
        try FileManager.default.createSymbolicLink(atPath: escapingLink, withDestinationPath: outFile)

        let places = Places(diskList: { [PlaceDisk(path: "/", key: "system")] }, lookup: { _ in true })
        let realCache = try XCTUnwrap(MediaFiles.realPath(cache.path))
        let realInCache = try XCTUnwrap(MediaFiles.realPath(inCache))

        // Inside ProxyCache: served with sniffed MIME type and discovered by ProxyCache.original
        XCTAssertEqual(MediaFiles.gate(inCache, granted: [], roots: [], cache: realCache, places: places), .file(realInCache, type: "video/mp4"))
        XCTAssertEqual(ProxyCache.original("ver_123", in: URL(fileURLWithPath: realCache)), realInCache)

        // Outside ProxyCache (even inside a granted folder): rejected with 415
        XCTAssertEqual(MediaFiles.gate(outFile, granted: [outside.path], roots: [], cache: realCache, places: places), .status(415))

        // Symlink inside ProxyCache escaping outside ProxyCache: rejected with 403 (even if target is granted) and ignored by ProxyCache.original
        XCTAssertEqual(MediaFiles.gate(escapingLink, granted: [outside.path], roots: [], cache: realCache, places: places), .status(403))
        XCTAssertEqual(MediaFiles.gate(escapingLink, granted: [], roots: [], cache: realCache, places: places), .status(403))
        XCTAssertNil(ProxyCache.original("ver_escape", in: URL(fileURLWithPath: realCache)))
    }
}
