import Foundation
import XCTest
@testable import CreatorToolsetMac

final class NativeDesignerBridgeTests: XCTestCase {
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

    func testThePageAsksTheDesignerOnlyWhatIsListed() {
        guard case .call(let method, let params)? = nativeDesignerAsk(#"native-designer:call:{"method":"engine.execute","params":{"command":"node.create"}}"#) else {
            return XCTFail("a command")
        }
        XCTAssertEqual(method, "engine.execute")
        XCTAssertEqual(params["command"] as? String, "node.create")
        XCTAssertNil(nativeDesignerAsk(#"native-designer:call:{"method":"app.quit"}"#))
        XCTAssertNil(nativeDesignerAsk(#"native-designer:call:{"method":"window.new","params":{"path":"/etc/hosts"}}"#))
        XCTAssertTrue(isNativeDesignerAsk("native-designer:status"))
        XCTAssertFalse(isNativeDesignerAsk("native-designer:quit"))
        XCTAssertFalse(isNativeDesignerAsk("native-editor:status"))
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

    func testTheFramesOfThePageThatShowsAreTheSlides() {
        let document: [String: Any] = ["currentPage": 7, "pages": [
            ["id": 1, "children": [["id": 2, "type": "FRAME", "name": "Other page"]]],
            ["id": 7, "children": [["id": 10, "type": "FRAME", "name": "Cover"], ["id": 11, "type": "RECTANGLE", "name": "Loose"], ["id": 12, "type": "FRAME", "name": "Try it today"]]],
        ]]
        let frames = designerFrames(document)
        XCTAssertEqual(frames.map(\.id), [10, 12])
        XCTAssertEqual(frames.map(\.name), ["Cover", "Try it today"])
        XCTAssertTrue(designerFrames([:]).isEmpty)
    }

    func testACopyLeftHereIsOpenedOnlyWhenItIsNewerThanTheServers() throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("designer-work-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        XCTAssertNil(NativeDesignerBridge.unsentCopy(in: folder, serverSavedAt: 1))

        let copy = folder.appendingPathComponent("Tiny Acrobatics carousel.figcraft")
        try Data("PK".utf8).write(to: copy)
        let now = Date().timeIntervalSince1970 * 1000
        // saved here after the server's own: it holds what never reached it
        XCTAssertEqual(NativeDesignerBridge.unsentCopy(in: folder, serverSavedAt: now - 60_000)?.lastPathComponent, copy.lastPathComponent)
        // the server's is newer (saved from another Mac since): that one is the design, and the old copy goes
        XCTAssertNil(NativeDesignerBridge.unsentCopy(in: folder, serverSavedAt: now + 60_000))
        XCTAssertFalse(FileManager.default.fileExists(atPath: copy.path))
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

    func testADesignsWorkingFolderIsItsOwnOnItsServer() {
        let root = URL(fileURLWithPath: "/app")
        let here = NativeDesignerBridge.workFolder(base: URL(string: "http://127.0.0.1:43127")!, designId: design, root: root)
        let there = NativeDesignerBridge.workFolder(base: URL(string: "https://studio.tinyacrobatics.example")!, designId: design, root: root)
        XCTAssertEqual(here.path, "/app/designer/work/127.0.0.1-43127/\(design)")
        XCTAssertNotEqual(here, there)
    }
}
