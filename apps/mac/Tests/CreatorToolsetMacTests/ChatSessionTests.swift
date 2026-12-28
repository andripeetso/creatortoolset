import Foundation
import XCTest
@testable import CreatorToolsetMac

/// An assistant chat keeps its session in every CLI: each reopens it by its own means, in a folder kept per chat, and one
/// it no longer has is "gone" (the site runs the turn again from the whole chat).
final class ChatSessionTests: XCTestCase {
    private let mcp = #""chat":true,"mcp":{"url":"http://127.0.0.1:3773/api/mcp","token":"ctj_test"}"#

    private func request(_ fields: String) -> RelayRequest {
        RelayRequest(json: Data(#"{"id":"r1","system":"S","user":"U",\#(fields)}"#.utf8))!
    }

    func testOnlyAnAssistantChatWithASessionKeepsOne() {
        XCTAssertTrue(chatSession(request(#""session":"c1",\#(mcp)"#)))
        XCTAssertTrue(chatSession(request(#""session":"c1","chat":true"#)))   // an agent with no app tools
        XCTAssertFalse(chatSession(request(#""session":"c1""#)))              // a Workshop turn
        XCTAssertFalse(chatSession(request(mcp)))                               // a turn of no chat session
        XCTAssertTrue(request(#""session":"c1","resume":"s1","fork":true"#).fork)
        XCTAssertFalse(request(#""session":"c1""#).fork)
    }

    func testAChatKeepsOneFolderOutsideTheHome() {
        XCTAssertEqual(chatFolder("c1").path, chatFolder("c1").path)
        XCTAssertNotEqual(chatFolder("c1").path, chatFolder("c2").path)
        XCTAssertTrue(chatFolder("c1").path.hasSuffix("creator-toolset-chats/c1"))
        XCTAssertFalse(chatFolder("c1").path.hasPrefix(NSHomeDirectory()))
        let tmp = FileManager.default.temporaryDirectory.appendingPathComponent("chat-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: tmp); try? FileManager.default.removeItem(at: chatFolder("c-test")) }
        let (cwd, _) = try! prepareFolder(request(#""session":"c-test",\#(mcp)"#), work: tmp, tmp: tmp)
        XCTAssertEqual(cwd.path, chatFolder("c-test").path)
    }

    func testEachCLIReopensItsSession() {
        let claude = claudeArguments(model: "claude-opus-5-5", effort: "low", systemFile: "/t/s.txt", tools: "", session: true, resume: "s1", fork: true)
        XCTAssertTrue(claude.joined(separator: " ").contains("--resume s1 --fork-session"))
        XCTAssertFalse(claude.contains("--no-session-persistence"))

        var codex = CodexTurn(cwd: "/t/run", model: "gpt-x", effort: "low", resume: "t1", prompt: "Continue",
                              pictures: [], ephemeral: false, open: false)
        guard case .write(let data) = codex.feed(#"{"id":1,"result":{}}"#).first else { return XCTFail("No resume") }
        let sent = String(decoding: data, as: UTF8.self)
        XCTAssertTrue(sent.contains("thread/resume") || sent.contains(#"thread\/resume"#))
        XCTAssertTrue(sent.contains(#""threadId":"t1""#))
        XCTAssertEqual(Array(codexArguments(cwd: "/t/run", model: "", effort: "low").prefix(2)), ["exec", "--json"])

        let gemini = geminiArguments(model: "", policy: "/t/p.toml", mcp: true, resume: "g1")
        XCTAssertEqual(gemini.firstIndex(of: "--resume").map { gemini[$0 + 1] }, "g1")
        XCTAssertFalse(geminiArguments(model: "").contains("--resume"))

        let grok = grokArguments(cwd: "/t/run", model: "", effort: "low", system: "S", web: false, promptFile: "/t/p.txt", resume: "k1", fork: true)
        XCTAssertEqual(Array(grok.suffix(3)), ["--resume", "k1", "--fork-session"])
    }

    func testASessionIdNeverReadsAsAFlag() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("opts-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: root) }
        XCTAssertNoThrow(try requestOptions(request(#""session":"c1","resume":"ses_01J.x:y-z""#), root: root))
        XCTAssertThrowsError(try requestOptions(request(#""session":"c1","resume":"--model""#), root: root))
    }

    func testAGoneSessionIsToldFromOtherFailures() {
        XCTAssertTrue(sessionGone("Error: thread/resume: thread/resume failed: no rollout found for thread id 0199 (code -32600)"))
        XCTAssertFalse(sessionGone("MCP session not found"))
        XCTAssertFalse(sessionGone("You've hit your usage limit"))
        XCTAssertFalse(sessionGone("Not signed in"))
    }

    /// An agent that keeps sessions: session/load replays the earlier turn's text, part of it after it answers, as some ACP
    /// agents do. Started with "resume", it also offers session/resume (no replay) and refuses session/load.
    static let loadingAgent = """
    import json, sys
    resumes = len(sys.argv) > 1 and sys.argv[1] == "resume"
    def send(o):
        sys.stdout.write(json.dumps(o) + "\\n")
        sys.stdout.flush()
    def chunk(sid, text):
        send({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": sid,
              "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": text}}}})
    sid = None
    for line in sys.stdin:
        msg = json.loads(line)
        method = msg.get("method")
        if method == "initialize":
            caps = {"loadSession": True, "sessionCapabilities": {"resume": {}}} if resumes else {"loadSession": True}
            send({"jsonrpc": "2.0", "id": msg["id"], "result": {"protocolVersion": 1, "agentCapabilities": caps}})
        elif method == "session/resume" and resumes:
            send({"jsonrpc": "2.0", "id": msg["id"], "result": {}})
        elif method == "session/load" and not resumes:
            sid = msg["params"]["sessionId"]
            if sid != "kept":
                send({"jsonrpc": "2.0", "id": msg["id"], "error": {"code": -32002, "message": "Session not found"}})
                continue
            chunk(sid, "OLD ")
            send({"jsonrpc": "2.0", "id": msg["id"], "result": {}})
            chunk(sid, "ANSWER")
        elif method == "session/prompt":
            chunk(msg["params"]["sessionId"], "new answer")
            send({"jsonrpc": "2.0", "id": msg["id"], "result": {"stopReason": "end_turn"}})
        elif "id" in msg:
            send({"jsonrpc": "2.0", "id": msg["id"], "error": {"code": -32601, "message": "unsupported"}})
    """

    private func loadingCommand(_ mode: String = "load") throws -> AcpCommand {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("acp-load-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }
        let script = dir.appendingPathComponent("agent.py")
        try Self.loadingAgent.write(to: script, atomically: true, encoding: .utf8)
        return AcpCommand(executable: "/usr/bin/python3", arguments: [script.path, mode], cwd: dir)
    }

    func testAnACPAgentLoadsTheSessionWithoutItsReplayInTheAnswer() throws {
        var streamed: [String] = []
        let run = try AcpRun(command: try loadingCommand(), resume: "kept", onText: { streamed.append($0) })
        run.replayQuiet = 0.3
        defer { run.close() }
        let answer = try run.prompt("next")
        XCTAssertEqual(answer.text, "new answer")
        XCTAssertEqual(answer.session, "kept")
        XCTAssertEqual(streamed, ["new answer"])
    }

    func testAnACPAgentThatOffersResumeIsResumedNotLoaded() throws {
        let run = try AcpRun(command: try loadingCommand("resume"), resume: "kept")
        defer { run.close() }
        XCTAssertEqual(try run.prompt("next").text, "new answer")
    }

    func testAnACPSessionTheAgentNoLongerHasIsGone() throws {
        let run = try AcpRun(command: try loadingCommand(), resume: "lost")
        defer { run.close() }
        XCTAssertThrowsError(try run.prompt("next")) { XCTAssertTrue(($0 as? AcpError)?.gone == true) }
    }

    func testAnAgentThatCannotReopenSessionsIsGone() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("acp-plain-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let script = dir.appendingPathComponent("agent.py")
        try AcpRunTests.fakeAgent.write(to: script, atomically: true, encoding: .utf8)
        let run = try AcpRun(command: AcpCommand(executable: "/usr/bin/python3", arguments: [script.path], cwd: dir), resume: "kept")
        defer { run.close() }
        XCTAssertThrowsError(try run.prompt("next")) { XCTAssertTrue(($0 as? AcpError)?.gone == true) }
    }
}
