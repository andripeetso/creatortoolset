import Foundation
import WebKit
import XCTest
@testable import CreatorToolsetMac

private final class SchemeProbeTask: NSObject, WKURLSchemeTask {
    let request: URLRequest
    let done: XCTestExpectation
    private(set) var response: HTTPURLResponse?
    private(set) var data = Data()
    private(set) var calls: [String] = []

    init(_ url: URL, _ done: XCTestExpectation, method: String = "GET", range: String? = nil) {
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.setValue(range, forHTTPHeaderField: "Range")
        self.request = request
        self.done = done
    }

    func didReceive(_ response: URLResponse) {
        calls.append("response")
        self.response = response as? HTTPURLResponse
    }
    func didReceive(_ data: Data) {
        calls.append("data")
        self.data.append(data)
    }
    func didFinish() {
        calls.append("finish")
        done.fulfill()
    }
    func didFailWithError(_ error: Error) {
        calls.append("fail")
        done.fulfill()
    }
}

final class MediaFilesTests: XCTestCase {
    private var root: URL!
    private var granted: URL!

    override func setUpWithError() throws {
        let base = ProcessInfo.processInfo.environment["CT_SCRATCH_DIR"].map { URL(fileURLWithPath: $0) } ?? FileManager.default.temporaryDirectory
        root = base.appendingPathComponent("media-files-tests/\(UUID().uuidString)", isDirectory: true)
        granted = root.appendingPathComponent("Footage", isDirectory: true)
        try FileManager.default.createDirectory(at: granted.appendingPathComponent("Day 1"), withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: root.appendingPathComponent("Footagebar"), withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: root)
    }

    private func write(_ relative: String) throws -> String {
        let file = root.appendingPathComponent(relative)
        try Data("x".utf8).write(to: file)
        return file.path
    }

    private func isFile(_ gate: MediaFiles.Gate) -> Bool {
        if case .file = gate { return true }
        return false
    }

    /// The same vector as src/lib/local-files.test.ts, so both sides agree on the encoding.
    func testCameraRawAndHeifArePictures() {
        for name in ["a.DNG", "b.cr2", "c.CR3", "d.arw", "e.nef", "f.raf", "g.rw2", "h.orf", "i.heif"] {
            XCTAssertEqual(MediaFiles.types[(name as NSString).pathExtension.lowercased()]?.hasPrefix("image/"), true, name)
        }
    }

    func testContainerAndAudioExtensionsAreMedia() {
        for name in ["a.mkv", "b.WEBM", "c.avi", "d.mxf", "e.aac", "f.ogg", "g.opus", "h.aif", "i.aiff", "j.caf"] {
            XCTAssertTrue(MediaFiles.isMedia(name), name)
        }
        XCTAssertFalse(MediaFiles.isMedia("notes.txt"))
    }

    func testURLRoundTrip() {
        let path = "/Volumes/Footage/Põhja rannik/A001 õhtu.MOV"
        let url = MediaFiles.url(path: path)
        XCTAssertEqual(url.absoluteString, "ctlocal://media/L1ZvbHVtZXMvRm9vdGFnZS9Qw7VoamEgcmFubmlrL0EwMDEgw7VodHUuTU9W")
        XCTAssertEqual(MediaFiles.path(from: url), path)
        XCTAssertEqual(MediaFiles.path(from: MediaFiles.url(path: "/a/b.wav")), "/a/b.wav")   // padding dropped and put back
        XCTAssertNil(MediaFiles.path(from: URL(string: "ctlocal://media/")!))
        XCTAssertNil(MediaFiles.path(from: URL(string: "ctlocal://media/a+b=")!))   // plain base64, not base64url
        XCTAssertNil(MediaFiles.path(from: URL(string: "ctlocal://0123456789ab/screen.mp4")!))
        XCTAssertNil(MediaFiles.path(from: MediaFiles.url(path: "relative/a.mov")))
    }

    func testOnlyMediaInsideAGrantedFolder() throws {
        let inside = try write("Footage/Day 1/A001.MOV")
        let outside = try write("Footagebar/A002.mov")   // shares the granted folder's name as a prefix
        let folders = [granted.path]
        XCTAssertTrue(isFile(MediaFiles.gate(inside, granted: folders)))
        if case .file(_, let type) = MediaFiles.gate(inside, granted: folders) { XCTAssertEqual(type, "video/quicktime") }
        XCTAssertEqual(MediaFiles.gate(outside, granted: folders), .status(403))
        XCTAssertEqual(MediaFiles.gate(inside, granted: []), .status(403))
        XCTAssertTrue(isFile(MediaFiles.gate(inside, granted: [root.path])), "a higher folder covers more")
        let notes = try write("Footage/notes.txt")
        XCTAssertEqual(MediaFiles.gate(notes, granted: folders), .status(415))
    }

