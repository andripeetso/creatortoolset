import AppKit
import WebKit
import XCTest
@testable import CreatorToolsetMac

/// What a stand-in for libfilmcraft_embed.dylib was told. Its functions are C functions, which capture nothing.
private enum Told {
    static var config: String?
    static var events: [String] = []
    static var frames = 0
    static var depth = 0, deepest = 0
    static weak var view: EmbeddedEditorView?
    static let reply = strdup(#"{"after":-1,"cursor":"text","ime":{"x":1,"y":2,"w":3,"h":18}}"#)
    static let refusal = strdup("no graphics card")

    static let embed = FilmcraftEmbed(
        create: { _, config in
            Told.config = config.map { String(cString: $0) }
            return UnsafeMutableRawPointer(bitPattern: 1)
        },
        lastError: { UnsafePointer(Told.refusal) },
        destroy: { _ in },
        event: { _, json in
            Told.depth += 1
            Told.deepest = max(Told.deepest, Told.depth)
            let event = json.map { String(cString: $0) } ?? ""
            Told.events.append(event)
            // as a panel the editor opened would: the app's loop hands the view an event inside the call
            if event.contains("\"scroll\"") { MainActor.assumeIsolated { Told.view?.send(["t": "leave"]) } }
            Told.depth -= 1
        },
        frame: { _ in
            Told.frames += 1
            return UnsafePointer(Told.reply)
        },
        setWake: { _, _, _ in }
    )
}

final class EmbeddedEditorTests: XCTestCase {
    func testViewportAskAndWhoseThePointerIs() throws {
        let slot = #"{"visible":true,"x":10,"y":60,"width":800,"height":500,"interactive":true,"holes":[{"x":700,"y":60,"width":110,"height":200},{"x":0}]}"#
        XCTAssertTrue(isNativeEditorAsk("native-editor:viewport:\(slot)"))
        guard case .viewport(let viewport) = nativeEditorAsk("native-editor:viewport:\(slot)") else { return XCTFail("Expected a viewport ask") }
        XCTAssertEqual(viewport.rect, CGRect(x: 10, y: 60, width: 800, height: 500))
        XCTAssertEqual(viewport.holes, [CGRect(x: 700, y: 60, width: 110, height: 200)], "a hole with no size is left out")

        XCTAssertTrue(viewport.takes(CGPoint(x: 100, y: 100)))
        XCTAssertFalse(viewport.takes(CGPoint(x: 5, y: 100)), "beside the slot the pointer is the page's")
        XCTAssertFalse(viewport.takes(CGPoint(x: 750, y: 100)), "on a menu the page drew over the slot, the page's")
        XCTAssertTrue(viewport.takes(CGPoint(x: 750, y: 300)), "below that menu, the editor's again")
        var changed = viewport
        changed.interactive = false
        XCTAssertFalse(changed.takes(CGPoint(x: 100, y: 100)))
        changed = viewport
        changed.visible = false
        XCTAssertFalse(changed.takes(CGPoint(x: 100, y: 100)))

        XCTAssertNil(nativeEditorAsk(#"native-editor:viewport:{"visible":true,"x":10}"#))
        XCTAssertNil(nativeEditorAsk(#"native-editor:viewport:{"x":0,"y":0,"width":-1,"height":5}"#))
        XCTAssertNil(nativeEditorAsk("native-editor:viewport:not-json"))

        // an open may name the slot too, so the editor is in place before it is shown
        guard case .open(_, _, _, _, let rect) = nativeEditorAsk(#"native-editor:open:{"editId":"e1","draftName":"v1","rect":\#(slot)}"#) else {
            return XCTFail("Expected an open ask")
        }
        XCTAssertEqual(rect, viewport)
    }

    func testFrameAnswer() {
        let frame = EditorFrame(#"{"after":16,"cursor":"grab","ime":{"x":1,"y":2,"w":3,"h":18}}"#)
        XCTAssertEqual(frame.after, 16)
        XCTAssertEqual(frame.cursor, "grab")
        XCTAssertEqual(frame.ime, CGRect(x: 1, y: 2, width: 3, height: 18))
        XCTAssertNil(frame.designerExport)
        let designer = EditorFrame(#"{"designerExport":{"path":"slides.figcraft","frames":3,"videos":2}}"#)
        XCTAssertEqual(designer.designerExport, .init(path: "slides.figcraft", frames: 3, videos: 2, selected: nil, selectedVideos: 0))
        XCTAssertNil(EditorFrame(#"{"after":0,"cursor":"default","ime":null}"#).ime)
        XCTAssertEqual(EditorFrame("").after, -1, "no answer: no frame until the editor wakes the app")
    }

    @MainActor func testAppearanceReachesTheViewEvenBeforeItCanDraw() async throws {
        let page = AppWebView()
        defer { page.configuration.userContentController.removeAllScriptMessageHandlers() }
        let loaded = keyValueObservingExpectation(for: page, keyPath: "themeColor")
        page.loadHTMLString("<meta name='theme-color' content='#0b0b10'>", baseURL: nil)
        await fulfillment(of: [loaded], timeout: 5)
        let view = EmbeddedEditorView(Told.embed)
        view.page = page
        try view.start(port: 51234, token: "test")
        defer { view.destroy() }
        let before = Told.frames
        Told.events = []
        view.followAppearance(of: page)
        view.followAppearance(of: page, system: true, accent: [219, 39, 119])
        let events = try Told.events.map { try XCTUnwrap(JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: Any]) }
        XCTAssertEqual(events.compactMap { $0["dark"] as? Bool }, [true, true])
        XCTAssertEqual(events.compactMap { $0["system"] as? Bool }, [false, true])
        XCTAssertEqual(events.compactMap { $0["accent"] as? [Int] }, [[219, 39, 119]])
        XCTAssertEqual(Told.frames, before)
    }

    @MainActor func testReturningFromDesignerRestoresTheOpenDraftWithoutReopeningIt() async throws {
        let host = NSView(frame: CGRect(x: 0, y: 0, width: 800, height: 600))
        let page = AppWebView()
        page.frame = host.bounds
        host.addSubview(page)
        defer { page.configuration.userContentController.removeAllScriptMessageHandlers() }
        let bridge = NativeEditorBridge()
        bridge.webView = page
        let editor = EmbeddedEditorView(Told.embed)
        try editor.start(port: 51234, token: "test")
        bridge.attachForTesting(port: 51234, token: "test", editId: "e1", draftName: "v1", view: editor)
        defer { bridge.terminateSynchronously() }
        page.editorView = editor
        page.editorOpen = true
        let slot = #"native-editor:viewport:{"visible":true,"x":0,"y":10,"width":800,"height":500}"#
        let hidden = #"native-editor:viewport:{"visible":false,"x":0,"y":0,"width":0,"height":0}"#
        _ = await bridge.handleAsk(slot)
        let designer = EmbeddedEditorView(Told.embed)
        page.editorView = designer
        _ = await bridge.handleAsk(hidden)
        _ = await bridge.handleAsk(slot)
        XCTAssertTrue(page.editorView === designer && !designer.isHidden, "Late viewport messages must leave Designer alone")

        for retained in [true, false] {
            page.editorOpen = false
            page.editorView = retained ? designer : nil
            XCTAssertEqual(bridge.statusReply()["open"] as? Bool, true)
            Told.events = []
            let look = await bridge.handleAsk(#"native-editor:appearance:{"editId":"e1","draftName":"v1","system":true,"accent":[12,34,56]}"#)
            XCTAssertEqual(look["ok"] as? Bool, true)
            XCTAssertTrue(Told.events.contains { $0.contains("[12,34,56]") })
            _ = await bridge.handleAsk(slot)
            XCTAssertTrue(page.editorView === editor && editor.superview === host)
            XCTAssertTrue(page.editorOpen && !editor.isHidden && editor.isStarted)
            XCTAssertEqual(editor.frame.size, CGSize(width: 800, height: 500))
            XCTAssertEqual(bridge.currentPort, 51234)
        }
    }

    /// Exercise the real frame reply and the page's theme-color observation without opening a window.
    @MainActor func testEmbeddedEditorThemeRoundTripAndSystemChanges() async throws {
        guard ProcessInfo.processInfo.environment["CT_EDITOR_DYLIB"] != nil else {
            throw XCTSkip("Set CT_EDITOR_DYLIB to test the embedded Editor.")
        }
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let page = AppWebView()
        defer { page.configuration.userContentController.removeAllScriptMessageHandlers() }
        let loaded = keyValueObservingExpectation(for: page, keyPath: "themeColor")
        page.loadHTMLString("<meta name='theme-color' content='#fafafa'>", baseURL: nil)
        await fulfillment(of: [loaded], timeout: 5)
        let view = EmbeddedEditorView(try XCTUnwrap(FilmcraftEmbed.shared))
        let port = try NativeEditorRPC.pickFreePort()
        let token = try NativeEditorRPC.generateToken()
        page.editorView = view
        try view.start(port: port, token: token, root: root)
        let bridge = NativeEditorBridge()
        bridge.webView = page
        bridge.attachForTesting(port: port, token: token, editId: "e1", draftName: "v1", view: view)
        defer { bridge.terminateSynchronously() }
        var choices: [String] = []
        bridge.dispatchEvent = { detail in
            guard detail["type"] as? String == "theme", let choice = detail["choice"] as? String else { return }
            XCTAssertEqual(detail["editId"] as? String, "e1")
            XCTAssertEqual(detail["draftName"] as? String, "v1")
            choices.append(choice)
        }
        func follow(system: Bool) async {
            let reply = await bridge.handleAsk(#"native-editor:appearance:{"editId":"e1","draftName":"v1","system":\#(system),"accent":[219,39,119]}"#)
            XCTAssertEqual(reply["ok"] as? Bool, true)
        }
        func rpc(_ method: String, _ params: [String: Any] = [:]) async throws -> Any {
            try await NativeEditorRPC.callWithStartupRetry(port: port, token: token, method: method, params: params)
        }
        func changePage(to color: String) async throws {
            let changed = keyValueObservingExpectation(for: page, keyPath: "themeColor")
            _ = try await page.evaluateJavaScript("document.querySelector('meta').content = '\(color)'")
            await fulfillment(of: [changed], timeout: 5)
        }
        func checkSystem(dark: Bool) async throws {
            let mode = try await rpc("engine.execute", ["command": "prefs.get", "params": ["key": "appearance.appearanceMode"]])
            XCTAssertEqual(mode as? String, "auto")
            let state = try await rpc("ui.inspect") as? [String: Any]
            XCTAssertEqual((state?["ui"] as? [String: Any])?["dark"] as? Bool, dark)
        }

        await follow(system: false)
        let accent = try await rpc("engine.execute", ["command": "prefs.get", "params": ["key": "appearance.highlightColor"]])
        XCTAssertEqual(accent as? String, "#db2777")
        _ = try await rpc("ui.set", ["theme": "dark"])
        XCTAssertEqual(choices, ["dark"])
        try await changePage(to: "#0b0b10")
        _ = try await rpc("engine.execute", ["command": "prefs.set", "params": ["key": "appearance.appearanceMode", "value": "auto"]])
        XCTAssertEqual(choices, ["dark", "system"])
        await follow(system: true)
        try await checkSystem(dark: true)
        try await changePage(to: "#fafafa")
        try await checkSystem(dark: false)
        try await changePage(to: "#0b0b10")
        try await checkSystem(dark: true)
        XCTAssertEqual(choices, ["dark", "system"], "Host changes must not echo back to the page")
    }

    @MainActor func testViewSendsEventsOneAtATimeAndRunsFramesWithNoWindow() throws {
        let view = EmbeddedEditorView(Told.embed)
        Told.view = view
        try view.start(port: 51234, token: "abc")
        let config = try XCTUnwrap((try JSONSerialization.jsonObject(with: Data((Told.config ?? "").utf8))) as? [String: Any])
        XCTAssertEqual(config["controlPort"] as? Int, 51234)
        XCTAssertEqual(config["controlToken"] as? String, "abc")
        XCTAssertGreaterThan(config["width"] as? Double ?? 0, 0)

        Told.events = []
        view.send(["t": "scroll", "dx": 0, "dy": -12, "precise": true, "mods": 0])
        XCTAssertEqual(Told.events.count, 1, "the event that arrived inside the call waits")
        // no window, so no display link: the frame still comes, and the waiting event goes in with it
        let before = Told.frames
        RunLoop.main.run(until: Date().addingTimeInterval(0.3))
        XCTAssertGreaterThan(Told.frames, before)
        XCTAssertEqual(Told.events.last, #"{"t":"leave"}"#)
        XCTAssertEqual(Told.deepest, 1, "never a call inside a call")

        // the editor asked for no frame before it wakes the app: none comes, then one after a wake
        RunLoop.main.run(until: Date().addingTimeInterval(0.2))
        let idle = Told.frames
        RunLoop.main.run(until: Date().addingTimeInterval(0.2))
        XCTAssertEqual(Told.frames, idle)
        view.wantFrame()
        RunLoop.main.run(until: Date().addingTimeInterval(0.2))
        XCTAssertGreaterThan(Told.frames, idle)

        view.destroy()
        XCTAssertFalse(view.isStarted)
    }

    @MainActor func testEditorThatDoesNotStartSaysWhy() {
        var embed = Told.embed
        embed.create = { _, _ in nil }
        XCTAssertThrowsError(try EmbeddedEditorView(embed).start(port: 1, token: "t")) {
            XCTAssertEqual($0.localizedDescription, "Could not start the editor: no graphics card")
        }
    }
}
