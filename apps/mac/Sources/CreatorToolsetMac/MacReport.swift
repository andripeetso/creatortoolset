// What this Mac reports to the site (the Mac relay report; MacReport in apps/captions/contracts/providers.ts):
// the coding CLIs it finds and their versions, its Claude and Codex config folders, and its disks. Read only. Every function takes the home folder so the tests can use a temp one.
import DiskArbitration
import Foundation

/// Every driver the report lists, in contracts/providers.ts order.
let reportDrivers: [(id: String, label: String)] = [
    ("codex", "Codex"), ("claude", "Claude"), ("cursor", "Cursor"), ("grok", "Grok"), ("gemini", "Gemini"), ("opencode", "OpenCode"),
    ("antigravity", "Antigravity"), ("musecode", "Muse Code"), ("pi", "Pi"),
]

/// Where each CLI may be (the Mac relay BINARIES): the official install on PATH or in the usual folders below.
/// Claude is the `claude` command-line tool its owner installed and signed in to, never a copy inside another app.
/// Codex also counts the copy the ChatGPT app carries (OpenAI's own program, the same sign-in in ~/.codex): a person
/// with the ChatGPT app connects with no download, and the newest copy runs (binary()).
let chatGPTAppCodex = "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex"
/// The Gemini CLI setup's Connect installs: beside this app's own Node.js (the server's api/lib/local-ai.ts installGemini),
/// so the Node script finds its node in the folder put first on its PATH (withBinaryOnPath).
let appGemini = appSupport.appendingPathComponent("node/bin/gemini").path
let driverBinaries: [String: [String]] = [
    "claude": ["claude"], "codex": ["codex", "/opt/homebrew/bin/codex", chatGPTAppCodex], "grok": ["grok", "~/.grok/bin/grok"], "gemini": ["gemini", "/opt/homebrew/bin/gemini", appGemini],
    "cursor": ["cursor-agent"],
    "opencode": ["opencode", "~/.opencode/bin/opencode"], "musecode": ["muse"], "pi": ["pi"],
]

/// The folders a GUI app's PATH leaves out (launchd's PATH is short).
private let extraBinDirs = ["/opt/homebrew/bin", "/usr/local/bin", "~/.local/bin", "/usr/bin", "/bin"]

/// The PATH a login shell gives (zsh -lic also reads .zshrc, where nvm is set up). nil when the shell says nothing
/// usable. A Finder-launched app does not inherit the Terminal's PATH, so this is how a CLI under nvm is found.
/// Cached for a minute by default; pass `fresh: true` for a report that must bypass the cache and re-read PATH now.
private var shellPathCache: (value: String?, at: Date)?
private let shellPathLock = NSLock()
func loginShellPath(now: Date = Date(), fresh: Bool = false, read: (() -> String?)? = nil) -> String? {
    if !fresh, let cache = shellPathLock.withLock({ shellPathCache }), shellPathFresh(readAt: cache.at, now: now) { return cache.value }
    let value: String? = if let read {
        read()
    } else {
        runQuick("/bin/zsh", ["-lic", "echo $PATH"], seconds: 5).flatMap(pathFromShellOutput)
    }
    shellPathLock.withLock { shellPathCache = (value, now) }
    return value
}

func resetShellPathCache() {
    shellPathLock.withLock { shellPathCache = nil }
}

/// True while a login-shell PATH read is still within a minute.
func shellPathFresh(readAt: Date, now: Date) -> Bool { now.timeIntervalSince(readAt) < 60 }

/// The login shell's PATH from its output: the last line that starts with "/" (.zshrc may print other lines first).
func pathFromShellOutput(_ text: String) -> String? {
    text.split(separator: "\n").map { $0.trimmingCharacters(in: .whitespaces) }.last(where: { $0.hasPrefix("/") })
}

/// The newest Node version's bin folder under nvm, or nil (nvm's folder is not on a GUI app's PATH).
func newestNvmBin() -> String? {
    let root = ("~/.nvm/versions/node" as NSString).expandingTildeInPath
    let versions = ((try? FileManager.default.contentsOfDirectory(atPath: root)) ?? []).sorted { $0.localizedStandardCompare($1) == .orderedAscending }
    return versions.last.map { (root as NSString).appendingPathComponent($0 + "/bin") }
}

/// Where a CLI may be, in order: the login shell's PATH, this process's PATH, the usual folders, the newest nvm Node.
func searchDirs() -> [String] {
    let shell = (loginShellPath() ?? "").split(separator: ":").map(String.init)
    let own = (ProcessInfo.processInfo.environment["PATH"] ?? "").split(separator: ":").map(String.init)
    return shell + own + extraBinDirs.map { ($0 as NSString).expandingTildeInPath } + [newestNvmBin()].compactMap { $0 }
}

/// The first executable named `name` in searchDirs() (`name` may be a path, with ~). Each call checks the folders again,
/// so a CLI installed or removed while the app runs is seen on the next report.
func which(_ name: String) -> String? {
    let expanded = (name as NSString).expandingTildeInPath
    if expanded.hasPrefix("/") {
        return FileManager.default.isExecutableFile(atPath: expanded) ? expanded : nil
    }
    for dir in searchDirs() {
        let candidate = (dir as NSString).appendingPathComponent(name)
        if FileManager.default.isExecutableFile(atPath: candidate) { return candidate }
    }
    return nil
}

/// This app's own programs that a CLI's tools run by name (ct-designer: the Designer's engine from a shell,
/// apps/designer-native), when this app has them.
func ownHelpersDir(bundle: Bundle = .main) -> String? {
    let dir = bundle.bundleURL.appendingPathComponent("Contents/Helpers").path
    return FileManager.default.fileExists(atPath: dir) ? dir : nil
}

/// The environment for a CLI run: the CLI's own folder first on PATH, so a Node script beside it (nvm) finds its own
/// node, and this app's own programs last, so they are found by name and shadow nothing of the person's.
func withBinaryOnPath(_ env: [String: String], binary path: String, helpers: String? = ownHelpersDir()) -> [String: String] {
    var out = env
    if path.contains("/") { out["PATH"] = (path as NSString).deletingLastPathComponent + ":" + (env["PATH"] ?? "") }
    if let helpers { out["PATH"] = (out["PATH"].map { $0.isEmpty ? "" : $0 + ":" } ?? "") + helpers }
    return out
}

