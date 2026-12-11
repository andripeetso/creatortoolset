import XCTest
@testable import CreatorToolsetMac

/// A run kept past its reply for work its AI left running (LiveRun), against a stand-in CLI that speaks the same lines:
/// it says what it has running in the background, ends its turn, and later starts a turn of its own.
final class LiveRunTests: XCTestCase {
    /// The stand-in CLI. Its first message leaves a task running and answers STARTED. `wake`: the task then ends by
    /// itself and the CLI answers FINISHED in a turn nobody asked for. `talk`: it stays until a second message, answers
    /// that PONG with the task still running, and only then ends the task. `stay`: the task never ends.
    private func cli(_ mode: String, in dir: URL) throws -> (script: URL, heard: URL) {
        let heard = dir.appendingPathComponent("heard.txt")
        let script = dir.appendingPathComponent("cli.py")
        let code = """
        import sys, json, time, threading
        MODE = \(String(reflecting: mode))
        def out(o):
            sys.stdout.write(json.dumps(o) + "\\n")
            sys.stdout.flush()
        def answer(text):
            out({"type": "result", "subtype": "success", "is_error": False, "result": text, "session_id": "s1"})
        def wake():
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
            if n == 1:
                out({"type": "system", "subtype": "background_tasks_changed", "tasks": [{"task_id": "t1", "description": "Render the cut"}]})
                answer("STARTED")
                if MODE == "wake":
                    threading.Thread(target=wake).start()
            else:
                answer("PONG")
                threading.Thread(target=wake).start()
        """
        try code.write(to: script, atomically: true, encoding: .utf8)
        return (script, heard)
    }

    private let fast = RunWatchdog(silenceTimeout: 5, singleShotNoOutputTimeout: 10, promptTimeout: 10, checkInterval: 0.03,
                                   aliveEvery: 0.05, wakeTimeout: 3, settleTime: 0.3, parkTimeout: 30)
    private let quietTurn = LiveRun.Turn(send: { _ in true }, step: { _ in }, ask: nil)

    private func answer(_ stream: ClaudeStream) -> ClaudeAnswer {
        ClaudeAnswer(text: stream.result?["result"] as? String ?? "", usage: [:], session: stream.result?["session_id"] as? String ?? "", state: "")
    }