    func testMissingFileIsNotFoundOnlyInsideAGrantedFolder() {
        let folders = [granted.path]
        XCTAssertEqual(MediaFiles.gate(granted.appendingPathComponent("Day 1/gone.wav").path, granted: folders), .status(404))
        XCTAssertEqual(MediaFiles.gate(granted.appendingPathComponent("No such/gone.wav").path, granted: folders), .status(404))
        XCTAssertEqual(MediaFiles.gate(root.appendingPathComponent("Footagebar/gone.wav").path, granted: folders), .status(403))
        XCTAssertEqual(MediaFiles.gate("/no/such/place.mov", granted: folders), .status(403))
    }

    func testSymlinksAndDotsCannotLeaveTheFolder() throws {
        let secret = try write("Footagebar/secret.mov")
        let folders = [granted.path]
        let link = granted.appendingPathComponent("link.mov")
        try FileManager.default.createSymbolicLink(atPath: link.path, withDestinationPath: secret)
        XCTAssertEqual(MediaFiles.gate(link.path, granted: folders), .status(403))
        let dirLink = granted.appendingPathComponent("elsewhere")
        try FileManager.default.createSymbolicLink(atPath: dirLink.path, withDestinationPath: root.appendingPathComponent("Footagebar").path)
        XCTAssertEqual(MediaFiles.gate(dirLink.appendingPathComponent("secret.mov").path, granted: folders), .status(403))
        XCTAssertEqual(MediaFiles.gate(granted.path + "/../Footagebar/secret.mov", granted: folders), .status(403))
        XCTAssertEqual(MediaFiles.gate(granted.path + "/./Day 1/../../Footagebar/secret.mov", granted: folders), .status(403))
        // a media name linking to a file that is not one
        let notes = try write("Footage/notes.txt")
        let disguised = granted.appendingPathComponent("disguised.mp4")
        try FileManager.default.createSymbolicLink(atPath: disguised.path, withDestinationPath: notes)
        XCTAssertEqual(MediaFiles.gate(disguised.path, granted: folders), .status(415))
        // a folder named like a video
        try FileManager.default.createDirectory(at: granted.appendingPathComponent("Clip.mov"), withIntermediateDirectories: true)
        XCTAssertEqual(MediaFiles.gate(granted.appendingPathComponent("Clip.mov").path, granted: folders), .status(404))
    }

    func testUnicodeFormsMatch() throws {
        let decomposed = "Po\u{0303}hja"   // õ as o + combining tilde, as some disks store it
        try FileManager.default.createDirectory(at: root.appendingPathComponent(decomposed), withIntermediateDirectories: true)
        let file = root.appendingPathComponent(decomposed).appendingPathComponent("a.wav")
        try Data("x".utf8).write(to: file)
        let composed = root.path + "/P\u{00F5}hja"
        XCTAssertTrue(isFile(MediaFiles.gate(composed + "/a.wav", granted: [root.path + "/" + decomposed])))
        XCTAssertTrue(isFile(MediaFiles.gate(file.path, granted: [composed])))
    }

