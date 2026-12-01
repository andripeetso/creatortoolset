// Google's Antigravity agent server: the program this app's own server downloads into the app's data folder
// (apps/captions/api/lib/antigravity.ts, which writes the layout below), started here for a chat over the Agent Client
// Protocol (AcpRun.swift). runtime/ holds the program, its harness and release.json (version and sizes, written last);
// profile/ is its own settings folder (GEMINI_HOME), with the Google sign-in in antigravity-acp/acp_token.json.
import Foundation

let antigravityRoot = appSupport.appendingPathComponent("antigravity", isDirectory: true)
let antigravityHarnessName = "localharness_external"
let antigravityMissing = "Antigravity is not installed on this Mac. Install it in Settings → Providers"
let antigravitySignedOut = "Antigravity is not signed in on this Mac. Sign in in Settings → Providers"

/// The program a chat starts, the harness beside it, and the version its release.json names (nil for a person's own copy).
struct AntigravityRuntime: Equatable {
    let program: String
    let harness: String
    let version: String?
}

/// A person's own copy (the provider's program path, with its harness beside it), else the copy this app downloaded:
/// release.json and both files at the sizes it names, so a half-finished download is none. Nil when neither is there.
func antigravityRuntime(custom: String = "", root: URL = antigravityRoot) -> AntigravityRuntime? {
    let fm = FileManager.default
    if !custom.isEmpty {
        guard let program = which(custom) else { return nil }
        let harness = URL(fileURLWithPath: program).resolvingSymlinksInPath().deletingLastPathComponent()
            .appendingPathComponent(antigravityHarnessName).path
        return fm.isExecutableFile(atPath: harness) ? AntigravityRuntime(program: program, harness: harness, version: nil) : nil
    }
    let dir = root.appendingPathComponent("runtime", isDirectory: true)
    guard let data = try? Data(contentsOf: dir.appendingPathComponent("release.json")),
          let record = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
          let version = record["version"] as? String,
          let files = record["files"] as? [[String: Any]], files.count == 2 else { return nil }
    var paths: [String] = []
    for file in files {
        guard let name = file["name"] as? String, !name.contains("/"), let bytes = file["bytes"] as? Int else { return nil }
        let path = dir.appendingPathComponent(name).path
        let size = ((try? fm.attributesOfItem(atPath: path))?[.size] as? NSNumber)?.intValue
        guard size == bytes, fm.isExecutableFile(atPath: path) else { return nil }
        paths.append(path)
    }
    return AntigravityRuntime(program: paths[0], harness: paths[1], version: version)
}

/// Signed in: the token its Google sign-in saved is in the profile (existence only; the program reads its own file).
func antigravitySignedIn(root: URL = antigravityRoot) -> Bool {
    FileManager.default.fileExists(atPath: root.appendingPathComponent("profile/antigravity-acp/acp_token.json").path)
}

/// The settings a run starts with: its profile folder, the harness, its token in a file (no Keychain prompt), and a
/// browser that opens nothing. A chat never opens a sign-in page by itself; a run whose sign-in is gone fails with
/// "Authentication required" instead. Only the Sign in button opens Google's page (antigravitySignIn).
func antigravityEnv(_ runtime: AntigravityRuntime, root: URL = antigravityRoot, browser: Bool = false) -> [String: String] {
    var env = ["GEMINI_HOME": root.appendingPathComponent("profile").path, "ANTIGRAVITY_HARNESS_PATH": runtime.harness,
               "AGY_ACP_FORCE_FILE_STORAGE": "1", "PYTHONUNBUFFERED": "1"]
    if !browser { env["BROWSER"] = "/usr/bin/true" }
    return env
}

private struct AntigravityModelCache {
    let version: String
    let tokenMtime: Double
    let at: Double
    let models: [String]
}

private let antigravityModelsTtlMs: Double = 5 * 60_000
private let antigravityModelsFailBackoffMs: Double = 60_000
private let antigravityModelsLock = NSLock()
private var antigravityModelsMemory: [String: AntigravityModelCache] = [:]
private var antigravityModelsFailedAt: [String: Double] = [:]
private var antigravityModelsInflight: [String: DispatchGroup] = [:]