/// Every executable named `name` in searchDirs(), in that order, each real file once (a folder listed twice, a symlink).
func whichAll(_ name: String) -> [String] {
    let expanded = (name as NSString).expandingTildeInPath
    let candidates = expanded.hasPrefix("/") ? [expanded] : searchDirs().map { ($0 as NSString).appendingPathComponent(name) }
    var seen = Set<String>()
    return candidates.filter { FileManager.default.isExecutableFile(atPath: $0) && seen.insert(URL(fileURLWithPath: $0).resolvingSymlinksInPath().path).inserted }
}

/// The version numbers in a `--version` line ("codex-cli 0.39.0" → [0, 39, 0]); [] when it names none.
func versionNumbers(_ text: String) -> [Int] {
    guard let range = text.range(of: #"\d+(\.\d+)+"#, options: .regularExpression) else { return [] }
    return text[range].split(separator: ".").compactMap { Int($0) }
}

/// A CLI copy's parsed version numbers, backed by the mtime-cached string probe below.
func cliVersion(_ path: String) -> [Int] {
    versionNumbers(cliVersion(path) ?? "")
}

/// The newest of several copies, by version; the first found wins a tie (and when no copy names a version).
func newest(_ paths: [String], version: (String) -> [Int] = cliVersion) -> String? {
    guard paths.count > 1 else { return paths.first }
    var best = (path: paths[0], version: version(paths[0]))
    for path in paths.dropFirst() {
        let v = version(path)
        if v.lexicographicallyPrecedes(best.version) || v == best.version { continue }
        best = (path, v)
    }
    return best.path
}

/// A driver's CLI on this Mac (the Mac relay binary()). With more than one copy on the Mac (an old Homebrew Codex
/// beside the one this app installed in ~/.local/bin), the newest runs: today's models refuse an old Codex.
func binary(_ driver: String, home: URL) -> String? {
    var seen = Set<String>()
    let copies = (driverBinaries[driver] ?? []).flatMap(whichAll).filter { seen.insert($0).inserted }
    return newest(copies)
}

/// `<bin> <args>`'s output (stdout, else stderr), or nil when it can't start or runs past `seconds`.
func runQuick(_ path: String, _ args: [String], seconds: Double) -> String? {
    runResult(path, args, seconds: seconds)?.text
}

/// The same, with how it ended: status 0 is success (installInAI needs to know a command worked, not only what it said).
func runResult(_ path: String, _ args: [String], seconds: Double) -> (status: Int32, text: String)? {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: path)
    process.arguments = args
    process.environment = withBinaryOnPath(ProcessInfo.processInfo.environment, binary: path)
    let out = Pipe()
    let err = Pipe()
    defer { try? out.fileHandleForReading.close(); try? err.fileHandleForReading.close() }  // macOS leaves a pipe's read end open after the run: close it, or every run leaks one
    process.standardOutput = out
    process.standardError = err
    process.standardInput = FileHandle.nullDevice
    do { try process.run() } catch { return nil }
    let deadline = Date().addingTimeInterval(seconds)
    while process.isRunning && Date() < deadline { Thread.sleep(forTimeInterval: 0.02) }
    if process.isRunning {
        process.terminate()
        return nil
    }
    let text = String(decoding: out.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
    return (process.terminationStatus, text.isEmpty ? String(decoding: err.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self) : text)
}

/// The first line of `<bin> --version`, 5 s at most (the Mac relay version()), cached per real file path and mtime.
private var versionStringCache: [String: (changed: Date?, value: String?)] = [:]
private let versionStringLock = NSLock()
func cliVersion(_ path: String) -> String? {
    let real = URL(fileURLWithPath: path).resolvingSymlinksInPath().path
    let changed = (try? FileManager.default.attributesOfItem(atPath: real))?[.modificationDate] as? Date
    if let hit = versionStringLock.withLock({ versionStringCache[real] }), hit.changed == changed { return hit.value }
    let value: String? = runQuick(path, ["--version"], seconds: 5)
        .flatMap { $0.split(separator: "\n", omittingEmptySubsequences: true).first }
        .map { String($0.trimmingCharacters(in: .whitespaces).prefix(120)) }
    if value != nil { versionStringLock.withLock { versionStringCache[real] = (changed, value) } }
    return value
}

/// What a CLI says about its own sign-in (`claude auth status --json`, `codex login status`): signed in, and the plan
/// when it says one (Claude's subscriptionType and planTier; Codex never says). Never read from the CLI's files.
func signInFrom(driver: String, output: String) -> (signedIn: Bool, plan: String?)? {
    switch driver {
    case "claude":
        guard let data = output.data(using: .utf8), let o = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return nil }
        let plan = [o["subscriptionType"], o["planTier"]].compactMap { $0 as? String }.filter { !$0.isEmpty }.joined(separator: " ")
        return (o["loggedIn"] as? Bool ?? false, plan.isEmpty ? nil : String(plan.prefix(80)))
    case "codex":
        return (output.localizedCaseInsensitiveContains("logged in") && !output.localizedCaseInsensitiveContains("not logged in"), nil)
    case "musecode":   // `muse usage --json`: "not logged in: run `muse login` first" signed out; the plan's allowance (its tier) signed in
        if output.localizedCaseInsensitiveContains("not logged in") { return (false, nil) }
        guard let data = output.data(using: .utf8), let o = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return nil }
        return (true, (o["tier"] as? String).flatMap { $0.isEmpty ? nil : String($0.prefix(80)) })
    default:
        return nil
    }
}

private let signInArgs: [String: [String]] = ["claude": ["auth", "status", "--json"], "codex": ["login", "status"], "musecode": ["usage", "--json"]]