    /// What the AI Editor may copy from (copyFrom): only what this window was given by a drop, exactly, and only for the
    /// server and workspace the page said it was dropped in. A drop alone grants it nothing.
    func testCopyFromIsTheDropExactlyForItsServerAndWorkspace() {
        let suite = "media-files-tests-\(UUID().uuidString)"
        let was = MediaFiles.defaults
        MediaFiles.defaults = UserDefaults(suiteName: suite)!
        defer { MediaFiles.defaults.removePersistentDomain(forName: suite); MediaFiles.defaults = was }
        MediaFiles.grantDropped([["path": "/Users/tiny/Downloads/A001.mov"]], server: "studio.tiny.test")
        XCTAssertNil(MediaFiles.defaults.array(forKey: MediaFiles.copyFromKey))   // played from its folder, never copied by that
        XCTAssertEqual(MediaFiles.picks("studio.tiny.test"), ["/Users/tiny/Downloads"])
        let sources = ["/Users/tiny/Downloads/A001.mov", "/Volumes/Tiny/Card"]
        let ask = #"import:chosen:{"workspace":"ws-tiny","paths":["/Users/tiny/Downloads/A001.mov","/Users/tiny/Downloads/other.mov"]}"#
        let got = expectation(description: "answered")
        Imports.shared.answer(ask, sources: sources, server: "studio.tiny.test") { reply in
            XCTAssertEqual(reply["kept"] as? Int, 1)   // other.mov was never dropped here
            got.fulfill()
        }
        wait(for: [got], timeout: 2)
        let entries = MediaFiles.defaults.array(forKey: MediaFiles.copyFromKey) as? [[String: Any]] ?? []
        XCTAssertEqual(entries.map { $0["path"] as? String }, ["/Users/tiny/Downloads/A001.mov"])
        XCTAssertEqual(entries.first?["server"] as? String, "studio.tiny.test")
        XCTAssertEqual(entries.first?["workspace"] as? String, "ws-tiny")
        XCTAssertNotNil(entries.first?["at"] as? Double)
        // the same drop again in another workspace is another entry; in the same one it replaces its own
        MediaFiles.chosen(["/Users/tiny/Downloads/A001.mov"], server: "studio.tiny.test", workspace: "ws-other")
        MediaFiles.chosen(["/Users/tiny/Downloads/A001.mov"], server: "studio.tiny.test", workspace: "ws-tiny")
        XCTAssertEqual((MediaFiles.defaults.array(forKey: MediaFiles.copyFromKey) as? [[String: Any]])?.compactMap { $0["workspace"] as? String }, ["ws-other", "ws-tiny"])
    }

    func testPickGrantsWhatWasPicked() throws {
        let suite = "media-files-pick-tests-\(UUID().uuidString)"
        let was = MediaFiles.defaults
        MediaFiles.defaults = UserDefaults(suiteName: suite)!
        defer { MediaFiles.defaults.removePersistentDomain(forName: suite); MediaFiles.defaults = was }
        // a picked folder is granted itself; a picked file only itself, never the folder it is in
        try FileManager.default.createDirectory(at: granted.appendingPathComponent("Day 1"), withIntermediateDirectories: true)
        let clip = URL(fileURLWithPath: try write("Footage/Day 1/clip.mov"))
        let other = try write("Footage/Day 1/other.mov")
        MediaFiles.grantPicked([granted, clip], server: "s")
        XCTAssertEqual(MediaFiles.picks("s"), [granted.path, clip.path])
        // the file alone opens; its neighbour, not picked, stays shut
        let only = [clip.path]
        XCTAssertTrue(isFile(MediaFiles.gate(clip.path, granted: only)))
        XCTAssertEqual(MediaFiles.gate(other, granted: only), .status(403))
    }

    func testNearestExisting() {
        XCTAssertEqual(MediaFiles.nearestExisting(granted.path + "/No such/deeper"), granted.path)
        XCTAssertEqual(MediaFiles.nearestExisting("/no/such/place"), "/")
    }

    func testRemoveUnchoosesCopyDestinationWhenNoServerHoldsIt() {
        let suite = "media-files-remove-tests-\(UUID().uuidString)"
        let was = MediaFiles.defaults
        MediaFiles.defaults = UserDefaults(suiteName: suite)!
        let folder = "/Volumes/TestRollback-\(UUID().uuidString)/Media"
        defer {
            Imports.unchoose(folder)
            MediaFiles.defaults.removePersistentDomain(forName: suite)
            MediaFiles.defaults = was
        }
        MediaFiles.add(folder, server: "s1")
        MediaFiles.add(folder, server: "s2")
        Imports.chose(folder)
        XCTAssertTrue(Imports.destinations.contains(folder))
        // still held by s2: copy destination stays
        MediaFiles.remove(folder, server: "s1")
        XCTAssertTrue(Imports.destinations.contains(folder))
        // last server drops it: copy destination goes too
        MediaFiles.remove(folder, server: "s2")
        XCTAssertFalse(Imports.destinations.contains(folder))
    }

