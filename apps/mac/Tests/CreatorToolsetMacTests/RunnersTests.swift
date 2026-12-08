import CreatorToolsetShared
import Foundation
import XCTest
@testable import CreatorToolsetMac

/// A server's runner that only remembers what was asked of it.
private final class FakeRelay: HostRelay {
    var started = false
    var stopped = false
    var reports = 0
    var models = 0
    var isStopped: Bool { stopped }
    func start() { started = true }
    func stop() { stopped = true }
    func reportNow() { reports += 1 }
    func modelsChanged() { models += 1 }
}

@MainActor
final class RunnersTests: XCTestCase {
    private let a = URL(string: "https://a.example.com")!
    private let b = URL(string: "https://b.example.com")!
    private var made: [String: [FakeRelay]] = [:]
    private var folder: URL!
    private var defaults: UserDefaults!

    override func setUp() async throws {
        folder = FileManager.default.temporaryDirectory.appendingPathComponent("runners-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defaults = UserDefaults(suiteName: "runners-\(UUID().uuidString)")
    }

    override func tearDown() async throws {
        try? FileManager.default.removeItem(at: folder)
    }

    /// Runners whose runners are fakes and whose workers run `script` (in place of node dist/boot.js).
    private func runners(script: String = "sleep 30") -> Runners {
        let r = Runners()
        r.make = { [unowned self] host, _, _, _ in
            let relay = FakeRelay()
            made[host, default: []].append(relay)
            let w = Worker(folder: folder)
            w.program = (URL(fileURLWithPath: "/bin/sh"), ["-c", script])
            return (relay, w)
        }
        return r
    }

    private func relay(_ r: Runners, _ host: String) -> FakeRelay? { r.relay(for: host) as? FakeRelay }

    private func startWorker(_ r: Runners, _ host: String, data: String) -> Bool {
        r.worker(for: host)!.start(server: URL(string: "https://\(host)")!, token: "ctd_\(host)",
                                   data: folder.appendingPathComponent(data), thisMac: false, plugins: [:])
    }

    private func wait(_ what: String, timeout: TimeInterval = 10, until done: () -> Bool) async throws {
        let end = Date().addingTimeInterval(timeout)
        while !done() && Date() < end { try await Task.sleep(for: .milliseconds(50)) }
        XCTAssertTrue(done(), what)
    }

    private func pids(_ name: String) -> [pid_t] {
        ((try? String(contentsOf: folder.appendingPathComponent(name), encoding: .utf8)) ?? "")
            .split(whereSeparator: \.isNewline).compactMap { pid_t($0) }
    }

    // 30
    func testEveryServerSwitchedOnRunsWhateverTheWindowShows() {
        let r = runners()
        r.sync(["a.example.com": a, "b.example.com": b], token: { "t-\($0)" })
        XCTAssertEqual(relay(r, "a.example.com")?.started, true)
        XCTAssertEqual(relay(r, "b.example.com")?.started, true)
        r.windowHost = "b.example.com"
        r.sync(["a.example.com": a, "b.example.com": b], token: { "t-\($0)" })
        XCTAssertEqual(relay(r, "a.example.com")?.stopped, false)
        XCTAssertEqual(made["a.example.com"]?.count, 1, "the window's change restarts nothing")
        // 33: a disk or a speech model change reaches every server's runner (Shell's Places and SpeechModels sinks)
        r.forEach { $0.reportNow(); $0.modelsChanged() }
        XCTAssertEqual([relay(r, "a.example.com")?.reports, relay(r, "b.example.com")?.reports], [1, 1])
        XCTAssertEqual([relay(r, "a.example.com")?.models, relay(r, "b.example.com")?.models], [1, 1])
    }

    // 31
    func testARefusalOrAFailedPairingTouchesOnlyItsServer() {
        let r = runners()
        var tokens = ["a.example.com": "tA", "b.example.com": "tB"]
        var switches = HostSwitches(defaults: defaults, paired: [])
        switches.set("a.example.com", true)
        switches.set("b.example.com", true)
        let want = { [a, b] in ["a.example.com": a, "b.example.com": b].filter { switches.runs(for: $0.value, among: [a, b]) } }
        r.sync(want(), token: { tokens[$0] })

        // A refused: only A stops and goes off
        XCTAssertTrue(r.refused(host: "a.example.com", token: "tA", vault: tokens["a.example.com"]))
        r.stop(host: "a.example.com")
        switches.set("a.example.com", false)
        r.sync(want(), token: { tokens[$0] })
        XCTAssertNil(r.relay(for: "a.example.com"))
        XCTAssertEqual(relay(r, "b.example.com")?.stopped, false)
        XCTAssertFalse(switches.aiOn("a.example.com"))
        XCTAssertTrue(switches.aiOn("b.example.com"))
        XCTAssertTrue(removedNotice("a.example.com").contains("a.example.com"))

        // a late refusal from B's replaced runner (old token) removes nothing; B starts again on the new token
        relay(r, "b.example.com")?.stop()   // the refused runner stops itself (Relay.swift)
        tokens["b.example.com"] = "tB2"
        XCTAssertFalse(r.refused(host: "b.example.com", token: "tB", vault: tokens["b.example.com"]))
        r.sync(want(), token: { tokens[$0] })
        XCTAssertEqual(made["b.example.com"]?.count, 2)
        XCTAssertEqual(r.handles["b.example.com"]?.token, "tB2")
        XCTAssertEqual(relay(r, "b.example.com")?.started, true)

        // a failed pairing on B: B is out, its switch stays, A (on again) keeps running; shown again, B is tried again
        switches.set("a.example.com", true)
        r.sync(want(), token: { tokens[$0] })
        switches.pairFailed.insert("b.example.com")
        let hosts = { Set(wantedRunnerURLs(listed: [self.a, self.b], switches: switches, localURL: nil, localRunning: false, token: { tokens[$0.host ?? ""] }).keys) }
        XCTAssertEqual(hosts(), ["a.example.com"])
        XCTAssertEqual(switches.on["b.example.com"], true)
        r.sync(want(), token: { tokens[$0] })
        XCTAssertNotNil(r.relay(for: "a.example.com"))
        XCTAssertNil(r.relay(for: "b.example.com"))
        switches.pairFailed.remove("b.example.com")
        XCTAssertEqual(hosts(), ["a.example.com", "b.example.com"])
    }

    // 32
    func testTheSwitchIsPerServer() {
        defaults.set(true, forKey: HostSwitches.oldKey)
        var switches = HostSwitches(defaults: defaults, paired: ["a.example.com", "b.example.com"])
        XCTAssertEqual(switches.on, ["a.example.com": true, "b.example.com": true])
        XCTAssertTrue(defaults.bool(forKey: HostSwitches.migratedKey))
        // once: a later launch does not migrate again
        defaults.set(false, forKey: HostSwitches.oldKey)
        XCTAssertEqual(HostSwitches(defaults: defaults, paired: ["c.example.com"]).on["c.example.com"], nil)
        defaults.set(true, forKey: HostSwitches.oldKey)

        let tokens = ["a.example.com": "tA", "b.example.com": "tB", "c.example.com": "tC"]
        let hosts = { (listed: [URL], localRunning: Bool) in
            Set(wantedRunnerURLs(listed: listed, switches: switches, localURL: nil, localRunning: localRunning, token: { tokens[$0.host ?? ""] }).keys)
        }
        switches.set("a.example.com", false)
        XCTAssertEqual(hosts([a, b], false), ["b.example.com"])
        XCTAssertTrue(switches.aiOn("b.example.com"))
        XCTAssertTrue(switches.aiDefault)
        switches.set("a.example.com", true)
        XCTAssertEqual(hosts([a, b], false), ["a.example.com", "b.example.com"])
        // kept across launches
        XCTAssertEqual(HostSwitches(defaults: defaults, paired: []).on["a.example.com"], true)

        // paired later, no entry: follows the frozen default
        let c = URL(string: "https://c.example.com")!
        XCTAssertTrue(hosts([c], false).contains("c.example.com"))
        // no token: out
        XCTAssertEqual(hosts([URL(string: "https://d.example.com")!], false), [])
        // This Mac's own server only while it runs
        let local = URL(string: "http://127.0.0.1:43128")!
        let localSwitch = wantedRunnerURLs(listed: [local], switches: switches, localURL: local, localRunning: false, token: { _ in "t" })
        XCTAssertEqual(localSwitch.keys.sorted(), [])
        XCTAssertEqual(wantedRunnerURLs(listed: [local], switches: switches, localURL: local, localRunning: true, token: { _ in "t" }).keys.sorted(), ["127.0.0.1:43128"])

        // a token change restarts that server's runner, and only that one
        let r = runners()
        r.sync(["a.example.com": a, "b.example.com": b], token: { tokens[$0] })
        r.sync(["a.example.com": a, "b.example.com": b], token: { $0 == "a.example.com" ? "tA2" : tokens[$0] })
        XCTAssertEqual(made["a.example.com"]?.count, 2)
        XCTAssertEqual(made["a.example.com"]?.first?.stopped, true)
        XCTAssertEqual(made["b.example.com"]?.count, 1)
        // switched off: stopped
        r.sync(["b.example.com": b], token: { tokens[$0] })
        XCTAssertNil(r.relay(for: "a.example.com"))
    }

    // 34
    func testOneWorkerPerServerAndQuitStopsThemAllAtOnce() async throws {
        // each worker notes its pid, its turn folder and a child's pid, and ignores SIGTERM (only the group kill ends it)
        let r = runners(script: "trap '' TERM; echo $$ >> \"$DATA_DIR/../pids\"; echo \"$CT_TURN_DIR\" >> \"$DATA_DIR/../turns\"; sleep 30 & echo $! >> \"$DATA_DIR/../pids\"; wait")
        r.sync(["a.example.com": a, "b.example.com": b], token: { "t-\($0)" })
        XCTAssertTrue(startWorker(r, "a.example.com", data: "a/work"))
        // B's step waits while A's worker runs: B's worker starts too
        XCTAssertTrue(startWorker(r, "b.example.com", data: "b/work"))
        try await wait("both started") { self.pids("a/pids").count == 2 && self.pids("b/pids").count == 2 }
        let turns = ["a", "b"].map { (try? String(contentsOf: folder.appendingPathComponent("\($0)/turns"), encoding: .utf8)) ?? "" }
        XCTAssertEqual(turns[0], turns[1])
        XCTAssertFalse(turns[0].isEmpty)

        // each worker's row names its server
        XCTAssertEqual(workRow(WorkStatus(editId: "e", edit: "x"), host: "a.example.com").id, "work:a.example.com")
        XCTAssertEqual(workRow(WorkStatus(editId: "e", edit: "x"), host: "b.example.com").id, "work:b.example.com")

        let all = pids("a/pids") + pids("b/pids")
        let start = Date()
        r.stopAll(grace: 2)
        // one grace for both, not one after the other (that would be over 4.5 s)
        XCTAssertLessThan(Date().timeIntervalSince(start), 3.5)
        try await wait("nothing left behind") { all.allSatisfy { kill($0, 0) != 0 } }
        XCTAssertTrue(r.isEmpty)
        XCTAssertEqual(made["a.example.com"]?.first?.stopped, true)
        XCTAssertEqual(made["b.example.com"]?.first?.stopped, true)
    }

    // 36
    func testAnotherServersErrorIsLoggedOnceAndNeverLightsTheDot() {
        let r = runners()
        r.sync(["a.example.com": a, "b.example.com": b], token: { "t-\($0)" })
        r.windowHost = "a.example.com"
        var lines: [String] = []
        for _ in 0..<20 {
            if let line = r.note(AIStatus(lastError: "the server did not answer"), host: "b.example.com") { lines.append(line) }
        }
        XCTAssertEqual(lines, ["relay b.example.com: the server did not answer"])
        XCTAssertNil(r.windowStatus.lastError, "no dot for another server")
        XCTAssertEqual(r.note(AIStatus(), host: "b.example.com"), "relay b.example.com: ok")
        XCTAssertNil(r.note(AIStatus(), host: "b.example.com"))
        _ = r.note(AIStatus(lastError: "refused"), host: "a.example.com")
        XCTAssertEqual(r.windowStatus.lastError, "refused", "the window's server's error is the dot")

        // the counts are every server's
        _ = r.note(AIStatus(running: 2), host: "b.example.com")
        _ = r.note(AIStatus(running: 1, drawing: true), host: "a.example.com")
        XCTAssertEqual(r.running, 3)
        XCTAssertTrue(r.drawing)
        // a stopped server's count goes with it
        r.stop(host: "b.example.com")
        XCTAssertEqual(r.running, 1)

        // an update waits for the AI jobs, but never past 30 min
        XCTAssertTrue(aiHoldsUpdate(running: 1, drawing: false, waited: 29 * 60))
        XCTAssertFalse(aiHoldsUpdate(running: 1, drawing: false, waited: 30 * 60))
        XCTAssertFalse(aiHoldsUpdate(running: 0, drawing: false, waited: 0))
        XCTAssertTrue(aiHoldsUpdate(running: 0, drawing: true, waited: 0))
    }

    func testHostSwitchesScopesPreferencesByEnvironmentURL() throws {
        let suite = "com.creatortoolset.mac.tests.switches.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }

        let devA = try XCTUnwrap(URL(string: "http://localhost:3000"))
        let devB = try XCTUnwrap(URL(string: "http://localhost:4000"))
        let prodDefault = try XCTUnwrap(URL(string: "https://app.example.com:443"))
        let prodBare = try XCTUnwrap(URL(string: "https://app.example.com"))

        XCTAssertEqual(HostSwitches.environmentKey(for: devA), "localhost:3000")
        XCTAssertEqual(HostSwitches.environmentKey(for: devB), "localhost:4000")
        XCTAssertEqual(HostSwitches.environmentKey(for: prodDefault), "app.example.com")
        XCTAssertEqual(HostSwitches.environmentKey(for: prodBare), "app.example.com")

        var sw = HostSwitches(defaults: defaults, paired: [])
        sw.set(for: devA, true)
        XCTAssertTrue(sw.aiOn(for: devA))
        XCTAssertFalse(sw.aiOn(for: devB), "different ports on the same host must not share aiOn state")
        XCTAssertTrue(sw.runs(for: devA))
        XCTAssertFalse(sw.runs(for: devB))

        sw.pairFailed.insert(HostSwitches.environmentKey(for: devA))
        XCTAssertFalse(sw.runs(for: devA))
        sw.clearPairFailed(for: devA)
        XCTAssertTrue(sw.runs(for: devA))

        // Legacy bare-host preference is respected until a port-specific setting is saved.
        sw.set("staging.example.com", true)
        let stagingPort = try XCTUnwrap(URL(string: "https://staging.example.com:8443"))
        XCTAssertTrue(sw.aiOn(for: stagingPort))
        sw.set(for: stagingPort, false)
        XCTAssertFalse(sw.aiOn(for: stagingPort))
        XCTAssertTrue(sw.aiOn("staging.example.com"))
        // a sibling port on the same host, with two environments on it, does not inherit the bare-host switch
        let sibling = try XCTUnwrap(URL(string: "https://staging.example.com:9443"))
        XCTAssertTrue(sw.aiOn(for: sibling))
        XCTAssertFalse(sw.aiOn(for: sibling, among: [stagingPort, sibling]))
    }

    func testHostPortScopingIsolatesDeviceVaultLocationAgentsAndWantedRunners() throws {
        let suite = "com.creatortoolset.mac.tests.hostport.\(UUID().uuidString)"
        let isolatedDefaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        let service = "com.creatortoolset.mac.tests.vault.\(UUID().uuidString)"
        let local = try XCTUnwrap(URL(string: "http://127.0.0.1:43128"))
        let tunnel = try XCTUnwrap(URL(string: "http://127.0.0.1:8080"))
        let extraLocalPort = try XCTUnwrap(URL(string: "http://127.0.0.1:9090"))
        let singlePort = try XCTUnwrap(URL(string: "https://tinyacrobatics.example:8443"))
        defer {
            isolatedDefaults.removePersistentDomain(forName: suite)
            for key in ["127.0.0.1", "127.0.0.1:43128", "127.0.0.1:8080", "127.0.0.1:9090", "tinyacrobatics.example", "tinyacrobatics.example:8443"] {
                DeviceVault.remove(for: key, service: service)
            }
        }

        // 1. Separate tokens and device IDs for two servers on the same host with different ports.
        let multiHostList = [local, tunnel, extraLocalPort]
        XCTAssertTrue(DeviceVault.save("tok-local", for: local, service: service))
        XCTAssertTrue(DeviceVault.save("tok-tunnel", for: tunnel, service: service))
        XCTAssertTrue(DeviceVault.save("tok-legacy-bare", for: "127.0.0.1", service: service))
        DeviceVault.setDeviceID("dev-local", for: local, among: multiHostList, defaults: isolatedDefaults)
        DeviceVault.setDeviceID("dev-tunnel", for: tunnel, among: multiHostList, defaults: isolatedDefaults)
        isolatedDefaults.set("dev-legacy-bare", forKey: "deviceID.127.0.0.1")

        XCTAssertEqual(DeviceVault.token(for: local, among: multiHostList, service: service), "tok-local")
        XCTAssertEqual(DeviceVault.token(for: tunnel, among: multiHostList, service: service), "tok-tunnel")
        XCTAssertNil(DeviceVault.token(for: extraLocalPort, among: multiHostList, service: service),
                     "ambiguous multi-port host must not inherit bare-host token")
        XCTAssertEqual(DeviceVault.deviceID(for: local, among: multiHostList, defaults: isolatedDefaults), "dev-local")
        XCTAssertEqual(DeviceVault.deviceID(for: tunnel, among: multiHostList, defaults: isolatedDefaults), "dev-tunnel")
        XCTAssertNil(DeviceVault.deviceID(for: extraLocalPort, among: multiHostList, defaults: isolatedDefaults))
        XCTAssertTrue(DeviceVault.hasToken(forHostKey: "127.0.0.1:8080", service: service))
        XCTAssertFalse(DeviceVault.hasToken(forHostKey: "127.0.0.1:9090", service: service))

        // 2. Unambiguous single-port legacy bare-host entries migrate cleanly to host:port.
        XCTAssertTrue(DeviceVault.save("tok-single", for: "tinyacrobatics.example", service: service))
        isolatedDefaults.set("dev-single", forKey: "deviceID.tinyacrobatics.example")
        DeviceVault.migrateUnambiguousLegacyHosts(for: [singlePort], service: service, defaults: isolatedDefaults)
        XCTAssertNil(DeviceVault.token(for: "tinyacrobatics.example", service: service))
        XCTAssertEqual(DeviceVault.token(for: "tinyacrobatics.example:8443", service: service), "tok-single")
        XCTAssertNil(isolatedDefaults.string(forKey: "deviceID.tinyacrobatics.example"))
        XCTAssertEqual(isolatedDefaults.string(forKey: "deviceID.tinyacrobatics.example:8443"), "dev-single")

        // 3. `isLocalServerHostKey` and `wantedRunnerURLs` distinguish bundled local server from tunneled port on 127.0.0.1.
        XCTAssertTrue(isLocalServerHostKey("127.0.0.1:43128", localURL: local))
        XCTAssertFalse(isLocalServerHostKey("127.0.0.1:8080", localURL: local))
        var sw = HostSwitches(defaults: isolatedDefaults, paired: [])
        sw.set(for: local, true)
        sw.set(for: tunnel, true)
        let whileLocalStopped = wantedRunnerURLs(
            listed: [local, tunnel],
            switches: sw,
            localURL: local,
            localRunning: false,
            token: { DeviceVault.token(for: $0, among: [local, tunnel], service: service) }
        )
        XCTAssertEqual(Set(whileLocalStopped.keys), ["127.0.0.1:8080"])
        let whileLocalRunning = wantedRunnerURLs(
            listed: [local, tunnel],
            switches: sw,
            localURL: local,
            localRunning: true,
            token: { DeviceVault.token(for: $0, among: [local, tunnel], service: service) }
        )
        XCTAssertEqual(Set(whileLocalRunning.keys), ["127.0.0.1:43128", "127.0.0.1:8080"])

        // 4. `LocationAgents` keys agents by host:port and only disables watching on the bundled local server's exact host:port.
        let agents = LocationAgents()
        defer { agents.stopAll() }
        agents.configureForTesting(servers: { [local, tunnel] }, local: { local })
        agents.poke { url, all in DeviceVault.token(for: url, among: all, service: service) }
        XCTAssertEqual(Set(agents.agents.keys), ["127.0.0.1:43128", "127.0.0.1:8080"])
        XCTAssertEqual(agents.agents["127.0.0.1:43128"]?.watching, false)
        XCTAssertEqual(agents.agents["127.0.0.1:8080"]?.watching, true)
    }
}


