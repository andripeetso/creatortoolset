import XCTest
@testable import CreatorToolsetMac

/// A run kept past its reply for work its AI left running (LiveRun), against a stand-in CLI that speaks the same lines:
/// it says what it has running in the background, ends its turn, and later starts a turn of its own.
final class LiveRunTests: XCTestCase {
    /// The stand-in CLI. Its first message leaves a task running and answers STARTED (`mute`: with no words at all).
    /// `wake`: the task then ends by itself and the CLI answers FINISHED in a turn nobody asked for. Every other mode
    /// stays until a second message and ends the task after answering it: `talk` answers PONG, `slow` takes a while
    /// to, `fail` answers with an error, `hang` writes a word and never ends its turn. `stay`: the task never ends.
    /// `cut`: as `wake`, in a session reopened after its work was cut off: the CLI first notes that in a turn with no words.
    private func cli(_ mode: String, in dir: URL) throws -> (script: URL, heard: URL) {
        let heard = dir.appendingPathComponent("heard.txt")
        let script = dir.appendingPathComponent("cli.py")
        let code = """
        import sys, json, time, threading
        MODE = \(String(reflecting: mode))
        def out(o):
            sys.stdout.write(json.dumps(o) + "\\n")
            sys.stdout.flush()
        def answer(text, error=False):
            out({"type": "result", "subtype": "error" if error else "success", "is_error": error, "result": text, "session_id": "s1"})
        def wake():
            time.sleep(0.4)
            if MODE == "pair":
                out({"type": "system", "subtype": "background_tasks_changed", "tasks": [{"task_id": "t2", "task_type": "local_bash", "description": "render /private/video"}]})
                out({"type": "system", "subtype": "init", "session_id": "s1"})
                answer("First helper finished")
                time.sleep(0.4)
            out({"type": "system", "subtype": "background_tasks_changed", "tasks": []})
            out({"type": "system", "subtype": "init", "session_id": "s1"})
            answer("FINISHED")
        heard = open(\(String(reflecting: heard.path)), "a")
        n = 0
        for line in sys.stdin:
            n += 1
            heard.write(line)
            heard.flush()
            out({"type": "system", "subtype": "init", "session_id": "s1"})
            if n == 1 and MODE == "cut":
                # as Claude Code 2.1 prints it: the notice, a result line that asked no model, then the turn that answers
                out({"type": "system", "subtype": "task_notification", "task_id": "t0", "status": "stopped", "reason": "unfinished_at_resume"})
                out({"type": "result", "subtype": "success", "is_error": False, "num_turns": 0, "result": "", "origin": {"kind": "task-notification"}, "session_id": "s1"})
                out({"type": "system", "subtype": "init", "session_id": "s1"})
            if n == 1:
                tasks = [{"task_id": "t1", "task_type": "local_agent", "description": "Render the cut"}]
                if MODE == "pair":
                    tasks.insert(0, {"task_id": "t2", "task_type": "local_bash", "description": "render /private/video"})
                out({"type": "system", "subtype": "background_tasks_changed", "tasks": tasks})
                answer("" if MODE == "mute" else "STARTED")
                if MODE in ("wake", "cut", "pair"):
                    threading.Thread(target=wake).start()
            elif MODE == "hang":
                out({"type": "stream_event", "event": {"type": "content_block_delta", "delta": {"type": "text_delta", "text": "working"}}})
            else:
                if MODE == "slow":
                    time.sleep(0.5)
                answer("limit reached" if MODE == "fail" else "PONG", MODE == "fail")
                threading.Thread(target=wake).start()
        """
        try code.write(to: script, atomically: true, encoding: .utf8)
        return (script, heard)
    }

    private let quietTurn = LiveRun.Turn(send: { _ in true }, step: { _ in }, ask: nil)

    private func watchdog(silence: TimeInterval = 5) -> RunWatchdog {
        RunWatchdog(silenceTimeout: silence, singleShotNoOutputTimeout: 10, promptTimeout: 10, checkInterval: 0.03,
                    aliveEvery: 0.05, wakeTimeout: 3, settleTime: 0.3, parkTimeout: 30)
    }

    /// What the server would be told, and what it would do: when the work is over it starts the chat's next reply,
    /// whose job finds the run by its session and carries the turn the CLI began.
    private final class Server {
        let lock = NSLock()
        var told: [LiveRun.Ended] = []
        var wanted = true
        var asked = 0
        var snapshots: [BackgroundWork] = []
        var woke: LiveRun.End?
        let wokeEnd: XCTestExpectation
        /// whether the run was still to be found the moment its last reply ended
        var foundAfterLast: Bool?
        init(_ test: XCTestCase) { wokeEnd = test.expectation(description: "the reply the work's end started") }
        func with<T>(_ body: (Server) -> T) -> T {
            lock.lock()
            defer { lock.unlock() }
            return body(self)
        }
    }