/// Rich Codex models from `<home>/models_cache.json`: `list`-visible entries ordered by priority, with display_name and efforts.
func codexModelInfo(home: URL) -> [[String: Any]] {
    guard let obj = jsonObject(home.appendingPathComponent("models_cache.json")),
          let list = obj["models"] as? [[String: Any]] else { return [] }
    let explicitEfforts: Set<String> = ["low", "medium", "high", "xhigh", "max"]
    let visible = list.compactMap { m -> (row: [String: Any], slug: String, priority: Double)? in
        guard (m["visibility"] as? String) == "list",
              let raw = m["slug"] as? String else { return nil }
        let slug = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !slug.isEmpty else { return nil }
        let priority = (m["priority"] as? NSNumber)?.doubleValue ?? 0
        var row: [String: Any] = ["id": slug]
        if let dn = (m["display_name"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !dn.isEmpty {
            row["name"] = String(dn.prefix(80))
        }
        if let levels = m["supported_reasoning_levels"] as? [Any] {
            var seenE = Set<String>()
            var efforts: [String] = []
            for x in levels {
                let rawE = (x as? String) ?? ((x as? [String: Any])?["effort"] as? String) ?? ""
                let e = rawE.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                if explicitEfforts.contains(e), seenE.insert(e).inserted { efforts.append(e) }
            }
            row["efforts"] = efforts
        }
        return (row, slug, priority)
    }
    var seen = Set<String>()
    return visible.sorted { $0.priority < $1.priority }.compactMap { seen.insert($0.slug).inserted ? $0.row : nil }
}

/// Codex's live model list from `<home>/models_cache.json`: `list`-visible slugs ordered by priority.
func codexModels(home: URL) -> [String] {
    codexModelInfo(home: home).compactMap { $0["id"] as? String }
}

/// Rich model metadata from Claude Code's `initialize` control response (`response.models`).
func parseClaudeInitModelInfo(_ list: Any?) -> [[String: Any]] {
    guard let entries = list as? [[String: Any]] else { return [] }
    let explicitEfforts: Set<String> = ["low", "medium", "high", "xhigh", "max"]
    var seen = Set<String>()
    var out: [[String: Any]] = []
    func add(_ raw: String, entry m: [String: Any]) {
        let s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !s.isEmpty, s != "default", seen.insert(s).inserted else { return }
        var row: [String: Any] = ["id": s]
        if let dn = (m["displayName"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
           !dn.isEmpty, dn.range(of: #"^(default|opus|sonnet|haiku|recommended)"#, options: [.regularExpression, .caseInsensitive]) == nil {
            row["name"] = String(dn.prefix(80))
        }
        if let supports = m["supportsEffort"] as? Bool, !supports {
            row["efforts"] = [String]()
        } else if let levels = m["supportedEffortLevels"] as? [String] {
            var seenE = Set<String>()
            var efforts: [String] = []
            for rawE in levels {
                let e = rawE.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                let mapped = (e == "extra_high" || e == "extra-high") ? "xhigh" : e
                if explicitEfforts.contains(mapped), seenE.insert(mapped).inserted { efforts.append(mapped) }
            }
            if !efforts.isEmpty { row["efforts"] = efforts }
        }
        out.append(row)
    }
    for m in entries {
        let val = (m["value"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let res = (m["resolvedModel"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if !val.isEmpty && !res.isEmpty && (val == "default" || val != res) { add(res, entry: m) }
    }
    if !out.isEmpty { return out }
    for m in entries {
        let res = (m["resolvedModel"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let val = (m["value"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        add(res.isEmpty ? val : res, entry: m)
    }
    return out
}

/// Model ids from Claude Code's `initialize` control response (`response.models`).
func parseClaudeInitModels(_ list: Any?) -> [String] {
    parseClaudeInitModelInfo(list).compactMap { $0["id"] as? String }
}

private let claudeModelsTtl: TimeInterval = 5 * 60
private let claudeModelsFailBackoff: TimeInterval = 60
private let claudeModelsLock = NSLock()
private var claudeModelsCache: [String: (changed: Date?, at: Date, info: [[String: Any]])] = [:]
private var claudeModelsFailedAt: [String: Date] = [:]
private var claudeModelsInflight: [String: DispatchGroup] = [:]

/// Queries Claude Code's `initialize` control handshake for the account's live models (0 tokens, ~0.2 s), cached 5 min
/// per (binary, home). Concurrent probes share one run and failures back off 60 s. With `probe: false`, returns only cached models.
func claudeModelInfo(binary path: String, home: URL? = nil, probe: Bool = true, fresh: Bool = false) -> [[String: Any]] {
    let real = URL(fileURLWithPath: path).resolvingSymlinksInPath().path
    let changed = (try? FileManager.default.attributesOfItem(atPath: real))?[.modificationDate] as? Date
    let key = "\(real)\0\(home?.path ?? "")"
    let now = Date()
    let hit = claudeModelsLock.withLock { claudeModelsCache[key] }
    if !fresh, let hit, hit.changed == changed, !hit.info.isEmpty {
        if !probe || now.timeIntervalSince(hit.at) < claudeModelsTtl { return hit.info }
    }
    guard probe else { return hit.flatMap { $0.changed == changed ? $0.info : nil } ?? [] }
    if !fresh, let failedAt = claudeModelsLock.withLock({ claudeModelsFailedAt[key] }), now.timeIntervalSince(failedAt) < claudeModelsFailBackoff {
        return hit.flatMap { $0.changed == changed ? $0.info : nil } ?? []
    }
    let waitGroup: DispatchGroup? = claudeModelsLock.withLock {
        if let existing = claudeModelsInflight[key] { return existing }
        let g = DispatchGroup()
        g.enter()
        claudeModelsInflight[key] = g
        return nil
    }
    if let waitGroup {
        waitGroup.wait()
        let freshHit = claudeModelsLock.withLock { claudeModelsCache[key] }
        return freshHit.flatMap { $0.changed == changed ? $0.info : nil } ?? []
    }
    defer {
        let g = claudeModelsLock.withLock { claudeModelsInflight.removeValue(forKey: key) }
        g?.leave()
    }
    let info = probeClaudeModelInfo(binary: path, home: home)
    if !info.isEmpty {
        claudeModelsLock.withLock {
            claudeModelsCache[key] = (changed, Date(), info)
            claudeModelsFailedAt.removeValue(forKey: key)
        }
        return info
    }
    claudeModelsLock.withLock { claudeModelsFailedAt[key] = Date() }
    return hit.flatMap { $0.changed == changed ? $0.info : nil } ?? []
}

func claudeModels(binary path: String, home: URL? = nil, probe: Bool = true) -> [String] {
    claudeModelInfo(binary: path, home: home, probe: probe).compactMap { $0["id"] as? String }
}

private func probeClaudeModelInfo(binary path: String, home: URL?) -> [[String: Any]] {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: path)
    process.arguments = ["--print", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--setting-sources", ""]
    var env = claudeEnv(base: withBinaryOnPath(ProcessInfo.processInfo.environment, binary: path), home: home?.path ?? "")
    env["CLAUDECODE"] = nil
    process.environment = env
    let input = Pipe()
    let output = Pipe()
    process.standardInput = input
    process.standardOutput = output
    process.standardError = FileHandle.nullDevice
    signal(SIGPIPE, SIG_IGN)
    do { try process.run() } catch { return [] }

    let done = DispatchSemaphore(value: 0)
    let boxLock = NSLock()
    var found: [[String: Any]] = []
    Thread {
        let reader = output.fileHandleForReading
        defer { try? reader.close() }  // macOS leaves a pipe's read end open after the run: close it, or every run leaks one
        var buf = Data()
        var signalled = false
        while true {
            let chunk = reader.availableData
            if chunk.isEmpty { break }
            buf.append(chunk)
            while let nl = buf.firstIndex(of: 0x0A) {
                let line = Data(buf[buf.startIndex..<nl])
                buf.removeSubrange(buf.startIndex...nl)
                guard let msg = (try? JSONSerialization.jsonObject(with: line)) as? [String: Any],
                      (msg["type"] as? String) == "control_response",
                      let resp = msg["response"] as? [String: Any],
                      (resp["request_id"] as? String) == "ct-models",
                      let inner = resp["response"] as? [String: Any] else { continue }
                let info = parseClaudeInitModelInfo(inner["models"])
                boxLock.withLock { found = info }
                signalled = true
                done.signal()
                return
            }
        }
        if !signalled { done.signal() }
    }.start()

    let req = #"{"type":"control_request","request_id":"ct-models","request":{"subtype":"initialize"}}"# + "\n"
    try? input.fileHandleForWriting.write(contentsOf: Data(req.utf8))
    _ = done.wait(timeout: .now() + 8)
    try? input.fileHandleForWriting.close()
    if process.isRunning { process.terminate() }
    return boxLock.withLock { found }
}

/// Parses newline-separated `provider/model` slugs from `opencode models` output, stripping ANSI escapes and deduplicating.
func parseOpencodeModels(_ output: String) -> [String] {
    let clean = output.replacingOccurrences(of: #"\x1B\[[0-9;]*[A-Za-z]"#, with: "", options: .regularExpression)
    let valid = #"^[A-Za-z0-9._/:-]{1,80}$"#
    var seen = Set<String>()
    var out: [String] = []
    for raw in clean.split(whereSeparator: \.isNewline) {
        let s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !s.isEmpty, s.range(of: valid, options: .regularExpression) != nil, seen.insert(s).inserted else { continue }
        out.append(s)
        if out.count >= 200 { break }
    }
    return out
}

private let opencodeModelsTtl: TimeInterval = 5 * 60
private let opencodeModelsFailBackoff: TimeInterval = 60
private let opencodeModelsLock = NSLock()
private var opencodeModelsCache: [String: (changed: Date?, at: Date, info: [[String: Any]])] = [:]
private var opencodeModelsFailedAt: [String: Date] = [:]
private var opencodeModelsInflight: [String: DispatchGroup] = [:]

func resetOpencodeModelsCache() {
    opencodeModelsLock.withLock {
        opencodeModelsCache.removeAll()
        opencodeModelsFailedAt.removeAll()
    }
}

/// Records rich OpenCode models learned from an ACP session so the next report carries them without an extra probe.
func recordOpencodeModelCatalog(binary path: String, info: [[String: Any]]) {
    guard !info.isEmpty else { return }
    let real = URL(fileURLWithPath: path).resolvingSymlinksInPath().path
    let changed = (try? FileManager.default.attributesOfItem(atPath: real))?[.modificationDate] as? Date
    opencodeModelsLock.withLock {
        opencodeModelsCache[real] = (changed, Date(), info)
        opencodeModelsFailedAt.removeValue(forKey: real)
    }
}

/// Records live OpenCode model ids learned from an ACP session so the next report carries them without an extra probe.
func recordOpencodeModels(binary path: String, models: [String]) {
    let clean = parseOpencodeModels(models.joined(separator: "\n"))
    guard !clean.isEmpty else { return }
    recordOpencodeModelCatalog(binary: path, info: clean.map { ["id": $0] })
}

/// Queries OpenCode's live model catalog (`opencode acp` `session/new` for real names, sub-providers, efforts & modes,
/// falling back to `opencode models`). Cached 5 min per binary, deduplicated across concurrent callers, 60 s fail backoff.
func opencodeModelCatalog(binary path: String, probe: Bool = true, fresh: Bool = false) -> [[String: Any]] {
    let real = URL(fileURLWithPath: path).resolvingSymlinksInPath().path
    let changed = (try? FileManager.default.attributesOfItem(atPath: real))?[.modificationDate] as? Date
    let now = Date()
    let hit = opencodeModelsLock.withLock { opencodeModelsCache[real] }
    if !fresh, let hit, hit.changed == changed, !hit.info.isEmpty {
        if !probe || now.timeIntervalSince(hit.at) < opencodeModelsTtl { return hit.info }
    }
    guard probe else { return hit.flatMap { $0.changed == changed ? $0.info : nil } ?? [] }
    if !fresh, let failedAt = opencodeModelsLock.withLock({ opencodeModelsFailedAt[real] }), now.timeIntervalSince(failedAt) < opencodeModelsFailBackoff {
        return hit.flatMap { $0.changed == changed ? $0.info : nil } ?? []
    }
    let waitGroup: DispatchGroup? = opencodeModelsLock.withLock {
        if let existing = opencodeModelsInflight[real] { return existing }
        let g = DispatchGroup()
        g.enter()
        opencodeModelsInflight[real] = g
        return nil
    }
    if let waitGroup {
        waitGroup.wait()
        let freshHit = opencodeModelsLock.withLock { opencodeModelsCache[real] }
        return freshHit.flatMap { $0.changed == changed ? $0.info : nil } ?? []
    }
    defer {
        let g = opencodeModelsLock.withLock { opencodeModelsInflight.removeValue(forKey: real) }
        g?.leave()
    }
    let info = probeOpencodeCatalog(binary: path)
    if !info.isEmpty {
        opencodeModelsLock.withLock {
            opencodeModelsCache[real] = (changed, Date(), info)
            opencodeModelsFailedAt.removeValue(forKey: real)
        }
        return info
    }
    opencodeModelsLock.withLock { opencodeModelsFailedAt[real] = Date() }
    return hit.flatMap { $0.changed == changed ? $0.info : nil } ?? []
}

func opencodeModels(binary path: String, probe: Bool = true) -> [String] {
    opencodeModelCatalog(binary: path, probe: probe).compactMap { $0["id"] as? String }
}

private func probeOpencodeCatalog(binary path: String) -> [[String: Any]] {
    let env = withBinaryOnPath(ProcessInfo.processInfo.environment, binary: path)
    if let run = try? AcpRun(command: AcpCommand(executable: path, arguments: ["acp"], cwd: FileManager.default.temporaryDirectory, environment: env)) {
        defer { run.close() }
        if let catalog = try? run.listCatalog(timeout: 6), !catalog.modelInfo.isEmpty {
            return catalog.modelInfo
        }
    }
    return probeOpencodeModels(binary: path).map { ["id": $0] }
}

private let acpDriverCatalogLock = NSLock()
private var acpDriverCatalogCache: [String: (at: Date, info: [[String: Any]])] = [:]
private var acpDriverCatalogFailedAt: [String: Date] = [:]
private var acpDriverCatalogInflight: [String: DispatchGroup] = [:]

func recordAcpDriverCatalog(driver: String, binary path: String, info: [[String: Any]]) {
    guard !info.isEmpty else { return }
    let key = "\(driver)\0\(URL(fileURLWithPath: path).resolvingSymlinksInPath().path)"
    acpDriverCatalogLock.withLock {
        acpDriverCatalogCache[key] = (Date(), info)
        acpDriverCatalogFailedAt.removeValue(forKey: key)
    }
}

/// Probes an ACP driver (`cursor`) via `initialize` + `session/new` (5-min cached, concurrent probes deduplicated, 60 s failure backoff).
func acpDriverCatalog(driver: String, binary path: String, args: [String], probe: Bool = true, fresh: Bool = false) -> [[String: Any]] {
    let key = "\(driver)\0\(URL(fileURLWithPath: path).resolvingSymlinksInPath().path)"
    let now = Date()
    let hit = acpDriverCatalogLock.withLock { acpDriverCatalogCache[key] }
    if !fresh, let hit, !hit.info.isEmpty, !probe || now.timeIntervalSince(hit.at) < opencodeModelsTtl { return hit.info }
    guard probe else { return hit?.info ?? [] }
    if !fresh, let failedAt = acpDriverCatalogLock.withLock({ acpDriverCatalogFailedAt[key] }), now.timeIntervalSince(failedAt) < opencodeModelsFailBackoff {
        return hit?.info ?? []
    }
    let waitGroup: DispatchGroup? = acpDriverCatalogLock.withLock {
        if let existing = acpDriverCatalogInflight[key] { return existing }
        let g = DispatchGroup()
        g.enter()
        acpDriverCatalogInflight[key] = g
        return nil
    }
    if let waitGroup {
        waitGroup.wait()
        return acpDriverCatalogLock.withLock { acpDriverCatalogCache[key]?.info } ?? []
    }
    defer {
        let g = acpDriverCatalogLock.withLock { acpDriverCatalogInflight.removeValue(forKey: key) }
        g?.leave()
    }
    let env = withBinaryOnPath(ProcessInfo.processInfo.environment, binary: path)
    if let run = try? AcpRun(command: AcpCommand(executable: path, arguments: args, cwd: FileManager.default.temporaryDirectory, environment: env)) {
        defer { run.close() }
        if let catalog = try? run.listCatalog(timeout: 6), !catalog.modelInfo.isEmpty {
            acpDriverCatalogLock.withLock {
                acpDriverCatalogCache[key] = (Date(), catalog.modelInfo)
                acpDriverCatalogFailedAt.removeValue(forKey: key)
            }
            return catalog.modelInfo
        }
    }
    acpDriverCatalogLock.withLock { acpDriverCatalogFailedAt[key] = Date() }
    return hit?.info ?? []
}

private func probeOpencodeModels(binary path: String) -> [String] {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: path)
    process.arguments = ["models"]
    process.environment = withBinaryOnPath(ProcessInfo.processInfo.environment, binary: path)
    let output = Pipe()
    defer { try? output.fileHandleForReading.close() }  // macOS leaves a pipe's read end open after the run: close it, or every run leaks one
    process.standardInput = FileHandle.nullDevice
    process.standardOutput = output
    process.standardError = FileHandle.nullDevice
    let done = DispatchSemaphore(value: 0)
    let boxLock = NSLock()
    var collected = Data()
    output.fileHandleForReading.readabilityHandler = { handle in
        let chunk = handle.availableData
        if chunk.isEmpty {
            handle.readabilityHandler = nil
            return
        }
        boxLock.withLock { collected.append(chunk) }
    }
    process.terminationHandler = { _ in done.signal() }
    do { try process.run() } catch {
        output.fileHandleForReading.readabilityHandler = nil
        return []
    }
    let timedOut = done.wait(timeout: .now() + 8) == .timedOut
    if timedOut && process.isRunning {
        process.terminate()
        _ = done.wait(timeout: .now() + 1)
    }
    output.fileHandleForReading.readabilityHandler = nil
    guard !timedOut, process.terminationStatus == 0 else { return [] }
    let tail = output.fileHandleForReading.readDataToEndOfFile()
    let data = boxLock.withLock { () -> Data in
        collected.append(tail)
        return collected
    }
    return parseOpencodeModels(String(decoding: data, as: UTF8.self))
}

/// the Mac relay drivers(): each driver's CLI, installed, its version, path and live models.
/// The sign-in probe reads each CLI's login (Claude's from the keychain), so it runs only with the plan-limits opt-in on
/// (Limits.swift). Off, a row has no signedIn or plan: the contract leaves both optional.
func driverReport(home: URL, signIn: Bool = limitsReadingOn(), probeModels: Bool = true, antigravity: URL = antigravityRoot, fresh: Bool = false) -> [[String: Any]] {
    // Prime the cached login shell PATH once before concurrent driver probes so only one zsh runs.
    _ = loginShellPath(fresh: fresh)
    let lock = NSLock()
    var rows = Array<[String: Any]?>(repeating: nil, count: reportDrivers.count)
    DispatchQueue.concurrentPerform(iterations: reportDrivers.count) { idx in
        let driver = reportDrivers[idx]
        var row: [String: Any] = ["driver": driver.id, "installed": false]
        // Antigravity: the copy this app downloaded, its sign-in from its own profile, and its live model list (cached 5 min)
        if driver.id == "antigravity", let runtime = antigravityRuntime(root: antigravity) {
            row["installed"] = true
            row["path"] = runtime.program
            if let version = runtime.version { row["version"] = version }
            let signedIn = antigravitySignedIn(root: antigravity)
            row["signedIn"] = signedIn
            if signedIn {
                let models = antigravityModels(root: antigravity, force: fresh, probe: probeModels)
                if !models.isEmpty { row["models"] = models }
            }
            lock.withLock { rows[idx] = row }
            return
        }
        if let path = binary(driver.id, home: home) {
            row["installed"] = true
            row["path"] = path
            if let version = cliVersion(path) { row["version"] = version }
            if signIn, let args = signInArgs[driver.id], let out = runQuick(path, args, seconds: 5),
               let status = signInFrom(driver: driver.id, output: out) {
                row["signedIn"] = status.signedIn
                if let plan = status.plan { row["plan"] = plan }
            }
            if driver.id == "codex" {
                let folder = home.appendingPathComponent(".codex")
                var info = codexModelInfo(home: folder)
                row["modelsCached"] = true
                if probeModels, fresh || (info.isEmpty && row["signedIn"] as? Bool == true),
                   row["signedIn"] as? Bool != false,
                   let live = try? liveCodexModels(binary: path, home: folder), !live.isEmpty {
                    info = live
                    row["modelsCached"] = false
                }
                let models = info.compactMap { $0["id"] as? String }
                if !models.isEmpty {
                    row["models"] = models
                    row["modelInfo"] = info
                }
            } else if driver.id == "claude" {
                let info = claudeModelInfo(binary: path, home: nil, probe: probeModels && signIn, fresh: fresh)
                let models = info.compactMap { $0["id"] as? String }
                if !models.isEmpty {
                    row["models"] = models
                    row["modelInfo"] = info
                }
            } else if driver.id == "opencode" {
                let info = opencodeModelCatalog(binary: path, probe: probeModels, fresh: fresh)
                let models = info.compactMap { $0["id"] as? String }
                if !models.isEmpty {
                    row["models"] = models
                    row["modelInfo"] = info
                }
            } else if driver.id == "cursor" {
                let info = acpDriverCatalog(driver: "cursor", binary: path, args: ["acp"], probe: probeModels, fresh: fresh)
                let models = info.compactMap { $0["id"] as? String }
                if !models.isEmpty {
                    row["models"] = models
                    row["modelInfo"] = info
                }
            }
        }
        lock.withLock { rows[idx] = row }
    }
    return rows.compactMap { $0 }
}

/// A Claude home for the report. `customEndpoint` says whether its settings.json env sets ANTHROPIC_BASE_URL (a custom
/// API endpoint, e.g. a gateway). Only that yes or no is reported: the URL and any token stay on this Mac.
func claudeHome(_ dir: URL, models: [String] = [], modelInfo: [[String: Any]] = []) -> [String: Any] {
    var row: [String: Any] = ["driver": "claude", "home": dir.path, "customEndpoint": !(homeEnv(dir.path)["ANTHROPIC_BASE_URL"] ?? "").isEmpty]
    if !models.isEmpty { row["models"] = models }
    if !modelInfo.isEmpty { row["modelInfo"] = modelInfo }
    return row
}

/// Discover the default folders and additional logins. Each account reports only its own catalog.
func homeReport(home: URL, drivers: [[String: Any]] = [], probeModels: Bool = false, fresh: Bool = false) -> [[String: Any]] {
    let fm = FileManager.default
    func isDir(_ url: URL) -> Bool {
        var dir: ObjCBool = false
        return fm.fileExists(atPath: url.path, isDirectory: &dir) && dir.boolValue
    }
    var targets: [(driver: String, dir: URL, probeHome: URL?)] = []
    let defaultClaude = home.appendingPathComponent(".claude")
    if isDir(defaultClaude) { targets.append(("claude", defaultClaude, nil)) }
    let names = ((try? fm.contentsOfDirectory(atPath: home.path)) ?? []).sorted()
    for name in names where name.hasPrefix(".claude-") {
        let dir = home.appendingPathComponent(name)
        let hasLogin = ["settings.json", ".credentials.json"].contains { fm.fileExists(atPath: dir.appendingPathComponent($0).path) }
        if isDir(dir) && hasLogin { targets.append(("claude", dir, dir)) }
    }
    let defaultCodex = home.appendingPathComponent(".codex")
    if isDir(defaultCodex) { targets.append(("codex", defaultCodex, nil)) }
    for name in names where name.hasPrefix(".codex-") {
        let dir = home.appendingPathComponent(name)
        let hasAccount = ["auth.json", "models_cache.json"].contains { fm.fileExists(atPath: dir.appendingPathComponent($0).path) }
        if hasAccount && isDir(dir) { targets.append(("codex", dir, dir)) }
    }
    guard !targets.isEmpty else { return [] }
    let claude = drivers.first { $0["driver"] as? String == "claude" }
    let codex = drivers.first { $0["driver"] as? String == "codex" }
    // driverReport already queried the default logins, even when the result was empty.
    let claudeBin = probeModels ? claude?["path"] as? String : nil
    let refreshCodexWith = fresh ? codex?["path"] as? String : nil
    let lock = NSLock()
    var rows = Array<[String: Any]?>(repeating: nil, count: targets.count)
    DispatchQueue.concurrentPerform(iterations: targets.count) { idx in
        let t = targets[idx]
        let row: [String: Any]
        if t.driver == "claude" {
            let info: [[String: Any]]
            if let folder = t.probeHome {
                info = claudeBin.map { claudeModelInfo(binary: $0, home: folder, probe: true, fresh: fresh) } ?? []
            } else {
                info = claude?["modelInfo"] as? [[String: Any]] ?? []
            }
            row = claudeHome(t.dir, models: info.compactMap { $0["id"] as? String }, modelInfo: info)
        } else {
            var r: [String: Any] = ["driver": "codex", "home": t.dir.path]
            let info: [[String: Any]]
            if t.probeHome == nil {
                info = codex?["modelInfo"] as? [[String: Any]] ?? codexModelInfo(home: t.dir)
                r["modelsCached"] = codex?["modelsCached"] as? Bool ?? true
            } else if let cli = refreshCodexWith, let live = try? liveCodexModels(binary: cli, home: t.dir), !live.isEmpty {
                info = live
                r["modelsCached"] = false
            } else {
                info = codexModelInfo(home: t.dir)
                r["modelsCached"] = true
            }
            let models = info.compactMap { $0["id"] as? String }
            if !models.isEmpty {
                r["models"] = models
                r["modelInfo"] = info
            }
            row = r
        }
        lock.withLock { rows[idx] = row }
    }
    return rows.compactMap { $0 }
}

/// A file's top-level JSON object, or nil when it is missing or not one.
func jsonObject(_ url: URL) -> [String: Any]? {
    guard let data = try? Data(contentsOf: url) else { return nil }
    return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
}

/// The whole MacReport body (`POST /api/devices/relay/report`).
func macReport(home: URL = FileManager.default.homeDirectoryForCurrentUser, now: Date = Date(), signIn: Bool = limitsReadingOn(), probeModels: Bool = true, antigravity: URL = antigravityRoot, fresh: Bool = false) -> [String: Any] {
    let drivers = driverReport(home: home, signIn: signIn, probeModels: probeModels, antigravity: antigravity, fresh: fresh)
    let homes = homeReport(home: home, drivers: drivers, probeModels: probeModels && signIn, fresh: fresh && probeModels)
    return [
        "at": Int(now.timeIntervalSince1970 * 1000),
        "drivers": drivers,
        "homes": homes,
        "machine": machineReport(),
    ]
}

/// The filesystem types a network share mounts as.
private let networkFilesystems: Set<String> = ["smbfs", "cifs", "smb3", "nfs", "nfs4", "afpfs", "webdav", "fuse.sshfs"]

/// What the disk report needs to know about one mounted volume (read with statfs and the volume's URL keys).
struct VolumeFacts {
    var path: String
    var freeBytes: Int64
    var totalBytes: Int64
    var fstype: String
    var source: String
    var readOnly: Bool
    var browsable: Bool
    /// a local volume's UUID (its root key, Places.swift); never a share's
    var uuid: String? = nil
}

/// The machine a share lives on, from its mount source ("//user@NAS-1._smb._tcp.local/TEAM" → "nas-1"); nil for a
/// source that is not a share.
func shareServer(_ source: String) -> String? {
    guard source.hasPrefix("//"), source.dropFirst(2).contains("/") else { return nil }
    var host = source.dropFirst(2).prefix { $0 != "/" }
    if let at = host.lastIndex(of: "@") { host = host[host.index(after: at)...] }
    var name = (String(host).removingPercentEncoding ?? String(host)).lowercased()
    for suffix in ["._smb._tcp.local", ".local"] where name.hasSuffix(suffix) {
        name.removeLast(suffix.count)
        break
    }
    return name.isEmpty ? nil : name
}

/// A share's kind and name on its server, from its mount source and file system ("//me@nas._smb._tcp.local/Footage" on
/// smbfs → smb, "Footage"; "nas:/volume1/footage" on nfs → nfs, "volume1/footage"), so another computer can be told how to
/// connect it. Never the user name in the source. Nil for a disk that is not a share.
func shareOf(_ source: String, fstype: String) -> (fs: String, share: String)? {
    let fs: String
    switch fstype {
    case "smbfs", "cifs", "smb3": fs = "smb"
    case "afpfs": fs = "afp"
    case "nfs", "nfs4": fs = "nfs"
    default: return nil
    }
    let name: Substring
    if fs == "nfs" {
        guard let colon = source.firstIndex(of: ":") else { return nil }
        name = source[source.index(after: colon)...].drop { $0 == "/" }
    } else {
        guard source.hasPrefix("//"), let slash = source.dropFirst(2).firstIndex(of: "/") else { return nil }
        name = source[source.index(after: slash)...]
    }
    let share = String(name).removingPercentEncoding ?? String(name)
    return share.isEmpty ? nil : (fs, share)
}

/// One disk for the report (`Disk` in apps/captions/contracts/storage.ts), or nil for a volume nobody keeps files on:
/// an installer image, a hidden volume, a tiny helper volume. The rules are the Python editor's `_mounts` and `_disks`.
func diskReport(_ v: VolumeFacts) -> [String: Any]? {
    guard v.path == "/" || v.path.hasPrefix("/Volumes/"), !v.readOnly, v.browsable else { return nil }
    let gigabyte: Int64 = 1_073_741_824
    guard v.totalBytes >= gigabyte else { return nil }
    let gb = { (bytes: Int64) in (Double(bytes) / Double(gigabyte) * 10).rounded() / 10 }
    var d: [String: Any] = [
        "path": v.path,
        "name": v.path == "/" ? "System disk" : (v.path as NSString).lastPathComponent,
        "freeGb": gb(v.freeBytes),
    ]
    // A share's quota can make the total smaller than the free space: then the total is left out.
    if v.totalBytes >= v.freeBytes { d["totalGb"] = gb(v.totalBytes) }
    if let uuid = v.uuid, !networkFilesystems.contains(v.fstype) { d["uuid"] = uuid }
    if networkFilesystems.contains(v.fstype) {
        d["network"] = true
        let server = v.fstype.hasPrefix("nfs") ? v.source.split(separator: ":").first.map { String($0).lowercased() } : shareServer(v.source)
        if let server { d["server"] = server }
        if server != nil, let share = shareOf(v.source, fstype: v.fstype) {
            d["fs"] = share.fs
            d["share"] = share.share
        }
    }
    return d
}

/// The C string in a fixed-size tuple field of statfs (f_fstypename, f_mntfromname).
func cField<T>(_ field: T) -> String {
    withUnsafeBytes(of: field) { raw in String(cString: raw.bindMemory(to: CChar.self).baseAddress!) }
}

/// Whether a mounted volume sits on an external, non-removable disk (Disk Arbitration, as volumeUUID: never asking the
/// volume); false when it can't say.
func volumeIsFixedExternal(at mountPoint: String) -> Bool {
    guard let session = diskSession,
          let disk = DADiskCreateFromVolumePath(kCFAllocatorDefault, session, URL(fileURLWithPath: mountPoint, isDirectory: true) as CFURL),
          let info = DADiskCopyDescription(disk) as? [CFString: Any] else { return false }
    return info[kDADiskDescriptionDeviceInternalKey] as? Bool == false && info[kDADiskDescriptionMediaRemovableKey] as? Bool != true
}

/// Every mounted file system as the kernel has it, without asking any of them (MNT_NOWAIT: a dead share's numbers are
/// its last ones, and the call never waits for its server).
func mountedFileSystems() -> [statfs] {
    let count = getfsstat(nil, 0, MNT_NOWAIT)
    guard count > 0 else { return [] }
    let room = Int(count) + 8
    let list = UnsafeMutablePointer<statfs>.allocate(capacity: room)
    defer { list.deallocate() }
    let got = getfsstat(list, Int32(room * MemoryLayout<statfs>.stride), MNT_NOWAIT)
    return (0..<Int(max(0, got))).map { list[$0] }
}

/// Where each file system is mounted.
func mountPaths() -> [String] { mountedFileSystems().map { cField($0.f_mntonname) } }

/// One disk as read: its report, and for a share the address to connect it again (kept on this Mac, not reported).
struct ReadDisk {
    var report: [String: Any]
    var url: String?
}

/// A mounted volume's UUID from Disk Arbitration (the disk's description), never from the volume itself: asking the
/// volume (URL resource values) counts as reading a removable or network volume, and macOS asks the person for that at
/// launch, before any folder on it was allowed.
private let diskSession = DASessionCreate(kCFAllocatorDefault)
func volumeUUID(at mountPoint: String) -> String? {
    guard let session = diskSession,
          let disk = DADiskCreateFromVolumePath(kCFAllocatorDefault, session, URL(fileURLWithPath: mountPoint, isDirectory: true) as CFURL),
          let info = DADiskCopyDescription(disk) as? [CFString: Any],
          let id = info[kDADiskDescriptionVolumeUUIDKey] else { return nil }
    return CFUUIDCreateString(kCFAllocatorDefault, (id as! CFUUID)) as String?
}

/// Every mounted volume's disk report. Never waits on a share (a dead one hung statfs for minutes); a local volume's
/// UUID comes from Disk Arbitration (volumeUUID). The system disk's is its data volume's, where the home folders are.
func readDisks() -> [ReadDisk] {
    mountedFileSystems().compactMap { st -> ReadDisk? in
        let path = cField(st.f_mntonname), fstype = cField(st.f_fstypename), source = cField(st.f_mntfromname)
        let network = networkFilesystems.contains(fstype)
        let block = Int64(st.f_bsize)
        var facts = VolumeFacts(
            path: path,
            freeBytes: Int64(st.f_bavail) * block,
            totalBytes: Int64(st.f_blocks) * block,
            fstype: fstype,
            source: source,
            // the system disk is mounted read-only (sealed); the files people keep on it are on its data volume
            readOnly: path != "/" && st.f_flags & UInt32(MNT_RDONLY) != 0,
            browsable: st.f_flags & UInt32(MNT_DONTBROWSE) == 0)
        guard diskReport(facts) != nil else { return nil }
        if !network {
            let data = path == "/" && FileManager.default.fileExists(atPath: "/System/Volumes/Data") ? "/System/Volumes/Data" : path
            facts.uuid = volumeUUID(at: data)
        }
        return diskReport(facts).map { ReadDisk(report: $0, url: network ? shareURL(source: source, fstype: fstype) : nil) }
    }
}

/// The disks for the report, read once a minute on a background queue and again on every change Places sees. The first
/// call starts the reading, so the first report can go out without them; after that the report sends the last list,
/// each network disk marked `away` when its last check had no answer.
final class DiskCache {
    static let shared = DiskCache()
    private let lock = NSLock()
    private var disks: [ReadDisk] = []
    private var started = false
    private let queue = DispatchQueue(label: "creatortoolset.disks", qos: .utility)

    private func last() -> [ReadDisk] {
        lock.lock()
        let start = !started
        started = true
        let list = disks
        lock.unlock()
        if start { refresh() }
        return list
    }

    func current() -> [[String: Any]] { last().map { Places.shared.withAway($0.report) } }

    /// The last read, as the places checks need it.
    func placeDisks() -> [PlaceDisk] { last().compactMap(PlaceDisk.init) }

    /// The disks read now (a check after a shared drive was connected); kept for the next report.
    @discardableResult func readNow() -> [[String: Any]] {
        let fresh = readDisks()
        lock.lock()
        disks = fresh
        lock.unlock()
        return fresh.map(\.report)
    }

    private func refresh() {
        queue.async { [self] in
            readNow()
            queue.asyncAfter(deadline: .now() + 60) { [self] in refresh() }
        }
    }
}

/// This Mac's host name as the kernel has it, in small letters ("sams-mac-studio.local"). Never `ProcessInfo.hostName`:
/// that one looks every address of this Mac up on the local network (52 lookups, measured), and macOS then asks the
/// person to let the app "find devices on local networks" seconds after it starts, before they pressed anything.
func macHostName() -> String {
    var name = [CChar](repeating: 0, count: Int(MAXHOSTNAMELEN) + 1)
    guard gethostname(&name, name.count - 1) == 0, name[0] != 0 else { return "localhost" }
    return String(cString: name).lowercased()
}

/// Read a single hardware or OS string without collecting the rest of the machine report.
func macSystemString(_ name: String) -> String? {
    var size = 0
    guard sysctlbyname(name, nil, &size, nil, 0) == 0, size > 0 else { return nil }
    var chars = [CChar](repeating: 0, count: size)
    guard sysctlbyname(name, &chars, &size, nil, 0) == 0, chars[0] != 0 else { return nil }
    return String(cString: chars)
}

/// This Mac for the site's Devices page (`Machine` in apps/captions/contracts/providers.ts): chip, cores, memory, load,
/// and the disks it keeps files on.
func machineReport() -> [String: Any] {
    let info = ProcessInfo.processInfo
    var out: [String: Any] = [
        "os": "mac",
        "host": macHostName(),
        "cpus": info.processorCount,
        "memGb": (Double(info.physicalMemory) / 1_073_741_824 * 10).rounded() / 10,
    ]
    out["cpu"] = macSystemString("machdep.cpu.brand_string")
    var load = [Double](repeating: 0, count: 3)
    if getloadavg(&load, 3) > 0 { out["load"] = min(1, (load[0] / Double(max(1, info.processorCount)) * 1000).rounded() / 1000) }
    out["disks"] = DiskCache.shared.current()
    out.merge(CacheFolder.reportFields()) { $1 }   // cacheFolder "" (none): the server forgets the last one
    return out
}
