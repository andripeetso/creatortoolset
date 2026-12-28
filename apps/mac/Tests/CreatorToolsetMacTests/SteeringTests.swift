import Foundation
import XCTest
@testable import CreatorToolsetMac

final class SteeringTests: XCTestCase {
    // Send an instruction while the worker is running. Replay the poll once to
    // simulate a dropped acknowledgement and verify there's only one write.
    private func channel(_ ack: XCTestExpectation, duplicate: Bool = false, accepted: Bool = true) -> LiveInput {
        var count = 0
        return LiveInput { body in
            if body.isEmpty {
                count += 1
                guard count == 1 || (duplicate && count == 2) else { return nil }
                return ["id": "message", "text": "Use the shorter version"]
            }
            XCTAssertEqual(body["id"] as? String, "message")
            XCTAssertEqual(body["accepted"] as? Bool, accepted)
            ack.fulfill()
            return [:]
        }
    }

    private func folder() throws -> URL {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: folder) }
        return folder
    }

    private let prelude = """
    import json, sys
    def get(): return json.loads(sys.stdin.readline())
    def emit(obj): print(json.dumps(obj), flush=True)
    def reply(req, result): emit(dict(id=req["id"], result=result))
    def event(method, **params): emit(dict(method=method, params=params))
    """

    func testResumedCodexUsageCountsEachNewCallOnlyOnce() {
        var stream = CodexTurn(cwd: "/", model: "test", effort: "", resume: "thread", prompt: "Write",
                               pictures: [], ephemeral: false, open: false)
        _ = stream.feed(#"{"id":2,"result":{"thread":{"id":"thread"}}}"#)
        _ = stream.feed(#"{"id":3,"result":{"turn":{"id":"active"}}}"#)
        let first = #"{"method":"thread/tokenUsage/updated","params":{"threadId":"thread","turnId":"active","tokenUsage":{"total":{"inputTokens":1010,"cachedInputTokens":805,"outputTokens":103},"last":{"inputTokens":10,"cachedInputTokens":5,"outputTokens":3}}}}"#
        _ = stream.feed(first)
        _ = stream.feed(first)
        XCTAssertEqual(stream.usage["input_tokens"] as? Int, 5)
        XCTAssertEqual(stream.usage["output_tokens"] as? Int, 3)
        _ = stream.feed(#"{"method":"thread/tokenUsage/updated","params":{"threadId":"thread","turnId":"active","tokenUsage":{"total":{"inputTokens":1030,"cachedInputTokens":812,"outputTokens":109},"last":{"inputTokens":20,"cachedInputTokens":7,"outputTokens":6}}}}"#)
        XCTAssertEqual(stream.usage["input_tokens"] as? Int, 18)
        XCTAssertEqual(stream.usage["cache_read_input_tokens"] as? Int, 12)
        XCTAssertEqual(stream.usage["output_tokens"] as? Int, 9)
    }

    func testResumedCodexSubtractsReplayEvenWhenFirstUpdateCoversSeveralCalls() {
        var stream = CodexTurn(cwd: "/", model: "test", effort: "", resume: "chat", prompt: "Continue",
                               pictures: [], ephemeral: false, open: false)
        _ = stream.feed(#"{"id":2,"result":{"thread":{"id":"chat"}}}"#)
        _ = stream.feed(#"{"method":"thread/tokenUsage/updated","params":{"threadId":"chat","turnId":"old","tokenUsage":{"total":{"inputTokens":100,"cachedInputTokens":20,"outputTokens":12}}}}"#)
        XCTAssertTrue(stream.usage.isEmpty)
        _ = stream.feed(#"{"id":3,"result":{"turn":{"id":"new"}}}"#)
        _ = stream.feed(#"{"method":"thread/tokenUsage/updated","params":{"threadId":"chat","turnId":"new","tokenUsage":{"total":{"inputTokens":300,"cachedInputTokens":60,"outputTokens":36},"last":{"inputTokens":100,"cachedInputTokens":20,"outputTokens":12}}}}"#)
        XCTAssertEqual(stream.usage["input_tokens"] as? Int, 160)
        XCTAssertEqual(stream.usage["cache_read_input_tokens"] as? Int, 40)
        XCTAssertEqual(stream.usage["output_tokens"] as? Int, 24)
    }

    func testCodexSteersTheResumedTurnAndKeepsItsResult() throws {
        let dir = try folder()
        let ack = expectation(description: "Codex accepted the steer")
        let input = channel(ack)
        let script = prelude + "\n" + """
        init = get()
        assert init["method"] == "initialize"
        reply(init, {})
        assert get()["method"] == "initialized"
        thread = get()
        assert thread["method"] == "thread/resume" and thread["params"]["threadId"] == "thread"
        reply(thread, dict(thread=dict(id="thread")))
        start = get()
        assert start["method"] == "turn/start" and start["params"]["effort"] == "high"
        assert start["params"]["input"][0]["type"] == "localImage"
        reply(start, dict(turn=dict(id="active")))
        steer = get()
        assert steer["method"] == "turn/steer"
        assert steer["params"] == dict(threadId="thread", expectedTurnId="active", input=[dict(type="text", text="Use the shorter version")])
        reply(steer, dict(turnId="active"))
        event("turn/completed", threadId="other", turn=dict(id="active", status="failed"))
        event("thread/tokenUsage/updated", threadId="thread", turnId="active", tokenUsage=dict(total=dict(inputTokens=17, cachedInputTokens=5)))
        event("item/completed", threadId="thread", turnId="active", item=dict(type="agentMessage", text="Short version"))
        event("turn/completed", threadId="thread", turn=dict(id="active", status="completed"))
        assert not sys.stdin.readline()
        """
        let stream = CodexTurn(cwd: dir.path, model: "test", effort: "high", resume: "thread", prompt: "Write",
                               pictures: ["image.png"], ephemeral: false, open: true)
        let result = try runStream(cli: "/usr/bin/python3", args: ["-B", "-c", script], cwd: dir, env: [:], prompt: stream.opening,
                                   folder: false, send: { _ in true }, step: { _ in }, tmp: dir, stream: stream, held: true,
                                   watchdog: RunWatchdog(silenceTimeout: 5, checkInterval: 0.1), inputChannel: input)
        input.finish()
        wait(for: [ack], timeout: 1)
        XCTAssertTrue(result.stream.completed, result.err)
        XCTAssertEqual(result.stream.text, "Short version")
        XCTAssertEqual(result.stream.usage["input_tokens"] as? Int, 12)
        XCTAssertFalse(result.killed)
    }

    func testClaudeTakesPriorityInputOnceWithoutClosingOrStartingAnotherProcess() throws {
        let dir = try folder()
        let ack = expectation(description: "Both deliveries acknowledged")
        ack.expectedFulfillmentCount = 2
        let input = channel(ack, duplicate: true)
        let script = prelude + "\n" + """
        assert get()["message"]["content"] == "Write"
        steer = get()
        assert steer["type"] == "user" and steer["priority"] == "next"
        assert steer["message"]["content"] == "Use the shorter version"
        emit(dict(type="command_lifecycle", state="queued", command_uuid=steer["uuid"]))
        emit(dict(type="result", result="First draft"))
        emit(dict(type="command_lifecycle", state="started", command_uuid=steer["uuid"]))
        emit(dict(type="result", result="Short version"))
        if sys.stdin.readline(): emit(dict(type="result", result="Duplicate"))
        """
        let result = try runStream(cli: "/usr/bin/python3", args: ["-B", "-c", script], cwd: dir, env: [:], prompt: "Write", folder: false,
                                   send: { _ in true }, step: { _ in }, tmp: dir, stream: ClaudeStream(cwd: dir.path),
                                   watchdog: RunWatchdog(silenceTimeout: 5, checkInterval: 0.1), inputChannel: input)
        input.finish()
        wait(for: [ack], timeout: 1)
        XCTAssertEqual(result.stream.result?["result"] as? String, "First draft\n\nShort version", result.err)
    }

    func testMuseTargetsTheNativeTurnWithoutAThreadParameter() throws {
        let dir = try folder()
        let ack = expectation(description: "Muse accepted input")
        let input = channel(ack)
        let script = prelude + "\n" + """
        reply(get(), {})
        get()
        create = get()
        session = create["params"]["sessionId"]
        reply(create, {})
        reply(get(), dict(turnId="active"))
        steer = get()
        assert steer["method"] == "turn/steer" and steer["params"]["expectedTurnId"] == "active"
        assert "threadId" not in steer["params"]
        reply(steer, dict(turnId="active"))
        event("turn/completed", sessionId=session, terminal="completed")
        """
        let stream = MuseStream(prompt: "Write", model: "fixture", effort: "high", cwd: dir.path)
        let result = try runStream(cli: "/usr/bin/python3", args: ["-B", "-c", script], cwd: dir, env: [:], prompt: stream.opening,
                                   folder: false, send: { _ in true }, step: { _ in }, tmp: dir, stream: stream, held: true,
                                   watchdog: RunWatchdog(silenceTimeout: 5, checkInterval: 0.1), inputChannel: input)
        input.finish()
        wait(for: [ack], timeout: 1)
        XCTAssertEqual(result.stream.terminal, "completed", result.err)
    }

    func testConcurrentPromptAndInterjectionStayOnTheSameSession() throws {
        for driver in ["antigravity", "grok"] {
            let dir = try folder()
            let ack = expectation(description: "Agent received more input")
            let input = channel(ack)
            let script = prelude + "\n" + """
            reply(get(), dict(agentInfo=dict(version="1.5.0")))
            reply(get(), dict(sessionId="same"))
            prompt = get()
            if sys.argv[1] == "grok":
                event("session/update",sessionId="same",update=dict(sessionUpdate="user_message_chunk",content=dict(type="text",text="Write")))
            steer = get()
            assert prompt["params"]["sessionId"] == steer["params"]["sessionId"] == "same"
            if sys.argv[1] == "grok":
                assert steer["method"] == "_x.ai/interject"
                reply(steer, dict(status="queued"))
                reply(prompt, dict(stopReason="end_turn"))
            else:
                assert steer["method"] == "session/prompt"
                reply(prompt, dict(stopReason="cancelled"))
                reply(steer, dict(stopReason="end_turn"))
            """
            let agent = try AcpRun(command: AcpCommand(executable: "/usr/bin/python3", arguments: ["-B", "-c", script, driver], cwd: dir, environment: [:]))
            defer { agent.close() }
            let answer = try agent.prompt("Write", watchdog: RunWatchdog(promptTimeout: 5), input: input, driver: driver)
            input.finish()
            wait(for: [ack], timeout: 1)
            XCTAssertEqual(answer.stopReason, "end_turn")
        }
    }

    func testGeminiWithoutSteeringFallsBackBeforeOpeningASession() throws {
        let dir = try folder()
        let script = prelude + "\n" + """
        reply(get(), dict(agentCapabilities={}))
        assert not sys.stdin.readline()
        """
        let agent = try AcpRun(command: AcpCommand(executable: "/usr/bin/python3", arguments: ["-B", "-c", script], cwd: dir, environment: [:]))
        defer { agent.close() }
        XCTAssertThrowsError(try agent.prompt("Write", driver: "gemini")) { XCTAssertTrue($0 is NeedsPromptCommand) }
    }

    func testGeminiRetriesLiveInputAfterAnInitializationFailure() throws {
        let dir = try folder()
        let cli = dir.appendingPathComponent("gemini")
        let script = "#!/usr/bin/python3 -B\n" + prelude + "\n" + """
        import pathlib
        marker = pathlib.Path(__file__).with_suffix(".retry")
        if "--help" in sys.argv:
            print("--policy")
        elif "--acp" not in sys.argv:
            sys.stdin.read()
            emit(dict(type="message", role="assistant", content="First", delta=True))
            emit(dict(type="result", status="success"))
        elif not marker.exists():
            marker.touch()
            emit(dict(id=get()["id"],error=dict(code=-32603,message="Temporary error")))
        else:
            reply(get(),dict(_meta=dict(steering=dict(supported=True))))
            reply(get(),dict(sessionId="second"))
            prompt = get()
            steer = get()
            assert steer["method"] == "_session/steering"
            reply(steer,dict(outcome="injected"))
            event("session/update",sessionId="second",update=dict(sessionUpdate="agent_message_chunk",content=dict(type="text",text="Second")))
            reply(prompt,dict(stopReason="end_turn"))
        """
        try script.write(to: cli, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: cli.path)
        var request = try XCTUnwrap(RelayRequest(json: Data(#"{"id":"check","driver":"gemini","user":"Write","steer":true}"#.utf8)))
        let opts = try requestOptions(request)
        func run() throws -> String {
            defer { request.liveInput?.finish() }
            return try geminiAnswer(request, opts, cli: cli.path, work: dir, send: { _ in true }, step: { _ in },
                                    watchdog: RunWatchdog(promptTimeout: 5)).text
        }
        request.liveInput = LiveInput { body in
            XCTAssertEqual(body["supported"] as? Bool, false)
            return nil
        }
        XCTAssertEqual(try run(), "First")
        let ack = expectation(description: "Next run received the steer")
        request.liveInput = channel(ack)
        XCTAssertEqual(try run(), "Second")
        wait(for: [ack], timeout: 1)
    }

    func testRestrictedCodexDoesNotMergeUserConfiguration() throws {
        let dir = try folder()
        try Data().write(to: dir.appendingPathComponent("config.toml"))
        try Data().write(to: dir.appendingPathComponent("auth.json"))
        var env = ["CODEX_HOME": dir.path]
        try isolateCodexHome(env: &env, tmp: dir, persistent: true)
        let root = URL(fileURLWithPath: try XCTUnwrap(env["CODEX_HOME"]))
        XCTAssertFalse(FileManager.default.fileExists(atPath: root.appendingPathComponent("config.toml").path))
        for name in ["auth.json", "sessions"] {
            XCTAssertEqual(realPath(root.appendingPathComponent(name).path), realPath(dir.appendingPathComponent(name).path))
        }
        let args = codexArguments(cwd: dir.path, model: "tiny", effort: "low", appServer: true)
        XCTAssertEqual(args.first, "app-server")
        XCTAssertTrue(args.contains("default_permissions=\"\(codexProfile)\""))
        XCTAssertFalse(args.contains("--ignore-user-config"))
    }

    func testClaudeRefusalReleasesTheOriginalResultAndLeavesTheMessageQueued() throws {
        let dir = try folder()
        let ack = expectation(description: "Declined delivery")
        let input = channel(ack, accepted: false)
        let script = prelude + "\n" + """
        get()
        steer = get()
        emit(dict(type="command_lifecycle", state="queued", command_uuid=steer["uuid"]))
        emit(dict(type="result", result="Original"))
        emit(dict(type="command_lifecycle", state="refused", command_uuid=steer["uuid"]))
        assert not sys.stdin.readline()
        """
        let result = try runStream(cli: "/usr/bin/python3", args: ["-B", "-c", script], cwd: dir, env: [:], prompt: "Write", folder: false,
                                   send: { _ in true }, step: { _ in }, tmp: dir, stream: ClaudeStream(cwd: dir.path),
                                   watchdog: RunWatchdog(silenceTimeout: 3, checkInterval: 0.1), inputChannel: input)
        XCTAssertEqual(input.finish(), [])
        wait(for: [ack], timeout: 1)
        XCTAssertEqual(result.stream.result?["result"] as? String, "Original")
    }

    func testWorkshopReturnsJustTheRevisedJSON() throws {
        var stream = ClaudeStream(cwd: "", narrates: false)
        for reply in ["Original", "Revised"] {
            let plan = #"{"reply":"\#(reply)","edits":[]}"#
            _ = stream.feed(String(decoding: jsonLine(["type": "result", "result": plan]), as: UTF8.self))
            XCTAssertEqual(stream.result?["result"] as? String, plan)
        }
    }

    func testAnUnconfirmedPostStillTravelsWithTheFinalReport() {
        let posted = expectation(description: "Acknowledgement lost")
        let input = LiveInput { body in
            if body.isEmpty { return ["id": "one", "text": "Shorter"] }
            posted.fulfill()
            return nil
        }
        input.start { _, _ in true }
        wait(for: [posted], timeout: 2)
        XCTAssertEqual(input.finish(), ["one"])
    }

    func testAntigravityRejectsTheSecondPromptWithoutFailingTheFirst() throws {
        let dir = try folder()
        let ack = expectation(description: "Second prompt rejected")
        let input = channel(ack, accepted: false)
        let script = prelude + "\n" + """
        reply(get(), dict(agentInfo=dict(version="1.5.0")))
        reply(get(), dict(sessionId="same"))
        first = get()
        follow = get()
        emit(dict(id=follow["id"],error=dict(code=-32600,message="Busy")))
        reply(first, dict(stopReason="end_turn"))
        """
        let agent = try AcpRun(command: AcpCommand(executable: "/usr/bin/python3", arguments: ["-B", "-c", script], cwd: dir, environment: [:]))
        defer { agent.close() }
        let answer = try agent.prompt("Write", watchdog: RunWatchdog(promptTimeout: 5), input: input, driver: "antigravity")
        XCTAssertEqual(input.finish(), [])
        wait(for: [ack], timeout: 1)
        XCTAssertEqual(answer.stopReason, "end_turn")
    }

    func testAgentSteersOnlyAfterThePromptIsInFlight() throws {
        let dir = try folder()
        let ack = expectation(description: "Agent injected the message")
        let input = channel(ack)
        let script = prelude + "\n" + """
        reply(get(), dict(_meta=dict(steering=dict(supported=True))))
        reply(get(), dict(sessionId="session"))
        prompt = get()
        assert prompt["method"] == "session/prompt"
        steer = get()
        assert steer["method"] == "_session/steering"
        assert steer["params"]["sessionId"] == "session"
        assert steer["params"]["_meta"]["steering"]["idleBehavior"] == "promptRequired"
        reply(steer, dict(outcome="injected"))
        reply(prompt, dict(stopReason="end_turn"))
        """
        let agent = try AcpRun(command: AcpCommand(executable: "/usr/bin/python3", arguments: ["-B", "-c", script], cwd: dir, environment: [:]),
                               onText: { _ in }, onStep: { _ in }, onPermission: { _ in .deny })
        defer { agent.close() }
        let answer = try agent.prompt("Write", watchdog: RunWatchdog(promptTimeout: 5), input: input)
        input.finish()
        wait(for: [ack], timeout: 1)
        XCTAssertEqual(answer.stopReason, "end_turn")
    }
}