private func antigravityTokenMtimeMs(root: URL) -> Double? {
    let path = root.appendingPathComponent("profile/antigravity-acp/acp_token.json").path
    guard let mtime = (try? FileManager.default.attributesOfItem(atPath: path))?[.modificationDate] as? Date else { return nil }
    return mtime.timeIntervalSince1970 * 1000
}

private func sameMtimeMs(_ a: Double, _ b: Double) -> Bool { abs(a - b) < 2 }

private func readAntigravityModelsFile(root: URL) -> AntigravityModelCache? {
    guard let data = try? Data(contentsOf: root.appendingPathComponent("models.json")),
          let raw = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
          let list = raw["models"] as? [String],
          let tokenMtime = (raw["tokenMtime"] as? NSNumber)?.doubleValue,
          let at = (raw["at"] as? NSNumber)?.doubleValue else { return nil }
    let models = list.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
    let version = raw["version"] as? String ?? ""
    return AntigravityModelCache(version: version, tokenMtime: tokenMtime, at: at, models: models)
}

private func cachedAntigravityModels(root: URL, tokenMtime: Double, freshVersion: String? = nil, nowMs: Double = Date().timeIntervalSince1970 * 1000) -> AntigravityModelCache? {
    let key = root.path
    let mem = antigravityModelsLock.withLock { antigravityModelsMemory[key] }
    let memValid = mem.map { sameMtimeMs($0.tokenMtime, tokenMtime) && !$0.models.isEmpty } ?? false
    let memFresh = memValid && (freshVersion == nil || (mem!.version == freshVersion && nowMs - mem!.at < antigravityModelsTtlMs))
    if !memFresh, let disk = readAntigravityModelsFile(root: root),
       sameMtimeMs(disk.tokenMtime, tokenMtime), !disk.models.isEmpty,
       !memValid || disk.at > mem!.at {
        antigravityModelsLock.withLock {
            antigravityModelsMemory[key] = disk
            antigravityModelsFailedAt.removeValue(forKey: key)
        }
        return disk
    }
    return memValid ? mem : nil
}

private func writeAntigravityModelsCache(_ entry: AntigravityModelCache, root: URL) {
    let key = root.path
    antigravityModelsLock.withLock {
        antigravityModelsMemory[key] = entry
        antigravityModelsFailedAt.removeValue(forKey: key)
    }
    let body: [String: Any] = [
        "version": entry.version,
        "tokenMtime": entry.tokenMtime,
        "at": entry.at,
        "models": entry.models,
    ]
    if let data = try? JSONSerialization.data(withJSONObject: body) {
        try? FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        try? (data + Data("\n".utf8)).write(to: root.appendingPathComponent("models.json"), options: .atomic)
    }
}

/// Records the live model ids observed from a real Antigravity session or sign-in so reports reuse them without probing.
func recordAntigravityModels(_ models: [String], root: URL = antigravityRoot) {
    guard !models.isEmpty, let tokenMtime = antigravityTokenMtimeMs(root: root) else { return }
    let version = antigravityRuntime(root: root)?.version ?? ""
    let entry = AntigravityModelCache(version: version, tokenMtime: tokenMtime, at: Date().timeIntervalSince1970 * 1000, models: models)
    writeAntigravityModelsCache(entry, root: root)
}

