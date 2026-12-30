import Foundation
import ImageIO
import UniformTypeIdentifiers
import XCTest
@testable import CreatorToolsetMac

final class ImportTests: XCTestCase {
    private var root: URL!

    override func setUpWithError() throws {
        let base = ProcessInfo.processInfo.environment["CT_SCRATCH_DIR"].map { URL(fileURLWithPath: $0) } ?? FileManager.default.temporaryDirectory
        // real path: /var is /private/var, and the checks compare real paths
        let made = base.appendingPathComponent("import-tests/\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: made, withIntermediateDirectories: true)
        root = made.resolvingSymlinksInPath()
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: root)
    }

    @discardableResult
    private func write(_ relative: String, _ data: Data = Data("x".utf8)) throws -> String {
        let file = root.appendingPathComponent(relative)
        try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        try data.write(to: file)
        return file.path
    }

    private func at(_ relative: String) -> String { root.appendingPathComponent(relative).path }

    /// A NAS marked away by one slow look (its drives napping) that answers now still takes a copy: the copy asks it again.
    func testACopyAsksANappingShareAgainInsteadOfTrustingAnOldAway() throws {
        try FileManager.default.createDirectory(atPath: at("FOOTAGE"), withIntermediateDirectories: true)
        var wakes = false
        let places = Places(diskList: { [PlaceDisk(path: "/", key: "system"), PlaceDisk(path: self.root.path, key: "smb://nas/share", network: true)] },
                            lookup: { _ in wakes })
        XCTAssertFalse(places.answers(root.path, fresh: true))
        wakes = true
        XCTAssertFalse(places.reachable(at("FOOTAGE")), "a quick look keeps the old answer")
        XCTAssertNil(Imports.copyHolderError(at("FOOTAGE"), places: places))
        XCTAssertTrue(places.reachable(at("FOOTAGE")))
    }

    /// A share whose look hangs (a NAS gone but still mounted) is waited for once: the copies queued behind it fail at once.
    func testAShareThatDidNotWakeIsNotWaitedForAgain() {
        let hang = DispatchSemaphore(value: 0)
        defer { hang.signal() }
        let places = Places(diskList: { [PlaceDisk(path: "/", key: "system"), PlaceDisk(path: "/Volumes/nas", key: "smb://nas/share", network: true)] },
                            lookup: { _ in hang.wait(); return false })
        places.wakeDeadline = 1
        let start = Date()
        XCTAssertFalse(places.reachable("/Volumes/nas/FOOTAGE", wake: true))
        XCTAssertFalse(places.reachable("/Volumes/nas/FOOTAGE", wake: true))
        XCTAssertLessThan(Date().timeIntervalSince(start), 1.8)
    }

    func testReviewHashReusesUnchangedFilesAndDetectsAMiddleEdit() throws {
        let suite = UUID().uuidString
        let prefs = UserDefaults(suiteName: suite)!
        defer { prefs.removePersistentDomain(forName: suite) }
        var data = Data(repeating: 0, count: 3 << 20)
        let path = try write("cut.mp4", data)
        let sample = Imports.quickPrint(path)
        let first = try XCTUnwrap(Imports.reviewHash(path, defaults: prefs))
        XCTAssertEqual(Imports.reviewHash(path, defaults: prefs) { _ in XCTFail("Read unchanged film again"); return "" }, first)
        data[data.count / 2] = 1
        try data.write(to: URL(fileURLWithPath: path), options: .atomic)
        XCTAssertEqual(Imports.quickPrint(path), sample)
        let next = try XCTUnwrap(Imports.reviewHash(path, defaults: prefs))
        XCTAssertNotEqual(first, next)
        try FileManager.default.removeItem(atPath: path)
        XCTAssertNil(Imports.reviewHash(path, defaults: prefs))
    }

