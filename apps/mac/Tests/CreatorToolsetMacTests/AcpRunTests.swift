import Foundation
import XCTest
@testable import CreatorToolsetMac

/// The ACP client against a fake agent: a small Python script that speaks the protocol over stdio. It covers the
/// handshake, streamed text, a permission question (denied by default, allowed when the caller says so), session reuse,
/// and a program that isn't there.
final class AcpRunTests: XCTestCase {
    /// The fake agent. It answers initialize and session/new, streams two text chunks and a permission question on each
    /// session/prompt, then echoes the permission outcome as a chunk before it ends the turn.
    static let fakeAgent = """
    import json, sys
    def send(o):
        sys.stdout.write(json.dumps(o) + "\\n")
        sys.stdout.flush()
    def chunk(text):
        send({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": "s1",
              "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": text}}}})
    prompt_id = None
    for line in sys.stdin:
        msg = json.loads(line)
        method = msg.get("method")
        if method == "initialize":
            send({"jsonrpc": "2.0", "id": msg["id"], "result": {"protocolVersion": 1, "agentCapabilities": {}}})
        elif method == "session/new":
            send({"jsonrpc": "2.0", "id": msg["id"], "result": {"sessionId": "s1"}})
        elif method == "session/prompt":
            prompt_id = msg["id"]
            chunk("Hel")
            chunk("lo: " + msg["params"]["prompt"][0]["text"])
            send({"jsonrpc": "2.0", "id": 900, "method": "session/request_permission", "params": {"sessionId": "s1",
                  "toolCall": {"toolCallId": "t1", "title": "Write notes.md"},
                  "options": [{"optionId": "yes", "name": "Allow", "kind": "allow_once"},
                              {"optionId": "no", "name": "Reject", "kind": "reject_once"}]}})
        elif method is None and msg.get("id") == 900:
            outcome = msg["result"]["outcome"]
            chunk("[" + outcome.get("optionId", outcome["outcome"]) + "]")
            send({"jsonrpc": "2.0", "id": prompt_id, "result": {"stopReason": "end_turn"}})
        elif "id" in msg:
            send({"jsonrpc": "2.0", "id": msg["id"], "error": {"code": -32601, "message": "unsupported"}})
    """

