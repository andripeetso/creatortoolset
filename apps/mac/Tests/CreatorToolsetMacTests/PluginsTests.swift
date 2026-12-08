import CoreServices
import XCTest
@testable import CreatorToolsetMac

final class PluginsTests: XCTestCase {
    func testTheAskParserReadsOnlyWellFormedAsks() {
        XCTAssertEqual(pluginAsk("plugin:on:tiny-acro"), .on("tiny-acro"))
        XCTAssertEqual(pluginAsk("plugin:on:my:folder"), .on("my:folder"))   // a colon in the folder's name
        XCTAssertNil(pluginAsk("plugin:on:"))                                 // an empty folder
        XCTAssertNil(pluginAsk("plugin:on:../x"))
        XCTAssertNil(pluginAsk("plugin:on:a/b"))
        XCTAssertNil(pluginAsk("plugin:on:a\\b"))
        XCTAssertNil(pluginAsk("plugin:on:.hidden"))
        XCTAssertEqual(pluginAsk("plugin:off:tiny-acro"), .off("tiny-acro"))
        XCTAssertNil(pluginAsk("plugin:off:Bad_Id"))
        XCTAssertEqual(pluginAsk("plugin:show:"), .show(""))                  // the plugins folder itself
        XCTAssertEqual(pluginAsk("plugin:show:tiny"), .show("tiny"))
        XCTAssertNil(pluginAsk("plugin:show:a/b"))
        XCTAssertEqual(pluginAsk("plugins:resume"), .resume)
        XCTAssertEqual(pluginAsk("plugins:state"), .state)
        XCTAssertEqual(pluginAsk("plugins:auto:on"), .auto(true))
        XCTAssertEqual(pluginAsk("plugins:auto:off"), .auto(false))
        XCTAssertNil(pluginAsk("plugins:auto:yes"))
        XCTAssertNil(pluginAsk("plugin:frob:x"))
        XCTAssertTrue(isPluginAsk("plugin:frob:x"))                           // answered (ok: false), never the AI default
        XCTAssertTrue(isPluginAsk("plugins:resume"))
        XCTAssertFalse(isPluginAsk("state"))
    }

