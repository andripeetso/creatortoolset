import XCTest
@testable import CreatorToolsetMac

final class FirstRunTests: XCTestCase {
    func testNotificationsAreAskedOnlyWhenFirstNeededAndInFront() {
        // undecided, app in front, never asked: the line comes first
        XCTAssertEqual(notePostStep(undetermined: true, appActive: true, asked: false), .askFirst)
        // undecided, app in the background: nothing is asked from behind, the note waits
        XCTAssertEqual(notePostStep(undetermined: true, appActive: false, asked: false), .wait)
        // asked before (answered or declined): post, a declined post is a no-op
        XCTAssertEqual(notePostStep(undetermined: true, appActive: true, asked: true), .post)
        XCTAssertEqual(notePostStep(undetermined: true, appActive: false, asked: true), .post)
        // already decided by macOS: post
        XCTAssertEqual(notePostStep(undetermined: false, appActive: false, asked: false), .post)
    }

    func testClosingKeepsTheNoticeToOneTimeAndNeverOnQuit() {
        XCTAssertTrue(closeNoticeNeeded(quitting: false, said: false))
        XCTAssertFalse(closeNoticeNeeded(quitting: false, said: true))
        XCTAssertFalse(closeNoticeNeeded(quitting: true, said: false))
    }

    func testCommandQWarnsFirstAndQuitsOnASecondPress() {
        let t = Date(timeIntervalSince1970: 1_000)
        XCTAssertEqual(quitPress(warnedAt: nil, now: t, isRepeat: false), .warn)
        XCTAssertEqual(quitPress(warnedAt: t, now: t.addingTimeInterval(0.5), isRepeat: false), .quit)
        XCTAssertEqual(quitPress(warnedAt: t, now: t.addingTimeInterval(0.5), isRepeat: true), .ignore)   // the hold timer quits
        XCTAssertEqual(quitPress(warnedAt: t, now: t.addingTimeInterval(2), isRepeat: false), .warn)
    }

    func testOnlyCommandQIsHeldBack() {
        XCTAssertTrue(isQuitKey(flags: .command, characters: "q"))
        XCTAssertTrue(isQuitKey(flags: [.command, .capsLock], characters: "Q"))
        XCTAssertFalse(isQuitKey(flags: [.command, .shift], characters: "q"))
        XCTAssertFalse(isQuitKey(flags: [.command, .option], characters: "q"))
        XCTAssertFalse(isQuitKey(flags: [], characters: "q"))
        XCTAssertFalse(isQuitKey(flags: .command, characters: "w"))
        // dictation's F13–F16 pass straight through, alone or with ⌘
        for key in [NSF13FunctionKey, NSF14FunctionKey, NSF15FunctionKey, NSF16FunctionKey] {
            let chars = String(Character(UnicodeScalar(key)!))
            XCTAssertFalse(isQuitKey(flags: .function, characters: chars))
            XCTAssertFalse(isQuitKey(flags: [.command, .function], characters: chars))
        }
    }

    /// Quit from the menu, the Dock, a logout or shutdown, and the Restart to update relaunch all reach
    /// applicationShouldTerminate: it quits at once, also while the ⌘Q message shows.
    @MainActor func testEveryOtherQuitQuitsAtOnce() {
        defer { AppDelegate.quitting = false }
        XCTAssertEqual(AppDelegate().applicationShouldTerminate(NSApplication.shared), .terminateNow)
    }

    /// A quit with the Designer running waits for its save, but not without end: a design still opening or a slow
    /// save gives no answer in time, and the quit asks instead of holding the app.
    @MainActor func testAQuitStopsWaitingForASlowAnswer() async {
        let quick = await answer(within: 5) { true }
        XCTAssertEqual(quick, true)
        let unsaved = await answer(within: 5) { false }
        XCTAssertEqual(unsaved, false)
        let slow = await answer(within: 0.05) {
            try? await Task.sleep(for: .seconds(1))
            return true
        }
        XCTAssertNil(slow)
    }

    @MainActor func testIdleLocalServerQuitsSynchronously() {
        XCTAssertFalse(LocalServer().stopForQuit { XCTFail("completion should not run when idle") })
    }