    /// Writes the fake agent into a fresh temp folder and returns the command that starts it.
    private func fakeCommand() throws -> AcpCommand {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("acp-test-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }
        let script = dir.appendingPathComponent("fake_agent.py")
        try Self.fakeAgent.write(to: script, atomically: true, encoding: .utf8)
        return AcpCommand(executable: "/usr/bin/python3", arguments: [script.path], cwd: dir)
    }

    func testPromptStreamsTextAndDeniesPermissionByDefault() throws {
        var streamed: [String] = []
        var asked: [AcpPermissionRequest] = []
        let run = try AcpRun(command: try fakeCommand(), onText: { streamed.append($0) },
                             onPermission: { asked.append($0); return .deny })
        defer { run.close() }

        let answer = try run.prompt("hi")

        XCTAssertEqual(answer.stopReason, "end_turn")
        XCTAssertEqual(answer.text, "Hello: hi[no]")
        XCTAssertEqual(streamed, ["Hel", "lo: hi", "[no]"])
        XCTAssertEqual(asked.count, 1)
        XCTAssertEqual(asked.first?.title, "Write notes.md")
        XCTAssertEqual(asked.first?.sessionId, "s1")
        XCTAssertEqual(asked.first?.options.map(\.kind), ["allow_once", "reject_once"])
    }

    func testPermissionIsAllowedOnlyWhenTheCallerSaysSo() throws {
        let run = try AcpRun(command: try fakeCommand(), onPermission: { _ in .allow })
        defer { run.close() }

        XCTAssertEqual(try run.prompt("go").text, "Hello: go[yes]")
    }

    func testSecondPromptReusesTheSession() throws {
        let run = try AcpRun(command: try fakeCommand())
        defer { run.close() }

        XCTAssertEqual(try run.prompt("one").text, "Hello: one[no]")
        XCTAssertEqual(try run.prompt("two").text, "Hello: two[no]")
    }

    /// An agent that says nothing for 1.5 s after the prompt (one reading a video), then answers.
    static let quietAgent = """
    import json, sys, time
    def send(o):
        sys.stdout.write(json.dumps(o) + "\\n")
        sys.stdout.flush()
    for line in sys.stdin:
        msg = json.loads(line)
        method = msg.get("method")
        if method == "initialize":
            send({"jsonrpc": "2.0", "id": msg["id"], "result": {"protocolVersion": 1, "agentCapabilities": {}}})
        elif method == "session/new":
            send({"jsonrpc": "2.0", "id": msg["id"], "result": {"sessionId": "s1"}})
        elif method == "session/prompt":
            time.sleep(1.5)
            send({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": "s1",
                  "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "{}"}}}})
            send({"jsonrpc": "2.0", "id": msg["id"], "result": {"stopReason": "end_turn"}})
    """

    func testQuietAgentKeepsTheSiteWaiting() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("acp-test-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }
        let script = dir.appendingPathComponent("quiet_agent.py")
        try Self.quietAgent.write(to: script, atomically: true, encoding: .utf8)
        let req = RelayRequest(json: Data(#"{"id":"r1","system":"S","user":"U","driver":"acp"}"#.utf8))!
        let opts = RelayOptions(model: "", effort: "", home: "", resume: "", driver: "acp",
                                acp: AcpLaunch(command: "/usr/bin/python3", args: [script.path]))
        let sent = NSMutableArray()
        let answer = try acpAnswer(req, opts, work: dir, send: { sent.add($0); return true }, aliveEvery: 0.3)
        XCTAssertEqual(answer.text, "{}")
        // the silence was filled with the text so far (none yet), so the site never gave up on it
        XCTAssertGreaterThanOrEqual(sent.count, 3)
        XCTAssertEqual(sent.firstObject as? String, "")
    }

    /// A sentence's first piece is sent at once; the rest goes out soon after, not with the keep-alive 20 s later.
    func testASentenceIsSentWholeWhileTheAgentWorksOn() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("acp-test-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }
        let script = dir.appendingPathComponent("says_then_works.py")
        // the quiet agent, saying a sentence in two pieces before its quiet 1.5 s
        let chunk = #"send({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": "s1", "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": part}}}})"#
        let said = Self.quietAgent.replacingOccurrences(
            of: "        time.sleep(1.5)\n",
            with: "        for part in [\"Making\", \" both now.\"]:\n            \(chunk)\n        time.sleep(1.5)\n")
        XCTAssertNotEqual(said, Self.quietAgent)
        try said.write(to: script, atomically: true, encoding: .utf8)
        let req = RelayRequest(json: Data(#"{"id":"r1","system":"S","user":"U","driver":"acp"}"#.utf8))!
        let opts = RelayOptions(model: "", effort: "", home: "", resume: "", driver: "acp",
                                acp: AcpLaunch(command: "/usr/bin/python3", args: [script.path]))
        let sent = NSMutableArray()
        _ = try acpAnswer(req, opts, work: dir, send: { sent.add($0); return true })
        XCTAssertTrue(sent.contains("Making both now."), "sent: \(sent)")
    }

    func testMissingProgramThrows() {
        let command = AcpCommand(executable: "/nonexistent/acp-agent", cwd: FileManager.default.temporaryDirectory)
        XCTAssertThrowsError(try AcpRun(command: command)) { error in
            XCTAssertTrue((error as? AcpError)?.message.contains("is not installed on this Mac") ?? false)
        }
    }

    /// An Antigravity-like agent: advertises HTTP MCP, returns model + thinking_level configOptions, records every
    /// config change, emits tool_call updates, asks permission for both creator-toolset MCP and a file write, and
    /// returns PromptResponse usage.
    static let fullAgent = """
    import json, os, sys
    def send(o):
        sys.stdout.write(json.dumps(o) + "\\n")
        sys.stdout.flush()
    model = "gemini-3.8-flash"
    level = "medium"
    seen_mcp = []
    prompt_id = None
    outcomes = {}
    def config_options():
        levels = [{"value": "high", "name": "High"}, {"value": "low", "name": "Low"}] if model == "gemini-3.1-pro" else [
            {"value": "high", "name": "High"}, {"value": "medium", "name": "Medium"}, {"value": "low", "name": "Low"}
        ]
        return [
            {"id": "model", "category": "model", "currentValue": model, "options": [
                {"value": "gemini-3.8-flash", "name": "Gemini 3.8 Flash"},
                {"value": "gemini-3.1-pro", "name": "Gemini 3.1 Pro"},
            ]},
            {"id": "thinking_level", "category": "thought_level", "currentValue": level, "options": levels},
        ]
    for line in sys.stdin:
        msg = json.loads(line)
        method = msg.get("method")
        if method == "initialize":
            send({"jsonrpc": "2.0", "id": msg["id"], "result": {
                "protocolVersion": 1, "agentCapabilities": {"mcpCapabilities": {"http": True}}
            }})
        elif method == "session/new":
            seen_mcp = msg["params"].get("mcpServers", [])
            send({"jsonrpc": "2.0", "id": msg["id"], "result": {"sessionId": "s1", "configOptions": config_options()}})
        elif method == "session/set_config_option":
            cid = msg["params"]["configId"]
            val = msg["params"]["value"]
            if cid == "model":
                model = val
                if model == "gemini-3.1-pro" and level == "medium":
                    level = "low"
            elif cid == "thinking_level":
                level = val
            send({"jsonrpc": "2.0", "id": msg["id"], "result": {"configOptions": config_options()}})
        elif method == "session/prompt":
            prompt_id = msg["id"]
            send({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": "s1",
                  "update": {"sessionUpdate": "tool_call", "toolCallId": "tc1", "title": "Read notes.md"}}})
            send({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": "s1",
                  "update": {"sessionUpdate": "tool_call", "toolCallId": "tc1", "title": "Read notes.md"}}})
            send({"jsonrpc": "2.0", "id": 901, "method": "session/request_permission", "params": {"sessionId": "s1",
                  "toolCall": {"toolCallId": "tc2", "title": "creator-toolset/list", "_meta": {"mcp": {"server": "creator-toolset", "tool": "list"}}},
                  "options": [{"optionId": "allow", "name": "Allow", "kind": "allow_once"}, {"optionId": "deny", "name": "Deny", "kind": "reject_once"}]}})
            send({"jsonrpc": "2.0", "id": 902, "method": "session/request_permission", "params": {"sessionId": "s1",
                  "toolCall": {"toolCallId": "tc3", "title": "Write secret.txt"},
                  "options": [{"optionId": "allow", "name": "Allow", "kind": "allow_once"}, {"optionId": "deny", "name": "Deny", "kind": "reject_once"}]}})
        elif method is None and msg.get("id") in (901, 902):
            outcomes[msg["id"]] = msg["result"]["outcome"].get("optionId")
            if len(outcomes) == 2:
                summary = json.dumps({"model": model, "level": level, "mcp": seen_mcp, "mcpPerm": outcomes[901], "writePerm": outcomes[902], "path": os.environ.get("PATH", "")}, sort_keys=True)
                send({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": "s1",
                      "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": summary}}}})
                send({"jsonrpc": "2.0", "id": prompt_id, "result": {
                    "stopReason": "end_turn",
                    "usage": {"totalTokens": 150, "inputTokens": 100, "cachedReadTokens": 40, "outputTokens": 30, "thoughtTokens": 20}
                }})
    """

    func testAcpAnswerForwardsMcpSelectsModelAndEffortStreamsStepsAndReportsUsage() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("acp-full-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }
        let script = dir.appendingPathComponent("full_agent.py")
        try Self.fullAgent.write(to: script, atomically: true, encoding: .utf8)

        let token = "ctj_" + String(repeating: "a", count: 48)
        let raw = #"{"id":"r1","system":"S","user":"U","driver":"antigravity","model":"gemini-3.1-pro","effort":"xhigh","mcp":{"url":"http://127.0.0.1:3773/api/mcp","token":"\#(token)"}}"#
        let req = RelayRequest(json: Data(raw.utf8))!
        let opts = RelayOptions(model: "gemini-3.1-pro", effort: "xhigh", home: "", resume: "", driver: "antigravity",
                                acp: AcpLaunch(command: "/usr/bin/python3", args: [script.path]))
        let helpersDir = "/Applications/Creator Toolset.app/Contents/Helpers"
        var steps: [String] = []
        let answer = try acpAnswer(req, opts, work: dir, send: { _ in true }, step: { steps.append($0) }, helpers: helpersDir)

        let summary = try XCTUnwrap(try JSONSerialization.jsonObject(with: Data(answer.text.utf8)) as? [String: Any])
        let pathEntries = (summary["path"] as? String ?? "").split(separator: ":").map(String.init)
        XCTAssertTrue(pathEntries.contains(helpersDir), "ACP PATH missing Contents/Helpers (ct-designer): \(pathEntries)")
        XCTAssertEqual(summary["model"] as? String, "gemini-3.1-pro")
        // xhigh maps down to high (the highest level advertised by gemini-3.1-pro)
        XCTAssertEqual(summary["level"] as? String, "high")
        XCTAssertEqual(summary["mcpPerm"] as? String, "allow")
        XCTAssertEqual(summary["writePerm"] as? String, "deny")
        let mcpList = try XCTUnwrap(summary["mcp"] as? [[String: Any]])
        XCTAssertEqual(mcpList.count, 1)
        XCTAssertEqual(mcpList[0]["type"] as? String, "http")
        XCTAssertEqual(mcpList[0]["name"] as? String, "creator-toolset")
        XCTAssertEqual(mcpList[0]["url"] as? String, "http://127.0.0.1:3773/api/mcp")
        let headers = try XCTUnwrap(mcpList[0]["headers"] as? [[String: Any]])
        XCTAssertEqual(headers.first?["name"] as? String, "Authorization")
        XCTAssertEqual(headers.first?["value"] as? String, "Bearer " + token)

        // duplicate tool_call with same toolCallId is only emitted once
        XCTAssertEqual(steps, ["Read notes.md"])
        // usage: inputTokens(100) - cachedReadTokens(40) = 60 uncached input
        XCTAssertEqual(answer.usage["models"] as? [String], ["gemini-3.1-pro"])
        XCTAssertEqual(answer.usage["input"] as? Int, 60)
        XCTAssertEqual(answer.usage["cache_read"] as? Int, 40)
        XCTAssertEqual(answer.usage["output"] as? Int, 30)
        XCTAssertEqual(answer.usage["thinking"] as? Int, 20)
    }

    func testAcpAnswerAllowsNativeToolsWhenAsksAndAutoPermissionMode() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("acp-asks-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }
        let script = dir.appendingPathComponent("full_agent.py")
        try Self.fullAgent.write(to: script, atomically: true, encoding: .utf8)

        let token = "ctj_" + String(repeating: "a", count: 48)
        let raw = #"{"id":"r-auto","system":"S","user":"U","driver":"antigravity","asks":true,"permissionMode":"auto","mcp":{"url":"http://127.0.0.1:3773/api/mcp","token":"\#(token)"}}"#
        let req = RelayRequest(json: Data(raw.utf8))!
        let opts = RelayOptions(model: "", effort: "recommended", home: "", resume: "", driver: "antigravity",
                                acp: AcpLaunch(command: "/usr/bin/python3", args: [script.path]))
        let answer = try acpAnswer(req, opts, work: dir, send: { _ in true })
        let summary = try XCTUnwrap(try JSONSerialization.jsonObject(with: Data(answer.text.utf8)) as? [String: Any])
        XCTAssertEqual(summary["mcpPerm"] as? String, "allow")
        XCTAssertEqual(summary["writePerm"] as? String, "allow")
    }

    func testAcpRecommendedEffortKeepsAgentDefaultThinkingLevel() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("acp-rec-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }
        let script = dir.appendingPathComponent("full_agent.py")
        try Self.fullAgent.write(to: script, atomically: true, encoding: .utf8)

        let raw = #"{"id":"r2","system":"S","user":"U","driver":"antigravity","model":"gemini-3.1-pro"}"#
        let req = RelayRequest(json: Data(raw.utf8))!
        XCTAssertEqual(req.effort, "recommended")
        let opts = RelayOptions(model: "gemini-3.1-pro", effort: req.effort, home: "", resume: "", driver: "antigravity",
                                acp: AcpLaunch(command: "/usr/bin/python3", args: [script.path]))
        let answer = try acpAnswer(req, opts, work: dir, send: { _ in true }, step: { _ in })
        let summary = try XCTUnwrap(try JSONSerialization.jsonObject(with: Data(answer.text.utf8)) as? [String: Any])
        XCTAssertEqual(summary["model"] as? String, "gemini-3.1-pro")
        // switching to gemini-3.1-pro sets its default level to "low"; "recommended" must not override it to "high"
        XCTAssertEqual(summary["level"] as? String, "low")
    }

    func testEffortAndModelMatchingHelpers() {
        XCTAssertEqual(acpMatchEffort("xhigh", in: ["high", "medium", "low"]), "high")
        XCTAssertEqual(acpMatchEffort("max", in: ["high", "low"]), "high")
        XCTAssertEqual(acpMatchEffort("medium", in: ["high", "low"]), "low")
        XCTAssertEqual(acpMatchEffort("low", in: ["medium", "high"]), "medium")
        XCTAssertEqual(acpMatchModel("gemini-3.1-pro-preview", in: ["gemini-3.8-flash", "gemini-3.1-pro"]), "gemini-3.1-pro")
        XCTAssertEqual(acpMatchModel("gemini-3.8-flash", in: ["gemini-3.8-flash-high", "gemini-3.8-flash-low"]), "gemini-3.8-flash-high")
        XCTAssertEqual(acpMatchModel("google-ai-plan/gemini-4-neon", in: ["google-ai-plan/gemini-4-neon", "opencode-go/gpt-6-luna"]), "google-ai-plan/gemini-4-neon")
        XCTAssertEqual(acpMatchModel("gemini-4-neon", in: ["google-ai-plan/gemini-4-neon", "opencode-go/gpt-6-luna"]), "google-ai-plan/gemini-4-neon")
        XCTAssertNil(acpMatchModel("unknown-model", in: ["gemini-3.8-flash"]))
        XCTAssertEqual(acpToolStep(["title": "Read /tmp/work/notes.md?"], cwd: "/tmp/work"), "Read notes.md")
        XCTAssertEqual(acpToolStep(["title": "Read /a/b.txt"], cwd: ""), "Read /a/b.txt")
        XCTAssertEqual(acpToolStep(["title": "Read /a/b.txt"], cwd: "/"), "Read /a/b.txt")
    }

    func testConfigureSessionFallsBackWhenAgentRejectsModelOrEffort() throws {
        let scriptText = """
        import json, sys
        def send(o):
            sys.stdout.write(json.dumps(o) + "\\n")
            sys.stdout.flush()
        for line in sys.stdin:
            msg = json.loads(line)
            m = msg.get("method")
            if m == "initialize":
                send({"jsonrpc": "2.0", "id": msg["id"], "result": {"protocolVersion": 1}})
            elif m == "session/new":
                send({"jsonrpc": "2.0", "id": msg["id"], "result": {
                    "sessionId": "s1",
                    "models": {"currentModelId": "default-model", "availableModels": [{"modelId": "default-model"}, {"modelId": "other-model"}]},
                    "configOptions": [{"id": "thinking_level", "category": "thought_level", "currentValue": "low", "options": [{"value": "low"}, {"value": "high"}]}],
                }})
            elif m in ("session/set_model", "session/set_config_option"):
                send({"jsonrpc": "2.0", "id": msg["id"], "error": {"code": -32601, "message": "not supported"}})
            elif m == "session/prompt":
                send({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": "s1",
                      "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "still answered"}}}})
                send({"jsonrpc": "2.0", "id": msg["id"], "result": {"stopReason": "end_turn"}})
        """
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("acp-fallback-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }
        let script = dir.appendingPathComponent("fallback_agent.py")
        try scriptText.write(to: script, atomically: true, encoding: .utf8)

        let run = try AcpRun(command: AcpCommand(executable: "/usr/bin/python3", arguments: [script.path], cwd: dir),
                             model: "other-model", effort: "xhigh")
        defer { run.close() }
        let answer = try run.prompt("hello")
        XCTAssertEqual(answer.text, "still answered")
        // rejected model keeps the session's currentModelId rather than the unapplied request
        XCTAssertEqual(answer.model, "default-model")
        XCTAssertEqual(answer.availableModels, ["default-model", "other-model"])
    }

    func testListModelsReadsSessionConfigOptionsWithoutPrompting() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("acp-list-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }
        let script = dir.appendingPathComponent("full_agent.py")
        try Self.fullAgent.write(to: script, atomically: true, encoding: .utf8)

        let run = try AcpRun(command: AcpCommand(executable: "/usr/bin/python3", arguments: [script.path], cwd: dir))
        defer { run.close() }
        XCTAssertEqual(try run.listModels(timeout: 10), ["gemini-3.8-flash", "gemini-3.1-pro"])

        XCTAssertEqual(
            acpModelIds(from: [
                "configOptions": [
                    ["id": "model", "options": [["group": "Latest", "options": [["value": "gemini-4-neon"], ["value": "gemini-4-carbon"], ["value": "gemini-4-neon"]]]]],
                ],
            ]),
            ["gemini-4-neon", "gemini-4-carbon"]
        )
    }

    func testEffortCaseInsensitivityAndConfigOptionIds() {
        XCTAssertEqual(acpMatchEffort("HIGH", in: ["low", "medium", "high"]), "high")
        XCTAssertEqual(acpMatchEffort("high", in: ["LOW", "MEDIUM", "HIGH"]), "HIGH")
        XCTAssertEqual(acpMatchEffort("XHIGH", in: ["High", "Medium", "Low"]), "High")
        XCTAssertEqual(acpMatchEffort("MAX", in: ["Low", "High"]), "High")
        XCTAssertEqual(acpMatchEffort("low", in: ["MEDIUM", "HIGH"]), "MEDIUM")

        let reasoningOpts: [[String: Any]] = [
            ["id": "reasoning_effort", "currentValue": "Medium", "options": [["value": "Low"], ["value": "Medium"], ["value": "High"]]],
        ]
        let matchedReasoning = acpConfigOption(reasoningOpts, category: "thought_level", ids: acpEffortConfigIds)
        XCTAssertEqual(matchedReasoning?.id, "reasoning_effort")
        XCTAssertEqual(matchedReasoning?.values, ["Low", "Medium", "High"])

        let effortOpts: [[String: Any]] = [
            ["id": "effort", "currentValue": "low", "options": [["value": "low"], ["value": "high"]]],
        ]
        let matchedEffort = acpConfigOption(effortOpts, category: "thought_level", ids: acpEffortConfigIds)
        XCTAssertEqual(matchedEffort?.id, "effort")
        XCTAssertEqual(matchedEffort?.values, ["low", "high"])
    }

    func testCancelDuringHandshakeUnblocksWaiterWithoutDeadlock() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("acp-cancel-hs-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }
        let script = dir.appendingPathComponent("hung_handshake.py")
        // Never responds to initialize, simulating a 60-180s hung handshake.
        try "import sys, time\nfor _ in sys.stdin:\n    time.sleep(30)\n".write(to: script, atomically: true, encoding: .utf8)

        let run = try AcpRun(command: AcpCommand(executable: "/usr/bin/python3", arguments: [script.path], cwd: dir))
        defer { run.close() }

        let done = expectation(description: "prompt unblocked")
        var caught: Error?
        DispatchQueue.global().async {
            do {
                _ = try run.prompt("hello")
            } catch {
                caught = error
            }
            done.fulfill()
        }
        Thread.sleep(forTimeInterval: 0.08)
        let cancelStart = Date()
        run.cancel()
        XCTAssertLessThan(Date().timeIntervalSince(cancelStart), 0.5, "cancel() must be non-blocking")
        wait(for: [done], timeout: 3.0)
        XCTAssertNotNil(caught)
    }

    func testCancelFromOnTextDoesNotDeadlockReadOutput() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("acp-cancel-text-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }
        let script = dir.appendingPathComponent("ignore_cancel.py")
        let code = """
        import json, sys, time
        def send(o):
            sys.stdout.write(json.dumps(o) + "\\n")
            sys.stdout.flush()
        for line in sys.stdin:
            msg = json.loads(line)
            m = msg.get("method")
            if m == "initialize":
                send({"jsonrpc": "2.0", "id": msg["id"], "result": {"protocolVersion": 1}})
            elif m == "session/new":
                send({"jsonrpc": "2.0", "id": msg["id"], "result": {"sessionId": "s1"}})
            elif m == "session/prompt":
                send({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": "s1",
                      "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "partial"}}}})
                time.sleep(30)
        """
        try code.write(to: script, atomically: true, encoding: .utf8)

        var runRef: AcpRun?
        var cancelElapsed: TimeInterval = 999
        let run = try AcpRun(command: AcpCommand(executable: "/usr/bin/python3", arguments: [script.path], cwd: dir), onText: { _ in
            let t0 = Date()
            runRef?.cancel()
            cancelElapsed = Date().timeIntervalSince(t0)
        })
        run.cancelGrace = 0.15
        runRef = run
        defer { run.close() }

        XCTAssertThrowsError(try run.prompt("hello"))
        XCTAssertLessThan(cancelElapsed, 0.5, "cancel() called from onText must return immediately")
    }

    func testSilenceWatchdogTriggersTimedOutFailure() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("acp-wd-silence-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }
        let script = dir.appendingPathComponent("silent_prompt.py")
        let code = """
        import json, sys, time
        def send(o):
            sys.stdout.write(json.dumps(o) + "\\n")
            sys.stdout.flush()
        for line in sys.stdin:
            msg = json.loads(line)
            m = msg.get("method")
            if m == "initialize":
                send({"jsonrpc": "2.0", "id": msg["id"], "result": {"protocolVersion": 1}})
            elif m == "session/new":
                send({"jsonrpc": "2.0", "id": msg["id"], "result": {"sessionId": "s1"}})
            elif m == "session/prompt":
                time.sleep(10)
        """
        try code.write(to: script, atomically: true, encoding: .utf8)

        let run = try AcpRun(command: AcpCommand(executable: "/usr/bin/python3", arguments: [script.path], cwd: dir))
        defer { run.close() }

        let wd = RunWatchdog(silenceTimeout: 0.15, singleShotNoOutputTimeout: 10, promptTimeout: 10, checkInterval: 0.03)
        XCTAssertThrowsError(try run.prompt("hello", isSingleShot: false, watchdog: wd, label: "Antigravity")) { error in
            let failure = error as? ClaudeFailure
            XCTAssertNotNil(failure)
            XCTAssertEqual(failure?.timedOut, true)
            XCTAssertTrue(failure?.message.contains("no response") ?? false)
        }
    }

    func testThoughtChunksResetSilenceWatchdogAndSingleShotNoOutputCapFires() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("acp-wd-thought-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }
        let script = dir.appendingPathComponent("thinking_loop.py")
        let code = """
        import json, sys, time
        def send(o):
            sys.stdout.write(json.dumps(o) + "\\n")
            sys.stdout.flush()
        for line in sys.stdin:
            msg = json.loads(line)
            m = msg.get("method")
            if m == "initialize":
                send({"jsonrpc": "2.0", "id": msg["id"], "result": {"protocolVersion": 1}})
            elif m == "session/new":
                send({"jsonrpc": "2.0", "id": msg["id"], "result": {"sessionId": "s1"}})
            elif m == "session/prompt":
                for _ in range(200):
                    send({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": "s1",
                          "update": {"sessionUpdate": "agent_thought_chunk", "content": {"type": "text", "text": "hmm"}}}})
                    time.sleep(0.03)
        """
        try code.write(to: script, atomically: true, encoding: .utf8)

        let run = try AcpRun(command: AcpCommand(executable: "/usr/bin/python3", arguments: [script.path], cwd: dir))
        defer { run.close() }

        // silenceTimeout (0.15s) is shorter than singleShotNoOutputTimeout (0.28s): thought chunks keep silence watchdog
        // reset so only the single-shot zero-text+zero-tool cap fires.
        let wd = RunWatchdog(silenceTimeout: 0.15, singleShotNoOutputTimeout: 0.28, promptTimeout: 10, checkInterval: 0.03)
        XCTAssertThrowsError(try run.prompt("hello", isSingleShot: true, watchdog: wd, label: "Antigravity")) { error in
            let failure = error as? ClaudeFailure
            XCTAssertNotNil(failure)
            XCTAssertEqual(failure?.timedOut, true)
            XCTAssertTrue(failure?.message.contains("no output") ?? false)
        }
    }

    func testInFlightToolExemptsFromSilenceWatchdog() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("acp-wd-tool-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }
        let script = dir.appendingPathComponent("slow_tool.py")
        let code = """
        import json, sys, time
        def send(o):
            sys.stdout.write(json.dumps(o) + "\\n")
            sys.stdout.flush()
        for line in sys.stdin:
            msg = json.loads(line)
            m = msg.get("method")
            if m == "initialize":
                send({"jsonrpc": "2.0", "id": msg["id"], "result": {"protocolVersion": 1}})
            elif m == "session/new":
                send({"jsonrpc": "2.0", "id": msg["id"], "result": {"sessionId": "s1"}})
            elif m == "session/prompt":
                send({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": "s1",
                      "update": {"sessionUpdate": "tool_call", "toolCallId": "tc1", "title": "Read file", "status": "in_progress"}}})
                time.sleep(0.25)
                send({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": "s1",
                      "update": {"sessionUpdate": "tool_call_update", "toolCallId": "tc1", "status": "completed"}}})
                send({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": "s1",
                      "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "done"}}}})
                send({"jsonrpc": "2.0", "id": msg["id"], "result": {"stopReason": "end_turn"}})
        """
        try code.write(to: script, atomically: true, encoding: .utf8)

        let run = try AcpRun(command: AcpCommand(executable: "/usr/bin/python3", arguments: [script.path], cwd: dir))
        defer { run.close() }

        let wd = RunWatchdog(silenceTimeout: 0.12, singleShotNoOutputTimeout: 10, promptTimeout: 10, checkInterval: 0.02)
        let answer = try run.prompt("hello", isSingleShot: false, watchdog: wd)
        XCTAssertEqual(answer.text, "done")
    }

    func testConfigureSessionAppliesRequestedModeOverJsonRpc() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("acp-mode-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }
        let script = dir.appendingPathComponent("mode_agent.py")
        let code = """
        import json, sys
        def send(o):
            sys.stdout.write(json.dumps(o) + "\\n")
            sys.stdout.flush()
        mode = "build"
        for line in sys.stdin:
            msg = json.loads(line)
            m = msg.get("method")
            if m == "initialize":
                send({"jsonrpc": "2.0", "id": msg["id"], "result": {"protocolVersion": 1}})
            elif m == "session/new":
                send({"jsonrpc": "2.0", "id": msg["id"], "result": {
                    "sessionId": "s1",
                    "configOptions": [
                        {"id": "mode", "category": "mode", "currentValue": mode, "options": [
                            {"value": "build", "name": "Build"},
                            {"value": "plan", "name": "Plan"},
                        ]}
                    ]
                }})
            elif m == "session/set_config_option":
                if msg["params"]["configId"] == "mode":
                    mode = msg["params"]["value"]
                send({"jsonrpc": "2.0", "id": msg["id"], "result": {"configOptions": [
                    {"id": "mode", "category": "mode", "currentValue": mode, "options": [
                        {"value": "build", "name": "Build"},
                        {"value": "plan", "name": "Plan"},
                    ]}
                ]}})
            elif m == "session/prompt":
                send({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": "s1",
                      "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": mode}}}})
                send({"jsonrpc": "2.0", "id": msg["id"], "result": {"stopReason": "end_turn"}})
        """
        try code.write(to: script, atomically: true, encoding: .utf8)

        let run = try AcpRun(command: AcpCommand(executable: "/usr/bin/python3", arguments: [script.path], cwd: dir), mode: "plan")
        defer { run.close() }
        let answer = try run.prompt("hello", isSingleShot: false)
        XCTAssertEqual(answer.text, "plan")
    }
}