    /// Starts the stand-in CLI as a chat's first reply; `ended` gets what the server would be told once its work is over.
    private func start(_ mode: String, alive: @escaping () -> LiveRun.Wanted = { .yes },
                       ended: @escaping (LiveRuns, String, String?, Bool) -> Void) throws -> (runs: LiveRuns, first: XCTestExpectation, firstEnd: () -> LiveRun.End?, exited: XCTestExpectation, heard: URL) {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("live-run-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }
        let (script, heard) = try cli(mode, in: dir)
        let runs = LiveRuns()
        let first = expectation(description: "the first reply ends")
        let exited = expectation(description: "the CLI ends")
        let lock = NSLock()
        var firstEnd: LiveRun.End?
        let live = LiveRun(runs: runs, site: LiveRun.Site(alive: { _ in alive() }, ended: { id, failed, quiet in ended(runs, id, failed, quiet) }),
                           first: quietTurn, report: { end in
                               lock.lock()
                               firstEnd = end
                               lock.unlock()
                               first.fulfill()
                           })
        let watchdog = fast
        let answer = self.answer
        DispatchQueue.global().async {
            _ = try? runStream(cli: "/usr/bin/python3", args: [script.path], cwd: dir, env: ProcessInfo.processInfo.environment,
                               prompt: "make the video", folder: false, send: { _ in true }, step: { _ in }, tmp: dir,
                               stream: ClaudeStream(cwd: dir.path), ask: { _ in "denied" }, watchdog: watchdog, label: "Claude",
                               live: live, turnAnswer: { answer($0) })
            live.close(.failure(RelayError(message: "ended")))
            exited.fulfill()
        }
        return (runs, first, {
            lock.lock()
            defer { lock.unlock() }
            return firstEnd
        }, exited, heard)
    }

    func testWorkLeftRunningKeepsTheRunAndItsEndStartsTheNextReply() throws {
        let second = expectation(description: "the reply the work's end started")
        let lock = NSLock()
        var told: [String] = []
        var next: LiveRun.End?
        let turn = quietTurn
        let run = try start("wake") { runs, id, failed, quiet in
            lock.lock()
            told.append("\(failed ?? "done")\(quiet ? " quietly" : "")")
            lock.unlock()
            // the server ends the card and starts the chat's next reply; its job finds the run by its session
            DispatchQueue.global().async {
                let end = runs.find("s1")?.take(turn, prompt: userMessageLine("The work has ended."))
                lock.lock()
                next = end
                lock.unlock()
                second.fulfill()
            }
        }
        wait(for: [run.first], timeout: 10)
        let first = try XCTUnwrap(run.firstEnd()).get()
        XCTAssertEqual(first.text, "STARTED")
        XCTAssertEqual(first.background?.tasks, ["Render the cut"])
        XCTAssertNotNil(run.runs.find("s1"), "the run is kept for the work it left running")

        wait(for: [second, run.exited], timeout: 10)
        lock.lock()
        let woke = try XCTUnwrap(next).get()
        let said = told
        lock.unlock()
        XCTAssertEqual(woke.text, "FINISHED")
        XCTAssertNil(woke.background)
        XCTAssertEqual(said, ["done"], "the server is told once, when the work ends")
        XCTAssertNil(run.runs.find("s1"), "nothing is left running: the run is over")
        // the CLI started that turn by itself: the server's words for it were never written to it
        XCTAssertEqual(try String(contentsOf: run.heard, encoding: .utf8).split(separator: "\n").count, 1)
    }

    func testTheChatsNextMessageGoesToTheSameRunWhileItsWorkRuns() throws {
        let last = expectation(description: "the reply the work's end started")
        let lock = NSLock()
        var finished: LiveRun.End?
        let turn = quietTurn
        let run = try start("talk") { runs, _, _, _ in
            DispatchQueue.global().async {
                let end = runs.find("s1")?.take(turn, prompt: userMessageLine("The work has ended."))
                lock.lock()
                finished = end
                lock.unlock()
                last.fulfill()
            }
        }
        wait(for: [run.first], timeout: 10)
        XCTAssertEqual(try XCTUnwrap(run.firstEnd()).get().text, "STARTED")

        let asked = try XCTUnwrap(run.runs.find("s1")?.take(quietTurn, prompt: userMessageLine("how is it going?"))).get()
        XCTAssertEqual(asked.text, "PONG")
        XCTAssertNil(asked.background, "the same work as before: its card is already in the chat")

        wait(for: [last, run.exited], timeout: 10)
        lock.lock()
        let end = try XCTUnwrap(finished).get()
        lock.unlock()
        XCTAssertEqual(end.text, "FINISHED")
        let heard = try String(contentsOf: run.heard, encoding: .utf8)
        XCTAssertEqual(heard.split(separator: "\n").count, 2)
        XCTAssertTrue(heard.contains("how is it going?"))
    }

    func testWorkTheServerNoLongerWantsIsStopped() throws {
        let lock = NSLock()
        var wanted = LiveRun.Wanted.yes
        var told: [String] = []
        let run = try start("stay", alive: {
            lock.lock()
            defer { lock.unlock() }
            return wanted
        }, ended: { _, _, failed, _ in
            lock.lock()
            told.append(failed ?? "done")
            lock.unlock()
        })
        wait(for: [run.first], timeout: 10)
        XCTAssertNotNil(run.runs.find("s1"))
        lock.lock()
        wanted = .no   // its card was stopped in the chat
        lock.unlock()
        wait(for: [run.exited], timeout: 10)
        XCTAssertNil(run.runs.find("s1"))
        lock.lock()
        XCTAssertEqual(told, ["The run on this Mac ended"])
        lock.unlock()
    }
}
