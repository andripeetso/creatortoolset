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
        echo 1 >> "\(callsFile.path)"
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
        // Cached hit skips re-probing
        XCTAssertEqual(opencodeModels(binary: fake.path, probe: true), ["google-ai-plan/gemini-4-neon", "opencode-go/gpt-6-luna"])
        let callCount = try String(contentsOf: callsFile, encoding: .utf8).split(whereSeparator: \.isNewline).count
        XCTAssertEqual(callCount, 1)

        // Recording from an ACP session updates the cache immediately
        recordOpencodeModels(binary: fake.path, models: ["anthropic/claude-opus-5-5"])
        XCTAssertEqual(opencodeModels(binary: fake.path, probe: false), ["anthropic/claude-opus-5-5"])
    }
}