    private struct Started {
        let runs: LiveRuns
        let server: Server
        let first: XCTestExpectation
        let firstEnd: () -> LiveRun.End?
        let exited: XCTestExpectation
        let heard: URL
    }

    /// Starts the stand-in CLI as a chat's first reply.
    private func start(_ mode: String, silence: TimeInterval = 5) throws -> Started {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("live-run-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }
        let (script, heard) = try cli(mode, in: dir)
        let runs = LiveRuns()
        let server = Server(self)
        let first = expectation(description: "the first reply ends")
        let exited = expectation(description: "the CLI ends")
        let lock = NSLock()
        var firstEnd: LiveRun.End?
        let turn = quietTurn
        let live = LiveRun(runs: runs, site: LiveRun.Site(alive: { work in
            server.with { s -> Bool in
                s.asked += 1
                s.snapshots.append(work)
                return s.wanted
            }
        }, ended: { _, how in
            server.with { $0.told.append(how) }
            guard how == .done else { return }
            DispatchQueue.global().async {
                let end = runs.find("s1")?.take(turn, prompt: userMessageLine("The work has ended."), wake: true)
                server.with {
                    $0.woke = end
                    $0.foundAfterLast = runs.find("s1") != nil
                }
                server.wokeEnd.fulfill()
            }
        }), first: quietTurn, report: { end in
            lock.lock()
            firstEnd = end
            lock.unlock()
            first.fulfill()
        })
        let limits = watchdog(silence: silence)
        DispatchQueue.global().async {
            // as claudeAnswer does: each turn's answer from its result line, and the run's end to whoever still waits
            let outcome = try? runStream(cli: "/usr/bin/python3", args: [script.path], cwd: dir, env: ProcessInfo.processInfo.environment,
                                         prompt: "make the video", folder: false, send: { _ in true }, step: { _ in }, tmp: dir,
                                         stream: ClaudeStream(cwd: dir.path), ask: { _ in "denied" }, watchdog: limits, label: "Claude",
                                         live: live, turnAnswer: { stream in
                                             if stream.result?["is_error"] as? Bool == true { throw RelayError(message: "Claude: limit reached") }
                                             return ClaudeAnswer(text: stream.result?["result"] as? String ?? "", usage: ["input": 1, "cost_usd": 0.25],
                                                                 session: stream.result?["session_id"] as? String ?? "", state: "")
                                         })
            live.close(.failure(outcome?.killed == true ? ClaudeFailure(message: "the site stopped waiting", stopped: true) : RelayError(message: "ended")))
            exited.fulfill()
        }
        return Started(runs: runs, server: server, first: first, firstEnd: {
            lock.lock()
            defer { lock.unlock() }
            return firstEnd
        }, exited: exited, heard: heard)
    }

    private func lines(_ file: URL) throws -> Int { try String(contentsOf: file, encoding: .utf8).split(separator: "\n").count }

    func testWorkLeftRunningKeepsTheRunAndItsEndStartsTheNextReply() throws {
        let run = try start("wake")
        wait(for: [run.first], timeout: 10)
        let first = try XCTUnwrap(run.firstEnd()).get()
        XCTAssertEqual(first.text, "STARTED")
        XCTAssertEqual(first.background?.tasks, ["Helper"])
        XCTAssertNotNil(run.runs.find("s1"), "the run is kept for the work it left running")

        wait(for: [run.server.wokeEnd, run.exited], timeout: 10)
        let woke = try XCTUnwrap(run.server.with { $0.woke }).get()
        XCTAssertEqual(woke.text, "FINISHED")
        XCTAssertNil(woke.background)
        XCTAssertEqual(run.server.with { $0.told }, [.done], "the server is told once, when the work ends")
        // nothing is left running: the run is gone the moment that reply ends, so no later reply takes a CLI on its way out
        XCTAssertEqual(run.server.with { $0.foundAfterLast }, false)
        // the CLI started that turn by itself: the server's words for it were never written to it
        XCTAssertEqual(try lines(run.heard), 1)
    }

    func testTheChatsNextMessageGoesToTheSameRunWhileItsWorkRuns() throws {
        // a quiet wait far longer than a reply may be silent: taking the run starts the reply's own clock
        let run = try start("slow", silence: 1)
        wait(for: [run.first], timeout: 10)
        XCTAssertEqual(try XCTUnwrap(run.firstEnd()).get().text, "STARTED")
        Thread.sleep(forTimeInterval: 1.3)

        let before = run.server.with { $0.asked }
        let asked = try XCTUnwrap(run.runs.find("s1")?.take(quietTurn, prompt: userMessageLine("how is it going?"))).get()
        XCTAssertEqual(asked.text, "PONG")
        XCTAssertNil(asked.background, "the same work as before: its card is already in the chat")
        // the server went on hearing that the work is alive while that reply was being written
        XCTAssertGreaterThan(run.server.with { $0.asked }, before)

        wait(for: [run.server.wokeEnd, run.exited], timeout: 10)
        XCTAssertEqual(try XCTUnwrap(run.server.with { $0.woke }).get().text, "FINISHED")
        let heard = try String(contentsOf: run.heard, encoding: .utf8)
        XCTAssertEqual(heard.split(separator: "\n").count, 2)
        XCTAssertTrue(heard.contains("how is it going?"))
    }

    func testFirstHelperEndingDoesNotEndTheCardOrTakeTheOtherHelperWithIt() throws {
        let run = try start("pair")
        wait(for: [run.first, run.server.wokeEnd, run.exited], timeout: 10)
        let card = try XCTUnwrap(run.firstEnd()).get().background
        XCTAssertEqual(card?.taskIds, ["t1", "t2"])
        XCTAssertEqual(card?.tasks, ["Helper", "Background command"])
        let snapshot = try XCTUnwrap(run.server.with { $0.snapshots.first { $0.taskIds == ["t2"] } })
        XCTAssertEqual(snapshot.id, card?.id)
        XCTAssertEqual(snapshot.revision, 1)
        XCTAssertEqual(run.server.with { $0.told }, [.done])
        let answer = try XCTUnwrap(run.server.with { $0.woke }).get()
        XCTAssertEqual(answer.text, "FINISHED")
        XCTAssertEqual(answer.usage["input"] as? Int, 2)
        XCTAssertEqual(try lines(run.heard), 1)
    }

    func testHelperDeltasAndResultsDoNotReplaceChatText() {
        var stream = ClaudeStream(cwd: "")
        let start = #"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"Making"}}}"#
        XCTAssertEqual(stream.feed(start), [.text("Making")])
        XCTAssertEqual(stream.feed(#"{"type":"stream_event","parent_tool_use_id":"other","event":{"type":"message_start"}}"#), [])
        XCTAssertEqual(stream.feed(#"{"type":"stream_event","parent_tool_use_id":"other","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"internal"}}}"#), [])
        XCTAssertEqual(stream.feed(#"{"type":"result","parent_tool_use_id":"other","result":"helper finished"}"#), [])
        XCTAssertEqual(stream.text, "Making")
        XCTAssertNil(stream.result)
    }

    func testCompletionSurvivesLostAcknowledgementAndRestartOfOnlyItsOwnSignIn() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let base = try XCTUnwrap(URL(string: "https://example.invalid"))
        func events(_ account: String = "first") -> BackgroundCompletions {
            BackgroundCompletions(work: root, base: base, token: account)
        }
        let id = UUID().uuidString.lowercased()
        let initial = events()
        initial.record(id, .quiet)
        var attempts: [String] = []
        initial.deliver { sent, body in
            XCTAssertEqual(body["eventId"] as? String, sent)
            XCTAssertEqual(body["quiet"] as? Bool, true)
            attempts.append(sent)
            return nil
        }
        events("other").deliver { _, _ in XCTFail("wrong sign-in"); return 200 }
        let restored = events()
        restored.deliver { sent, body in
            XCTAssertEqual(body["eventId"] as? String, id)
            XCTAssertEqual(body["quiet"] as? Bool, true)
            XCTAssertNil(body["stopped"])
            attempts.append(sent)
            return 200
        }
        XCTAssertEqual(attempts, [id, id])
        restored.record(UUID().uuidString.lowercased(), .stopped)
        restored.deliver { _, body in
            XCTAssertEqual(body["stopped"] as? Bool, true)
            XCTAssertNil(body["quiet"])
            return 404
        }
        events().deliver { _, _ in XCTFail("already acknowledged"); return 200 }
    }

    func testLateHeartbeatCannotUndoAStopOrEndTheSameWorkTwice() {
        var ended: [LiveRun.Ended] = []
        weak var current: LiveRun?
        let site = LiveRun.Site(alive: { _ in
            current?.endWork(.stopped)   // while the request is on the wire
            return false
        }, ended: { _, how in ended.append(how) })
        let live = LiveRun(runs: LiveRuns(), site: site, first: quietTurn, report: { _ in })
        current = live
        let answer = ClaudeAnswer(text: "ok", usage: [:], session: "s1", state: "")
        XCTAssertTrue(live.turnEnded(.success(answer), session: "s1", background: ["t1": "Helper"]))
        XCTAssertTrue(live.stillWanted(), "the expired heartbeat cannot stop a later reply")
        live.close(.success(answer))
        XCTAssertEqual(ended, [.stopped])
    }

    func testUserMessageRacingAMissedWakeGetsItsOwnAnswer() {
        let runs = LiveRuns()
        let sent = expectation(description: "the user prompt was finally sent")
        let answered = expectation(description: "the user gets a reply")
        let turn = quietTurn
        let site = LiveRun.Site(alive: { _ in true }, ended: { _, how in
            XCTAssertEqual(how, .done)
            // The server starts a user's follow-up instead of sending the automatic wake.
            DispatchQueue.global().async {
                let received = runs.find("s1")?.take(turn, prompt: userMessageLine("status?"))
                XCTAssertEqual(try? received?.get().text, "Your answer")
                answered.fulfill()
            }
        })
        let live = LiveRun(runs: runs, site: site, first: quietTurn, report: { _ in })
        func answer(_ text: String) -> LiveRun.End {
            .success(ClaudeAnswer(text: text, usage: [:], session: "s1", state: ""))
        }
        live.write = { data in
            XCTAssertTrue(String(decoding: data, as: UTF8.self).contains("status?"))
            sent.fulfill()
        }
        XCTAssertTrue(live.turnEnded(answer("Started"), session: "s1", background: ["t1": "Helper"]))
        live.tasksChanged([:])
        XCTAssertFalse(live.woke(timeout: 5))
        XCTAssertTrue(live.turnEnded(answer("Automatic turn"), session: "s1", background: [:]))
        wait(for: [sent], timeout: 5)
        XCTAssertFalse(live.turnEnded(answer("Your answer"), session: "s1", background: [:]))
        wait(for: [answered], timeout: 5)
    }

    func testProgressNeverTakesTheCommandOrPathFromAToolArgument() {
        XCTAssertEqual(RelayRunner.progressLabel("Command: printenv"), "Running a command")
        XCTAssertEqual(RelayRunner.progressLabel("Read /outside/notes"), "Reading a file")
        XCTAssertEqual(RelayRunner.progressLabel("Unknown command with a private path"), "Using a tool")
    }

    func testAReplyThatFailsDoesNotTakeTheWorkWithIt() throws {
        let run = try start("fail")
        wait(for: [run.first], timeout: 10)
        let failed = try XCTUnwrap(run.runs.find("s1")?.take(quietTurn, prompt: userMessageLine("and the music?")))
        XCTAssertThrowsError(try failed.get())
        XCTAssertNotNil(run.runs.find("s1"), "the work has a card: the run stays for it")
        wait(for: [run.server.wokeEnd, run.exited], timeout: 10)
        XCTAssertEqual(try XCTUnwrap(run.server.with { $0.woke }).get().text, "FINISHED")
    }

    func testWorkTheServerNoLongerWantsIsStopped() throws {
        let run = try start("stay")
        run.server.wokeEnd.isInverted = true
        wait(for: [run.first], timeout: 10)
        XCTAssertNotNil(run.runs.find("s1"))
        run.server.with { $0.wanted = false }   // its card was stopped in the chat
        wait(for: [run.exited], timeout: 10)
        XCTAssertNil(run.runs.find("s1"))
        XCTAssertEqual(run.server.with { $0.told }, [.stopped])
        wait(for: [run.server.wokeEnd], timeout: 0.1)
    }

    func testStoppingAReplyStopsTheWorkAndSaysSo() throws {
        let run = try start("hang")
        run.server.wokeEnd.isInverted = true
        wait(for: [run.first], timeout: 10)
        // the person presses Stop on the reply: the server no longer takes its text
        let stopped = LiveRun.Turn(send: { _ in false }, step: { _ in }, ask: nil)
        let end = try XCTUnwrap(run.runs.find("s1")?.take(stopped, prompt: userMessageLine("how is it going?")))
        XCTAssertThrowsError(try end.get())
        wait(for: [run.exited], timeout: 10)
        // stopped, not failed: a failed card would start the chat again to pick the work up
        XCTAssertEqual(run.server.with { $0.told }, [.stopped])
        wait(for: [run.server.wokeEnd], timeout: 0.1)
    }

    func testAReplyWithNoWordsStillSaysTheWorkIsRunning() throws {
        let run = try start("mute")
        run.server.wokeEnd.isInverted = true
        wait(for: [run.first], timeout: 10)
        let first = try XCTUnwrap(run.firstEnd()).get()
        XCTAssertEqual(first.text, LiveRun.silentStart)
        XCTAssertNotNil(first.background)
        run.server.with { $0.wanted = false }
        wait(for: [run.exited], timeout: 10)
        wait(for: [run.server.wokeEnd], timeout: 0.1)
    }

    func testANoticeOfWorkCutOffBeforeTheRunIsNotTheReply() throws {
        let run = try start("cut")
        wait(for: [run.first], timeout: 10)
        // read as the answer, the notice's line ended the reply with no words and the run with it
        let first = try XCTUnwrap(run.firstEnd()).get()
        XCTAssertEqual(first.text, "STARTED")
        XCTAssertEqual(first.background?.tasks, ["Helper"], "the work the reply started again is kept")
        wait(for: [run.server.wokeEnd, run.exited], timeout: 10)
        XCTAssertEqual(try XCTUnwrap(run.server.with { $0.woke }).get().text, "FINISHED")
    }

    func testATurnNobodyHeardIsCountedWithTheNextReply() throws {
        let runs = LiveRuns()
        let live = LiveRun(runs: runs, site: LiveRun.Site(alive: { _ in true }, ended: { _, _ in }), first: quietTurn, report: { _ in })
        func answer(_ input: Int, _ cost: Double) -> LiveRun.End {
            .success(ClaudeAnswer(text: "ok", usage: ["input": input, "output": 0, "cache_read": 0, "cache_write": 0, "cost_usd": cost], session: "s1", state: ""))
        }
        XCTAssertTrue(live.turnEnded(answer(1, 0.1), session: "s1", background: ["task": "Render the cut"]))
        XCTAssertTrue(live.turnEnded(answer(5, 0.5), session: "s1", background: ["task": "Render the cut"]))   // a turn of the CLI's own, with no reply to carry it
        let heard = expectation(description: "the next reply ends")
        let lock = NSLock()
        var end: LiveRun.End?
        let turn = quietTurn
        DispatchQueue.global().async {
            let got = live.take(turn, prompt: Data())
            lock.lock()
            end = got
            lock.unlock()
            heard.fulfill()
        }
        while live.parked { Thread.sleep(forTimeInterval: 0.01) }
        _ = live.turnEnded(answer(2, 0.25), session: "s1", background: [:])
        wait(for: [heard], timeout: 5)
        lock.lock()
        let usage = try XCTUnwrap(end).get().usage
        lock.unlock()
        XCTAssertEqual(usage["input"] as? Int, 7)
        XCTAssertEqual(usage["cost_usd"] as? Double, 0.75)
    }

    func testAReplyThatMayNotAskQuestionsStillTakesTheKeptRun() throws {
        let runs = LiveRuns()
        let live = LiveRun(runs: runs, site: LiveRun.Site(alive: { _ in true }, ended: { _, _ in }), first: quietTurn, report: { _ in })
        XCTAssertTrue(live.turnEnded(.success(ClaudeAnswer(text: "ok", usage: [:], session: "s1", state: "")), session: "s1", background: ["task": "Render the cut"]))
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("live-run-opts-\(UUID().uuidString)")
        addTeardownBlock { try? FileManager.default.removeItem(at: root) }
        func found(_ json: String) throws -> LiveRun? {
            let request = try XCTUnwrap(RelayRequest(json: Data(json.utf8)))
            return runs.run(for: request, try requestOptions(request, root: root))
        }
        // the reply the app starts when the work ends asks no questions under the "ask" setting: it is the one the run waits for
        XCTAssertTrue(try found(#"{"id":"r1","system":"S","user":"U","session":"chat-1","chat":true,"resume":"s1","wake":true}"#) === live)
        XCTAssertTrue(try found(#"{"id":"r2","system":"S","user":"U","session":"chat-1","chat":true,"resume":"s1","asks":true}"#) === live)
        XCTAssertNil(try found(#"{"id":"r3","system":"S","user":"U","session":"chat-1","chat":true,"resume":"s1","fork":true}"#), "a branched chat reopens the session as a new one")
        XCTAssertNil(try found(#"{"id":"r4","system":"S","user":"U","session":"chat-1","chat":true,"resume":"other"}"#))
        XCTAssertNil(try found(#"{"id":"r5","system":"S","user":"U","driver":"codex","session":"chat-1","chat":true,"resume":"s1"}"#))
    }
}
