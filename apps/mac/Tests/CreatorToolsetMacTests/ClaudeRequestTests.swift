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
}
