import Foundation
import QuartzCore
import WebKit
import XCTest
@testable import CreatorToolsetMac

final class NativeDesignerBridgeTests: XCTestCase {
    func testOnlyThePosterExportSkipsVideos() {
        guard case .export(false)? = nativeDesignerAsk("native-designer:export"),
              case .export(true)? = nativeDesignerAsk("native-designer:export-posters") else {
            return XCTFail("Expected distinct slide and poster exports")
        }
    }

    func testMotionNeedsAScopedDesign() {
        let request = #"native-designer:motion:{"design":"\#(design)","frame":2,"times":[0,250]}"#
        XCTAssertFalse(isNativeDesignerAsk(request))
        guard case .motion(let body)? = nativeDesignerAsk(request) else { return XCTFail("missing motion request") }
        XCTAssertEqual(body["times"] as? [Int], [0, 250])
        XCTAssertNil(nativeDesignerAsk(#"native-designer:motion:{"design":"../other"}"#))
        XCTAssertNil(nativeDesignerAsk(#"native-designer:motion:{}"#))
    }

    private let design = "0f8fad5b-d9cb-469f-a165-70867728950e"

    private let rect = #"{"x":0,"y":48,"width":1200,"height":700,"visible":true,"interactive":true,"holes":[]}"#

    func testAnOpenNamesADesignAndItsSlotAndMayCarryTheScriptThatRebuildsIt() {
        guard case .open(let id, let slot, let script, _)? = nativeDesignerAsk(#"native-designer:open:{"designId":"\#(design)","rect":\#(rect)}"#) else {
            return XCTFail("a plain open")
        }
        XCTAssertEqual(id, design)
        XCTAssertEqual(slot.rect, CGRect(x: 0, y: 48, width: 1200, height: 700))
        XCTAssertNil(script)

        let withScript = #"native-designer:open:{"designId":"\#(design)","rect":\#(rect),"script":{"steps":[{"command":"node.create","params":{"type":"frame"}}],"pictures":["abc12345.png"]}}"#
        guard case .open(_, _, let made?, _)? = nativeDesignerAsk(withScript) else { return XCTFail("an open with its script") }
        XCTAssertEqual(made.steps.count, 1)
        XCTAssertEqual(made.pictures, ["abc12345.png"])
    }

    func testOnlyAFontsOwnAddressIsFetchedAsAFont() {
        let ask = #"native-designer:open:{"designId":"\#(design)","rect":\#(rect),"fonts":["/fonts/Inter-Bold.ttf","/api/designs/fonts/0123456789abcdef","/api/auth/check","/fonts/../users.json","https://example.com/a.ttf","/fonts/a.woff2"]}"#
        guard case .open(_, _, _, let fonts)? = nativeDesignerAsk(ask) else { return XCTFail("an open with fonts") }
        XCTAssertEqual(fonts, ["/fonts/Inter-Bold.ttf", "/api/designs/fonts/0123456789abcdef"])
    }

    func testAnOpenThatCouldReachAnotherFileIsNoAsk() {
        // the id becomes a folder's name here and part of an address on the server
        XCTAssertNil(nativeDesignerAsk(#"native-designer:open:{"designId":"../../Documents","rect":\#(rect)}"#))
        XCTAssertNil(nativeDesignerAsk(#"native-designer:open:{"designId":"\#(design)"}"#), "no slot: it would open unseen")
        // a picture's name is fetched from the server and written beside the document
        let climbing = #"native-designer:open:{"designId":"\#(design)","rect":\#(rect),"script":{"steps":[],"pictures":["../../x.png"]}}"#
        XCTAssertNil(nativeDesignerAsk(climbing))
    }

    func testOnlyTheAsksThePageSendsAreAsks() {
        XCTAssertTrue(isNativeDesignerAsk("native-designer:videos"))
        guard case .videos? = nativeDesignerAsk("native-designer:videos") else { return XCTFail("the export's videos") }
        XCTAssertTrue(isNativeDesignerAsk("native-designer:status"))
        XCTAssertTrue(isNativeDesignerAsk("native-designer:save-quick"))
        XCTAssertFalse(isNativeDesignerAsk("native-designer:quit"))
        XCTAssertFalse(isNativeDesignerAsk("native-editor:status"))
        // no ask hands a command of the page's own to the Designer
        XCTAssertNil(nativeDesignerAsk(#"native-designer:call:{"method":"engine.execute","params":{"command":"file.open","params":{"path":"/etc/hosts"}}}"#))
    }

    func testADesignsNameIsItsDocumentsFileName() {
        XCTAssertEqual(designerFileName("Tiny Acrobatics carousel"), "Tiny Acrobatics carousel.figcraft")
        XCTAssertEqual(designerFileName("Mat / ramp: week 2"), "Mat  ramp week 2.figcraft")
        XCTAssertEqual(designerFileName("   "), "Design.figcraft")
        XCTAssertEqual(designerFileName(".hidden"), "Design.figcraft")
        XCTAssertLessThanOrEqual(designerFileName(String(repeating: "a", count: 400)).count, 89)
    }

    func testAScriptsPicturesBecomeTheFilesFetchedForIt() {
        let folder = URL(fileURLWithPath: "/work/pictures")
        let steps: [[String: Any]] = [
            ["command": "image.place", "params": ["path": "ct-picture:abc12345.png", "parent": ["$ref": "slide"]]],
            ["command": "command.batch", "params": ["commands": [["command": "image.place", "params": ["path": "ct-picture:zz99zz99.jpg"]]]]],
            // not a picture's name: left as written, so it places nothing rather than some other file
            ["command": "image.place", "params": ["path": "ct-picture:../../secret"]],
        ]
        let placed = designerSteps(steps, picturesIn: folder)
        XCTAssertEqual((placed[0]["params"] as? [String: Any])?["path"] as? String, "/work/pictures/abc12345.png")
        XCTAssertEqual(((placed[0]["params"] as? [String: Any])?["parent"] as? [String: Any])?["$ref"] as? String, "slide")
        let inner = ((placed[1]["params"] as? [String: Any])?["commands"] as? [[String: Any]])?.first?["params"] as? [String: Any]
        XCTAssertEqual(inner?["path"] as? String, "/work/pictures/zz99zz99.jpg")
        XCTAssertEqual((placed[2]["params"] as? [String: Any])?["path"] as? String, "ct-picture:../../secret")
    }

    /// The Designer itself with no window, its frames run from here, and a bridge that drives it; `stop` ends it.
    /// Set CT_DESIGNER_DYLIB to the built library to exercise the actual engine: without it the test is skipped.
    @MainActor
    private func windowlessDesigner(in root: URL) throws -> (embed: FilmcraftEmbed, engine: UnsafeMutableRawPointer, bridge: NativeDesignerBridge, stop: () -> Void) {
        guard ProcessInfo.processInfo.environment["CT_DESIGNER_DYLIB"] != nil else {
            throw XCTSkip("Set CT_DESIGNER_DYLIB to test the embedded Designer.")
        }
        let embed = try XCTUnwrap(FilmcraftEmbed.designer)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        let layer = CAMetalLayer()
        layer.frame = CGRect(x: 0, y: 0, width: 1100, height: 740)
        layer.contentsScale = 1
        let port = try NativeEditorRPC.pickFreePort()
        let token = try NativeEditorRPC.generateToken()
        let config: [String: Any] = ["controlPort": Int(port), "controlToken": token, "dataDir": root.path,
                                     "width": 1100, "height": 740, "scale": 1]
        let json = String(decoding: try JSONSerialization.data(withJSONObject: config), as: UTF8.self)
        let engine = try XCTUnwrap(embed.create(Unmanaged.passUnretained(layer).toOpaque(), json))
        embed.event(engine, #"{"t":"visible","on":false}"#)
        _ = embed.frame(engine)
        let pump = Task { @MainActor in
            while !Task.isCancelled {
                autoreleasepool { _ = embed.frame(engine) }
                try? await Task.sleep(for: .milliseconds(10))
            }
        }
        let bridge = NativeDesignerBridge()
        bridge.workRoot = root
        bridge.attachForTesting(port: port, token: token)
        return (embed, engine, bridge, { pump.cancel(); embed.destroy(engine); withExtendedLifetime(layer) {} })
    }

    @MainActor
    func testLiveStrokeUsesTheUnsavedDocumentAndRejectsAnOldRevision() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let (_, _, bridge, stop) = try windowlessDesigner(in: root)
        defer { stop() }
        let file = root.appendingPathComponent("Motion.figcraft")
        func run(_ command: String, _ params: [String: Any]) async throws -> Any {
            try await bridge.rpc("engine.execute", ["command": command, "params": params])
        }
        _ = try await run("file.new", ["name": "Motion"])
        let made = try await run("node.create", ["type": "frame", "width": 160, "height": 200]) as? [String: Any]
        let frame = try XCTUnwrap(made?["id"] as? Int)
        _ = try await run("file.save", ["path": file.path])
        let read = try await bridge.rpc("designer.motion", ["document": file.path]) as? [String: Any]
        let edit: [String: Any] = ["document": file.path, "uid": try XCTUnwrap(read?["document"]),
            "revision": try XCTUnwrap(read?["revision"]), "edits": [
                ["op": "draw", "node": frame, "path": "M20 50 Q60 20 140 50", "duration": 500],
                ["op": "set", "node": frame, "values": ["duration": 850, "poster": 400]]
            ]]
        _ = try await bridge.rpc("designer.motion", edit)
        do {
            _ = try await bridge.rpc("designer.motion", edit)
            XCTFail("An old edit ran twice")
        } catch { XCTAssertTrue(error.localizedDescription.contains("changed"), error.localizedDescription) }
        let look = try await bridge.rpc("designer.motion", ["document": file.path, "frame": frame, "times": [0, 250, 600]]) as? [String: Any]
        let images = try XCTUnwrap(look?["images"] as? [[String: Any]])
        XCTAssertEqual(Set(images.compactMap { $0["png"] as? String }).count, 3)
        // The tracker prepares curves from the unsaved slide on a worker. The
        // surrounding edits still run in order in one live request.
        let state = try await bridge.rpc("designer.motion", ["document": file.path, "frame": frame]) as? [String: Any]
        let layers = try XCTUnwrap(state?["layers"] as? [[String: Any]])
        let ink = try XCTUnwrap(layers.first { $0["path"] is String }?["id"] as? Int)
        let tracked: [[String: Any]] = [
            ["command": "motion.keyframe", "params": ["ids": [ink], "property": "Opacity", "time": 50]],
            ["op": "track", "node": ink, "point": [60, 60], "start": 100, "duration": 200],
            ["op": "sync", "node": ink, "ms": 10]
        ]
        _ = try await bridge.rpc("designer.motion", ["document": file.path, "uid": try XCTUnwrap(state?["document"]),
            "revision": try XCTUnwrap(state?["revision"]), "edits": tracked])
        let after = try await bridge.rpc("designer.motion", ["document": file.path, "frame": frame]) as? [String: Any]
        let result = try XCTUnwrap((after?["layers"] as? [[String: Any]])?.first { $0["id"] as? Int == ink })
        let motion = try XCTUnwrap(result["motion"] as? [String: Any])
        let keys = try XCTUnwrap(motion["x"] as? [[String: Any]])
        XCTAssertEqual(keys.count, 3)
        XCTAssertEqual(keys.first?["ms"] as? Int, 110)
        _ = try await run("file.save", ["path": file.path])
        let poster = root.appendingPathComponent("Poster.png")
        let reply = try await bridge.rpc("designer.poster", ["document": file.path, "frame": frame, "path": poster.path]) as? [String: Any]
        XCTAssertEqual(reply?["ms"] as? Int, 400)
        XCTAssertTrue(FileManager.default.fileExists(atPath: poster.path))
    }

    /// A movie let go on the canvas is copied first as the Designer plays it, then added where it was dropped. One
    /// whose design was left for another meanwhile is added to neither.
    @MainActor
    func testADroppedMovieIsAddedToTheDesignItWasDroppedOnAndNoOther() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let (embed, engine, bridge, stop) = try windowlessDesigner(in: root)
        defer { stop() }
        func run(_ command: String, _ params: [String: Any] = [:]) async throws -> Any {
            try await bridge.rpc("engine.execute", ["command": command, "params": params], timeout: 60)
        }
        /// How many layers of the document in front carry the movie's name.
        func added() async throws -> Int {
            let seen = try await bridge.rpc("document.inspect", [:], timeout: 30)
            return String(decoding: try JSONSerialization.data(withJSONObject: seen), as: UTF8.self).components(separatedBy: "\"First steps\"").count - 1
        }
        func settles(_ count: Int) async throws -> Bool {
            for _ in 0..<60 {
                if try await added() == count { return true }
                try await Task.sleep(for: .milliseconds(250))
            }
            return false
        }
        // a movie to drop: the Designer's own export of a layer with a keyframe
        _ = try await run("file.new", ["name": "First"])
        let made = try await run("shape.rectangle", ["x": 0, "y": 0, "width": 64, "height": 64]) as? [String: Any]
        let layer = try XCTUnwrap(made?["id"] as? Int)
        _ = try await run("motion.timeline", ["duration": 300, "fps": 10])
        _ = try await run("motion.keyframe", ["ids": [layer], "property": "Opacity", "time": 0])
        let movie = root.appendingPathComponent("First steps.mp4")
        _ = try await run("motion.export", ["format": "mp4", "path": movie.path])
        let drop = String(decoding: try JSONSerialization.data(withJSONObject: ["t": "files", "phase": "drop", "paths": [movie.path], "x": 600, "y": 380]), as: UTF8.self)

        embed.event(engine, drop)
        let landed = try await settles(1)
        XCTAssertTrue(landed, "the movie is a layer of the design it was dropped on")

        // dropped again, and another document opened before its copy was ready
        embed.event(engine, drop)
        _ = try await run("file.new", ["name": "Second"])
        try await Task.sleep(for: .seconds(6))
        let inSecond = try await added()
        XCTAssertEqual(inSecond, 0, "another document never takes it")
        _ = try await run("doc.switch", ["index": 0])
        let inFirst = try await added()
        XCTAssertEqual(inFirst, 1, "and the first has the one it was given")
    }

    @MainActor
    func testFocusingFramesSelectsOnlyThoseFramesAndFitsThemInTheOpenDesign() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let (_, _, bridge, stop) = try windowlessDesigner(in: root)
        defer { stop() }
        let fake = FakeSite()
        fake.answer = { _ in (200, #"{"id":"\#(self.design)","name":"Slides","updatedAt":1}"#) }
        bridge.getSite = { Site(base: fake.url, cookies: []) }
        func ask(_ action: String, scope: String = "current") async throws -> [String: Any] {
            let data = try JSONSerialization.data(withJSONObject: ["scope": scope, "action": action])
            return await bridge.handleAsk("native-designer:session:" + String(decoding: data, as: UTF8.self))
        }
        let opened = try await ask(#"""
        open:{"designId":"\#(design)","rect":\#(rect),"script":{"pictures":[],"steps":[
            {"command":"node.create","params":{"type":"frame","name":"Other","x":0,"y":0,"width":120,"height":160}},
            {"command":"node.create","params":{"type":"frame","name":"Style 7","x":3000,"y":0,"width":120,"height":160}},
            {"command":"node.create","params":{"type":"frame","name":"Style 8","x":3000,"y":200,"width":120,"height":160}}
        ]}}
        """#)
        XCTAssertEqual(opened["ok"] as? Bool, true, "\(opened)")
        let before = try await bridge.rpc("engine.execute", ["command": "view.get"]) as? [String: Any]
        let focused = try await ask(#"focus:{"ids":[3,4]}"#)
        XCTAssertEqual(focused["ok"] as? Bool, true, "\(focused)")
        let stale = try await ask(#"focus:{"ids":[2]}"#, scope: "previous")
        XCTAssertEqual(stale["ok"] as? Bool, false)
        let info = try await bridge.rpc("document.inspect", ["depth": 0]) as? [String: Any]
        XCTAssertEqual(info?["selection"] as? [Int], [3, 4])
        let after = try await bridge.rpc("engine.execute", ["command": "view.get"]) as? [String: Any]
        XCTAssertGreaterThan(try XCTUnwrap(after?["zoom"] as? Double), try XCTUnwrap(before?["zoom"] as? Double))
        XCTAssertEqual(try XCTUnwrap(after?["cx"] as? Double), 3060, accuracy: 1)
    }

    @MainActor
    func testEngineSavesTheDocumentAndExportsInTheServersSlideOrder() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let (embed, engine, bridge, stop) = try windowlessDesigner(in: root)
        defer { stop() }

        let fake = FakeSite()
        // the server has no document until the first save, then that save with its pictures drawn
        let saved = NSLock()
        nonisolated(unsafe) var hasDocument = false
        fake.answer = { request in
            let revision = "00000000-0000-4000-8000-000000000001"
            if request.method == "GET" {
                let has = saved.withLock { hasDocument }
                let native = has ? #","native":{"at":2,"revision":"\#(revision)","frames":[{"id":3,"w":100,"h":160},{"id":2,"w":120,"h":160}]}"# : ""
                return (200, #"{"id":"\#(self.design)","name":"Slides","updatedAt":1\#(native)}"#)
            }
            saved.withLock { hasDocument = true }
            return (200, #"{"native":{"at":2,"revision":"\#(revision)","frames":[{"id":3,"w":0},{"id":2,"w":0}]}}"#)
        }
        bridge.getSite = { Site(base: fake.url, cookies: []) }
        let opened = await bridge.handleAsk(#"""
        native-designer:open:{"designId":"\#(design)","rect":\#(rect),"script":{"pictures":[],"steps":[
            {"command":"node.create","params":{"type":"frame","name":"Right","x":140,"y":0,"width":120,"height":160}},
            {"command":"node.create","params":{"type":"frame","name":"Left","x":0,"y":0,"width":100,"height":160}}
        ]}}
        """#)
        XCTAssertEqual(opened["ok"] as? Bool, true, "\(opened)")
        // the left frame fades over a fifth of a second: it moves, the right one is a still
        _ = try await bridge.rpc("engine.execute", ["command": "motion.timeline", "params": ["duration": 200, "fps": 10]])
        _ = try await bridge.rpc("engine.execute", ["command": "motion.keyframe", "params": ["ids": [3], "property": "Opacity", "time": 0]])
        let summary = try XCTUnwrap(EditorFrame(String(cString: XCTUnwrap(embed.frame(engine)))).designerExport)
        XCTAssertEqual(summary.frames, 2)
        XCTAssertEqual(summary.videos, 1, "Export offers the movie before the first save")
        let sent = await bridge.save(frames: true)
        XCTAssertEqual(sent["ok"] as? Bool, true, "\(sent)")
        var events: [[String: Any]] = []
        bridge.dispatchEvent = { events.append($0) }
        let drawn = await bridge.handleAsk("native-designer:videos")
        XCTAssertEqual(drawn["ok"] as? Bool, true, "\(drawn)")
        XCTAssertEqual(drawn["videos"] as? Int, 1)
        await bridge.close()
        let puts = fake.requests.filter { $0.method == "PUT" }
        XCTAssertEqual(puts.count, 4)
        // the picture of the frame that moves says how long it plays, and its video follows for the same save
        XCTAssertTrue(puts.contains { $0.path.contains("/frames/0?revision=") && $0.path.hasSuffix("&ms=200") })
        XCTAssertTrue(puts.contains { $0.path.contains("/frames/1?revision=") && !$0.path.contains("ms=") })
        let upload = try XCTUnwrap(puts.first { $0.path.contains("/frames/0/video?revision=") })
        XCTAssertTrue(upload.path.hasSuffix("&videoVersion=1"), "Even a silent render records audio support")
        let video = upload.body
        XCTAssertEqual(String(decoding: video.dropFirst(4).prefix(4), as: UTF8.self), "ftyp")
        XCTAssertFalse(puts.contains { $0.path.contains("/frames/1/video") })
        XCTAssertTrue(puts.first?.body.starts(with: [80, 75, 3, 4]) == true)
        for (index, width) in [100, 120].enumerated() {
            let png = try XCTUnwrap(puts.first { $0.path.contains("/frames/\(index)?revision=") }?.body)
            XCTAssertTrue(png.starts(with: [137, 80, 78, 71]))
            XCTAssertEqual(png.dropFirst(16).prefix(4).reduce(0) { $0 * 256 + Int($1) }, width)
        }
    }

    @MainActor
    func testExportDrawsOnlyTheSectionSelectedAtTheClick() async throws {
        guard ProcessInfo.processInfo.environment["CT_DESIGNER_DYLIB"] != nil else { throw XCTSkip("Needs the embedded Designer") }
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let web = AppWebView()
        defer { web.configuration.userContentController.removeAllScriptMessageHandlers() }
        let fake = FakeSite()
        let lock = NSLock()
        nonisolated(unsafe) var sent = false
        fake.answer = { request in
            if request.method == "GET", !lock.withLock({ sent }) {
                return (200, #"{"id":"\#(self.design)","name":"Slides","updatedAt":1}"#)
            }
            lock.withLock { sent = true }
            return (200, #"{"native":{"at":2,"revision":"00000000-0000-4000-8000-000000000001","frames":[{"id":2,"w":0},{"id":3,"w":0},{"id":4,"w":0}]}}"#)
        }
        let bridge = NativeDesignerBridge()
        bridge.webView = web
        bridge.workRoot = root
        bridge.getSite = { Site(base: fake.url, cookies: []) }
        defer { bridge.terminateSynchronously() }
        func ask(_ action: String) async throws -> [String: Any] {
            let data = try JSONSerialization.data(withJSONObject: ["scope": "test", "action": action])
            return await bridge.handleAsk("native-designer:session:" + String(decoding: data, as: UTF8.self))
        }
        let opened = try await ask(#"""
        open:{"designId":"\#(design)","rect":\#(rect),"script":{"pictures":[],"steps":[
            {"command":"node.create","params":{"type":"frame","x":0,"width":100,"height":160}},
            {"command":"node.create","params":{"type":"frame","x":200,"width":100,"height":160}},
            {"command":"node.create","params":{"type":"frame","x":400,"width":100,"height":160}}
        ]}}
        """#)
        XCTAssertEqual(opened["ok"] as? Bool, true, "\(opened)")
        _ = try await bridge.rpc("engine.execute", ["command": "motion.timeline", "params": ["duration": 200, "fps": 10]])
        _ = try await bridge.rpc("engine.execute", ["command": "motion.keyframe", "params": ["ids": [2, 4], "property": "Opacity", "time": 0]])
        _ = try await bridge.rpc("engine.execute", ["command": "object.wrapInSection", "params": ["ids": [3, 4]]])
        _ = try await bridge.rpc("ui.inspect")
        let message = try await ask("save-message")
        XCTAssertEqual(message["ok"] as? Bool, true, "\(message)")
        XCTAssertEqual(message["picked"] as? [Int], [5]) // The Section itself, before expanding it for export.
        XCTAssertEqual(message["dirty"] as? Bool, false)
        XCTAssertFalse(fake.requests.contains { $0.path.contains("/frames/") })
        var progress: [[String: Any]] = []
        bridge.dispatchEvent = { if $0["type"] as? String == "export-progress" { progress.append($0) } }
        let result = try await ask("export")
        XCTAssertEqual(result["ok"] as? Bool, true, "\(result)")
        XCTAssertEqual(result["selected"] as? [Int], [3, 4])
        XCTAssertEqual(progress.compactMap { $0["stage"] as? String }, ["slides", "slides", "upload"])
        XCTAssertEqual(progress.compactMap { $0["n"] as? Int }, [1, 2, 1])
        let puts = fake.requests.filter { $0.method == "PUT" && $0.path.contains("/frames/") }
        XCTAssertEqual(puts.count, 3)
        XCTAssertFalse(puts.contains { $0.path.contains("/frames/0") })
        XCTAssertTrue(puts.contains { $0.path.contains("/frames/1?") })
        XCTAssertTrue(puts.contains { $0.path.contains("/frames/2/video?") })
        let posters = try await ask("export-posters")
        XCTAssertEqual(posters["selected"] as? [Int], [3, 4])
        XCTAssertEqual(fake.requests.filter { $0.method == "PUT" && $0.path.contains("/video?") }.count, 1)

        var started = 0
        var savedEvents: [[String: Any]] = []
        bridge.dispatchEvent = { event in
            if event["type"] as? String == "saved" { savedEvents.append(event) }
            guard event["stage"] as? String == "slides" else { return }
            started += 1
            Task { @MainActor in
                _ = await bridge.handleAsk(#"native-designer:session:{"scope":"test","action":"stop-export"}"#)
            }
        }
        let stopped = try await ask("export")
        XCTAssertEqual(stopped["ok"] as? Bool, false)
        XCTAssertNil(stopped["changed"])
        XCTAssertEqual(started, 1)
        XCTAssertEqual(savedEvents.last?["at"] as? Double, 2)
        XCTAssertEqual(savedEvents.last?["pending"] as? Bool, true)
        XCTAssertEqual(bridge.statusReply()["dirty"] as? Bool, false)
        XCTAssertEqual(bridge.statusReply()["open"] as? Bool, true)

        bridge.dispatchEvent = { event in
            guard event["stage"] as? String == "upload" else { return }
            Task { @MainActor in
                _ = await bridge.handleAsk(#"native-designer:session:{"scope":"test","action":"stop-export"}"#)
            }
        }
        let stoppedUpload = try await ask("export")
        XCTAssertEqual(stoppedUpload["ok"] as? Bool, false)
        XCTAssertNil(stoppedUpload["changed"])
        XCTAssertEqual(bridge.statusReply()["open"] as? Bool, true)
    }

    @MainActor
    func testExportUsesTheSelectedPageEvenAfterASwitchWithoutEdits() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let (embed, engine, bridge, stop) = try windowlessDesigner(in: root)
        defer { stop() }
        let fake = FakeSite()
        fake.answer = { request in
            if request.method == "GET" { return (200, #"{"id":"\#(self.design)","name":"Slides","updatedAt":1}"#) }
            let page = request.path.hasSuffix("&page=3") ? 3 : 1
            return (200, #"{"native":{"at":2,"revision":"00000000-0000-4000-8000-000000000001","page":\#(page),"frames":[{"id":\#(page + 1),"w":0}]}}"#)
        }
        bridge.getSite = { Site(base: fake.url, cookies: []) }
        let opened = await bridge.handleAsk(#"""
        native-designer:open:{"designId":"\#(design)","rect":\#(rect),"script":{"pictures":[],"steps":[
            {"command":"node.create","params":{"type":"frame","width":100,"height":160}}
        ]}}
        """#)
        XCTAssertEqual(opened["ok"] as? Bool, true, "\(opened)")
        func run(_ command: String, _ params: [String: Any]) async throws {
            _ = try await bridge.rpc("engine.execute", ["command": command, "params": params])
        }
        try await run("page.setOpening", ["id": 1])
        try await run("page.add", ["name": "Movies"])
        try await run("node.create", ["type": "frame", "width": 100, "height": 160])
        try await run("motion.keyframe", ["ids": [4], "property": "Opacity", "time": 0])
        for page in [3, 1, 1] {
            try await run("page.select", ["id": page])
            let summary = try XCTUnwrap(EditorFrame(String(cString: XCTUnwrap(embed.frame(engine)))).designerExport)
            XCTAssertEqual(summary.videos, page == 3 ? 1 : 0)
            let result = await bridge.handleAsk("native-designer:save")
            XCTAssertEqual(result["ok"] as? Bool, true, "\(result)")
        }
        await bridge.close()
        let puts = fake.requests.filter { $0.method == "PUT" && $0.path.contains("native?") }
        XCTAssertEqual(puts.map { $0.path.suffix(7) }, ["&page=3", "&page=1"])
    }

    func testACopyLeftHereIsKeptUnlessTheServerHasAllOfIt() throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("designer-work-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        XCTAssertNil(NativeDesignerBridge.unsentCopy(in: folder))

        // a design rebuilt here whose first save never reached the server: nothing says it was sent, so it is the
        // only copy there is, and it stays
        let copy = folder.appendingPathComponent("Tiny Acrobatics carousel.figcraft")
        try Data("PK".utf8).write(to: copy)
        let never = NativeDesignerBridge.unsentCopy(in: folder)
        XCTAssertEqual(never?.copy.lastPathComponent, copy.lastPathComponent)
        XCTAssertNil(never?.sent)
        XCTAssertTrue(FileManager.default.fileExists(atPath: copy.path))

        // sent as it is now: no longer unsent, kept on disk as a clean cache for that server save
        let written = try XCTUnwrap(NativeDesignerBridge.modified(copy))
        NativeDesignerBridge.writeSent(.init(modified: written.timeIntervalSince1970, at: 1_700), in: folder)
        XCTAssertNil(NativeDesignerBridge.unsentCopy(in: folder))
        XCTAssertEqual(NativeDesignerBridge.cachedCopy(in: folder, matching: 1_700)?.lastPathComponent, copy.lastPathComponent)
        XCTAssertNil(NativeDesignerBridge.cachedCopy(in: folder, matching: 1_800))
        XCTAssertTrue(FileManager.default.fileExists(atPath: copy.path))

        // written again after the last send (the app quit before the next one): kept, with the server's save it started from
        try Data("PK".utf8).write(to: copy)
        let now = try XCTUnwrap(NativeDesignerBridge.modified(copy))
        NativeDesignerBridge.writeSent(.init(modified: now.timeIntervalSince1970 - 5, at: 1_700), in: folder)
        XCTAssertEqual(NativeDesignerBridge.unsentCopy(in: folder)?.sent?.at, 1_700)
        XCTAssertNil(NativeDesignerBridge.cachedCopy(in: folder, matching: 1_700))
    }

    func testALargeDocumentIsNotSentAtEveryChange() {
        // a small one goes every time
        XCTAssertTrue(NativeDesignerBridge.sendsNow(bytes: 200_000, sinceLast: 4, lastFailed: false))
        // one full of photos at most once a minute
        XCTAssertFalse(NativeDesignerBridge.sendsNow(bytes: 80_000_000, sinceLast: 4, lastFailed: false))
        XCTAssertTrue(NativeDesignerBridge.sendsNow(bytes: 80_000_000, sinceLast: 61, lastFailed: false))
        // a server that did not take the last one is not asked again at once, whatever the size
        XCTAssertFalse(NativeDesignerBridge.sendsNow(bytes: 200_000, sinceLast: 4, lastFailed: true))
        XCTAssertTrue(NativeDesignerBridge.sendsNow(bytes: 200_000, sinceLast: 16, lastFailed: true))
    }

    func testAnAIsToolsFindTheDesignersCommandLineByName() {
        // last on the PATH: found by name, and nothing of the person's own is shadowed
        let env = withBinaryOnPath(["PATH": "/usr/bin:/bin"], binary: "/Users/x/.local/bin/claude", helpers: "/Applications/App.app/Contents/Helpers")
        XCTAssertEqual(env["PATH"], "/Users/x/.local/bin:/usr/bin:/bin:/Applications/App.app/Contents/Helpers")
        // an app without them (a build with no Designer) changes nothing
        XCTAssertEqual(withBinaryOnPath(["PATH": "/usr/bin"], binary: "claude", helpers: nil)["PATH"], "/usr/bin")
    }

    func testACopySavedHereAfterTheLastOneSentIsNotOnTheServerYet() {
        let sent = Date(timeIntervalSince1970: 1_000)
        // saved in the Designer (its own Save) after the last send: the server lacks it
        XCTAssertTrue(NativeDesignerBridge.unsent(copyModified: sent.addingTimeInterval(2), sentModified: sent))
        XCTAssertFalse(NativeDesignerBridge.unsent(copyModified: sent, sentModified: sent))
        // never sent: a design just rebuilt here, a copy left by a run that ended first
        XCTAssertTrue(NativeDesignerBridge.unsent(copyModified: sent, sentModified: nil))
        XCTAssertFalse(NativeDesignerBridge.unsent(copyModified: nil, sentModified: nil))
    }

    /// A Designer as the bridge meets it: its open documents, and every command it was sent with the document named.
    private final class Designer: @unchecked Sendable {
        private let lock = NSLock()
        private var docs: [[String: Any]] = []
        private var got: [(command: String, document: String?)] = []
        /// A change made while a save is being written: the document is still changed after it.
        var editsWhileSaving = false
        var writeFails = false
        var exportFails = false
        var openFails = false
        var closeFails = false

        var commands: [(command: String, document: String?)] { lock.lock(); defer { lock.unlock() }; return got }
        func set(_ change: (inout [[String: Any]]) -> Void) { lock.lock(); change(&docs); lock.unlock() }

        func answer(_ call: MockControlServer.ReceivedCall) -> [String: Any] {
            lock.lock()
            defer { lock.unlock() }
            if call.method == "document.inspect" {
                got.append(("document.inspect", call.params["document"] as? String))
                return ["ok": true, "result": ["currentPage": 1, "pages": [["id": 1, "children": [["id": 2, "type": "FRAME", "name": "Cover"]]]]]]
            }
            let command = call.params["command"] as? String ?? ""
            let params = call.params["params"] as? [String: Any] ?? [:]
            let document = call.params["document"] as? String
            if command != "doc.list" { got.append((command, document)) }
            switch command {
            case "doc.list":
                return ["ok": true, "result": docs.enumerated().map { $1.merging(["index": $0]) { $1 } }]
            case "page.list":
                return ["ok": true, "result": [["id": 1, "current": true]]]
            case "file.open":
                if openFails { return ["ok": false, "error": "Corrupt document"] }
                for n in docs.indices { docs[n]["active"] = false }
                docs.append(["path": params["path"] as? String ?? "", "dirty": false, "active": true])
            case "file.save":
                if writeFails { return ["ok": false, "error": "Disk write failed"] }
                if let n = docs.firstIndex(where: { $0["path"] as? String == document }) {
                    docs[n]["dirty"] = editsWhileSaving
                    try? Data("PK\u{3}\u{4} saved".utf8).write(to: URL(fileURLWithPath: document ?? ""))
                }
            case "file.export":
                if exportFails { return ["ok": false, "error": "Rendering failed"] }
                try? Data("png".utf8).write(to: URL(fileURLWithPath: params["path"] as? String ?? ""))
            case "doc.switch":
                if let n = params["index"] as? Int, docs.indices.contains(n) {
                    for i in docs.indices { docs[i]["active"] = (i == n) }
                }
            case "file.close":
                if closeFails { return ["ok": false, "error": "Refused to close"] }
                if let n = params["index"] as? Int, docs.indices.contains(n) { docs.remove(at: n) }
            default: break
            }
            return ["ok": true, "result": [:] as [String: Any]]
        }
    }

    @MainActor
    func testDesignerFollowsThePageAtOpenAndWhenAppearanceChangesWithoutReopening() async throws {
        guard ProcessInfo.processInfo.environment["CT_DESIGNER_DYLIB"] != nil else {
            throw XCTSkip("Set CT_DESIGNER_DYLIB to test the embedded Designer.")
        }
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let web = AppWebView()
        defer { web.configuration.userContentController.removeAllScriptMessageHandlers() }
        let loaded = keyValueObservingExpectation(for: web, keyPath: "themeColor")
        web.loadHTMLString("<meta name='theme-color' content='#fafafa'>", baseURL: nil)
        await fulfillment(of: [loaded], timeout: 5)

        let fake = FakeSite()
        fake.answer = { request in
            if request.method == "GET" { return (200, #"{"id":"\#(self.design)","name":"Cover","updatedAt":1}"#) }
            return (200, #"{"native":{"at":2,"revision":"00000000-0000-4000-8000-000000000001","frames":[{"id":2,"w":0}]}}"#)
        }
        let bridge = NativeDesignerBridge()
        bridge.webView = web
        bridge.workRoot = root
        bridge.getSite = { Site(base: fake.url, cookies: []) }
        defer { bridge.terminateSynchronously() }
        func ask(_ action: String, scope: String = "current") async throws -> [String: Any] {
            let data = try JSONSerialization.data(withJSONObject: ["scope": scope, "action": action])
            return await bridge.handleAsk("native-designer:session:" + String(decoding: data, as: UTF8.self))
        }
        let opened = try await ask(#"""
        open:{"designId":"\#(design)","rect":\#(rect),"script":{"pictures":[],"steps":[
            {"command":"node.create","params":{"type":"frame","name":"Cover","width":120,"height":160}}
        ]}}
        """#)
        XCTAssertEqual(opened["ok"] as? Bool, true, "\(opened)")
        let saved = await bridge.save(frames: true)
        XCTAssertEqual(saved["ok"] as? Bool, true, "\(saved)")
        let view = try XCTUnwrap(web.editorView)
        func checkTheme(dark: Bool) async throws {
            // ui.inspect is answered before layout. Let the frame that received the input finish first.
            _ = try await bridge.rpc("ui.inspect")
            let state = try await bridge.rpc("ui.inspect") as? [String: Any]
            XCTAssertEqual(state?["dark"] as? Bool, dark)
            XCTAssertEqual((state?["tabs"] as? [Any])?.count, 1)
            XCTAssertTrue(web.editorView === view)
        }
        func setAppearance(dark: Bool) async throws {
            let changed = keyValueObservingExpectation(for: web, keyPath: "themeColor")
            let color = dark ? "#0b0b10" : "#fafafa"
            _ = try await web.evaluateJavaScript("document.querySelector('meta').content = '\(color)'")
            await fulfillment(of: [changed], timeout: 5)
            try await checkTheme(dark: dark)
        }
        try await checkTheme(dark: false)
        let stale = try await ask("theme-system", scope: "previous")
        XCTAssertEqual(stale["ok"] as? Bool, false)
        let following = try await ask("theme-system")
        XCTAssertEqual(following["ok"] as? Bool, true)
        try await setAppearance(dark: true)
        try await setAppearance(dark: false)

        // The moon button requests a change. Until the page accepts it, the Designer stays light.
        let requested = expectation(description: "The moon button asked the page for Dark")
        bridge.dispatchEvent = { event in
            if event["type"] as? String == "theme" {
                XCTAssertEqual(event["choice"] as? String, "dark")
                XCTAssertEqual(event["designId"] as? String, self.design)
                XCTAssertEqual(event["scope"] as? String, "current")
                requested.fulfill()
            }
        }
        // The windowless host starts at 1200 × 700. The theme button is 26 points from the right edge.
        view.send(["t": "focus", "on": true])
        view.send(["t": "move", "x": 1174, "y": 20])
        _ = try await bridge.rpc("ui.inspect")
        for down in [true, false] {
            view.send(["t": "button", "x": 1174, "y": 20, "b": 0, "down": down])
            _ = try await bridge.rpc("ui.inspect")
        }
        await fulfillment(of: [requested], timeout: 5)
        try await checkTheme(dark: false)
        let fixed = try await ask("theme-fixed")
        XCTAssertEqual(fixed["ok"] as? Bool, true)
        try await setAppearance(dark: true)
        await bridge.pollOnce()
        XCTAssertFalse(bridge.isDirty)

        _ = try await ask("close", scope: "previous")
        XCTAssertTrue(web.editorOpen)
        // Hold the document queue while the page leaves. The view must be free immediately.
        let busy = expectation(description: "Reload entered the document queue")
        var resume: CheckedContinuation<Void, Never>?
        bridge.getSite = {
            await withCheckedContinuation { resume = $0; busy.fulfill() }
            return Site(base: fake.url, cookies: [])
        }
        let reload = Task { try await ask("reload") }
        await fulfillment(of: [busy], timeout: 5)
        let close = Task { try await ask("close") }
        let released = expectation(for: NSPredicate { _, _ in web.editorOpen == false }, evaluatedWith: nil)
        await fulfillment(of: [released], timeout: 5)
        bridge.getSite = { Site(base: fake.url, cookies: []) }
        resume?.resume()
        _ = try await reload.value
        _ = try await close.value
    }

    @MainActor
    func testTheSaveLoopKeepsToTheDesignsOwnDocumentAndAlwaysSaysWhatIsLeft() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("designer-loop-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: root) }
        // the server: the design, its document, and each save taken
        let fake = FakeSite()
        fake.answer = { request in
            if request.method == "GET" { return (200, #"{"id":"\#(self.design)","name":"Tiny Acrobatics carousel","native":{"at":1000,"size":8,"frames":[]}}"#) }
            return (200, #"{"native":{"at":2000,"revision":"00000000-0000-4000-8000-000000000001","frames":[{"id":2,"w":0}]}}"#)
        }
        fake.bytes = { $0.method == "GET" && $0.path.contains("/native?v=") ? Data("PK\u{3}\u{4} doc".utf8) : nil }
        let designer = Designer()
        let control = MockControlServer(token: "t0k3n") { designer.answer($0) }
        var events: [[String: Any]] = []
        let bridge = NativeDesignerBridge()
        bridge.workRoot = root
        bridge.getSite = { Site(base: fake.url, cookies: []) }
        bridge.dispatchEvent = { events.append($0) }
        bridge.attachForTesting(port: control.port, token: "t0k3n")

        let opened = await bridge.handleAsk(#"native-designer:open:{"designId":"\#(design)","rect":\#(rect)}"#)
        XCTAssertEqual(opened["ok"] as? Bool, true, "\(opened)")
        let own = try XCTUnwrap(designer.commands.first { $0.command == "file.open" }).document == nil
            ? NativeDesignerBridge.workFolder(base: fake.url, designId: design, root: root).appendingPathComponent("Tiny Acrobatics carousel.figcraft").path : ""
        XCTAssertTrue(FileManager.default.fileExists(atPath: own))
        XCTAssertFalse(bridge.isDirty, "as the server has it")

        // the person opened a new file in the Designer: another tab is in front, and the design behind it is changed
        designer.set { docs in
            docs[0]["dirty"] = true
            docs[0]["active"] = false
            docs.append(["path": NSNull(), "dirty": false, "active": true])
        }
        await bridge.pollOnce()
        XCTAssertTrue(bridge.isDirty, "read from the design's own document, not from the tab in front")

        // a change made while the save is on its way: the page is told it is still changed, or it would never save again
        designer.editsWhileSaving = true
        events = []
        let saved = await bridge.save(frames: false)
        XCTAssertEqual(saved["ok"] as? Bool, true, "\(saved)")
        let told = events.compactMap { $0["type"] as? String }
        XCTAssertEqual(told.last, "dirty")
        XCTAssertEqual(events.last?["dirty"] as? Bool, true)
        XCTAssertTrue(told.contains("saved"))
        designer.editsWhileSaving = false
        let full = await bridge.save(frames: true)
        XCTAssertEqual(full["ok"] as? Bool, true)
        // every command of the save named the design's own document
        for command in ["file.save", "file.export"] {
            XCTAssertEqual(designer.commands.last { $0.command == command }?.document, own, command)
        }
        // the document went to the server from the save it started from, then its frame's picture
        let puts = fake.requests.filter { $0.method == "PUT" }.map(\.path)
        XCTAssertEqual(puts.first, "/api/designs/\(design)/native?since=1000")
        XCTAssertTrue(puts.contains { $0.hasPrefix("/api/designs/\(design)/native/frames/0?revision=00000000-0000-4000-8000-000000000001") })

        // its tab closed in the Designer: opened there again from its working copy, not left on the home screen
        designer.set { $0.removeAll { $0["path"] as? String == own } }
        await bridge.pollOnce()
        XCTAssertEqual(designer.commands.last { $0.command == "file.open" }?.command, "file.open")
        XCTAssertEqual(designer.commands.filter { $0.command == "file.open" }.count, 2)

        // changed here again, and saved somewhere else meanwhile: refused, and said so the person picks
        designer.set { docs in
            for n in docs.indices where docs[n]["path"] as? String == own { docs[n]["dirty"] = true }
        }
        fake.answer = { $0.method == "PUT" ? (409, #"{"error":"changed"}"#) : (200, "{}") }
        let refused = await bridge.save(frames: true)
        XCTAssertEqual(refused["changed"] as? Bool, true)
        let closed = await bridge.handleAsk("native-designer:close")
        XCTAssertEqual(closed["ok"] as? Bool, false)
        XCTAssertTrue((closed["error"] as? String)?.contains("saved on this Mac") == true)
        XCTAssertNil(bridge.activeDesignId)
        // not everything reached the server: its working copy stays for the next open
        XCTAssertTrue(FileManager.default.fileExists(atPath: own))
    }

    @MainActor
    func testRecoveredConversionOnlyReplacesTheConfirmedOriginal() async throws {
        let root = testFolder("designer-recovery")
        defer { try? FileManager.default.removeItem(at: root) }
        let fake = FakeSite()
        fake.answer = { request in
            if request.method == "GET" { return (200, #"{"id":"\#(self.design)","name":"Renamed","updatedAt":1100}"#) }
            // The assistant changed the original again after the first warning.
            guard request.path.hasSuffix("/native?since=0&source=1200") else { return (409, "{}") }
            return (200, #"{"native":{"at":1300,"revision":"00000000-0000-4000-8000-000000000009","frames":[]}}"#)
        }
        let folder = NativeDesignerBridge.workFolder(base: fake.url, designId: design, root: root)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        try Data("local edits".utf8).write(to: folder.appendingPathComponent("Slide.figcraft"))
        NativeDesignerBridge.writeSent(.init(modified: 0, at: nil, source: 1000), in: folder)
        let designer = Designer()
        let control = MockControlServer(token: "test") { designer.answer($0) }
        let bridge = NativeDesignerBridge()
        bridge.workRoot = root
        bridge.getSite = { Site(base: fake.url, cookies: []) }
        bridge.attachForTesting(port: control.port, token: "test")
        func request(_ action: String, _ expected: Int? = nil) async -> [String: Any] {
            var body: [String: Any] = ["scope": "current", "action": action]
            body["expected"] = expected
            let data = try! JSONSerialization.data(withJSONObject: body)
            return await bridge.handleAsk("native-designer:session:" + String(decoding: data, as: UTF8.self))
        }
        let opened = await request(#"open:{"designId":"\#(design)","rect":\#(rect)}"#, 1100)
        XCTAssertEqual(opened["dirty"] as? Bool, true, "\(opened)")
        let automatic = await request("save-quick")
        XCTAssertEqual(automatic["changed"] as? Bool, true)
        XCTAssertTrue(fake.requests.contains { $0.path.hasSuffix("/native?since=0&source=1000") })
        let stale = await request("save-original", 1100)
        XCTAssertEqual(stale["changed"] as? Bool, true)
        XCTAssertEqual(NativeDesignerBridge.unsentCopy(in: folder)?.sent?.source, 1000)
        let recovered = await request("save-original", 1200)
        XCTAssertEqual(recovered["at"] as? Double, 1300)
        XCTAssertFalse(bridge.isDirty)
        let closed = await request("close")
        XCTAssertEqual(closed["ok"] as? Bool, true)
        XCTAssertNil(NativeDesignerBridge.unsentCopy(in: folder))
        XCTAssertNotNil(NativeDesignerBridge.cachedCopy(in: folder, matching: 1300))
    }

    @MainActor
    func testOpeningReportsTheIncomingScopeAndRegistersConcurrentFontDownloadsInOrder() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let fake = FakeSite()
        let secondRequested = DispatchSemaphore(value: 0)
        fake.answer = { _ in (200, #"{"id":"\#(self.design)","name":"Slides","native":{"at":1000,"frames":[]}}"#) }
        fake.bytes = { request in
            switch request.path {
            case "/fonts/First.ttf":
                XCTAssertEqual(secondRequested.wait(timeout: .now() + 3), .success)
                return Data("first".utf8)
            case "/fonts/Second.ttf":
                secondRequested.signal()
                return Data("second".utf8)
            default: return request.path.contains("/native?v=") ? Data("document".utf8) : nil
            }
        }
        let designer = Designer()
        let control = MockControlServer(token: "test") { designer.answer($0) }
        let bridge = NativeDesignerBridge()
        defer { bridge.terminateSynchronously() }
        bridge.workRoot = root
        bridge.getSite = { Site(base: fake.url, cookies: []) }
        bridge.attachForTesting(port: control.port, token: "test")
        var events: [[String: Any]] = []
        bridge.dispatchEvent = { if $0["type"] as? String == "opening" { events.append($0) } }
        let action = #"open:{"designId":"\#(design)","rect":\#(rect),"fonts":["/fonts/First.ttf","/fonts/Second.ttf"]}"#
        let data = try JSONSerialization.data(withJSONObject: ["scope": "incoming", "action": action])
        let result = await bridge.handleAsk("native-designer:session:" + String(decoding: data, as: UTF8.self))
        XCTAssertEqual(result["ok"] as? Bool, true)
        XCTAssertTrue(events.allSatisfy { $0["scope"] as? String == "incoming" && $0["designId"] as? String == design })
        XCTAssertEqual(events.compactMap { $0["stage"] as? String }, ["fonts", "fonts", "checking", "download", "canvas"])
        XCTAssertEqual(events.prefix(2).compactMap { $0["n"] as? Int }, [1, 2])
        XCTAssertEqual(events.first?["of"] as? Int, 2)
        let fonts = control.calls.compactMap { ($0.params["params"] as? [String: Any])?["data"] as? String }
        XCTAssertEqual(fonts, ["first", "second"].map { Data($0.utf8).base64EncodedString() })
    }

    @MainActor
    func testOpeningReportsTheWaitWhileThePreviousDesignFinishesSaving() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let next = "00000000-0000-4000-8000-000000000002"
        let fake = FakeSite()
        fake.answer = { request in
            let id = request.path.contains(next) ? next : self.design
            return (200, #"{"id":"\#(id)","name":"Slides","native":{"at":1000,"revision":"00000000-0000-4000-8000-000000000001","frames":[{"id":2,"w":0}]}}"#)
        }
        fake.bytes = { $0.path.contains("/native?v=") ? Data("document".utf8) : nil }
        let designer = Designer()
        let control = MockControlServer(token: "test") { designer.answer($0) }
        let bridge = NativeDesignerBridge()
        defer { bridge.terminateSynchronously() }
        bridge.workRoot = root
        let site = Site(base: fake.url, cookies: [])
        bridge.getSite = { site }
        bridge.attachForTesting(port: control.port, token: "test")
        func open(_ id: String, scope: String) async throws -> [String: Any] {
            let action = #"open:{"designId":"\#(id)","rect":\#(rect)}"#
            let data = try JSONSerialization.data(withJSONObject: ["scope": scope, "action": action])
            return await bridge.handleAsk("native-designer:session:" + String(decoding: data, as: UTF8.self))
        }
        let first = try await open(design, scope: "old")
        XCTAssertEqual(first["ok"] as? Bool, true)

        // The close still owes a frame picture. Stop it before the server answers.
        let saving = expectation(description: "Saving the previous design")
        var resume: CheckedContinuation<Void, Never>?
        bridge.getSite = {
            await withCheckedContinuation { resume = $0; saving.fulfill() }
            return site
        }
        let close = Task { await bridge.close() }
        await fulfillment(of: [saving], timeout: 3)
        bridge.getSite = { site }
        let waiting = expectation(description: "New page knows why it is waiting")
        var stages: [String] = []
        bridge.dispatchEvent = { event in
            guard event["type"] as? String == "opening", let stage = event["stage"] as? String else { return }
            XCTAssertEqual(event["designId"] as? String, next)
            XCTAssertEqual(event["scope"] as? String, "new")
            stages.append(stage)
            if stage == "closing" { waiting.fulfill() }
        }
        let second = Task { try await open(next, scope: "new") }
        await fulfillment(of: [waiting], timeout: 3)
        XCTAssertEqual(stages, ["closing"])
        resume?.resume()
        await close.value
        let opened = try await second.value
        XCTAssertEqual(opened["ok"] as? Bool, true)
        XCTAssertEqual(stages.last, "canvas")
    }

    @MainActor
    func testCloseAndReloadCheckTheLiveTabAndKeepItOnFailure() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let fake = FakeSite()
        let revision = "00000000-0000-4000-8000-000000000009"
        fake.answer = { _ in (200, #"{"id":"\#(self.design)","name":"Slide","native":{"revision":"\#(revision)","at":1000,"frames":[{"id":2,"w":0}]}}"#) }
        fake.bytes = { $0.path.contains("/native?v=") ? Data("document".utf8) : nil }
        let designer = Designer()
        let control = MockControlServer(token: "test") { designer.answer($0) }
        let bridge = NativeDesignerBridge()
        bridge.workRoot = root
        bridge.getSite = { Site(base: fake.url, cookies: []) }
        bridge.attachForTesting(port: control.port, token: "test")
        func request(_ action: String, scope: String = "current") async -> [String: Any] {
            let data = try! JSONSerialization.data(withJSONObject: ["scope": scope, "action": action])
            return await bridge.handleAsk("native-designer:session:" + String(decoding: data, as: UTF8.self))
        }
        let opened = await request(#"open:{"designId":"\#(design)","rect":\#(rect)}"#)
        XCTAssertEqual(opened["ok"] as? Bool, true)
        _ = await request("close", scope: "earlier")
        XCTAssertEqual(bridge.activeDesignId, design)
        designer.set { $0[0]["dirty"] = true }
        XCTAssertFalse(bridge.isDirty, "the poll has not seen the edit")
        let refresh = await request("reload")
        XCTAssertEqual(refresh["changed"] as? Bool, true)
        designer.writeFails = true
        let closed = await request("close")
        XCTAssertEqual(closed["ok"] as? Bool, false)
        XCTAssertEqual(bridge.activeDesignId, design)
        XCTAssertFalse(designer.commands.contains { $0.command == "file.close" })
        let ready = await bridge.readyToQuit()
        XCTAssertFalse(ready)
        designer.writeFails = false
        let quick = await request("save-quick")
        XCTAssertEqual(quick["ok"] as? Bool, true)
        XCTAssertFalse(bridge.isDirty)
        designer.exportFails = true
        let failed = await request("save")
        XCTAssertEqual(failed["ok"] as? Bool, false)
        designer.exportFails = false
        let finished = await request("close")
        XCTAssertEqual(finished["ok"] as? Bool, true)
        XCTAssertNil(bridge.activeDesignId)
        XCTAssertTrue(fake.requests.contains { $0.method == "PUT" && $0.path.hasSuffix("frames/0?revision=" + revision) })
    }

    func testSelectedLegacyVideosUpgradeOnceEvenAfterReopening() throws {
        var slides: [[String: Any]] = [
            ["id": 2, "w": 100], ["id": 3, "ms": 4000], ["id": 7, "video": true], ["id": 9, "video": true], ["w": 100]
        ]
        let selected = NativeDesignerBridge.videoRequests(slides, only: [3, 7])
        XCTAssertEqual(selected.missing, [3])
        XCTAssertEqual(selected.legacy, [7])
        XCTAssertEqual(NativeDesignerBridge.videoRequests(slides, only: []).legacy, [])
        slides[2]["videoVersion"] = 1
        let data = try JSONSerialization.data(withJSONObject: slides)
        let reopened = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [[String: Any]])
        let requests = NativeDesignerBridge.videoRequests(reopened)
        XCTAssertEqual(requests.missing, [2, 3])
        XCTAssertEqual(requests.legacy, [9])
        XCTAssertEqual(NativeDesignerBridge.videoRequests(reopened, only: [7]).legacy, [])
    }

    func testExportDistinguishesASelectedSectionFromALooseLayerAndNoSelection() {
        let picked = EditorFrame(#"{"designerExport":{"path":"a","frames":91,"videos":19,"selected":[3,7],"selectedVideos":1}}"#)
        XCTAssertEqual(picked.designerExport?.selected, [3, 7])
        XCTAssertEqual(picked.designerExport?.selectedVideos, 1)
        XCTAssertEqual(EditorFrame(#"{"designerExport":{"path":"a","frames":91,"videos":19,"selected":[]}}"#).designerExport?.selected, [])
        XCTAssertNil(EditorFrame(#"{"designerExport":{"path":"a","frames":91,"videos":19}}"#).designerExport?.selected)
    }

    func testADesignsWorkingFolderIsItsOwnOnItsServer() {
        let root = URL(fileURLWithPath: "/app")
        let here = NativeDesignerBridge.workFolder(base: URL(string: "http://127.0.0.1:43127")!, designId: design, root: root)
        let there = NativeDesignerBridge.workFolder(base: URL(string: "https://studio.tinyacrobatics.example")!, designId: design, root: root)
        XCTAssertEqual(here.path, "/app/designer/work/127.0.0.1-43127/\(design)")
        XCTAssertNotEqual(here, there)
    }

    @MainActor
    func testSwitchingBetweenDesignsReusesWarmTabsAndEvictsToDiskCache() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("designer-warm-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: root) }
        let ids = [
            "00000000-0000-4000-8000-000000000011",
            "00000000-0000-4000-8000-000000000012",
            "00000000-0000-4000-8000-000000000013",
            "00000000-0000-4000-8000-000000000014",
        ]
        let fake = FakeSite()
        fake.answer = { request in
            let id = ids.first { request.path.contains($0) } ?? ids[0]
            return (200, #"{"id":"\#(id)","name":"Carousel \#(id.suffix(2))","native":{"at":1000,"revision":"00000000-0000-4000-8000-000000000001","frames":[]}}"#)
        }
        fake.bytes = { $0.path.contains("/native?v=") ? Data("PK\u{3}\u{4} doc".utf8) : nil }
        let designer = Designer()
        let control = MockControlServer(token: "warm") { designer.answer($0) }
        let bridge = NativeDesignerBridge()
        defer { bridge.terminateSynchronously() }
        bridge.workRoot = root
        bridge.getSite = { Site(base: fake.url, cookies: []) }
        bridge.attachForTesting(port: control.port, token: "warm")
        var stages: [String] = []
        bridge.dispatchEvent = { if $0["type"] as? String == "opening", let s = $0["stage"] as? String { stages.append(s) } }
        func ask(_ action: String, scope: String) async throws -> [String: Any] {
            let data = try JSONSerialization.data(withJSONObject: ["scope": scope, "action": action])
            return await bridge.handleAsk("native-designer:session:" + String(decoding: data, as: UTF8.self))
        }
        func downloads(of id: String) -> Int {
            fake.requests.filter { $0.method == "GET" && $0.path.contains("/api/designs/\(id)/native?v=") }.count
        }

        func assertOk(_ action: String, scope: String) async throws {
            let reply = try await ask(action, scope: scope)
            XCTAssertEqual(reply["ok"] as? Bool, true, "\(reply)")
        }

        // Open A, close A, open B, close B, then return to A: warm hit skips download, file.open, and view.zoomFit.
        try await assertOk(#"open:{"designId":"\#(ids[0])","rect":\#(rect)}"#, scope: "s1")
        try await assertOk("close", scope: "s1")
        try await assertOk(#"open:{"designId":"\#(ids[1])","rect":\#(rect)}"#, scope: "s2")
        try await assertOk("close", scope: "s2")
        let opensBeforeReturn = designer.commands.filter { $0.command == "file.open" }.count
        let zoomsBeforeReturn = designer.commands.filter { $0.command == "view.zoomFit" }.count
        stages = []
        try await assertOk(#"open:{"designId":"\#(ids[0])","rect":\#(rect)}"#, scope: "s3")
        XCTAssertEqual(downloads(of: ids[0]), 1, "returning to a warm design never re-downloads")
        XCTAssertEqual(designer.commands.filter { $0.command == "file.open" }.count, opensBeforeReturn)
        XCTAssertEqual(designer.commands.filter { $0.command == "view.zoomFit" }.count, zoomsBeforeReturn)
        XCTAssertEqual(designer.commands.last?.command, "doc.switch")
        XCTAssertEqual(stages, ["checking"])

        // Open C (3rd managed tab: fits within maxWarmTabs = 3, no eviction yet), then D (4th: evicts oldest warm tab B).
        try await assertOk("close", scope: "s3")
        try await assertOk(#"open:{"designId":"\#(ids[2])","rect":\#(rect)}"#, scope: "s4")
        XCTAssertEqual(designer.commands.filter { $0.command == "file.close" }.count, 0)
        try await assertOk("close", scope: "s4")
        try await assertOk(#"open:{"designId":"\#(ids[3])","rect":\#(rect)}"#, scope: "s5")
        XCTAssertEqual(designer.commands.filter { $0.command == "file.close" }.count, 1, "opening a 4th design evicts the oldest warm tab")

        // Reopening evicted B hits the disk cache: opens locally with no download.
        try await assertOk("close", scope: "s5")
        stages = []
        try await assertOk(#"open:{"designId":"\#(ids[1])","rect":\#(rect)}"#, scope: "s6")
        XCTAssertEqual(downloads(of: ids[1]), 1, "evicted warm tab still hits the disk cache")
        XCTAssertEqual(stages, ["checking", "canvas"])
    }

    @MainActor
    func testWarmTabReloadsWhenServerAdvancesAndPreservesLocalEditsOnParkedTab() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("designer-warm-stale-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: root) }
        let other = "00000000-0000-4000-8000-000000000022"
        let lock = NSLock()
        nonisolated(unsafe) var version = 1000
        let fake = FakeSite()
        fake.answer = { request in
            let id = request.path.contains(other) ? other : self.design
            let at = id == self.design ? lock.withLock { version } : 1000
            return (200, #"{"id":"\#(id)","name":"Slides","native":{"at":\#(at),"revision":"00000000-0000-4000-8000-000000000001","frames":[]}}"#)
        }
        fake.bytes = { $0.path.contains("/native?v=") ? Data("PK\u{3}\u{4} doc".utf8) : nil }
        let designer = Designer()
        let control = MockControlServer(token: "stale") { designer.answer($0) }
        let bridge = NativeDesignerBridge()
        defer { bridge.terminateSynchronously() }
        bridge.workRoot = root
        bridge.getSite = { Site(base: fake.url, cookies: []) }
        bridge.attachForTesting(port: control.port, token: "stale")
        func ask(_ action: String, scope: String) async throws -> [String: Any] {
            let data = try JSONSerialization.data(withJSONObject: ["scope": scope, "action": action])
            return await bridge.handleAsk("native-designer:session:" + String(decoding: data, as: UTF8.self))
        }
        func assertOk(_ action: String, scope: String) async throws {
            let reply = try await ask(action, scope: scope)
            XCTAssertEqual(reply["ok"] as? Bool, true, "\(reply)")
        }

        // Open design at v1000, park it, advance server to v2000, reopen -> closes stale warm tab and downloads v2000.
        try await assertOk(#"open:{"designId":"\#(design)","rect":\#(rect)}"#, scope: "s1")
        try await assertOk("close", scope: "s1")
        lock.withLock { version = 2000 }
        let refreshed = try await ask(#"open:{"designId":"\#(design)","rect":\#(rect)}"#, scope: "s2")
        XCTAssertEqual(refreshed["ok"] as? Bool, true)
        XCTAssertEqual(refreshed["at"] as? Double, 2000)
        XCTAssertTrue(fake.requests.contains { $0.path.contains("/api/designs/\(design)/native?v=2000") })
        XCTAssertEqual(designer.commands.filter { $0.command == "file.close" }.count, 1)

        // Park again at v2000, switch to another design, dirty the parked tab, and advance server to v3000.
        // Reopening preserves the dirty tab at v2000 instead of silently discarding local edits.
        try await assertOk("close", scope: "s2")
        try await assertOk(#"open:{"designId":"\#(other)","rect":\#(rect)}"#, scope: "s3")
        let own = NativeDesignerBridge.workFolder(base: fake.url, designId: design, root: root).appendingPathComponent("Slides.figcraft").path
        designer.set { docs in
            for n in docs.indices where docs[n]["path"] as? String == own { docs[n]["dirty"] = true }
        }
        lock.withLock { version = 3000 }
        let keptDirty = try await ask(#"open:{"designId":"\#(design)","rect":\#(rect)}"#, scope: "s4")
        XCTAssertEqual(keptDirty["ok"] as? Bool, true)
        XCTAssertEqual(keptDirty["dirty"] as? Bool, true)
        XCTAssertEqual(keptDirty["at"] as? Double, 2000)
        XCTAssertFalse(fake.requests.contains { $0.path.contains("/api/designs/\(design)/native?v=3000") })
    }

    func testPruneDiskCacheRemovesOldestCleanFoldersOnlyAndProtectsUnsentAndOpen() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("designer-prune-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: root) }
        let base = URL(string: "http://127.0.0.1:43127")!
        func makeFolder(_ id: String, bytes: Int, used: Date, unsent: Bool = false) throws -> URL {
            let folder = NativeDesignerBridge.workFolder(base: base, designId: id, root: root)
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            let file = folder.appendingPathComponent("Slides.figcraft")
            try Data(repeating: 0x41, count: bytes).write(to: file)
            let written = try XCTUnwrap(NativeDesignerBridge.modified(file))
            let sentMod = unsent ? written.timeIntervalSince1970 - 10 : written.timeIntervalSince1970
            NativeDesignerBridge.writeSent(.init(modified: sentMod, at: 1000), in: folder)
            try FileManager.default.setAttributes([.modificationDate: used], ofItemAtPath: NativeDesignerBridge.sentFile(in: folder).path)
            return folder
        }
        let now = Date()
        let oldest = try makeFolder("00000000-0000-4000-8000-000000000031", bytes: 10, used: now.addingTimeInterval(-300))
        let newest = try makeFolder("00000000-0000-4000-8000-000000000032", bytes: 10, used: now)
        let protected = try makeFolder("00000000-0000-4000-8000-000000000033", bytes: 10, used: now.addingTimeInterval(-400))
        let dirty = try makeFolder("00000000-0000-4000-8000-000000000034", bytes: 10, used: now.addingTimeInterval(-500), unsent: true)

        NativeDesignerBridge.pruneDiskCache(in: root, keeping: [protected], maxBytes: 12)
        XCTAssertFalse(FileManager.default.fileExists(atPath: oldest.path), "oldest clean folder past budget is pruned")
        XCTAssertTrue(FileManager.default.fileExists(atPath: newest.path), "newest clean folder stays within budget")
        XCTAssertTrue(FileManager.default.fileExists(atPath: protected.path), "open/warm folder is never pruned")
        XCTAssertTrue(FileManager.default.fileExists(atPath: dirty.path), "unsent local edits are never pruned")
    }

    @MainActor
    func testEvictingDirtyParkedTabSavesEditsForRecoveryAndFailedCloseKeepsTabTracked() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("designer-evict-dirty-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: root) }
        let ids = [
            "00000000-0000-4000-8000-000000000041",
            "00000000-0000-4000-8000-000000000042",
            "00000000-0000-4000-8000-000000000043",
            "00000000-0000-4000-8000-000000000044",
        ]
        let lock = NSLock()
        nonisolated(unsafe) var firstVersion = 1000
        let fake = FakeSite()
        fake.answer = { request in
            let id = ids.first { request.path.contains($0) } ?? ids[0]
            let at = id == ids[0] ? lock.withLock { firstVersion } : 1000
            return (200, #"{"id":"\#(id)","name":"Deck \#(id.suffix(2))","native":{"at":\#(at),"revision":"00000000-0000-4000-8000-000000000001","frames":[]}}"#)
        }
        fake.bytes = { $0.path.contains("/native?v=") ? Data("PK\u{3}\u{4} doc".utf8) : nil }
        let designer = Designer()
        let control = MockControlServer(token: "evict") { designer.answer($0) }
        let bridge = NativeDesignerBridge()
        defer { bridge.terminateSynchronously() }
        bridge.workRoot = root
        bridge.getSite = { Site(base: fake.url, cookies: []) }
        bridge.attachForTesting(port: control.port, token: "evict")
        func ask(_ action: String, scope: String) async throws -> [String: Any] {
            let data = try JSONSerialization.data(withJSONObject: ["scope": scope, "action": action])
            return await bridge.handleAsk("native-designer:session:" + String(decoding: data, as: UTF8.self))
        }
        func assertOk(_ action: String, scope: String) async throws {
            let reply = try await ask(action, scope: scope)
            XCTAssertEqual(reply["ok"] as? Bool, true, "\(reply)")
        }

        // If closing a stale warm tab fails, the tab stays tracked so retry closes it cleanly instead of orphaning it.
        try await assertOk(#"open:{"designId":"\#(ids[0])","rect":\#(rect)}"#, scope: "s1")
        try await assertOk("close", scope: "s1")
        lock.withLock { firstVersion = 2000 }
        designer.closeFails = true
        let failed = try await ask(#"open:{"designId":"\#(ids[0])","rect":\#(rect)}"#, scope: "s2")
        XCTAssertEqual(failed["ok"] as? Bool, false)
        designer.closeFails = false
        try await assertOk(#"open:{"designId":"\#(ids[0])","rect":\#(rect)}"#, scope: "s3")
        XCTAssertEqual(designer.commands.filter { $0.command == "file.close" }.count, 2, "retry still closed the tracked warm tab")

        // Park A at v2000, dirty its tab in Designer, then open 3 other designs so A is evicted.
        // Eviction must save A to disk before closing, and reopening A must recover those unsent edits without re-downloading.
        try await assertOk("close", scope: "s3")
        let firstFolder = NativeDesignerBridge.workFolder(base: fake.url, designId: ids[0], root: root)
        let firstDoc = firstFolder.appendingPathComponent("Deck 41.figcraft")
        // Ensure the saved file's mtime is strictly newer than sent.modified even on fast runs.
        NativeDesignerBridge.writeSent(.init(modified: (NativeDesignerBridge.modified(firstDoc)?.timeIntervalSince1970 ?? 0) - 5, at: 2000), in: firstFolder)
        designer.set { docs in
            for n in docs.indices where docs[n]["path"] as? String == firstDoc.path { docs[n]["dirty"] = true }
        }
        for (i, id) in ids.dropFirst().enumerated() {
            try await assertOk(#"open:{"designId":"\#(id)","rect":\#(rect)}"#, scope: "o\(i)")
            try await assertOk("close", scope: "o\(i)")
        }
        XCTAssertTrue(designer.commands.contains { $0.command == "file.save" && $0.document == firstDoc.path }, "dirty parked tab is saved before eviction")
        let downloadsBeforeRecover = fake.requests.filter { $0.path.contains("/api/designs/\(ids[0])/native?v=") }.count
        let recovered = try await ask(#"open:{"designId":"\#(ids[0])","rect":\#(rect)}"#, scope: "s4")
        XCTAssertEqual(recovered["ok"] as? Bool, true)
        XCTAssertEqual(recovered["dirty"] as? Bool, true, "reopening evicted dirty tab recovers unsent edits")
        XCTAssertEqual(recovered["at"] as? Double, 2000)
        XCTAssertEqual(fake.requests.filter { $0.path.contains("/api/designs/\(ids[0])/native?v=") }.count, downloadsBeforeRecover)
    }

    @MainActor
    func testDiskCacheHandlesCaseOnlyRenameAndClearsBrokenDownloadsOnOpenFailure() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("designer-cache-edge-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: root) }
        let lock = NSLock()
        nonisolated(unsafe) var designName = "my slides"
        let fake = FakeSite()
        fake.answer = { _ in
            let name = lock.withLock { designName }
            return (200, #"{"id":"\#(self.design)","name":"\#(name)","native":{"at":1000,"revision":"00000000-0000-4000-8000-000000000001","frames":[]}}"#)
        }
        fake.bytes = { $0.path.contains("/native?v=") ? Data("PK\u{3}\u{4} doc".utf8) : nil }
        let designer = Designer()
        let control = MockControlServer(token: "edge") { designer.answer($0) }
        let bridge = NativeDesignerBridge()
        defer { bridge.terminateSynchronously() }
        bridge.workRoot = root
        bridge.getSite = { Site(base: fake.url, cookies: []) }
        bridge.attachForTesting(port: control.port, token: "edge")
        func ask(_ action: String, scope: String) async throws -> [String: Any] {
            let data = try JSONSerialization.data(withJSONObject: ["scope": scope, "action": action])
            return await bridge.handleAsk("native-designer:session:" + String(decoding: data, as: UTF8.self))
        }
        func downloads() -> Int {
            fake.requests.filter { $0.path.contains("/api/designs/\(design)/native?v=") }.count
        }

        // First open fails in file.open -> broken cached copy is cleared so retry downloads fresh.
        designer.openFails = true
        let failed = try await ask(#"open:{"designId":"\#(design)","rect":\#(rect)}"#, scope: "s1")
        XCTAssertEqual(failed["ok"] as? Bool, false)
        XCTAssertEqual(downloads(), 1)
        designer.openFails = false
        let retried = try await ask(#"open:{"designId":"\#(design)","rect":\#(rect)}"#, scope: "s2")
        XCTAssertEqual(retried["ok"] as? Bool, true, "\(retried)")
        XCTAssertEqual(downloads(), 2, "retry after file.open failure re-downloads instead of reusing broken file")

        // Close, drop warm tab (simulating unload/restart), rename with capitalization only -> hits disk cache without deleting itself.
        let closed = try await ask("close", scope: "s2")
        XCTAssertEqual(closed["ok"] as? Bool, true)
        designer.set { $0.removeAll() }
        lock.withLock { designName = "My Slides" }
        let renamed = try await ask(#"open:{"designId":"\#(design)","rect":\#(rect)}"#, scope: "s3")
        XCTAssertEqual(renamed["ok"] as? Bool, true, "\(renamed)")
        XCTAssertEqual(downloads(), 2, "case-only rename still hits the disk cache")
        let folder = NativeDesignerBridge.workFolder(base: fake.url, designId: design, root: root)
        let files = try FileManager.default.contentsOfDirectory(atPath: folder.path)
        XCTAssertTrue(files.contains("My Slides.figcraft"), "expected renamed cached file, got \(files)")
    }
}
