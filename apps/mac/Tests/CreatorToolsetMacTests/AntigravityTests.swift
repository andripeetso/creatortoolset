import Foundation
import XCTest
@testable import CreatorToolsetMac

/// Antigravity on this Mac: the downloaded copy is found only whole, a chat starts it with its own profile and no
/// browser, and a run with no copy or no sign-in stops with a plain message.
final class AntigravityTests: XCTestCase {
    private func temp() -> URL {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("agy-test-\(UUID().uuidString)")
        try! FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        return url
    }

    private func request(_ json: String) -> RelayRequest { RelayRequest(json: Data(json.utf8))! }

    /// A copy as the server's install leaves it: two programs and release.json naming their sizes.
    private func install(_ root: URL, harnessBytes: Int = 3) {
        let dir = root.appendingPathComponent("runtime")
        try! FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        for (name, text) in [("agy_acp_server.par", "#!/bin/sh\n"), ("localharness_external", "ab\n")] {
            let file = dir.appendingPathComponent(name)
            try! Data(text.utf8).write(to: file)
            try! FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: file.path)
        }
        let record = #"{"version":"1.4.5","files":[{"name":"agy_acp_server.par","bytes":10},{"name":"localharness_external","bytes":\#(harnessBytes)}]}"#
        try! Data(record.utf8).write(to: dir.appendingPathComponent("release.json"))
    }

    private func signIn(_ root: URL) {
        let dir = root.appendingPathComponent("profile/antigravity-acp")
        try! FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        try! Data("{}".utf8).write(to: dir.appendingPathComponent("acp_token.json"))
    }

    func testTheDownloadedCopyCountsOnlyWhole() {
        let root = temp()
        XCTAssertNil(antigravityRuntime(root: root))
        install(root, harnessBytes: 99)   // a file at another size than its record: a half-finished copy
        XCTAssertNil(antigravityRuntime(root: root))
        install(root)
        XCTAssertEqual(antigravityRuntime(root: root),
                       AntigravityRuntime(program: root.appendingPathComponent("runtime/agy_acp_server.par").path,
                                          harness: root.appendingPathComponent("runtime/localharness_external").path, version: "1.4.5"))
    }

    func testAPersonsOwnCopyNeedsItsHarnessBesideIt() {
        let root = temp()
        install(root)
        let own = root.appendingPathComponent("runtime/agy_acp_server.par").path
        XCTAssertEqual(antigravityRuntime(custom: own, root: temp())?.harness, root.appendingPathComponent("runtime/localharness_external").path)
        try! FileManager.default.removeItem(at: root.appendingPathComponent("runtime/localharness_external"))
        XCTAssertNil(antigravityRuntime(custom: own, root: temp()))
    }

    func testAChatStartsTheCopyWithItsProfileAndNoBrowser() throws {
        let root = temp()
        let json = #"{"id":"j","system":"","user":"","driver":"antigravity"}"#
        XCTAssertThrowsError(try requestOptions(request(json), root: temp(), antigravity: root)) { error in
            XCTAssertEqual((error as? RelayError)?.message, antigravityMissing)
        }
        install(root)
        XCTAssertThrowsError(try requestOptions(request(json), root: temp(), antigravity: root)) { error in
            XCTAssertEqual((error as? RelayError)?.message, antigravitySignedOut)
        }
        signIn(root)
        let opts = try requestOptions(request(json), root: temp(), antigravity: root)
        XCTAssertEqual(opts.acp, AcpLaunch(command: root.appendingPathComponent("runtime/agy_acp_server.par").path, args: []))
        XCTAssertEqual(opts.env["GEMINI_HOME"], root.appendingPathComponent("profile").path)
        XCTAssertEqual(opts.env["ANTIGRAVITY_HARNESS_PATH"], root.appendingPathComponent("runtime/localharness_external").path)
        XCTAssertEqual(opts.env["BROWSER"], "/usr/bin/true")
        // the app's own program needs no yes from this Mac
        XCTAssertEqual(launchNeeds(request(json), opts), [])
    }

    func testQuotaIsALimit() {
        XCTAssertTrue(limitFlag("antigravity", "Error 429, Message: Quota exhausted for test model., Status: RESOURCE_EXHAUSTED"))
        XCTAssertFalse(limitFlag("antigravity", "Authentication required"))
    }

    func testAntigravityModelsProbesCachesAndAppearsInDriverReport() throws {
        let root = temp()
        let rtDir = root.appendingPathComponent("runtime")
        try FileManager.default.createDirectory(at: rtDir, withIntermediateDirectories: true)
        let script = """
        #!/usr/bin/python3
        import json, sys
        for line in sys.stdin:
            m = json.loads(line)
            if m.get("method") == "initialize":
                sys.stdout.write(json.dumps({"jsonrpc":"2.0","id":m["id"],"result":{"protocolVersion":1}}) + "\\n")
                sys.stdout.flush()
            elif m.get("method") == "session/new":
                sys.stdout.write(json.dumps({"jsonrpc":"2.0","id":m["id"],"result":{"sessionId":"s1","configOptions":[{"id":"model","category":"model","options":[{"value":"gemini-4-neon"},{"value":"gemini-4-carbon"}]}]}}) + "\\n")
                sys.stdout.flush()
        """
        let exe = rtDir.appendingPathComponent("agy_acp_server.par")
        let harness = rtDir.appendingPathComponent("localharness_external")
        try Data(script.utf8).write(to: exe)
        try Data("ok\n".utf8).write(to: harness)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: exe.path)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: harness.path)
        let record = #"{"version":"1.4.5","files":[{"name":"agy_acp_server.par","bytes":\#(script.utf8.count)},{"name":"localharness_external","bytes":3}]}"#
        try Data(record.utf8).write(to: rtDir.appendingPathComponent("release.json"))

        XCTAssertEqual(antigravityModels(root: root), [])
        signIn(root)
        XCTAssertEqual(antigravityModels(root: root), ["gemini-4-neon", "gemini-4-carbon"])
        XCTAssertEqual(antigravityModels(root: root, probe: false), ["gemini-4-neon", "gemini-4-carbon"])
        XCTAssertTrue(FileManager.default.fileExists(atPath: root.appendingPathComponent("models.json").path))

        let drivers = driverReport(home: temp(), signIn: false, probeModels: false, antigravity: root)
        let agyRow = try XCTUnwrap(drivers.first { ($0["driver"] as? String) == "antigravity" })
        XCTAssertEqual(agyRow["models"] as? [String], ["gemini-4-neon", "gemini-4-carbon"])

        // another process updates acp_token.json and models.json on disk -> Swift refreshes from disk without probing
        let tokUrl = root.appendingPathComponent("profile/antigravity-acp/acp_token.json")
        let later = Date().addingTimeInterval(10)
        try FileManager.default.setAttributes([.modificationDate: later], ofItemAtPath: tokUrl.path)
        let mtimeMs = ((try FileManager.default.attributesOfItem(atPath: tokUrl.path)[.modificationDate]) as! Date).timeIntervalSince1970 * 1000
        let updatedCache = #"{"version":"1.4.5","tokenMtime":\#(mtimeMs),"at":\#(Date().timeIntervalSince1970 * 1000),"models":["gemini-4-from-node"]}"#
        try Data(updatedCache.utf8).write(to: root.appendingPathComponent("models.json"))
        XCTAssertEqual(antigravityModels(root: root, probe: false), ["gemini-4-from-node"])
    }

    func testCodexAndClaudeModelDiscovery() throws {
        let dir = temp()
        let codexDir = dir.appendingPathComponent(".codex")
        try FileManager.default.createDirectory(at: codexDir, withIntermediateDirectories: true)
        let cache = #"{"models":[{"slug":"gpt-hidden","visibility":"hide","priority":1},{"slug":"gpt-b","visibility":"list","priority":3},{"slug":"gpt-a","visibility":"list","priority":2}]}"#
        try Data(cache.utf8).write(to: codexDir.appendingPathComponent("models_cache.json"))
        XCTAssertEqual(codexModels(home: codexDir), ["gpt-a", "gpt-b"])

        XCTAssertEqual(
            parseClaudeInitModels([
                ["value": "default", "resolvedModel": "claude-opus-5-5"],
                ["value": "opus", "resolvedModel": "claude-opus-5-5"],
                ["value": "fable", "resolvedModel": "claude-fable-5-2"],
                ["value": "sonnet", "resolvedModel": "claude-sonnet-5-5"],
                ["value": "old-1", "resolvedModel": "old-1"],
            ]),
            ["claude-opus-5-5", "claude-fable-5-2", "claude-sonnet-5-5"]
        )

        let workHome = dir.appendingPathComponent(".claude-work")
        try FileManager.default.createDirectory(at: workHome, withIntermediateDirectories: true)
        try Data(#"{"env":{"ANTHROPIC_BASE_URL":"https://gw.example","ANTHROPIC_API_KEY":"strip-me"}}"#.utf8)
            .write(to: workHome.appendingPathComponent("settings.json"))

        let fakeClaude = dir.appendingPathComponent("fake-claude")
        let claudeScript = """
        #!/usr/bin/python3
        import json, os, sys
        for line in sys.stdin:
            m = json.loads(line)
            if m.get("type") == "control_request" and m.get("request", {}).get("subtype") == "initialize":
                if os.environ.get("ANTHROPIC_API_KEY"):
                    models = [{"value":"default","resolvedModel":"leaked-key"}]
                elif os.environ.get("CLAUDE_CONFIG_DIR"):
                    models = [{"value":"default","resolvedModel":"gateway-sonnet" if os.environ.get("ANTHROPIC_BASE_URL") == "https://gw.example" else "missing-gw"}]
                else:
                    models = [{"value":"default","resolvedModel":"claude-opus-5-5"},{"value":"fable","resolvedModel":"claude-fable-5-2"}]
                sys.stdout.write(json.dumps({"type":"control_response","response":{"request_id":m["request_id"],"response":{"models":models}}}) + "\\n")
                sys.stdout.flush()
        """
        try Data(claudeScript.utf8).write(to: fakeClaude)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: fakeClaude.path)
        setenv("ANTHROPIC_API_KEY", "parent-secret", 1)
        defer { unsetenv("ANTHROPIC_API_KEY") }
        XCTAssertEqual(claudeModels(binary: fakeClaude.path, home: nil), ["claude-opus-5-5", "claude-fable-5-2"])
        XCTAssertEqual(claudeModels(binary: fakeClaude.path, home: workHome), ["gateway-sonnet"])
    }
}

/// One real chat turn through the downloaded program, as the relay runs it (requestOptions, then acpAnswer). Runs only
/// with CT_AGY_LIVE_ROOT set to an app folder's antigravity/ that is installed and signed in; skipped otherwise.
final class AntigravityLiveTests: XCTestCase {
    func testARealChatTurn() throws {
        guard let path = ProcessInfo.processInfo.environment["CT_AGY_LIVE_ROOT"] else { throw XCTSkip("CT_AGY_LIVE_ROOT is not set") }
        let root = URL(fileURLWithPath: path)
        let req = RelayRequest(json: Data(#"{"id":"live","system":"Answer in one word.","user":"What colour is a clear daytime sky?","driver":"antigravity"}"#.utf8))!
        let opts = try requestOptions(req, antigravity: root)
        let work = FileManager.default.temporaryDirectory.appendingPathComponent("agy-live-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: work, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: work) }
        let answer = try acpAnswer(req, opts, work: work, send: { _ in true })
        print("antigravity answered: \(answer.text)")
        XCTAssertTrue(answer.text.lowercased().contains("blue"), answer.text)
    }
}