/// Live model ids advertised by Antigravity for the signed-in Google account. Cached 5 min in memory and in
/// `<root>/models.json` keyed on `acp_token.json` mtime and runtime version; concurrent probes share one run and
/// failures back off 60 s. With `probe: false`, returns only cached models.
func antigravityModels(root: URL = antigravityRoot, force: Bool = false, probe: Bool = true) -> [String] {
    guard let tokenMtime = antigravityTokenMtimeMs(root: root),
          let runtime = antigravityRuntime(root: root) else { return [] }
    let version = runtime.version ?? ""
    let key = root.path
    let nowMs = Date().timeIntervalSince1970 * 1000
    let hit = cachedAntigravityModels(root: root, tokenMtime: tokenMtime, freshVersion: probe ? version : nil, nowMs: nowMs)
    if let hit, !probe || (!force && hit.version == version && nowMs - hit.at < antigravityModelsTtlMs) {
        return hit.models
    }
    guard probe else { return [] }
    if !force, let failedAt = antigravityModelsLock.withLock({ antigravityModelsFailedAt[key] }), nowMs - failedAt < antigravityModelsFailBackoffMs {
        return hit?.models ?? []
    }
    let waitGroup: DispatchGroup? = antigravityModelsLock.withLock {
        if let existing = antigravityModelsInflight[key] { return existing }
        let g = DispatchGroup()
        g.enter()
        antigravityModelsInflight[key] = g
        return nil
    }
    if let waitGroup {
        waitGroup.wait()
        return cachedAntigravityModels(root: root, tokenMtime: tokenMtime)?.models ?? []
    }
    defer {
        let g = antigravityModelsLock.withLock { antigravityModelsInflight.removeValue(forKey: key) }
        g?.leave()
    }
    let profile = root.appendingPathComponent("profile", isDirectory: true)
    let env = driverEnv(base: ProcessInfo.processInfo.environment).merging(antigravityEnv(runtime, root: root, browser: false)) { _, own in own }
    guard let run = try? AcpRun(command: AcpCommand(executable: runtime.program, arguments: [], cwd: profile, environment: env)) else {
        antigravityModelsLock.withLock { antigravityModelsFailedAt[key] = Date().timeIntervalSince1970 * 1000 }
        return hit?.models ?? []
    }
    defer { run.close() }
    if let models = try? run.listModels(timeout: 15), !models.isEmpty {
        writeAntigravityModelsCache(AntigravityModelCache(version: version, tokenMtime: tokenMtime, at: Date().timeIntervalSince1970 * 1000, models: models), root: root)
        return models
    }
    antigravityModelsLock.withLock { antigravityModelsFailedAt[key] = Date().timeIntervalSince1970 * 1000 }
    return hit?.models ?? []
}

/// The provider page's Sign in button on this Mac (Shell.signIn): the program is asked to sign in with a Google account
/// (`authenticate`, oauth-personal), opens Google's page in the default browser and waits for it there, five minutes at
/// most; the answer saves the token. The settings file names the Google account as the way in, so a chat needs no sign-in
/// step after this. One at a time: a new press stops the last.
final class AntigravityLogin {
    private var run: AcpRun?

    func start(root: URL = antigravityRoot, custom: String = "", onDone: (@Sendable () -> Void)? = nil) {
        run?.close()
        guard let runtime = antigravityRuntime(custom: custom, root: root) else { return AppLog.write("sign in: \(antigravityMissing)") }
        let settings = root.appendingPathComponent("profile/antigravity-acp", isDirectory: true)
        do {
            try FileManager.default.createDirectory(at: settings, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
            try Data(#"{"auth":{"type":"oauth-personal"}}"#.utf8).write(to: settings.appendingPathComponent("settings.json"))
            var env = driverEnv(base: ProcessInfo.processInfo.environment).merging(antigravityEnv(runtime, root: root, browser: true)) { _, own in own }
            env["BROWSER"] = nil
            let run = try AcpRun(command: AcpCommand(executable: runtime.program, arguments: [], cwd: root, environment: env))
            self.run = run
            Thread {
                do {
                    try run.signIn(method: "oauth-personal", timeout: 5 * 60)
                    if let models = try? run.listModels(timeout: 15), !models.isEmpty {
                        recordAntigravityModels(models, root: root)
                    }
                    onDone?()
                } catch {
                    AppLog.write("sign in: antigravity \(error)")
                }
                run.close()
            }.start()
        } catch {
            AppLog.write("sign in: antigravity did not start (\(error.localizedDescription))")
        }
    }
}