    @MainActor
    func testProjectSchemeOptionsPreflightAndRangeCorsHeaders() throws {
        let clip = try write("Footage/Day 1/A001.mp4")
        let mediaURL = MediaFiles.url(path: clip)
        let folder = root!
        let allowed = [granted.path]
        let scheme = ProjectScheme(root: { folder }, granted: { _, _ in allowed })
        let web = WKWebView(frame: .zero)

        // OPTIONS preflight: 204 No Content with CORS headers allowing Range
        let preflight = SchemeProbeTask(mediaURL, expectation(description: "options"), method: "OPTIONS")
        scheme.webView(web, start: preflight)
        wait(for: [preflight.done], timeout: 5)
        XCTAssertEqual(preflight.response?.statusCode, 204)
        XCTAssertEqual(preflight.calls, ["response", "finish"])
        XCTAssertTrue(preflight.data.isEmpty)
        XCTAssertEqual(preflight.response?.value(forHTTPHeaderField: "Access-Control-Allow-Origin"), "*")
        XCTAssertEqual(preflight.response?.value(forHTTPHeaderField: "Access-Control-Allow-Methods"), "GET, HEAD, OPTIONS")
        XCTAssertEqual(preflight.response?.value(forHTTPHeaderField: "Access-Control-Allow-Headers"), "Range")
        let exposed = preflight.response?.value(forHTTPHeaderField: "Access-Control-Expose-Headers") ?? ""
        for header in ["Content-Range", "Content-Length", "Content-Type", "Accept-Ranges"] {
            XCTAssertTrue(exposed.contains(header), "expected \(header) in \(exposed)")
        }

        // GET Range: 206 Partial Content exposing Content-Range and Content-Type for JS fetch()
        let ranged = SchemeProbeTask(mediaURL, expectation(description: "range"), method: "GET", range: "bytes=0-0")
        scheme.webView(web, start: ranged)
        wait(for: [ranged.done], timeout: 5)
        XCTAssertEqual(ranged.response?.statusCode, 206)
        XCTAssertEqual(ranged.data.count, 1)
        XCTAssertEqual(ranged.response?.value(forHTTPHeaderField: "Content-Type"), "video/mp4")
        XCTAssertEqual(ranged.response?.value(forHTTPHeaderField: "Content-Range"), "bytes 0-0/1")
        XCTAssertEqual(ranged.response?.value(forHTTPHeaderField: "Content-Length"), "1")
        XCTAssertEqual(ranged.response?.value(forHTTPHeaderField: "Access-Control-Allow-Origin"), "*")
        let rangedExposed = ranged.response?.value(forHTTPHeaderField: "Access-Control-Expose-Headers") ?? ""
        XCTAssertTrue(rangedExposed.contains("Content-Range"))
        XCTAssertTrue(rangedExposed.contains("Content-Type"))

        // HEAD: 200 OK with headers and no body
        let head = SchemeProbeTask(mediaURL, expectation(description: "head"), method: "HEAD")
        scheme.webView(web, start: head)
        wait(for: [head.done], timeout: 5)
        XCTAssertEqual(head.response?.statusCode, 200)
        XCTAssertEqual(head.calls, ["response", "finish"])
        XCTAssertTrue(head.data.isEmpty)
        XCTAssertEqual(head.response?.value(forHTTPHeaderField: "Content-Type"), "video/mp4")
        XCTAssertEqual(head.response?.value(forHTTPHeaderField: "Content-Length"), "1")

        // Unsupported method: 405 with updated Allow header
        let post = SchemeProbeTask(mediaURL, expectation(description: "post"), method: "POST")
        scheme.webView(web, start: post)
        wait(for: [post.done], timeout: 5)
        XCTAssertEqual(post.response?.statusCode, 405)
        XCTAssertEqual(post.response?.value(forHTTPHeaderField: "Allow"), "GET, HEAD, OPTIONS")
    }

    func testGateStrictlyBlocksTmpAndAssistantPaths() throws {
        let tmpFile = "/tmp/ct-gate-test-\(UUID().uuidString).mp4"
        try Data("x".utf8).write(to: URL(fileURLWithPath: tmpFile))
        defer { try? FileManager.default.removeItem(atPath: tmpFile) }
        let assistantFile = root.appendingPathComponent("assistant/studio.example/render.mp4")
        try FileManager.default.createDirectory(at: assistantFile.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data("x".utf8).write(to: assistantFile)

        let folders = [granted.path]
        XCTAssertEqual(MediaFiles.gate(tmpFile, granted: folders), .status(403))
        XCTAssertEqual(MediaFiles.gate(assistantFile.path, granted: folders), .status(403))
    }
}
