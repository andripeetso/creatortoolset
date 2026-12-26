import AppKit
import XCTest
@testable import CreatorToolsetMac

final class ThisMacAsksTests: XCTestCase {
    func testIncidentEligibilityAtCapture() {
        XCTAssertTrue(thisMacAsks.contains("recent-incidents"))
        XCTAssertTrue(MacIncidents.mayReport(release: true, telemetry: nil, optedOut: false))
        XCTAssertFalse(MacIncidents.mayReport(release: false, telemetry: nil, optedOut: false))
        XCTAssertFalse(MacIncidents.mayReport(release: true, telemetry: "0", optedOut: false))
        XCTAssertFalse(MacIncidents.mayReport(release: true, telemetry: nil, optedOut: true))
    }

    func testInterruptedLaunchRemembersOnlyTheUnfinishedStep() throws {
        let suite = UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        XCTAssertNil(MacIncidents.beginLaunch(defaults: defaults))
        XCTAssertEqual(MacIncidents.beginLaunch(defaults: defaults), .shell)
        MacIncidents.launchStage(.server, defaults: defaults)
        XCTAssertEqual(MacIncidents.beginLaunch(defaults: defaults), .server)
        MacIncidents.launchStage(.signIn, defaults: defaults)
        XCTAssertEqual(MacIncidents.beginLaunch(defaults: defaults), .signIn)
        MacIncidents.finishLaunch(defaults: defaults)
        MacIncidents.launchStage(.signIn, defaults: defaults)
        XCTAssertNil(MacIncidents.beginLaunch(defaults: defaults))
    }

    func testOnlyThisAppsCrashHeaderCounts() {
        let data = Data("{\"bundleID\":\"tiny\",\"bug_type\":\"309\"}\nnot JSON".utf8)
        XCTAssertTrue(MacIncidents.isCrash(data, bundle: "tiny"))
        XCTAssertFalse(MacIncidents.isCrash(data, bundle: "different"))
        XCTAssertFalse(MacIncidents.isCrash(Data("{\"bundleID\":\"tiny\",\"bug_type\":\"210\"}".utf8), bundle: "tiny"))
        XCTAssertFalse(MacIncidents.isCrash(Data(), bundle: "tiny"))
    }

