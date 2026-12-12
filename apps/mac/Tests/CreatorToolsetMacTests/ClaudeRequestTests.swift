import Darwin
import Foundation
import XCTest
@testable import CreatorToolsetMac

/// Tests for `ClaudeRun.runStream` watchdogs, process-tree termination, `ClaudeFailure.timedOut`,
/// and single-shot request classification.
final class ClaudeRequestTests: XCTestCase {
    func testClaudeFailureTimedOutDefaultsFalse() {
        XCTAssertFalse(ClaudeFailure(message: "failed").timedOut)
        XCTAssertTrue(ClaudeFailure(message: "timed out", timedOut: true).timedOut)
    }

    func testIsSingleShotRequest() {
        let bare = RelayRequest(json: Data(#"{"id":"r1","system":"S","user":"U"}"#.utf8))!
        XCTAssertTrue(isSingleShotRequest(bare))

        let withWeb = RelayRequest(json: Data(#"{"id":"r2","system":"S","user":"U","web":true}"#.utf8))!
        XCTAssertFalse(isSingleShotRequest(withWeb))

        let withFiles = RelayRequest(json: Data(#"{"id":"r3","system":"S","user":"U","files":{"a.txt":"hi"}}"#.utf8))!
        XCTAssertFalse(isSingleShotRequest(withFiles))

        let withSession = RelayRequest(json: Data(#"{"id":"r4","system":"S","user":"U","session":"s1"}"#.utf8))!
        XCTAssertFalse(isSingleShotRequest(withSession))

        let token = "ctj_" + String(repeating: "a", count: 48)
        let withMcp = RelayRequest(json: Data(#"{"id":"r5","system":"S","user":"U","mcp":{"url":"http://127.0.0.1:3773/api/mcp","token":"\#(token)"}}"#.utf8))!
        XCTAssertFalse(isSingleShotRequest(withMcp))
    }

    func testTimeoutMsDecodingAndWatchdogFor() {
        let none = RelayRequest(json: Data(#"{"id":"t1","system":"S","user":"U"}"#.utf8))!
        XCTAssertNil(none.timeoutMs)
        XCTAssertEqual(watchdogFor(none).promptTimeout, RunWatchdog().promptTimeout)

        let zero = RelayRequest(json: Data(#"{"id":"t2","system":"S","user":"U","timeoutMs":0}"#.utf8))!
        XCTAssertEqual(zero.timeoutMs, 0)
        let active = watchdogFor(zero)
        XCTAssertTrue(active.promptTimeout.isInfinite)
        XCTAssertEqual(active.silenceTimeout, RunWatchdog().silenceTimeout)
        XCTAssertEqual(active.singleShotNoOutputTimeout, RunWatchdog().singleShotNoOutputTimeout)

        let sixtyMin = RelayRequest(json: Data(#"{"id":"t3","system":"S","user":"U","timeoutMs":3600000}"#.utf8))!
        XCTAssertEqual(sixtyMin.timeoutMs, 3_600_000)
        let scaled = watchdogFor(sixtyMin)
        XCTAssertEqual(scaled.promptTimeout, 3660, accuracy: 0.01)
        XCTAssertEqual(scaled.silenceTimeout, RunWatchdog().silenceTimeout)
        XCTAssertEqual(scaled.singleShotNoOutputTimeout, RunWatchdog().singleShotNoOutputTimeout)

        let huge = RelayRequest(json: Data(#"{"id":"t4","system":"S","user":"U","timeoutMs":99999999}"#.utf8))!
        XCTAssertEqual(watchdogFor(huge).promptTimeout, 4 * 3600, accuracy: 0.01)
    }

    func testRunStreamSilenceWatchdogThrowsTimedOutAndKillsDescendantTree() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("claude-wd-tree-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }

        let pidFile = dir.appendingPathComponent("grandchild.pid")
        let script = dir.appendingPathComponent("hang_with_child.py")
        // Spawns a grandchild that inherits stdout and sleeps; parent also sleeps silently.
        let code = """
        import subprocess, sys, time
        child = subprocess.Popen(["/bin/sleep", "30"])
        with open(\(String(reflecting: pidFile.path)), "w") as f:
            f.write(str(child.pid))
        time.sleep(30)
        """
        try code.write(to: script, atomically: true, encoding: .utf8)

        let wd = RunWatchdog(silenceTimeout: 0.25, singleShotNoOutputTimeout: 10, promptTimeout: 10, checkInterval: 0.03)
        XCTAssertThrowsError(try runStream(
            cli: "/usr/bin/python3",
            args: [script.path],
            cwd: dir,
            env: ProcessInfo.processInfo.environment,
            prompt: "",
            folder: false,
            send: { _ in true },
            step: { _ in },
            tmp: dir,
            stream: ClaudeStream(cwd: dir.path),
            isSingleShot: false,
            watchdog: wd,
            label: "Claude"
        )) { error in
            let failure = error as? ClaudeFailure
            XCTAssertNotNil(failure)
            XCTAssertEqual(failure?.timedOut, true)
            XCTAssertTrue(failure?.message.contains("no response") ?? false)
        }

        if let rawPid = try? String(contentsOf: pidFile, encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines),
           let grandchild = pid_t(rawPid), grandchild > 0 {
            // Give the kernel a brief moment to reap the killed grandchild.
            let deadline = Date().addingTimeInterval(1.0)
            while kill(grandchild, 0) == 0 && Date() < deadline {
                usleep(20_000)
            }
            XCTAssertNotEqual(kill(grandchild, 0), 0, "terminateTree must kill descendants holding stdout open")
        }
    }

    func testRunStreamSingleShotNoOutputCapFiresDespiteThinkingEvents() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("claude-wd-think-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }

        let script = dir.appendingPathComponent("think_forever.py")
        let code = """
        import json, sys, time
        for _ in range(200):
            sys.stdout.write(json.dumps({"type": "stream_event", "event": {"type": "content_block_delta", "delta": {"type": "thinking_delta", "thinking": "..."}}}) + "\\n")
            sys.stdout.flush()
            time.sleep(0.03)
        """
        try code.write(to: script, atomically: true, encoding: .utf8)

        let wd = RunWatchdog(silenceTimeout: 0.2, singleShotNoOutputTimeout: 0.28, promptTimeout: 10, checkInterval: 0.03)
        XCTAssertThrowsError(try runStream(
            cli: "/usr/bin/python3",
            args: [script.path],
            cwd: dir,
            env: ProcessInfo.processInfo.environment,
            prompt: "",
            folder: false,
            send: { _ in true },
            step: { _ in },
            tmp: dir,
            stream: ClaudeStream(cwd: dir.path),
            isSingleShot: true,
            watchdog: wd,
            label: "Claude"
        )) { error in
            let failure = error as? ClaudeFailure
            XCTAssertNotNil(failure)
            XCTAssertEqual(failure?.timedOut, true)
            XCTAssertTrue(failure?.message.contains("no output") ?? false)
        }
    }

    func testRunStreamNonSingleShotSurvivesThinkingPastSingleShotCap() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("claude-wd-non-ss-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }

        let script = dir.appendingPathComponent("think_then_answer.py")
        let code = """
        import json, sys, time
        for _ in range(8):
            sys.stdout.write(json.dumps({"type": "stream_event", "event": {"type": "content_block_delta", "delta": {"type": "thinking_delta", "thinking": "..."}}}) + "\\n")
            sys.stdout.flush()
            time.sleep(0.03)
        sys.stdout.write(json.dumps({"type": "stream_event", "event": {"type": "content_block_delta", "delta": {"type": "text_delta", "text": "ok"}}}) + "\\n")
        sys.stdout.write(json.dumps({"type": "result", "is_error": False, "result": "ok"}) + "\\n")
        sys.stdout.flush()
        """
        try code.write(to: script, atomically: true, encoding: .utf8)

        let wd = RunWatchdog(silenceTimeout: 0.3, singleShotNoOutputTimeout: 0.1, promptTimeout: 10, checkInterval: 0.02)
        let outcome = try runStream(
            cli: "/usr/bin/python3",
            args: [script.path],
            cwd: dir,
            env: ProcessInfo.processInfo.environment,
            prompt: "",
            folder: false,
            send: { _ in true },
            step: { _ in },
            tmp: dir,
            stream: ClaudeStream(cwd: dir.path),
            isSingleShot: false,
            watchdog: wd,
            label: "Claude"
        )
        XCTAssertFalse(outcome.killed)
        XCTAssertEqual(outcome.stream.text, "ok")
    }

    /// A sentence comes in one burst, and only its first piece is due to be sent. The rest goes out too, though nothing
    /// follows it while a tool runs: a reply stood on its first word ("Making") for the 13 minutes its run worked.
    func testASentenceIsSentWholeThoughNothingFollowsIt() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("claude-sentence-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }

        let script = dir.appendingPathComponent("says_then_works.py")
        let code = """
        import json, sys, time
        def out(o):
            sys.stdout.write(json.dumps(o) + "\\n")
            sys.stdout.flush()
        out({"type": "stream_event", "event": {"type": "message_start"}})
        for part in ["Making", " both in the Designer", " now."]:
            out({"type": "stream_event", "event": {"type": "content_block_delta", "delta": {"type": "text_delta", "text": part}}})
        out({"type": "stream_event", "event": {"type": "message_start"}})   # the tool's answer is read: no words for a while
        time.sleep(1.5)
        out({"type": "result", "is_error": False, "result": "Done."})
        """
        try code.write(to: script, atomically: true, encoding: .utf8)

        let lock = NSLock()
        var sent: [String] = []
        _ = try runStream(
            cli: "/usr/bin/python3", args: [script.path], cwd: dir, env: ProcessInfo.processInfo.environment, prompt: "", folder: false,
            send: { text in
                lock.lock()
                sent.append(text)
                lock.unlock()
                return true
            },
            step: { _ in }, tmp: dir, stream: ClaudeStream(cwd: dir.path), label: "Claude"
        )
        XCTAssertEqual(sent.first, "Making")
        XCTAssertTrue(sent.contains("Making both in the Designer now."), "sent: \(sent)")
    }

    func testClaudeAnswerStreamsTextForInternalMcpTurnWithFilesWithoutMacTools() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("claude-internal-mcp-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }

        let argsFile = dir.appendingPathComponent("argv.json")
        let fakeCli = dir.appendingPathComponent("fake-claude")
        let script = """
        #!/usr/bin/env python3
        import json, sys, time
        with open(\(String(reflecting: argsFile.path)), "w") as f:
            json.dump(sys.argv[1:], f)
        sys.stdout.write(json.dumps({"type": "stream_event", "event": {"type": "content_block_delta", "delta": {"type": "text_delta", "text": "Checking screenshot..."}}}) + "\\n")
        sys.stdout.flush()
        time.sleep(0.05)
        sys.stdout.write(json.dumps({"type": "result", "is_error": False, "result": "Checking screenshot... Done.", "modelUsage": {"claude-sonnet-4-6": {"inputTokens": 10, "outputTokens": 5}}}) + "\\n")
        sys.stdout.flush()
        """
        try script.write(to: fakeCli, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: fakeCli.path)

        let token = "ctj_" + String(repeating: "b", count: 48)
        let req = RelayRequest(json: Data(#"""
        {"id":"int-1","system":"S","user":"Revise from drawing","model":"claude-sonnet-4-6","files":{"drawing.txt":"hello"},"mcp":{"url":"http://127.0.0.1:3773/api/mcp","token":"\#(token)"}}
        """#.utf8))!
        XCTAssertFalse(req.asks)
        XCTAssertNotNil(req.mcp)

        let lock = NSLock()
        var streamed: [String] = []
        let answer = try claudeAnswer(req, try requestOptions(req), cli: fakeCli.path, work: dir, send: { chunk in
            lock.lock()
            streamed.append(chunk)
            lock.unlock()
            return true
        }, step: { _ in })

        XCTAssertEqual(answer.text, "Checking screenshot... Done.")
        XCTAssertTrue(streamed.contains("Checking screenshot..."), "internal MCP turn with files must stream text instead of waiting for Workshop JSON")

        let argv = try JSONDecoder().decode([String].self, from: Data(contentsOf: argsFile))
        let toolsIdx = argv.firstIndex(of: "--tools") ?? argv.firstIndex(of: "--allowedTools")
        XCTAssertNotNil(toolsIdx)
        let toolsArg = toolsIdx.map { argv[$0 + 1] } ?? ""
        XCTAssertTrue(toolsArg.contains("Read"))
        XCTAssertFalse(toolsArg.contains("Bash"))
        XCTAssertFalse(toolsArg.contains("Edit"))
        XCTAssertFalse(toolsArg.contains("Write"))
        XCTAssertFalse(argv.contains("bypassPermissions"))
    }

    func testMuseStreamIgnoresSupersededItemReadError() {
        var stream = MuseStream(prompt: "hi", model: "", effort: "", cwd: "/tmp")
        let sid = stream.session

        // First agent message completes truncated, issuing item/read with rpcId 4.
        let m1Completed = stream.feed(#"{"jsonrpc":"2.0","method":"item/completed","params":{"sessionId":"\#(sid)","item":{"kind":"agentMessage","itemId":"m1","text":"first...","truncated":true}}}"#)
        XCTAssertTrue(m1Completed.contains { if case .write = $0 { return true }; return false })

        // A newer agent message supersedes m1 (clearing pendingPage).
        _ = stream.feed(#"{"jsonrpc":"2.0","method":"item/completed","params":{"sessionId":"\#(sid)","item":{"kind":"agentMessage","itemId":"m2","text":"final answer","truncated":false}}}"#)
        XCTAssertEqual(stream.text, "final answer")

        // A late error response for superseded rpcId 4 must be ignored rather than aborting the run.
        let lateError = stream.feed(#"{"jsonrpc":"2.0","id":4,"error":{"code":-32601,"message":"method not found"}}"#)
        XCTAssertTrue(lateError.isEmpty)
        XCTAssertEqual(stream.error, "")

        // Turn completes normally.
        let completed = stream.feed(#"{"jsonrpc":"2.0","method":"turn/completed","params":{"sessionId":"\#(sid)","terminal":"completed"}}"#)
        XCTAssertTrue(completed.contains { if case .result = $0 { return true }; return false })
        let res = stream.result(err: "")
        XCTAssertEqual(res["is_error"] as? Bool, false)
        XCTAssertEqual(res["result"] as? String, "final answer")

        // Control RPC errors (id < 4, e.g. turn/start id 3) still fail the run.
        var failing = MuseStream(prompt: "hi", model: "", effort: "", cwd: "/tmp")
        let turnErr = failing.feed(#"{"jsonrpc":"2.0","id":3,"error":{"code":-32000,"message":"turn rejected"}}"#)
        XCTAssertTrue(turnErr.contains { if case .result = $0 { return true }; return false })
        XCTAssertEqual(failing.error, "turn rejected")
    }
}