    func testTheServerGetsSortedPairsAndMalformedOnesAreDropped() {
        let fp = String(repeating: "a", count: 64)
        let b = String(repeating: "b", count: 64)
        let approved = ["zeta": fp, "alpha": b, "Bad": fp, "short-fp": String(repeating: "c", count: 63), "upper": "XYZ"]
        XCTAssertEqual(pluginsOnValue(approved), "alpha:\(b),zeta:\(fp)")
        XCTAssertEqual(pluginsOnValue([:]), "")
        // the folder each one was taken from goes with it, for the same plug-ins (a folder's name may hold anything)
        let record = PluginApprovals(on: approved.mapValues { PluginApproval(fingerprint: $0, folder: $0 == b ? "my \"own\", folder/x" : "zeta", server: true) })
        let env = pluginEnvironment(approved: record, paused: true)
        XCTAssertEqual(env["CT_PLUGINS_ON"], "alpha:\(b),zeta:\(fp)")
        XCTAssertEqual(env["CT_PLUGINS_FOLDERS"], #"{"alpha":"my \"own\", folder/x","zeta":"zeta"}"#)
        XCTAssertEqual(env["CT_PLUGINS_PAUSED"], "1")
        XCTAssertTrue(pluginEnvironment(approved: PluginApprovals(), paused: false).isEmpty)   // none on, not paused: nothing added
        XCTAssertNil(pluginEnvironment(approved: PluginApprovals(), paused: true)["CT_PLUGINS_ON"])
        XCTAssertNil(pluginEnvironment(approved: PluginApprovals(), paused: true)["CT_PLUGINS_FOLDERS"])
    }

    func testTheSwitchOnAlertSaysWhatThePluginCanReach() {
        // the name is the plug-in's own word for itself; the folder is what the person can find
        let server = switchOnAlertText(name: "Tiny", folder: "tiny-acro", server: true, web: true, auto: false)
        XCTAssertEqual(server.message, "Switch on “Tiny”?")
        XCTAssertEqual(server.detail, "It is the folder “tiny-acro” in your plug-ins folder. This plug-in was not made by Creator Toolset. It runs on this Mac inside the app, with the app's access to your files, your keys and the internet.")
        XCTAssertEqual(switchOnAlertText(name: "Tiny", folder: "tiny-acro", server: false, web: true, auto: false).detail, server.detail)   // pages only reaches the same: its page is the app's own, signed in
        XCTAssertNil(switchOnAlertText(name: "Tiny", folder: "tiny-acro", server: false, web: false, auto: true).detail)
    }

    /// Return must never agree to a plug-in. AppKit itself is asked what each button of the alert answers to.
    @MainActor
    func testThePluginAlertHasNoDefaultButtonSoReturnNeverAgrees() {
        let alert = pluginAlert(message: "Switch on “Tiny”?", detail: "…", agree: "Switch On")
        alert.layout()
        XCTAssertEqual(alert.buttons.map(\.title), ["Cancel", "Switch On"])
        XCTAssertEqual(alert.buttons[0].keyEquivalent, "\u{1b}")   // Escape cancels
        XCTAssertEqual(alert.buttons[1].keyEquivalent, "")         // no key agrees: only a click does
        XCTAssertNil(alert.window.defaultButtonCell)               // so Return does nothing
    }

    /// Only a page of the app's own server may ask the app for anything: the same host on another port is another program.
    func testOnlyTheAppsOwnServerPortIsTheSite() {
        let here = URL(string: "http://127.0.0.1:43129")!
        XCTAssertTrue(isSite(URL(string: "http://127.0.0.1:43129/community/installed")!, here))
        XCTAssertFalse(isSite(URL(string: "http://127.0.0.1:5173/")!, here))          // another local server
        XCTAssertFalse(isSite(URL(string: "http://127.0.0.1/")!, here))
        XCTAssertFalse(isSite(URL(string: "http://localhost:43129/")!, here))
        let site = URL(string: "https://studio.example.com")!
        XCTAssertTrue(isSite(URL(string: "https://studio.example.com/review/abc")!, site))
        XCTAssertTrue(isSite(URL(string: "https://Studio.Example.com:443/")!, site))  // the default port, written out
        XCTAssertFalse(isSite(URL(string: "https://studio.example.com:8443/")!, site))
        XCTAssertFalse(isSite(URL(string: "https://other.example.com/")!, site))
    }

    /// The click covers what the folder holds later only while Update automatically is on, and the alert says which.
    func testTheSwitchOnAlertSaysLaterChangesRunByThemselvesOnlyWhileTheyDo() {
        let later = " Later changes to its folder run by themselves unless you switch off Update automatically."
        for (server, web) in [(true, true), (true, false), (false, true)] {
            let waits = switchOnAlertText(name: "Tiny", folder: "tiny", server: server, web: web, auto: false).detail!
            XCTAssertFalse(waits.contains("Later changes"))
            XCTAssertEqual(switchOnAlertText(name: "Tiny", folder: "tiny", server: server, web: web, auto: true).detail, waits + later)
        }
    }

    func testAFolderIsLookedIntoOnceItStoodStillAndOnlyOnce() {
        XCTAssertFalse(pluginFolderSettled(stamp: "a", last: nil, handled: nil))    // the first look: nothing to compare
        XCTAssertFalse(pluginFolderSettled(stamp: "b", last: "a", handled: nil))    // still being written
        XCTAssertTrue(pluginFolderSettled(stamp: "b", last: "b", handled: "a"))     // stood still, a new state
        XCTAssertFalse(pluginFolderSettled(stamp: "b", last: "b", handled: "b"))    // already looked into: no second prepare
        XCTAssertFalse(pluginFolderSettled(stamp: nil, last: nil, handled: nil))    // the folder is gone
    }

    func testAFoldersStampMovesWithItsFilesAndLeavesOutWhatTheFingerprintLeavesOut() throws {
        let fm = FileManager.default
        let root = fm.temporaryDirectory.appendingPathComponent("ct-plugin-stamp-\(UUID().uuidString)")
        defer { try? fm.removeItem(at: root) }
        XCTAssertNil(pluginFolderStamp(root))                                         // no folder
        try fm.createDirectory(at: root.appendingPathComponent("lib"), withIntermediateDirectories: true)
        try Data("one".utf8).write(to: root.appendingPathComponent("plugin.ts"))
        try Data("two".utf8).write(to: root.appendingPathComponent("lib/more.ts"))
        let first = try XCTUnwrap(pluginFolderStamp(root))
        XCTAssertEqual(pluginFolderStamp(root), first)                                // nothing moved
        XCTAssertTrue(first.contains("/plugin.ts 3 ") && first.contains("/lib/more.ts 3 "))
        try fm.createDirectory(at: root.appendingPathComponent("node_modules/x"), withIntermediateDirectories: true)
        try Data("pkg".utf8).write(to: root.appendingPathComponent("node_modules/x/index.js"))
        try Data("x".utf8).write(to: root.appendingPathComponent(".DS_Store"))
        XCTAssertEqual(pluginFolderStamp(root), first)                                // hidden files and node_modules don't count
        try Data("three".utf8).write(to: root.appendingPathComponent("lib/more.ts"))
        XCTAssertNotEqual(pluginFolderStamp(root), first)                             // a file changed
    }

    /// Only another version of the plug-in that is on comes in by itself: never another id, never the same copy again.
    func testOnlyAnotherVersionOfThePluginThatIsOnIsTakenUp() {
        let a = String(repeating: "a", count: 64), b = String(repeating: "b", count: 64)
        let on = PluginApproval(fingerprint: a, folder: "tiny", server: true)
        func prepared(_ id: String, _ fingerprint: String) -> PluginPrepared {
            PluginPrepared(id: id, name: "Tiny", fingerprint: fingerprint, server: true, web: false)
        }
        XCTAssertEqual(pluginChange(prepared("tiny", b), id: "tiny", on: on), .takes)
        XCTAssertEqual(pluginChange(prepared("tiny", a), id: "tiny", on: on), PluginChange.none)      // the same copy: no restart
        XCTAssertEqual(pluginChange(prepared("other", b), id: "tiny", on: on), PluginChange.none)     // the folder now states another id
        XCTAssertEqual(pluginChange(prepared("tiny", "nonsense"), id: "tiny", on: on), PluginChange.none)
    }

    /// A change never gets more than the person agreed to, and web code is never loaded into the signed-in window unasked:
    /// a version with web code, or one that adds a server half, waits for their click, whatever Update automatically says.
    func testAChangeWithWebCodeOrANewServerHalfWaitsForAClick() {
        let a = String(repeating: "a", count: 64), b = String(repeating: "b", count: 64)
        func prepared(server: Bool, web: Bool) -> PluginPrepared {
            PluginPrepared(id: "tiny", name: "Tiny", fingerprint: b, server: server, web: web)
        }
        let pagesOnly = PluginApproval(fingerprint: a, folder: "tiny", server: false)
        XCTAssertEqual(pluginChange(prepared(server: true, web: true), id: "tiny", on: pagesOnly), .asks)
        XCTAssertEqual(pluginChange(prepared(server: true, web: false), id: "tiny", on: pagesOnly), .asks)
        XCTAssertEqual(pluginChange(prepared(server: false, web: true), id: "tiny", on: pagesOnly), .asks)   // web changed: the window's code
        let runsHere = PluginApproval(fingerprint: a, folder: "tiny", server: true)
        XCTAssertEqual(pluginChange(prepared(server: true, web: true), id: "tiny", on: runsHere), .asks)     // web changed again
        XCTAssertEqual(pluginChange(prepared(server: true, web: false), id: "tiny", on: runsHere), .takes)   // server-only change
        XCTAssertEqual(pluginChange(prepared(server: false, web: false), id: "tiny", on: runsHere), .takes)  // less reach
        // a record that does not say (none was ever shipped): the lesser agreement
        let old = PluginRecord.decode(Data(#"{"on":{"tiny":{"fingerprint":"\#(a)","folder":"tiny"}}}"#.utf8))
        XCTAssertEqual(old?.on["tiny"]?.server, false)
    }

    /// A refused version gets one more try half a minute later (a busy Mac made a good one too slow once, in a real run),
    /// and only one: never a loop.
    func testARefusedStateIsTriedOnceMoreAndOnlyOnce() {
        XCTAssertFalse(pluginRetriesNow(refused: "a", stamp: "a", retried: false, since: 10))    // too soon
        XCTAssertTrue(pluginRetriesNow(refused: "a", stamp: "a", retried: false, since: 30))
        XCTAssertFalse(pluginRetriesNow(refused: "a", stamp: "a", retried: true, since: 300))    // it had its try
        XCTAssertFalse(pluginRetriesNow(refused: "a", stamp: "b", retried: false, since: 300))   // the folder moved on: a new state
        XCTAssertFalse(pluginRetriesNow(refused: nil, stamp: "a", retried: false, since: 300))   // nothing was refused
    }

    func testAPluginThatChangesFiveTimesInFiveMinutesWaitsForAClick() {
        let now = Date()
        let four = (1...4).map { now.addingTimeInterval(-Double($0) * 20) }
        XCTAssertFalse(pluginChangesTooOften(four, now: now))
        XCTAssertTrue(pluginChangesTooOften(four + [now.addingTimeInterval(-200)], now: now))
        XCTAssertFalse(pluginChangesTooOften(four + [now.addingTimeInterval(-400)], now: now))   // an old one no longer counts
    }

    func testAChangeWaitsWhileTheServerIsInTheMiddleOfSomething() {
        XCTAssertFalse(serverBusyHere(active: 0, recording: false, runsPrograms: false))
        XCTAssertTrue(serverBusyHere(active: 1, recording: false, runsPrograms: false))   // a reply being written, an AI request
        XCTAssertTrue(serverBusyHere(active: 0, recording: true, runsPrograms: false))
        XCTAssertTrue(serverBusyHere(active: 0, recording: false, runsPrograms: true))    // ffmpeg for an export
    }

    func testAProcessWithAProgramRunningIsSeen() throws {
        XCTAssertFalse(hasChildPrograms(getpid()))
        let sleeper = Process()
        sleeper.executableURL = URL(fileURLWithPath: "/bin/sleep")
        sleeper.arguments = ["30"]
        try sleeper.run()
        defer { sleeper.terminate() }
        XCTAssertTrue(hasChildPrograms(getpid()))
    }

    func testTheFifthCrashPausesPluginsOnceWhenOneIsOn() {
        XCTAssertTrue(pluginsPauseInsteadOfStopping(on: 1, paused: false))
        XCTAssertFalse(pluginsPauseInsteadOfStopping(on: 0, paused: false))   // none on: stop trying, as before
        XCTAssertFalse(pluginsPauseInsteadOfStopping(on: 2, paused: true))    // already paused: stop trying
    }

    func testTheRecordEncodesAndDecodesAndKeepsItsOwnKeychainService() {
        let fp = String(repeating: "f", count: 64)
        let tiny = PluginApprovals(on: ["tiny": PluginApproval(fingerprint: fp, folder: "tiny folder", server: true)])
        XCTAssertEqual(PluginRecord.encode(tiny).flatMap(PluginRecord.decode), tiny)
        XCTAssertNil(PluginRecord.decode(Data("not json".utf8)))
        XCTAssertNil(PluginRecord.decode(Data(#"{"tiny":"\#(fp)"}"#.utf8)))          // not this record's shape: nothing is on
        // Update automatically is on until it is switched off, and the switch is kept with the clicks
        XCTAssertFalse(tiny.waits)
        XCTAssertEqual(PluginRecord.decode(Data(#"{"on":{}}"#.utf8)), PluginApprovals())
        XCTAssertEqual(PluginRecord.encode(PluginApprovals(waits: true)).flatMap(PluginRecord.decode)?.waits, true)
        // the test's own service: the app's real Keychain items are never read or written here
        let store = PluginRecord(service: "com.creatortoolset.mac.tests.plugins")
        defer { store.remove() }
        store.remove()
        // a test run has no provisioning profile: the record is in the file-based Keychain, and the app knows it
        XCTAssertFalse(store.protected)
        XCTAssertEqual(store.load(), PluginApprovals())
        XCTAssertTrue(store.save(tiny))
        XCTAssertEqual(store.load(), tiny)
        XCTAssertTrue(store.save(PluginApprovals(waits: true)))
        XCTAssertEqual(store.load(), PluginApprovals(waits: true))
    }

    func testPluginFolderWatcherCachesUnchangedFoldersAndInvalidatesOnFSEvent() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("plugins-watch-\(UUID().uuidString)", isDirectory: true)
        let alpha = root.appendingPathComponent("alpha", isDirectory: true)
        let beta = root.appendingPathComponent("beta", isDirectory: true)
        try FileManager.default.createDirectory(at: alpha, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: beta, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }

        try Data("v1".utf8).write(to: alpha.appendingPathComponent("plugin.json"))
        let beforeLastSetupWrite = FSEventsGetCurrentEventId()
        try Data("b1".utf8).write(to: beta.appendingPathComponent("plugin.json"))
        // Let macOS fseventsd ingest the fixture setup writes before opening a SinceNow stream,
        // otherwise fseventsd can replay setup events for root/beta right after start().
        let settleDeadline = Date().addingTimeInterval(2.0)
        while FSEventsGetCurrentEventId() == beforeLastSetupWrite && Date() < settleDeadline {
            Thread.sleep(forTimeInterval: 0.01)
        }
        Thread.sleep(forTimeInterval: 0.1)

        let watcher = PluginFolderWatcher(root: root)
        XCTAssertTrue(watcher.start())
        defer { watcher.stop() }
        XCTAssertTrue(watcher.isRunning)

        // Initial verification stats each plugin folder once, then reuses cached stamps without rescanning.
        let alpha1 = watcher.stamp(for: "alpha")
        let beta1 = watcher.stamp(for: "beta")
        XCTAssertNotNil(alpha1)
        XCTAssertNotNil(beta1)
        XCTAssertEqual(watcher.scanCount, 2)

        XCTAssertEqual(watcher.stamp(for: "alpha"), alpha1)
        XCTAssertEqual(watcher.stamp(for: "beta"), beta1)
        XCTAssertEqual(watcher.scanCount, 2, "unchanged folders must reuse cached stamps")

        // Modify only alpha: FSEvents invalidates alpha's cache entry while keeping beta cached.
        try Data("version-2-updated".utf8).write(to: alpha.appendingPathComponent("plugin.json"))
        let deadline = Date().addingTimeInterval(3.0)
        var alpha2 = alpha1
        while Date() < deadline {
            alpha2 = watcher.stamp(for: "alpha")
            if alpha2 != alpha1 { break }
            Thread.sleep(forTimeInterval: 0.05)
        }
        XCTAssertNotEqual(alpha2, alpha1, "FSEvents must invalidate modified plugin folder")
        let scansAfterAlpha = watcher.scanCount
        XCTAssertGreaterThan(scansAfterAlpha, 2)
        XCTAssertEqual(watcher.stamp(for: "beta"), beta1)
        XCTAssertEqual(watcher.scanCount, scansAfterAlpha, "unmodified sibling plugin stays cached")

        // Stopping the watcher falls back to direct pluginFolderStamp scans.
        watcher.stop()
        XCTAssertFalse(watcher.isRunning)
        _ = watcher.stamp(for: "beta")
        XCTAssertEqual(watcher.scanCount, scansAfterAlpha + 1)
    }

    func testPluginFolderWatcherConcurrentStartStopAndDeinitIsSafe() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("plugins-race-\(UUID().uuidString)", isDirectory: true)
        let alpha = root.appendingPathComponent("alpha", isDirectory: true)
        try FileManager.default.createDirectory(at: alpha, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }

        for round in 0..<5 {
            let watcher = PluginFolderWatcher(root: root)
            let group = DispatchGroup()
            for i in 0..<6 {
                group.enter()
                DispatchQueue.global(qos: .userInitiated).async {
                    defer { group.leave() }
                    if i.isMultiple(of: 2) {
                        _ = watcher.start()
                        _ = watcher.stamp(for: "alpha")
                    } else {
                        watcher.stop()
                    }
                }
            }
            try Data("round-\(round)".utf8).write(to: alpha.appendingPathComponent("plugin.json"))
            group.wait()
            // Drop watcher without an explicit final stop() on odd rounds to exercise deinit cleanup.
            if round.isMultiple(of: 2) {
                watcher.stop()
            }
        }
    }

    @MainActor
    func testPluginWatchInvalidatesAndEvictsWatcherWhenRootMovesOrDeletes() async throws {
        let parent = FileManager.default.temporaryDirectory.appendingPathComponent("plugins-rootwatch-\(UUID().uuidString)", isDirectory: true)
        let root = parent.appendingPathComponent("plugins", isDirectory: true)
        let moved = parent.appendingPathComponent("plugins-moved", isDirectory: true)
        let alpha = root.appendingPathComponent("alpha", isDirectory: true)
        try FileManager.default.createDirectory(at: alpha, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: parent) }

        let beforeWrite = FSEventsGetCurrentEventId()
        try Data("v1".utf8).write(to: alpha.appendingPathComponent("plugin.json"))
        let settleDeadline = Date().addingTimeInterval(2.0)
        while FSEventsGetCurrentEventId() == beforeWrite && Date() < settleDeadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        try await Task.sleep(for: .milliseconds(100))

        let watch = PluginWatch()
        let key = root.standardizedFileURL.path
        let stamp1 = watch.stamp(for: "alpha", in: root)
        XCTAssertNotNil(stamp1)
        let firstWatcher = try XCTUnwrap(watch.watchers[key])
        XCTAssertTrue(firstWatcher.isRunning)

        // Rename the watched root folder: kFSEventStreamCreateFlagWatchRoot emits kFSEventStreamEventFlagRootChanged,
        // which must stop the watcher and evict it from `watch.watchers`.
        try FileManager.default.moveItem(at: root, to: moved)
        let evictDeadline = Date().addingTimeInterval(3.0)
        while (firstWatcher.isRunning || watch.watchers[key] != nil) && Date() < evictDeadline {
            try await Task.sleep(for: .milliseconds(25))
        }
        XCTAssertFalse(firstWatcher.isRunning, "root move must stop FSEvents watcher via kFSEventStreamEventFlagRootChanged")
        XCTAssertNil(watch.watchers[key], "invalidated watcher must be removed from PluginWatch.watchers")

        // Recreate `root` at the original path with new contents: PluginWatch starts and caches a fresh watcher.
        let recreatedAlpha = root.appendingPathComponent("alpha", isDirectory: true)
        try FileManager.default.createDirectory(at: recreatedAlpha, withIntermediateDirectories: true)
        try Data("version-2-recreated".utf8).write(to: recreatedAlpha.appendingPathComponent("plugin.json"))
        let stamp2 = watch.stamp(for: "alpha", in: root)
        XCTAssertNotNil(stamp2)
        XCTAssertNotEqual(stamp2, stamp1)
        let secondWatcher = try XCTUnwrap(watch.watchers[key])
        XCTAssertTrue(secondWatcher !== firstWatcher)
        XCTAssertTrue(secondWatcher.isRunning)
        secondWatcher.stop()
    }
}