    /// QuitGuard.terminateApp must run off DispatchQueue.main so NSApp.terminate(.terminateLater)'s modal run loop
    /// never deadlocks main-queue/@MainActor work.
    func testQuitGuardTerminatesWithoutBlockingMainQueue() {
        let ran = expectation(description: "terminate ran with main queue free")
        var mainQueueFree = false
        let guardObj = MainActor.assumeIsolated {
            let g = QuitGuard()
            g.terminate = {
                DispatchQueue.main.async { mainQueueFree = true }
                let deadline = Date().addingTimeInterval(1)
                while !mainQueueFree && Date() < deadline {
                    RunLoop.main.run(mode: .modalPanel, before: Date().addingTimeInterval(0.01))
                }
                ran.fulfill()
            }
            return g
        }
        DispatchQueue.main.async {
            MainActor.assumeIsolated { guardObj.terminateApp() }
        }
        wait(for: [ran], timeout: 2)
        XCTAssertTrue(mainQueueFree)
    }

    /// stopForQuit stops a running child process and fires its callback via CFRunLoop even while DispatchQueue.main
    /// is occupied by a nested .modalPanel loop (and shares an already-in-flight stop()).
    func testStopForQuitStopsRunningChildWhileMainQueueIsBlocked() throws {
        let child = Process()
        child.executableURL = URL(fileURLWithPath: "/bin/sleep")
        child.arguments = ["30"]
        try child.run()
        defer { if child.isRunning { child.terminate(); child.waitUntilExit() } }

        let server = MainActor.assumeIsolated {
            let s = LocalServer()
            s.process = child
            return s
        }
        nonisolated(unsafe) var replied = false
        nonisolated(unsafe) var secondFired = false
        let done = expectation(description: "main-queue block finished after reply")

        DispatchQueue.main.async {
            let started = MainActor.assumeIsolated {
                let first = server.stopForQuit {
                    let main = CFRunLoopGetMain()
                    CFRunLoopPerformBlock(main, CFRunLoopMode.commonModes.rawValue) { replied = true }
                    CFRunLoopWakeUp(main)
                }
                // A second caller while stopping attaches to the same group instead of racing a second waitForExit.
                let second = server.stopForQuit {
                    let main = CFRunLoopGetMain()
                    CFRunLoopPerformBlock(main, CFRunLoopMode.commonModes.rawValue) { secondFired = true }
                    CFRunLoopWakeUp(main)
                }
                return first && second
            }
            XCTAssertTrue(started)
            let deadline = Date().addingTimeInterval(3)
            while !(replied && secondFired) && Date() < deadline {
                RunLoop.main.run(mode: .modalPanel, before: Date().addingTimeInterval(0.02))
            }
            done.fulfill()
        }

        wait(for: [done], timeout: 4)
        XCTAssertTrue(replied)
        XCTAssertTrue(secondFired)
        XCTAssertFalse(child.isRunning)
    }

    /// LocalServer.stop() waits for the child process to exit and resets process/state/stopGroup so later calls see
    /// an idle server, without touching the live app's server log.
    @MainActor func testStopResetsServerStateAfterChildExits() async throws {
        XCTAssertTrue(ServerLog.path.hasPrefix(NSTemporaryDirectory()))
        let child = Process()
        child.executableURL = URL(fileURLWithPath: "/bin/sleep")
        child.arguments = ["30"]
        try child.run()
        defer { if child.isRunning { child.terminate(); child.waitUntilExit() } }

        let server = LocalServer()
        server.process = child
        await server.stop()

        XCTAssertFalse(child.isRunning)
        XCTAssertNil(server.process)
        XCTAssertEqual(server.state, .off)
        XCTAssertFalse(server.stopForQuit { XCTFail("completion should not run after stop() finished") })
    }

    func testLoginShellPathIsReadAgainAfterAMinute() {
        let read = Date(timeIntervalSince1970: 1_000)
        XCTAssertTrue(shellPathFresh(readAt: read, now: read.addingTimeInterval(59)))
        XCTAssertFalse(shellPathFresh(readAt: read, now: read.addingTimeInterval(61)))
    }

    func testServerFailureSaysWhatToDoInPlainWords() {
        XCTAssertTrue(serverStartFailed.contains("Try again"))
        XCTAssertFalse(serverStartFailed.lowercased().contains("port"))
        XCTAssertFalse(serverStartFailed.contains("Open server log"))
    }
}