    func testInstallerKeepsVersionsAndBundledApp() {
        let output = aiInstallOutput(#"{"ok":true,"manager":"App","before":"1.0","skipped":"Tiny.app","raw":"ignored"}"#)
        XCTAssertEqual(output.reply?["skipped"] as? String, "Tiny.app")
        XCTAssertEqual(output.reply?["before"] as? String, "1.0")
        XCTAssertNil(output.reply?["raw"])
    }

    func testThePageMayAskOnlyTheQuestionsItNeeds() {
        // the Access button sends "access"; the AI questions stay as they were; anything else is answered as off
        XCTAssertTrue(thisMacAsks.contains("access"))
        XCTAssertTrue(thisMacAsks.contains("access:off"))   // Settings → Computers → Network access off
        XCTAssertTrue(thisMacAsks.contains("start"))
        XCTAssertTrue(thisMacAsks.contains("state"))
        XCTAssertTrue(thisMacAsks.contains("pair"))   // Settings → Folders adds this Mac to a server with the AI left off
        XCTAssertTrue(thisMacAsks.contains("folder"))
        XCTAssertTrue(thisMacAsks.contains("folder:copy"))
        XCTAssertTrue(thisMacAsks.contains("connect"))
        XCTAssertTrue(thisMacAsks.contains("connect.link"))     // Settings → Computers → Reach from anywhere
        XCTAssertTrue(thisMacAsks.contains("connect.unlink"))
        XCTAssertFalse(thisMacAsks.contains("forget"))
        XCTAssertFalse(thisMacAsks.contains("ai:on"))
    }

    /// Every Settings → Storage ask the page sends (thisMac.ts thisMacCall) is one this app takes: one missing is answered
    /// as off, and its row never shows (the Download location's did not, from 11-18 to 11-20).
    func testEveryStorageAskOfThePageIsTaken() throws {
        let page = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("../../../captions/src/lib/thisMac.ts")
        let text = try String(contentsOf: page, encoding: .utf8)
        let asks = try NSRegularExpression(pattern: #"thisMacCall<[^\n]*?>\("([^"]+)"\)"#)
            .matches(in: text, range: NSRange(text.startIndex..., in: text)).compactMap { Range($0.range(at: 1), in: text).map { String(text[$0]) } }
        XCTAssertEqual(Set(asks), ["download:location", "download:choose", "download:show", "cache:location", "cache:choose", "cache:show"])
        for ask in asks { XCTAssertTrue(thisMacAsks.contains(ask), ask) }
    }

    func testThePageMayAskToInstallOnlyTheFourAIsAndReadsTheInstallersAnswer() {
        XCTAssertEqual(aiInstallAsk("ai-install:gemini"), "gemini")
        XCTAssertEqual(aiInstallAsk("ai-install:antigravity"), "antigravity")
        XCTAssertNil(aiInstallAsk("ai-install:grok"))
        XCTAssertEqual(aiInstallAsk("ai-update:grok"), "grok")
        XCTAssertEqual(aiInstallAsk("ai-update:opencode"), "opencode")
        XCTAssertNil(aiInstallAsk("ai-install:opencode"))
        XCTAssertNil(aiInstallAsk("ai-update:acp"))
        XCTAssertNil(aiInstallAsk("ai-update:codex:extra"))
        XCTAssertNil(aiInstallAsk("ai-install:claude;rm -rf ~"))
        XCTAssertNil(aiInstallAsk("ai-install:"))
        XCTAssertTrue(thisMacAsks.contains("ai-install-progress"))

        // progress lines while it downloads, then the answer; a failure carries the installer's sentence
        let running = aiInstallOutput("{\"done\":10,\"total\":100,\"phase\":\"downloading\"}\n{\"done\":42,\"total\":100,\"phase\":\"extracting\"}\n")
        XCTAssertEqual(running.progress?["done"] as? Int, 42)
        XCTAssertEqual(running.progress?["phase"] as? String, "extracting")
        XCTAssertNil(running.reply)
        XCTAssertEqual(aiInstallOutput("{\"done\":100,\"total\":100}\n{\"ok\":true,\"message\":\"Installed\"}\n").reply?["ok"] as? Bool, true)
        let failed = aiInstallOutput("noise\n{\"ok\":false,\"message\":\"Couldn't install Codex.\"}").reply
        XCTAssertEqual(failed?["ok"] as? Bool, false)
        XCTAssertEqual(failed?["problem"] as? String, "Couldn't install Codex.")
    }

    func testRemotePickerOnlyReturnsTheCurrentFileInput() {
        XCTAssertTrue(thisMacAsks.contains("picked"))
        let picks = PanelPicks()
        let first = URL(fileURLWithPath: "/media/earlier.jpg")
        let batch = ["one.jpg", "two.mov"].map { URL(fileURLWithPath: "/media/" + $0) }
        picks.remember([first], fromPanel: true)
        picks.remember(batch, fromPanel: true)
        picks.remember([URL(fileURLWithPath: "/media/other.jpg")], fromPanel: false)
        XCTAssertEqual(picks.files(for: "picked", here: false), batch)
        XCTAssertEqual(picks.files(for: "files", here: false), [])
        XCTAssertTrue(picks.files(for: "files", here: true).contains(first))
        XCTAssertEqual(rememberPicks(batch, in: [first], cap: 1), batch)
    }

    func testPickedFilesAreKeptNewestFirstOnceEachAndOnlyForThisMacsServer() throws {
        XCTAssertTrue(thisMacAsks.contains("files"))
        let a = URL(fileURLWithPath: "/footage/A.mp4"), b = URL(fileURLWithPath: "/footage/B.mp4"), c = URL(fileURLWithPath: "/footage/C.mp4")
        // a second pick keeps the first one's files (they may still be being added), and a file picked again moves up
        XCTAssertEqual(rememberPicks([c, a], in: [a, b]), [c, a, b])
        XCTAssertEqual(rememberPicks([c], in: [a, b], cap: 2), [c, a])

        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("picks-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        let clip = folder.appendingPathComponent("Tiny Acrobatics.mp4")
        try Data(count: 1234).write(to: clip)
        let gone = folder.appendingPathComponent("gone.mp4")

        let files = try XCTUnwrap(pickedFilesReply([clip, folder, gone])["files"] as? [[String: Any]])
        XCTAssertEqual(files.count, 1)   // the folder and the missing file are left out
        XCTAssertEqual(files[0]["path"] as? String, clip.path)
        XCTAssertEqual(files[0]["name"] as? String, "Tiny Acrobatics.mp4")
        XCTAssertEqual(files[0]["size"] as? Int, 1234)
        XCTAssertGreaterThan(files[0]["modified"] as? Double ?? 0, 1_600_000_000_000)
    }

    func testADragsFinderItemsComeWithTheirPathAndWhetherEachIsAFolder() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("ct-drop-\(UUID().uuidString)")
        let file = dir.appendingPathComponent("clip 1.mov")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        try Data().write(to: file)
        defer { try? FileManager.default.removeItem(at: dir) }
        let board = NSPasteboard(name: NSPasteboard.Name("ct-drop-test"))
        board.clearContents()
        board.writeObjects([dir as NSURL, file as NSURL, NSString(string: "some text")])
        let items = droppedItems(board)
        XCTAssertEqual(items.map { $0["path"] as? String }, [dir.path, file.path])
        XCTAssertEqual(items.map { $0["folder"] as? Bool }, [true, false])
        XCTAssertTrue(thisMacAsks.contains("dropped"))
        // more than 50 dropped files are all kept (regression: .prefix(50) truncated bulk drops)
        let many = try (0..<60).map { i -> NSURL in
            let u = dir.appendingPathComponent("clip-\(i).mov")
            try Data().write(to: u)
            return u as NSURL
        }
        board.clearContents()
        board.writeObjects(many)
        XCTAssertEqual(droppedItems(board).count, 60)
    }

    func testThePageGetsADragsPathsOnlyOnceItIsDroppedAndOnlyOnce() {
        let items: [[String: Any]] = [["path": "/Users/you/Movies/Shoot", "folder": true]]
        var drag = DragPaths()
        // passing over without a drop leaves nothing, during the drag or after it left
        drag.entered(items)
        XCTAssertTrue(drag.take().isEmpty)
        drag.exited()
        drag.dropped()
        XCTAssertTrue(drag.take().isEmpty)
        // a drop: its items once
        drag.entered(items)
        drag.dropped()
        XCTAssertEqual(drag.take().first?["path"] as? String, "/Users/you/Movies/Shoot")
        XCTAssertTrue(drag.take().isEmpty)
        // a drop nobody asked about soon goes stale
        let then = Date()
        drag.entered(items)
        drag.dropped(at: then)
        XCTAssertTrue(drag.take(at: then.addingTimeInterval(11)).isEmpty)
    }

    func testInstallIsAskedWithAnAiAppAndAKeyAndNothingElse() {
        let key = "ctk_" + String(repeating: "a1b2", count: 8)   // made up: the shape of a key, not one
        XCTAssertEqual(installAsk("install:claude:\(key)")?.app, "claude")
        XCTAssertEqual(installAsk("install:codex:\(key)")?.key, key)
        XCTAssertNil(installAsk("install:gemini:\(key)"))
        XCTAssertNil(installAsk("install:claude:\(key) --dangerously"))
        XCTAssertNil(installAsk("install:claude:\(key):more"))
        XCTAssertNil(installAsk("install:claude:short"))
        XCTAssertNil(installAsk("state"))
    }

    func testCodexSettingsGetTheServerOnceAndKeepEverythingElse() {
        let old = "model = \"gpt\"\n\n[mcp_servers.other]\nurl = \"https://other.example/mcp\"\n\n[mcp_servers.creator-toolset]\nurl = \"https://old.example/api/mcp\"\nhttp_headers = { Authorization = \"Bearer old\" }\n\n[mcp_servers.creator-toolset.env]\nA = \"1\"\n\n[profiles.x]\nmodel = \"y\"\n"
        let new = codexConfig(old, name: "creator-toolset", url: "https://tools.example.com/api/mcp", key: "ctk_new")
        XCTAssertTrue(new.contains("model = \"gpt\""))
        XCTAssertTrue(new.contains("[mcp_servers.other]\nurl = \"https://other.example/mcp\""))
        XCTAssertTrue(new.contains("[profiles.x]\nmodel = \"y\""))
        XCTAssertFalse(new.contains("old.example"))
        XCTAssertFalse(new.contains("[mcp_servers.creator-toolset.env]"))
        XCTAssertEqual(new.components(separatedBy: "[mcp_servers.creator-toolset]").count, 2)
        XCTAssertTrue(new.hasSuffix("[mcp_servers.creator-toolset]\nurl = \"https://tools.example.com/api/mcp\"\nhttp_headers = { Authorization = \"Bearer ctk_new\" }\n"))
        // an empty file gets just the table
        XCTAssertEqual(codexConfig("", name: "creator-toolset", url: "u", key: "k"), "[mcp_servers.creator-toolset]\nurl = \"u\"\nhttp_headers = { Authorization = \"Bearer k\" }\n")
    }

    /// Telling the page about this Mac asks nothing of the local network: the host name is the kernel's own, and no
    /// source file asks `ProcessInfo` for it (that call sends 52 lookups, and macOS then asks the person to let the app
    /// "find devices on local networks" right after it starts).
    func testThisMacsNameAsksNothingOfTheLocalNetwork() throws {
        var kernel = [CChar](repeating: 0, count: 256)
        XCTAssertEqual(gethostname(&kernel, 255), 0)
        XCTAssertEqual(macHostName(), String(cString: kernel).lowercased())
        XCTAssertFalse(macHostName().isEmpty)
        let sources = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().appendingPathComponent("Sources")
        let files = try FileManager.default.subpathsOfDirectory(atPath: sources.path).filter { $0.hasSuffix(".swift") }
        XCTAssertGreaterThan(files.count, 20)
        for file in files {
            let code = try String(contentsOf: sources.appendingPathComponent(file), encoding: .utf8).split(separator: "\n")
                .filter { !$0.trimmingCharacters(in: .whitespaces).hasPrefix("//") }
            XCTAssertFalse(code.contains { $0.contains(".hostName") }, "\(file) asks ProcessInfo for the host name: use macHostName()")
        }
    }
}
