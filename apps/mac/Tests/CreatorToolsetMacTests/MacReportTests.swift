import Foundation
import XCTest
@testable import CreatorToolsetMac

final class MacReportTests: XCTestCase {
    override func setUp() {
        super.setUp()
        resetShellPathCache()
    }

    override func tearDown() {
        resetShellPathCache()
        super.tearDown()
    }

    func testCodexRefreshReadsAllPagesForTheAccountWithoutStartingATurn() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: dir) }
        let home = dir.appendingPathComponent(".codex")
        try FileManager.default.createDirectory(at: home, withIntermediateDirectories: true)
        let cli = dir.appendingPathComponent("codex")
        let script = #"""
        #!/bin/sh
        [ "$1" = app-server ] && [ "$CODEX_HOME" = "\#(home.path)" ] || exit 1
        while IFS= read -r message; do
            case "$message" in
            *initialized*) ;;
            *initialize*) echo '{"id":1,"result":{}}' ;;
            *account*read*) echo '{"id":2,"result":{"account":{"type":"chatgpt"}}}' ;;
            *model*list*|*cursor*)
                case "$message" in
                *cursor*) echo '{"id":4,"result":{"data":[{"id":"new"},{"id":"old"}]}}' ;;
                *) echo '{"id":3,"result":{"data":[{"id":"internal","model":"new","displayName":"New","supportedReasoningEfforts":[{"reasoningEffort":"high"}]},{"id":"secret","hidden":true}],"nextCursor":"next"}}' ;;
                esac ;;
            *) exit 1 ;;
            esac
        done
        """#
        try script.write(to: cli, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: cli.path)
        let info = try liveCodexModels(binary: cli.path, home: home, timeout: 2)
        XCTAssertEqual(info.first?["name"] as? String, "New")
        XCTAssertEqual(info.first?["efforts"] as? [String], ["high"])
        try Data(#"{"models":[{"slug":"old","visibility":"list"}]}"#.utf8).write(to: home.appendingPathComponent("models_cache.json"))
        XCTAssertEqual(homeReport(home: dir, drivers: [["driver": "codex", "modelInfo": info, "modelsCached": false]]).first?["models"] as? [String], ["new", "old"])
        XCTAssertEqual(homeReport(home: dir).first?["models"] as? [String], ["old"])
    }

    func testSecondaryCodexLoginHasItsOwnCacheAndLiveModels() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let work = root.appendingPathComponent(".codex-work")
        for folder in [".codex", ".codex-empty", ".codex-work"] {
            try FileManager.default.createDirectory(at: root.appendingPathComponent(folder), withIntermediateDirectories: true)
        }
        try Data(#"{"models":[{"slug":"cached","visibility":"list"}]}"#.utf8).write(to: work.appendingPathComponent("models_cache.json"))
        let cli = root.appendingPathComponent("codex")
        let script = #"""
        #!/bin/sh
        [ "$CODEX_HOME" = "\#(work.path)" ] || exit 1
        while IFS= read -r message; do
            case "$message" in
            *initialized*) ;;
            *initialize*) echo '{"id":1,"result":{}}' ;;
            *account*read*) echo '{"id":2,"result":{"account":{"type":"chatgpt"}}}' ;;
            *model*list*) echo '{"id":3,"result":{"data":[{"id":"work-live"}]}}' ;;
            *) exit 1 ;;
            esac
        done
        """#
        try script.write(to: cli, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: cli.path)
        let primary = [["id": "personal"]]
        let drivers: [[String: Any]] = [["driver": "codex", "modelInfo": primary, "path": cli.path, "modelsCached": false]]
        let cached = homeReport(home: root, drivers: drivers)
        XCTAssertEqual(cached.compactMap { $0["modelsCached"] as? Bool }, [false, true])
        XCTAssertEqual(cached.compactMap { $0["models"] as? [String] }, [["personal"], ["cached"]])
        let fresh = homeReport(home: root, drivers: drivers, fresh: true)
        XCTAssertEqual(fresh.compactMap { $0["modelsCached"] as? Bool }, [false, false])
        XCTAssertEqual(fresh.count, 2)
        XCTAssertEqual(fresh.compactMap { $0["models"] as? [String] }, [["personal"], ["work-live"]])
    }

    func testRefreshReusesDefaultClaudeProbeEvenWhenItReturnedNoModels() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        try FileManager.default.createDirectory(at: root.appendingPathComponent(".claude"), withIntermediateDirectories: true)
        let cli = root.appendingPathComponent("claude")
        let log = root.appendingPathComponent("calls")
        try "#!/bin/sh\necho called >> \"\(log.path)\"\n".write(to: cli, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: cli.path)
        for info in [[["id": "primary"]], []] {
            let drivers: [[String: Any]] = [["driver": "claude", "path": cli.path, "modelInfo": info]]
            let rows = homeReport(home: root, drivers: drivers, probeModels: true, fresh: true)
            XCTAssertEqual(rows.count, 1)
            XCTAssertEqual(rows.first?["models"] as? [String] ?? [], info.compactMap { $0["id"] })
            XCTAssertFalse(FileManager.default.fileExists(atPath: log.path))
        }
    }

    func testRealCodexCatalog() throws {
        let env = ProcessInfo.processInfo.environment
        guard env["CT_REAL_CODEX"] == "1" else { throw XCTSkip("set CT_REAL_CODEX=1 to query the signed-in Codex catalog") }
        let home = FileManager.default.homeDirectoryForCurrentUser
        let cli = try XCTUnwrap(env["CT_REAL_CODEX_BIN"] ?? binary("codex", home: home))
        let models = try liveCodexModels(binary: cli, home: home.appendingPathComponent(".codex"))
        XCTAssertFalse(models.isEmpty)
        if let model = env["CT_REAL_CODEX_MODEL"] { XCTAssertTrue(models.contains { $0["id"] as? String == model }) }
    }

    func testLoginShellPathCachesForOneMinuteAndFreshBypassesCache() {
        let t0 = Date(timeIntervalSince1970: 1_700_000_000)
        var calls = 0
        var nextValue: String? = "/usr/local/bin:/usr/bin"
        let read: () -> String? = {
            calls += 1
            return nextValue
        }

        // First call populates cache.
        XCTAssertEqual(loginShellPath(now: t0, fresh: false, read: read), "/usr/local/bin:/usr/bin")
        XCTAssertEqual(calls, 1)

        // Within 60s, default call reuses cached value without re-reading.
        nextValue = "/opt/homebrew/bin:/usr/bin"
        XCTAssertEqual(loginShellPath(now: t0.addingTimeInterval(30), fresh: false, read: read), "/usr/local/bin:/usr/bin")
        XCTAssertEqual(calls, 1)

        // fresh: true bypasses the 60s cache immediately and refreshes it.
        XCTAssertEqual(loginShellPath(now: t0.addingTimeInterval(35), fresh: true, read: read), "/opt/homebrew/bin:/usr/bin")
        XCTAssertEqual(calls, 2)

        // Subsequent non-fresh call within 60s sees the refreshed cached value.
        nextValue = "/custom/bin:/usr/bin"
        XCTAssertEqual(loginShellPath(now: t0.addingTimeInterval(40), fresh: false, read: read), "/opt/homebrew/bin:/usr/bin")
        XCTAssertEqual(calls, 2)

        // After 60s from the last refresh, cache expires and re-reads automatically.
        XCTAssertEqual(loginShellPath(now: t0.addingTimeInterval(96), fresh: false, read: read), "/custom/bin:/usr/bin")
        XCTAssertEqual(calls, 3)
    }

    func testParseOpencodeModelsStripsAnsiAndFiltersInvalidLines() {
        let raw = "\u{001B}[32mgoogle-ai-plan/gemini-4-neon\u{001B}[0m\n\nopencode-go/deepseek-v4-pro\nnot a valid line\ngoogle-ai-plan/gemini-4-neon\nollama/qwen3:32b\n"
        XCTAssertEqual(parseOpencodeModels(raw), ["google-ai-plan/gemini-4-neon", "opencode-go/deepseek-v4-pro", "ollama/qwen3:32b"])
    }

    func testOpencodeModelsProbesCachesRecordsAndBacksOff() throws {
        resetOpencodeModelsCache()
        defer { resetOpencodeModelsCache() }
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("opencode-models-test-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let fake = dir.appendingPathComponent("opencode")
        let callsFile = dir.appendingPathComponent("calls.txt")
        let script = """
        #!/bin/sh
        echo "$1" >> "\(callsFile.path)"
        if [ "$1" = "models" ]; then
          printf 'google-ai-plan/gemini-4-neon\\nopencode-go/gpt-6-luna\\n'
          exit 0
        fi
        exit 1
        """
        try script.write(to: fake, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: fake.path)

        XCTAssertEqual(opencodeModels(binary: fake.path, probe: false), [])
        XCTAssertEqual(opencodeModels(binary: fake.path, probe: true), ["google-ai-plan/gemini-4-neon", "opencode-go/gpt-6-luna"])
        // Cached hit skips re-probing (only the initial acp -> models fallback ran)
        XCTAssertEqual(opencodeModels(binary: fake.path, probe: true), ["google-ai-plan/gemini-4-neon", "opencode-go/gpt-6-luna"])
        let invoked = try String(contentsOf: callsFile, encoding: .utf8).split(whereSeparator: \.isNewline).map(String.init)
        XCTAssertEqual(invoked, ["acp", "models"])

        // Recording from an ACP session updates the cache immediately
        recordOpencodeModels(binary: fake.path, models: ["anthropic/claude-opus-5-5"])
        XCTAssertEqual(opencodeModels(binary: fake.path, probe: false), ["anthropic/claude-opus-5-5"])
    }

    func testRichModelCatalogParsersAndRefreshHint() throws {
        // Codex models_cache.json display_name + supported_reasoning_levels
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("codex-rich-test-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let codexJson = #"{"models":[{"slug":"gpt-6-luna","visibility":"list","priority":1,"display_name":"GPT-6-Luna","supported_reasoning_levels":[{"effort":"low"},{"effort":"high"}]}]}"#
        try codexJson.write(to: dir.appendingPathComponent("models_cache.json"), atomically: true, encoding: .utf8)
        let codexInfo = codexModelInfo(home: dir)
        XCTAssertEqual(codexInfo.count, 1)
        XCTAssertEqual(codexInfo[0]["id"] as? String, "gpt-6-luna")
        XCTAssertEqual(codexInfo[0]["name"] as? String, "GPT-6-Luna")
        XCTAssertEqual(codexInfo[0]["efforts"] as? [String], ["low", "high"])

        // Claude initialize response supportsEffort: false & supportedEffortLevels
        let claudeInfo = parseClaudeInitModelInfo([
            ["value": "opus", "resolvedModel": "claude-opus-5-5", "supportedEffortLevels": ["low", "medium", "high", "max"]],
            ["value": "haiku", "resolvedModel": "claude-haiku-5-5", "supportsEffort": false],
        ])
        XCTAssertEqual(claudeInfo.count, 2)
        XCTAssertEqual(claudeInfo[0]["efforts"] as? [String], ["low", "medium", "high", "max"])
        XCTAssertEqual(claudeInfo[1]["efforts"] as? [String], [])

        // ACP session/new rich catalog (OpenCode shape)
        let acpInfo = acpModelCatalog(from: [
            "configOptions": [
                [
                    "id": "model",
                    "category": "model",
                    "currentValue": "google-ai-plan/gemini-4-neon",
                    "options": [["value": "google-ai-plan/gemini-4-neon", "name": "Google AI Ultra plan / Gemini 4 Neon"]],
                ],
                [
                    "id": "effort",
                    "category": "thought_level",
                    "currentValue": "default",
                    "options": [["value": "low", "name": "Low"], ["value": "high", "name": "High"], ["value": "xhigh", "name": "Xhigh"]],
                ],
                [
                    "id": "mode",
                    "category": "mode",
                    "currentValue": "build",
                    "options": [["value": "build", "name": "Build"], ["value": "plan", "name": "Plan"]],
                ],
            ],
        ])
        XCTAssertEqual(acpInfo.count, 1)
        XCTAssertEqual(acpInfo[0]["id"] as? String, "google-ai-plan/gemini-4-neon")
        XCTAssertEqual(acpInfo[0]["name"] as? String, "Gemini 4 Neon")
        XCTAssertEqual(acpInfo[0]["subProvider"] as? String, "Google AI Ultra plan")
        XCTAssertEqual(acpInfo[0]["efforts"] as? [String], ["low", "high", "xhigh"])
        XCTAssertEqual((acpInfo[0]["modes"] as? [[String: String]])?.map { $0["id"] ?? "" }, ["build", "plan"])

        // OpenCode sandbox rules remain enforced on both build and plan when mode is set
        let rules = acpRules(driver: "opencode", web: false, mode: "plan")
        let cfg = try XCTUnwrap(rules["OPENCODE_CONFIG_CONTENT"].flatMap { try? JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: Any] })
        XCTAssertEqual(cfg["default_agent"] as? String, "plan")
        let agents = try XCTUnwrap(cfg["agent"] as? [String: [String: [String: String]]])
        XCTAssertEqual(agents["plan"]?["permission"]?["*"], "deny")
        XCTAssertEqual(agents["build"]?["permission"]?["*"], "deny")

        // Relay refreshReport hint
        XCTAssertTrue(RelayRunner.refreshReportWanted(Data(#"{"refreshReport":true}"#.utf8)))
        XCTAssertFalse(RelayRunner.refreshReportWanted(Data(#"{"editor":true}"#.utf8)))
    }
}