    func testAsksParsed() {
        XCTAssertEqual(importAsk(#"import:copy:{"id":"c1","files":[{"from":"/a/b.mov","to":"/c/b.mov"}]}"#),
                       .copy(id: "c1", files: [ImportPair(from: "/a/b.mov", to: "/c/b.mov")], workspace: nil))
        // the page names the default folder from the home folder, which only this app knows
        XCTAssertEqual(importAsk(#"import:copy:{"id":"c2","files":[{"from":"/a/b.mov","to":"~/Movies/Creator Toolset/Lib/b.mov"}]}"#),
                       .copy(id: "c2", files: [ImportPair(from: "/a/b.mov", to: NSHomeDirectory() + "/Movies/Creator Toolset/Lib/b.mov")], workspace: nil))
        XCTAssertEqual(importAsk(#"import:copy:{"id":"c3","workspace":"ws-a","files":[{"from":"/a/b.mov","to":"/c/b.mov"}]}"#),
                       .copy(id: "c3", files: [ImportPair(from: "/a/b.mov", to: "/c/b.mov")], workspace: "ws-a"))
        XCTAssertNil(importAsk(#"import:copy:{"id":"c4","workspace":"","files":[{"from":"/a/b.mov","to":"/c/b.mov"}]}"#))
        XCTAssertNil(importAsk(#"import:copy:{"id":"c5","workspace":123,"files":[{"from":"/a/b.mov","to":"/c/b.mov"}]}"#))
        XCTAssertEqual(importAsk("import:progress:c1"), .progress("c1"))
        XCTAssertEqual(importAsk("import:cancel:c1"), .cancel("c1"))
        XCTAssertEqual(importAsk(#"import:scan:{"path":"/Volumes/Footage"}"#), .scan("/Volumes/Footage"))
        XCTAssertEqual(importAsk(#"import:print:{"paths":["/a.mov"]}"#), .print(["/a.mov"]))
        XCTAssertEqual(importAsk(#"import:hash:{"paths":["/a.mov"]}"#), .hash(["/a.mov"]))
        XCTAssertNil(importAsk("import:progress:a b"))
        XCTAssertNil(importAsk(#"import:copy:{"id":"c1","files":[{"from":"/a.mov"}]}"#))   // a pair without `to`
        XCTAssertNil(importAsk("import:delete:{}"))
        XCTAssertTrue(isImportAsk("import:scan:{}"))
        XCTAssertFalse(isImportAsk("reveal:{}"))
    }

    /// Sources: under a dropped folder or a picked file, never next to it, never through `..` or a link out of it.
    func testCopyReadsOnlyFromDropsAndPicks() throws {
        let clip = try write("Drop/Day 1/A001.mov")
        let picked = try write("Picked.mov")
        try write("Dropbar/B.mov")
        try write("Elsewhere/C.mov")
        try FileManager.default.createSymbolicLink(atPath: at("Drop/out"), withDestinationPath: at("Elsewhere"))
        let sources = [at("Drop"), picked]
        XCTAssertEqual(Imports.inside(clip, sources), at("Drop"))
        XCTAssertEqual(Imports.inside(picked, sources), picked)
        XCTAssertNil(Imports.inside(at("Dropbar/B.mov"), sources))
        XCTAssertNil(Imports.inside(at("Drop/../Elsewhere/C.mov"), sources))
        XCTAssertNil(Imports.inside(at("Drop/out/C.mov"), sources))
        XCTAssertNil(Imports.inside("relative/A001.mov", sources))
        XCTAssertNil(Imports.inside("/etc/hosts", ["/"]))   // the whole disk is never a root
    }

    /// Destinations: under the library's folder or a chosen one (made as needed), never the folder itself.
    func testCopyWritesOnlyUnderItsFolders() throws {
        let library = at("Movies/Creator Toolset")   // not made yet
        XCTAssertEqual(Imports.destination(at("Movies/Creator Toolset/Tiny/Footage/Day 1/A001.mov"), [library]), library)
        XCTAssertNil(Imports.destination(library, [library]))
        XCTAssertNil(Imports.destination(at("Movies/Other/A001.mov"), [library]))
        XCTAssertNil(Imports.destination(at("Movies/Creator Toolset/../A001.mov"), [library]))
        try FileManager.default.createDirectory(atPath: library, withIntermediateDirectories: true)
        try FileManager.default.createSymbolicLink(atPath: at("Movies/Creator Toolset/out"), withDestinationPath: at("Movies"))
        XCTAssertNil(Imports.destination(at("Movies/Creator Toolset/out/A001.mov"), [library]))
    }

    func testNeverOverwrites() {
        let sizes = ["/L/A001.mov": Int64(10), "/L/A001 2.mov": 20, "/L/B": 5]
        let matching: Set<String> = ["/L/A001.mov", "/L/A001 2.mov"]
        let free = { (to: String, size: Int64, match: Set<String>) in
            Imports.freeName(to, size: size, sizeAt: { sizes[$0] }) { match.contains($0) }
        }
        XCTAssertEqual(free("/L/New.mov", 10, matching).path, "/L/New.mov")
        XCTAssertTrue(free("/L/A001.mov", 10, matching).copied)   // the same name, size and contents: copied before
        XCTAssertEqual(free("/L/A001.mov", 10, []).path, "/L/A001 3.mov")   // same name and size, different contents: numbered
        XCTAssertFalse(free("/L/A001.mov", 10, []).copied)
        XCTAssertEqual(free("/L/A001.mov", 20, matching).path, "/L/A001 2.mov")   // copied before under its numbered name
        XCTAssertTrue(free("/L/A001.mov", 20, matching).copied)
        XCTAssertEqual(free("/L/A001.mov", 30, matching).path, "/L/A001 3.mov")
        XCTAssertFalse(free("/L/A001.mov", 30, matching).copied)
        XCTAssertEqual(free("/L/B", 6, matching).path, "/L/B 2")
    }

    func testSameNameAndSizeDifferentContentsCopiesUnderNumberedName() throws {
        let existing = Data("AAAAAAAAAA".utf8)
        let incoming = Data("BBBBBBBBBB".utf8)
        let src = try write("Card/C0001.mp4", incoming)
        let lib = at("Lib")
        try write("Lib/Imports/C0001.mp4", existing)
        let reply = Imports().copy(id: "diff-same-size", [ImportPair(from: src, to: at("Lib/Imports/C0001.mp4"))], sources: [at("Card")], destinations: [lib]) { _ in }
        XCTAssertEqual((reply["copied"] as? [[String: String]])?.map { $0["to"] }, [at("Lib/Imports/C0001 2.mp4")])
        XCTAssertEqual(try Data(contentsOf: URL(fileURLWithPath: at("Lib/Imports/C0001.mp4"))), existing)
        XCTAssertEqual(try Data(contentsOf: URL(fileURLWithPath: at("Lib/Imports/C0001 2.mp4"))), incoming)
        // Re-importing the exact same clip reuses the numbered copy without creating " 3"
        let again = Imports().copy(id: "same-again", [ImportPair(from: src, to: at("Lib/Imports/C0001.mp4"))], sources: [at("Card")], destinations: [lib]) { _ in }
        XCTAssertEqual((again["copied"] as? [[String: String]])?.map { $0["to"] }, [at("Lib/Imports/C0001 2.mp4")])
        XCTAssertFalse(FileManager.default.fileExists(atPath: at("Lib/Imports/C0001 3.mp4")))
    }

    func testCopiesMakesFoldersAndKeepsWhatIsThere() throws {
        let a = try write("Drop/A001.mov", Data(repeating: 1, count: 3000))
        let b = try write("Drop/B.mov", Data(repeating: 2, count: 10))
        let lib = at("Lib")
        try write("Lib/Footage/B.mov", Data("other".utf8))   // a different file of that name
        let pairs = [ImportPair(from: a, to: at("Lib/Footage/Drop/A001.mov")), ImportPair(from: b, to: at("Lib/Footage/B.mov")),
                     ImportPair(from: at("Elsewhere.mov"), to: at("Lib/E.mov"))]
        var granted: [String] = []
        let reply = Imports().copy(id: "t1", pairs, sources: [at("Drop")], destinations: [lib]) { granted.append($0) }
        let copied = reply["copied"] as? [[String: String]] ?? []
        XCTAssertEqual(copied.map { $0["to"] }, [at("Lib/Footage/Drop/A001.mov"), at("Lib/Footage/B 2.mov")])
        XCTAssertEqual(try Data(contentsOf: URL(fileURLWithPath: at("Lib/Footage/Drop/A001.mov"))), Data(repeating: 1, count: 3000))
        XCTAssertFalse(FileManager.default.fileExists(atPath: Imports.partPath(at("Lib/Footage/Drop/A001.mov"))))   // renamed once whole
        XCTAssertEqual(try String(contentsOfFile: at("Lib/Footage/B.mov"), encoding: .utf8), "other")
        XCTAssertEqual((reply["failed"] as? [[String: String]])?.count, 1)
        XCTAssertNil(reply["stopped"])
        // again: nothing new, both taken as copied
        XCTAssertEqual(Set(granted), [lib])
        let again = Imports().copy(id: "t2", Array(pairs.prefix(2)), sources: [at("Drop")], destinations: [lib]) { _ in }
        XCTAssertEqual((again["copied"] as? [[String: String]])?.map { $0["to"] }, copied.map { $0["to"] })
        XCTAssertFalse(FileManager.default.fileExists(atPath: at("Lib/Footage/B 3.mov")))
    }

    /// A second copy of a name another copy is still writing goes to " 2" and leaves that copy's part file alone; the
    /// copy keeps the original's date.
    func testCopyNeverTouchesAnotherCopyInProgress() throws {
        let a = try write("Drop/A001.mov", Data(repeating: 1, count: 3000))
        let filmed = Date(timeIntervalSince1970: 1_700_000_000)
        try FileManager.default.setAttributes([.modificationDate: filmed], ofItemAtPath: a)
        let other = try write("Lib/." + "A001.mov.copying", Data("half".utf8))
        XCTAssertEqual(other, Imports.partPath(at("Lib/A001.mov")))
        let reply = Imports().copy(id: "t3", [ImportPair(from: a, to: at("Lib/A001.mov"))], sources: [at("Drop")], destinations: [at("Lib")]) { _ in }
        XCTAssertEqual((reply["copied"] as? [[String: String]])?.map { $0["to"] }, [at("Lib/A001 2.mov")])
        XCTAssertEqual(try String(contentsOfFile: other, encoding: .utf8), "half")
        XCTAssertFalse(FileManager.default.fileExists(atPath: at("Lib/A001.mov")))
        XCTAssertEqual(try FileManager.default.attributesOfItem(atPath: at("Lib/A001 2.mov"))[.modificationDate] as? Date, filmed)
    }

    func testNamedLibraryCopyUsesOnlyAllowedWorkspaceMediaAndCreatesItsTrail() throws {
        let suite = "import-tests-\(UUID().uuidString)"
        let was = MediaFiles.defaults
        MediaFiles.defaults = UserDefaults(suiteName: suite)!
        defer { MediaFiles.defaults.removePersistentDomain(forName: suite); MediaFiles.defaults = was }
        let media = at("Footage")
        let gone = at("Gone")
        let clip = try write("Card/clip.mov")
        try FileManager.default.createDirectory(atPath: media, withIntermediateDirectories: true)
        MediaFiles.setServerFolders([
            .init(id: "f1", path: media, workspaces: ["tiny"], use: "media"),
            .init(id: "f2", path: gone, workspaces: ["tiny"], use: "media"),
            .init(id: "f3", path: at("Exports"), workspaces: ["tiny"], use: "exports")
        ], server: "s")
        XCTAssertTrue(Imports.libraryFolders(server: "s", workspace: "tiny").isEmpty)
        for path in [media, gone, at("Exports")] { MediaFiles.allow(path, server: "s") }
        XCTAssertTrue(Imports.libraryFolders(server: "s", workspace: nil).isEmpty)
        XCTAssertTrue(Imports.libraryFolders(server: "s", workspace: "other").isEmpty)
        XCTAssertTrue(Imports.libraryFolders(server: "other", workspace: "tiny").isEmpty)
        let folders = Imports.libraryFolders(server: "s", workspace: "tiny")
        XCTAssertEqual(Set(folders), [media, gone])
        try FileManager.default.createSymbolicLink(atPath: at("Footage/link"), withDestinationPath: at("Card"))
        let target = at("Footage/A-roll/Summer/clip.mov")
        let paths = [target, at("Footage/clip.mov"), at("Footage/link/out.mov"), at("Gone/A-roll/clip.mov"), at("Exports/A-roll/clip.mov")]
        let result = Imports().copy(id: "named", paths.map { ImportPair(from: clip, to: $0) },
                                    sources: [clip], destinations: [], libraryFolders: folders)
        XCTAssertEqual((result["copied"] as? [[String: String]])?.map { $0["to"] }, [target])
        XCTAssertEqual(try Data(contentsOf: URL(fileURLWithPath: target)), try Data(contentsOf: URL(fileURLWithPath: clip)))
        XCTAssertFalse(FileManager.default.fileExists(atPath: gone))
        XCTAssertFalse(FileManager.default.fileExists(atPath: at("Footage/Imports")))
    }

    func testNamedFolderOnEarlierMacUsesTheFolderMadeForTheBatch() throws {
        let media = at("Footage")
        try FileManager.default.createDirectory(atPath: media, withIntermediateDirectories: true)
        let clip = try write("Card/clip.mov")
        var destinations: [String] = []
        _ = Imports.make(in: at("Footage/A-roll"), names: ["Summer"], allowed: [media]) { destinations.append($0) }
        XCTAssertEqual(destinations, [at("Footage/A-roll/Summer")])
        let target = at("Footage/A-roll/Summer/clip.mov")
        let result = Imports().copy(id: "picked", [ImportPair(from: clip, to: target)], sources: [clip], destinations: destinations)
        XCTAssertEqual((result["copied"] as? [[String: String]])?.first?["to"], target)
        XCTAssertTrue(FileManager.default.fileExists(atPath: target))
    }

    /// The import rule: a listed Media folder's Imports/ takes copies; with that Media folder gone (its drive away) nothing
    /// is written, not even the folder.
    func testCopiesIntoAMediaFoldersImportsOnlyWhileItIsThere() throws {
        let suite = "import-tests-\(UUID().uuidString)"
        let was = MediaFiles.defaults
        MediaFiles.defaults = UserDefaults(suiteName: suite)!
        defer { MediaFiles.defaults.removePersistentDomain(forName: suite); MediaFiles.defaults = was }
        let media = at("Tiny Footage")
        try FileManager.default.createDirectory(atPath: media, withIntermediateDirectories: true)
        MediaFiles.setServerFolders([.init(id: "f1", path: media, workspaces: ["*"], use: "media"), .init(id: "f2", path: at("Gone"), workspaces: ["*"], use: "media")], server: "s")
        XCTAssertTrue(MediaFiles.importsFolders(server: "s").isEmpty)   // not allowed on this Mac yet
        MediaFiles.allow(media, server: "s")
        MediaFiles.allow(at("Gone"), server: "s")
        XCTAssertEqual(Set(MediaFiles.importsFolders(server: "s")), [media + "/Imports", at("Gone") + "/Imports"])
        XCTAssertEqual(MediaFiles.importsFolders(server: "other"), [])   // another server's page never copies into them
        XCTAssertNil(Imports.destination(media + "/Imports/x/A001.mov", Imports.copyDestinations(server: "other")))
        let a = try write("Downloads/A001.mov", Data(repeating: 1, count: 10))
        let into = media + "/Imports/Summer reel/A001.mov"
        let reply = Imports().copy(id: "m1", [ImportPair(from: a, to: into), ImportPair(from: a, to: at("Gone/Imports/Summer reel/A001.mov"))],
                                   sources: [at("Downloads")], destinations: MediaFiles.importsFolders(server: "s")) { _ in }
        XCTAssertEqual((reply["copied"] as? [[String: String]])?.map { $0["to"] }, [into])
        XCTAssertEqual((reply["failed"] as? [[String: String]])?.map { $0["error"] }, ["Gone folder not found. Re-point it in Library settings."])
        XCTAssertFalse(FileManager.default.fileExists(atPath: at("Gone")))
        XCTAssertNil(Imports.destination(media + "/A001.mov", MediaFiles.importsFolders(server: "s")))   // the Media folder itself: never
        // a picked folder around a Media folder whose folder is missing: still refused by the Media folder, never its parent
        let picked = Imports().copy(id: "m2", [ImportPair(from: a, to: at("Gone/Imports/Summer reel/A001.mov"))],
                                    sources: [at("Downloads")], destinations: MediaFiles.importsFolders(server: "s") + [root.path]) { _ in }
        XCTAssertEqual((picked["failed"] as? [[String: String]])?.map { $0["error"] }, ["Gone folder not found. Re-point it in Library settings."])
        XCTAssertFalse(FileManager.default.fileExists(atPath: at("Gone")))
        // an unmounted volume reports the drive itself isn't connected
        let vol = "NoSuchDrive-\(UUID().uuidString)"
        let unmounted = Imports().copy(id: "m3", [ImportPair(from: a, to: "/Volumes/\(vol)/FOOTAGE/Imports/a.mov")],
                                       sources: [at("Downloads")], destinations: ["/Volumes/\(vol)/FOOTAGE/Imports"]) { _ in }
        XCTAssertEqual((unmounted["failed"] as? [[String: String]])?.map { $0["error"] }, ["\(vol) isn't connected."])
    }

    /// Another workspace's or another signed-in server's footage is never copied into a library: a file inside any of
    /// their Media folders, by its real path (a link to it too), is refused. A server this Mac has no sign-in for any more
    /// never blocks a drop. And a Media folder not allowed here yet says so.
    func testNeverCopiesFromAMediaFolderAndSaysWhenOneIsNotAllowed() throws {
        let suite = "import-tests-\(UUID().uuidString)"
        let was = MediaFiles.defaults
        MediaFiles.defaults = UserDefaults(suiteName: suite)!
        defer { MediaFiles.defaults.removePersistentDomain(forName: suite); MediaFiles.defaults = was }
        let mine = at("Tiny Footage"), other = at("Movies/Creator Toolset/Other/Media"), waiting = at("Waiting"), studio = at("Studio/FOOTAGE")
        for d in [mine, waiting] { try FileManager.default.createDirectory(atPath: d, withIntermediateDirectories: true) }
        let clip = try write("Movies/Creator Toolset/Other/Media/clip.mov")
        let studioClip = try write("Studio/FOOTAGE/Shoot/clip.mov")
        try FileManager.default.createSymbolicLink(atPath: at("Movies/alias"), withDestinationPath: other)
        // the page's server "s" (two workspaces), another signed-in server "studio.tiny.test:8443", one with no sign-in left
        MediaFiles.setServerFolders([.init(id: "f1", path: mine, workspaces: ["a"], use: "media"), .init(id: "f2", path: other, workspaces: ["b"], use: "media"),
                                     .init(id: "f3", path: waiting, workspaces: ["a"], use: "media")], server: "s")
        MediaFiles.setServerFolders([.init(id: "f4", path: studio, workspaces: ["*"], use: "media")], server: "studio.tiny.test:8443")
        MediaFiles.setServerFolders([.init(id: "f9", path: at("Downloads"), workspaces: ["*"], use: "media")], server: "gone")
        MediaFiles.allow(mine, server: "s")
        let media = MediaFiles.signedInMediaFolders(signedIn: { $0 != "gone" })
        XCTAssertEqual(Set(media), [mine, other, waiting, studio])
        let a = try write("Downloads/A001.mov"), b = try write("Downloads/B.mov")
        let pairs = [ImportPair(from: clip, to: mine + "/Imports/x/clip.mov"), ImportPair(from: at("Movies/alias/clip.mov"), to: mine + "/Imports/x/clip 2.mov"),
                     ImportPair(from: studioClip, to: mine + "/Imports/x/studio.mov"), ImportPair(from: a, to: waiting + "/Imports/x/A001.mov"),
                     ImportPair(from: b, to: mine + "/Imports/x/B.mov")]
        let reply = Imports().copy(id: "g1", pairs, sources: [at("Movies"), at("Downloads"), at("Studio")], destinations: Imports.copyDestinations(server: "s"),
                                   waiting: MediaFiles.importsFolders(server: "s", allowed: false), media: media) { _ in }
        XCTAssertEqual((reply["failed"] as? [[String: String]])?.map { $0["error"] ?? "" }, [
            "\(clip) is in the Media folder \(other): drop the folder with the footage itself",
            "\(at("Movies/alias/clip.mov")) is in the Media folder \(other): drop the folder with the footage itself",
            "\(studioClip) is in the Media folder \(studio): drop the folder with the footage itself",   // another server's
            "Allow Waiting on this Mac in Settings → Folders first.",
        ])
        // an IPv6 server keys as "fd00::5:8443" and its token by host "fd00::5": its folders still count
        MediaFiles.setServerFolders([.init(id: "f6", path: at("Six"), workspaces: ["*"], use: "media")], server: "fd00::5:8443")
        XCTAssertTrue(MediaFiles.signedInMediaFolders(signedIn: { $0 == "fd00::5" }).contains(at("Six")))
        // a path this window wasn't given: the same answer whether or not it is in a library (nothing to probe)
        let probe = Imports().copy(id: "g2", [ImportPair(from: studioClip, to: mine + "/Imports/x/s.mov"), ImportPair(from: at("Nowhere/x.mov"), to: mine + "/Imports/x/n.mov")],
                                   sources: [], destinations: Imports.copyDestinations(server: "s"), media: media) { _ in }
        XCTAssertEqual((probe["failed"] as? [[String: String]])?.map { $0["error"] ?? "" }, Array(repeating: "Not a file from a drop or a pick in this window.", count: 2))
        // Downloads is a Media folder only of a server this Mac left: it blocks nothing
        XCTAssertEqual((reply["copied"] as? [[String: String]])?.map { $0["to"] }, [mine + "/Imports/x/B.mov"])
    }

    func testScanFindsMediaOnlyInGrantedFolders() throws {
        try write("Footage/A001.MOV")
        try write("Footage/Day 2/song.mp3")
        try write("Footage/Day 2/still.heic")
        try write("Footage/notes.txt")
        try write("Footage/.hidden.mov")
        try write("Footage/.cache/C.mov")
        try write("Footage/Tool.app/Contents/D.mov")
        try write("Other/E.mov")
        try FileManager.default.createSymbolicLink(atPath: at("Footage/link.mov"), withDestinationPath: at("Other/E.mov"))
        try FileManager.default.createSymbolicLink(atPath: at("Footage/OtherLink"), withDestinationPath: at("Other"))
        let reply = Imports.scan(at("Footage"), granted: [at("Footage")])
        let found = Set((reply["files"] as? [[String: Any]] ?? []).compactMap { $0["path"] as? String })
        XCTAssertEqual(found, [at("Footage/A001.MOV"), at("Footage/Day 2/song.mp3"), at("Footage/Day 2/still.heic")])
        XCTAssertNotNil(Imports.scan(at("Other"), granted: [at("Footage")])["error"])
        XCTAssertEqual((Imports.scan(at("Footage"), granted: [at("Footage")], max: 1)["files"] as? [Any])?.count, 1)
    }

    /// The same bytes and hashes as node's crypto (sha256 of String(size), the first MiB, the last MiB over 2 MiB).
    func testQuickPrintMatchesThePage() throws {
        let vectors: [(Int, String)] = [
            (10, "1c1f758fd6518ebea3430d680ad66cd1ec082267822301d3ec2b79f768ad32ad"),
            (1_500_000, "7db8075b05d28821a7b9684f93988550e0e6c5d54669241da2a8bc12d5a234a5"),
            (3 * (1 << 20) + 5, "0b278b3a924fefb72630a3220cfa132a13070a87f6f177aee8e38b81443ea522"),
        ]
        for (size, hex) in vectors {
            let bytes = Data((0..<size).map { UInt8(($0 * 7 + 3) % 251) })
            XCTAssertEqual(Imports.quickPrint(try write("p\(size).mov", bytes)), hex, "size \(size)")
        }
        XCTAssertNil(Imports.quickPrint(at("missing.mov")))
    }

    func testPicturesServed() throws {
        try write("Drop/still.jpg")
        if case .file(_, let type) = MediaFiles.gate(at("Drop/still.jpg"), granted: [at("Drop")]) { XCTAssertEqual(type, "image/jpeg") } else { XCTFail("not served") }
        XCTAssertTrue(MediaFiles.isMedia("/a/B.TIFF"))
        XCTAssertFalse(MediaFiles.isMedia("/a/b.txt"))
    }

    // setup's Library folder (11-19): the folder names in a picked folder, and its missing folders made on Done

    func testMakeAskParsed() {
        XCTAssertEqual(importAsk(#"import:make:{"in":"/Volumes/Tiny/Lib","names":["Source media"]}"#), .make(in: "/Volumes/Tiny/Lib", names: ["Source media"]))
        XCTAssertEqual(importAsk(#"import:make:{"in":"~/Movies/Creator Toolset/Tiny","names":[]}"#), .make(in: NSHomeDirectory() + "/Movies/Creator Toolset/Tiny", names: []))
        XCTAssertNil(importAsk(#"import:make:{"in":"/a","names":["1","2","3","4","5","6","7","8","9","10","11"]}"#))
    }

    func testSubfoldersAreFolderNamesOnlyNoHiddenSortedAndCapped() throws {
        for name in ["FOOTAGE", "EXPORTS", ".cache", "b", "a", "c"] {
            try FileManager.default.createDirectory(atPath: at("lib/\(name)"), withIntermediateDirectories: true)
        }
        try write("lib/notes.txt")
        XCTAssertEqual(Imports.subfolders(at("lib")), ["a", "b", "c", "EXPORTS", "FOOTAGE"])
        XCTAssertEqual(Imports.subfolders(at("lib"), limit: 2), ["a", "b"])
        XCTAssertEqual(Imports.subfolders(at("not-there")), [])
    }

    func testMakeCreatesOnlyTheMissingFoldersAndSaysWhatIsThere() throws {
        try FileManager.default.createDirectory(atPath: at("lib/FOOTAGE"), withIntermediateDirectories: true)
        var granted: [String] = []
        let r = Imports.make(in: at("lib"), names: ["FOOTAGE", "Project files", "Final exports"], allowed: [at("lib")], grant: { granted.append($0) })
        XCTAssertEqual(r["made"] as? [String], [at("lib/Project files"), at("lib/Final exports")])
        XCTAssertEqual((r["failed"] as? [[String: String]])?.count, 0)
        XCTAssertEqual(r["children"] as? [String], ["Final exports", "FOOTAGE", "Project files"])
        XCTAssertEqual(granted, [at("lib/Project files"), at("lib/Final exports")])
        // made again: nothing new
        XCTAssertEqual(Imports.make(in: at("lib"), names: ["Project files"], allowed: [at("lib")], grant: { _ in })["made"] as? [String], [])
    }

    func testMakeIntoTheFolderBesideAPickAndIntoANewDefaultPlace() throws {
        try FileManager.default.createDirectory(atPath: at("moo/FOOTAGE"), withIntermediateDirectories: true)
        // existing folders: FOOTAGE was picked, PROJECTS goes in the folder it is in
        let beside = Imports.make(in: at("moo"), names: ["Project files"], allowed: [], folders: [at("moo/FOOTAGE")], grant: { _ in })
        XCTAssertEqual(beside["made"] as? [String], [at("moo/Project files")])
        // the library's default place, not there yet, inside an allowed root
        let fresh = Imports.make(in: at("root/Tiny"), names: ["Source media"], allowed: [at("root")], grant: { _ in })
        XCTAssertEqual(fresh["made"] as? [String], [at("root/Tiny/Source media")])
    }

    /// A dropped file is in `allowed` only: the folder it lies in is not a folder grant, so no folder may be made there.
    func testMakeNeverGrantsTheFolderOfADroppedFile() throws {
        try FileManager.default.createDirectory(atPath: at("Documents"), withIntermediateDirectories: true)
        let pdf = at("Documents/contract.pdf")
        try Data("x".utf8).write(to: URL(fileURLWithPath: pdf))
        var granted: [String] = []
        let r = Imports.make(in: at("Documents"), names: ["Invoices"], allowed: [pdf], folders: [], grant: { granted.append($0) })
        XCTAssertNotNil(r["error"])
        XCTAssertNil(r["children"])
        XCTAssertFalse(FileManager.default.fileExists(atPath: at("Documents/Invoices")))
        XCTAssertEqual(granted, [])
    }

    func testMakeRefusesAFolderNotAllowedAndNamesThatArePaths() throws {
        try FileManager.default.createDirectory(atPath: at("lib"), withIntermediateDirectories: true)
        XCTAssertNotNil(Imports.make(in: at("lib"), names: ["x"], allowed: [at("elsewhere")], grant: { _ in })["error"])
        let r = Imports.make(in: at("lib"), names: ["../out", ".hidden", ""], allowed: [at("lib")], grant: { _ in })
        XCTAssertEqual((r["failed"] as? [[String: String]])?.count, 3)
        XCTAssertFalse(FileManager.default.fileExists(atPath: at("out")))
    }

    /// A 40×20 picture written as `type` (a PNG or a HEIC), turned by EXIF `orientation`.
    private func picture(_ path: String, type: UTType, orientation: Int = 1) throws {
        let ctx = CGContext(data: nil, width: 40, height: 20, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
        ctx.setFillColor(red: 0.2, green: 0.6, blue: 0.4, alpha: 1)
        ctx.fill(CGRect(x: 0, y: 0, width: 40, height: 20))
        try FileManager.default.createDirectory(atPath: (path as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
        let dest = try XCTUnwrap(CGImageDestinationCreateWithURL(URL(fileURLWithPath: path) as CFURL, type.identifier as CFString, 1, nil))
        CGImageDestinationAddImage(dest, ctx.makeImage()!, [kCGImagePropertyOrientation: orientation] as CFDictionary)
        XCTAssertTrue(CGImageDestinationFinalize(dest))
    }

    func testThumbAskParsed() {
        XCTAssertEqual(importAsk(#"import:thumb:{"path":"/Volumes/Tiny/a.heic","max":480}"#), .thumb(path: "/Volumes/Tiny/a.heic", max: 480))
        XCTAssertEqual(importAsk(#"import:thumb:{"path":"/a.jpg"}"#), .thumb(path: "/a.jpg", max: 480))
        XCTAssertEqual(importAsk(#"import:thumb:{"path":"/a.jpg","max":99999}"#), .thumb(path: "/a.jpg", max: 2048))
        XCTAssertNil(importAsk(#"import:thumb:{"max":480}"#))
    }

    func testThumbMakesAJpegOfAPictureMacOSReadsTurnedAndOnlyInsideAllowedFolders() throws {
        try picture(at("lib/side.heic"), type: .heic, orientation: 6) // a phone's picture taken on its side
        let r = Imports.thumb(at("lib/side.heic"), max: 480, allowed: [at("lib")])
        let jpeg = try XCTUnwrap(Data(base64Encoded: try XCTUnwrap(r["thumb"] as? String)))
        XCTAssertEqual(Array(jpeg.prefix(2)), [0xFF, 0xD8])
        XCTAssertEqual(r["width"] as? Int, 20) // turned: the 40×20 picture stands 20×40
        XCTAssertEqual(r["height"] as? Int, 40)
        try picture(at("other/a.png"), type: .png)
        XCTAssertNotNil(Imports.thumb(at("other/a.png"), max: 480, allowed: [at("lib")])["error"])
        FileManager.default.createFile(atPath: at("lib/not-a-picture.heic"), contents: Data("x".utf8))
        XCTAssertNotNil(Imports.thumb(at("lib/not-a-picture.heic"), max: 480, allowed: [at("lib")])["error"])
    }

    func testIndexAskParsedAndAnsweredOnlyInsideAllowedFolders() throws {
        XCTAssertEqual(importAsk(#"import:index:{"path":"/Volumes/Tiny/a.mp4"}"#), .index("/Volumes/Tiny/a.mp4"))
        XCTAssertNil(importAsk(#"import:index:{}"#))
        try picture(at("lib/a.png"), type: .png)
        XCTAssertEqual(Imports.index(at("lib/a.png"), allowed: [at("lib")])["width"] as? Int, 40)
        XCTAssertNotNil(Imports.index(at("lib/a.png"), allowed: [at("other")])["error"])
    }

    func testCopyOneReportsIncrementalOneMegabyteChunks() throws {
        let size = (2 << 20) + (512 << 10)
        let src = try write("Drop/clip.mp4", Data(repeating: 7, count: size))
        let dst = at("Lib/clip.mp4")
        try FileManager.default.createDirectory(atPath: at("Lib"), withIntermediateDirectories: true)
        var chunks: [Int64] = []
        try Imports.copyOne(from: src, to: dst, onBytes: { chunks.append($0) })
        XCTAssertEqual(chunks, [1 << 20, 1 << 20, 512 << 10])
        XCTAssertEqual(chunks.reduce(0, +), Int64(size))
    }

    /// When a source is not in ephemeral window drops/picks (`sources`), `import:copy` allows only a regular non-hidden
    /// media file approved by `MediaFiles.gate` for the active server + explicit workspace, while preserving all refusals.
    func testCopyAllowsGrantedRegularMediaFileForActiveWorkspaceAndRejectsUnsafeSources() throws {
        let suite = "import-granted-tests-\(UUID().uuidString)"
        let was = MediaFiles.defaults
        MediaFiles.defaults = UserDefaults(suiteName: suite)!
        let tmpClip = "/tmp/ct-import-test-\(UUID().uuidString).mp4"
        try Data("tmp".utf8).write(to: URL(fileURLWithPath: tmpClip))
        defer {
            try? FileManager.default.removeItem(atPath: tmpClip)
            MediaFiles.defaults.removePersistentDomain(forName: suite)
            MediaFiles.defaults = was
        }

        let mine = at("Mine")
        let exportsA = at("ExportsA")
        let exportsB = at("ExportsB")
        let exportsOther = at("ExportsOther")
        for d in [mine, exportsA, exportsB, exportsOther] {
            try FileManager.default.createDirectory(atPath: d, withIntermediateDirectories: true)
        }
        MediaFiles.setServerFolders([
            .init(id: "m1", path: mine, workspaces: ["ws-a"], use: "media"),
            .init(id: "e1", path: exportsA, workspaces: ["ws-a"], use: "exports"),
            .init(id: "e2", path: exportsB, workspaces: ["ws-b"], use: "exports"),
        ], server: "s")
        MediaFiles.setServerFolders([
            .init(id: "o1", path: exportsOther, workspaces: ["*"], use: "exports"),
        ], server: "other.test")
        MediaFiles.allow(mine, server: "s")
        MediaFiles.allow(exportsA, server: "s")
        MediaFiles.allow(exportsB, server: "s")
        MediaFiles.allow(exportsOther, server: "other.test")

        let good = try write("ExportsA/clip.mp4", Data("video".utf8))
        let envFile = try write("ExportsA/.env", Data("SECRET=1".utf8))
        let txtFile = try write("ExportsA/notes.txt", Data("hello".utf8))
        let hiddenMedia = try write("ExportsA/.secret.mp4", Data("hidden".utf8))
        let dirPlain = at("ExportsA/Subdir")
        let dirNamedMedia = at("ExportsA/Folder.mp4")
        try FileManager.default.createDirectory(atPath: dirPlain, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(atPath: dirNamedMedia, withIntermediateDirectories: true)
        let linkToTxt = at("ExportsA/disguised.mp4")
        let linkToHidden = at("ExportsA/visible.mp4")
        let linkToTmp = at("ExportsA/escape.mp4")
        try FileManager.default.createSymbolicLink(atPath: linkToTxt, withDestinationPath: txtFile)
        try FileManager.default.createSymbolicLink(atPath: linkToHidden, withDestinationPath: hiddenMedia)
        try FileManager.default.createSymbolicLink(atPath: linkToTmp, withDestinationPath: tmpClip)
        let otherWsClip = try write("ExportsB/other-ws.mp4", Data("ws-b".utf8))
        let otherServerClip = try write("ExportsOther/other-server.mp4", Data("other".utf8))
        let mediaFolderClip = try write("Mine/library-clip.mp4", Data("lib".utf8))

        // End-to-end via Imports.answer with explicit workspace: allows granted regular media file even when `sources` is empty
        let dest = mine + "/Imports/Reel/clip.mp4"
        let askPayload = try JSONSerialization.data(withJSONObject: [
            "id": "ws-ok-1",
            "workspace": "ws-a",
            "files": [["from": good, "to": dest]],
        ])
        let ask = "import:copy:" + String(decoding: askPayload, as: UTF8.self)
        let okExp = expectation(description: "granted copy succeeds")
        Imports().answer(ask, sources: [], server: "s") { reply in
            XCTAssertEqual((reply["copied"] as? [[String: String]])?.map { $0["to"] }, [dest])
            XCTAssertEqual((reply["failed"] as? [[String: String]])?.count, 0)
            okExp.fulfill()
        }
        wait(for: [okExp], timeout: 5)
        XCTAssertEqual(try Data(contentsOf: URL(fileURLWithPath: dest)), Data("video".utf8))

        // Without explicit workspace in `import:copy`, `sources: []` MUST NOT widen to `workspace: nil`
        let noWsPayload = try JSONSerialization.data(withJSONObject: [
            "id": "ws-nil-1",
            "files": [["from": good, "to": mine + "/Imports/Reel/no-ws.mp4"]],
        ])
        let noWsAsk = "import:copy:" + String(decoding: noWsPayload, as: UTF8.self)
        let noWsExp = expectation(description: "missing workspace refuses granted fallback")
        Imports().answer(noWsAsk, sources: [], server: "s") { reply in
            XCTAssertEqual((reply["copied"] as? [[String: String]])?.count, 0)
            XCTAssertEqual((reply["failed"] as? [[String: String]])?.map { $0["error"] }, ["Not a file from a drop or a pick in this window."])
            noWsExp.fulfill()
        }
        wait(for: [noWsExp], timeout: 5)

        // All unsafe or out-of-scope paths are rejected with the uniform refusal error
        let grantedA = MediaFiles.granted(server: "s", workspace: "ws-a")
        let rejected = [envFile, txtFile, hiddenMedia, dirPlain, dirNamedMedia, linkToTxt, linkToHidden, tmpClip, linkToTmp, otherWsClip, otherServerClip]
        let rejectedPairs = rejected.enumerated().map { i, path in
            ImportPair(from: path, to: mine + "/Imports/Rejected/file-\(i).mp4")
        }
        let refused = Imports().copy(id: "ws-rej-1", rejectedPairs, sources: [], granted: grantedA, destinations: Imports.copyDestinations(server: "s"), media: [mine]) { _ in }
        XCTAssertEqual((refused["copied"] as? [[String: String]])?.count, 0)
        XCTAssertEqual((refused["failed"] as? [[String: String]])?.map { $0["error"] },
                       Array(repeating: "Not a file from a drop or a pick in this window.", count: rejected.count))

        // Existing `signedInMediaFolders` and `copyDestinations` checks are preserved for granted sources
        let mediaAndDest = Imports().copy(
            id: "ws-preserve-1",
            [
                ImportPair(from: mediaFolderClip, to: mine + "/Imports/Reel/lib.mp4"),
                ImportPair(from: good, to: at("Unallowed/clip.mp4")),
            ],
            sources: [],
            granted: grantedA,
            destinations: Imports.copyDestinations(server: "s"),
            media: [mine]
        ) { _ in }
        XCTAssertEqual((mediaAndDest["copied"] as? [[String: String]])?.count, 0)
        XCTAssertEqual((mediaAndDest["failed"] as? [[String: String]])?.map { $0["error"] }, [
            "\(mediaFolderClip) is in the Media folder \(mine): drop the folder with the footage itself",
            "Not a folder this app copies into.",
        ])
    }

    @MainActor
    func testAssistantFolderMediaAllowedForOwnServerOnly() throws {
        let prevHome = Imports.home
        let prevDefaults = MediaFiles.defaults
        let suite = "import-assistant-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defaults.removePersistentDomain(forName: suite)
        Imports.home = root
        MediaFiles.defaults = defaults
        defer {
            Imports.home = prevHome
            MediaFiles.defaults = prevDefaults
            defaults.removePersistentDomain(forName: suite)
        }

        let server = "studio.example.test"
        let localServer = "127.0.0.1:58039"
        XCTAssertNil(assistantFolderPath(server: "", home: root))
        XCTAssertEqual(assistantFolderPath(server: server, home: root), assistantFolder(host: server, home: root).path)
        XCTAssertEqual(assistantFolderPath(server: localServer, home: root), assistantFolder(host: "127.0.0.1-58039", home: root).path)

        let ownDir = assistantFolder(host: server, home: root).appendingPathComponent("sfx", isDirectory: true)
        let otherDir = assistantFolder(host: "other.example.test", home: root).appendingPathComponent("sfx", isDirectory: true)
        try FileManager.default.createDirectory(at: ownDir, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: otherDir, withIntermediateDirectories: true)
        let wav = ownDir.appendingPathComponent("paper whoosh.wav").path
        let note = ownDir.appendingPathComponent("secret.txt").path
        let symlinkWav = ownDir.appendingPathComponent("fake.wav").path
        let otherWav = otherDir.appendingPathComponent("theirs.wav").path
        try Data(repeating: 7, count: 64).write(to: URL(fileURLWithPath: wav))
        try Data("secret".utf8).write(to: URL(fileURLWithPath: note))
        try FileManager.default.createSymbolicLink(atPath: symlinkWav, withDestinationPath: note)
        try Data(repeating: 9, count: 64).write(to: URL(fileURLWithPath: otherWav))

        // ProjectScheme.defaultGranted grants only this server's assistant folder, without polluting MediaFiles.granted
        XCTAssertEqual(MediaFiles.granted(server: server, workspace: nil), [])
        let pageGrants = ProjectScheme.defaultGranted(page: URL(string: "https://\(server)/chat"), workspace: "ws-1", home: root)
        if case .file = MediaFiles.gate(wav, granted: pageGrants, roots: []) {} else { XCTFail("expected own assistant wav to pass gate") }
        XCTAssertEqual(MediaFiles.gate(note, granted: pageGrants, roots: []), .status(415))
        XCTAssertEqual(MediaFiles.gate(symlinkWav, granted: pageGrants, roots: []), .status(415))
        XCTAssertEqual(MediaFiles.gate(otherWav, granted: pageGrants, roots: []), .status(403))

        // import:print and import:hash allow media in own assistant folder, reject non-media, symlinks to non-media, and other server's assistant folder
        let printPayload = try JSONSerialization.data(withJSONObject: ["paths": [wav, note, symlinkWav, otherWav]])
        let printAsk = "import:print:" + String(decoding: printPayload, as: UTF8.self)
        let printExp = expectation(description: "print own assistant wav")
        Imports().answer(printAsk, sources: [], server: server) { reply in
            let prints = reply["prints"] as? [String: String] ?? [:]
            XCTAssertNotNil(prints[wav])
            XCTAssertNil(prints[note])
            XCTAssertNil(prints[symlinkWav])
            XCTAssertNil(prints[otherWav])
            printExp.fulfill()
        }
        wait(for: [printExp], timeout: 5)

        let hashAsk = "import:hash:" + String(decoding: printPayload, as: UTF8.self)
        let hashExp = expectation(description: "hash own assistant wav")
        Imports().answer(hashAsk, sources: [], server: server) { reply in
            let hashes = reply["hashes"] as? [String: String] ?? [:]
            XCTAssertNotNil(hashes[wav])
            XCTAssertNil(hashes[note])
            XCTAssertNil(hashes[symlinkWav])
            XCTAssertNil(hashes[otherWav])
            hashExp.fulfill()
        }
        wait(for: [hashExp], timeout: 5)

        // import:copy copies media from own assistant folder into Imports/ even without a workspace grant, and refuses other server's
        let mine = at("Library")
        try FileManager.default.createDirectory(atPath: mine, withIntermediateDirectories: true)
        MediaFiles.setServerFolders([.init(id: "f1", path: mine, workspaces: ["*"], use: "media")], server: server)
        MediaFiles.allow(mine, server: server)
        let copyPayload = try JSONSerialization.data(withJSONObject: [
            "id": "asst-copy-1",
            "files": [
                ["from": wav, "to": mine + "/Imports/SFX/paper whoosh.wav"],
                ["from": otherWav, "to": mine + "/Imports/SFX/theirs.wav"],
            ],
        ])
        let copyAsk = "import:copy:" + String(decoding: copyPayload, as: UTF8.self)
        let copyExp = expectation(description: "copy own assistant wav")
        Imports().answer(copyAsk, sources: [], server: server) { reply in
            let copied = reply["copied"] as? [[String: String]] ?? []
            let failed = reply["failed"] as? [[String: String]] ?? []
            XCTAssertEqual(copied.map { $0["from"] }, [wav])
            XCTAssertEqual(failed.map { $0["from"] }, [otherWav])
            copyExp.fulfill()
        }
        wait(for: [copyExp], timeout: 5)
    }
}
