// The computer worker: for every server this Mac takes work from (Runners.swift), this Mac runs that server's video steps
// for its own account in the bundled Node (api/work/computer.ts, started by api/boot.ts with CT_WORKER), whatever the
// window shows. The server's device runner's long poll says when a step waits (`{"work": true}`, Relay.swift); the worker
// claims it itself and ends after 10 minutes with nothing to do (exit 0). Exit 3: the server needs a newer app, so the
// update prompt shows and no worker starts again for that server until the app is updated. SIGUSR2 cancels the running
// step. One worker per server, never two; none for This Mac's own server (it does its own steps).
// It prints `[work:alive]` every 30 s whatever it does; one that prints nothing for `silentAfter` is hung, and the next
// hint replaces it (its whole process group goes, then a new one starts). Jobs of all servers' workers take one Mac-wide
// turn (CT_TURN_DIR, api/work/turn.ts), so this Mac runs one at a time.
import AppKit
import Darwin
import Foundation

/// What the worker says it does, from its `[work:status] {…}` lines.
struct WorkStatus: Decodable, Equatable {
    let editId: String
    let edit: String
    var line: String?
    var done: Int64?
    var total: Int64?
    var leftS: Int?
}

/// The worker's environment: the server it works for, this Mac's token there, its own data folder, the bundled ffmpeg
/// first on PATH, the app's export browser and the approved plug-ins. No PORT, HOST, APP_SECRET or CT_LOCAL: it serves nothing.
func workerEnvironment(server: URL, token: String, data: URL, folder: URL, inherited: [String: String],
                       plugins: [String: String], release: [String: String] = [:], proxyDir: String? = nil) -> [String: String] {
    var env = inherited.filter { ["HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "LANG", "LC_ALL"].contains($0.key) }
    env["PATH"] = folder.appendingPathComponent("runtime").path + ":/usr/bin:/bin:/usr/sbin:/sbin"
    env["NODE_ENV"] = "production"
    env["CT_WORKER"] = server.absoluteString
    env["CT_DEVICE_TOKEN"] = token
    env["DATA_DIR"] = data.path
    env["CT_APP_FOLDER"] = appSupport.path
    // the frame browser of a caption export: the one This Mac's server downloads (Server.swift), never a second copy
    env["PLAYWRIGHT_BROWSERS_PATH"] = appSupport.appendingPathComponent("runtime/chromium").path
    env["CT_EXIT_WITH_PARENT"] = "1"
    // one folder for every server's worker: one job at a time on this Mac
    env["CT_TURN_DIR"] = appSupport.appendingPathComponent("work-turn").path
    if let proxyDir, !proxyDir.isEmpty { env["CT_PROXY_DIR"] = proxyDir }
    env.merge(release, uniquingKeysWith: { $1 })
    env.merge(plugins, uniquingKeysWith: { $1 })
    return env
}

/// The status line of one stdout line, `.some(nil)` for the end of a step, nil for any other line.
func workStatusLine(_ line: Substring) -> WorkStatus?? {
    let tag = "[work:status] "
    guard line.hasPrefix(tag) else { return nil }
    let json = line.dropFirst(tag.count)
    if json == "null" { return .some(nil) }
    return .some(try? JSONDecoder().decode(WorkStatus.self, from: Data(json.utf8)))
}

/// Bytes as the web page says them (LibraryProcessing.tsx gbOf, stepLine): "0 MB", "340 MB", "1.2 GB", "12 GB".
func workBytes(_ n: Int64) -> String {
    if n <= 0 { return "0 MB" }
    let d = Double(n)
    if d >= 1e9 { return String(format: d >= 1e10 ? "%.0f GB" : "%.1f GB", d / 1e9) }
    return "\(max(1, Int((d / 1e6).rounded()))) MB"
}

/// Time left as the web page says it (aboutTime): "under a minute", "about 3 min", "about 1 h 5 min".
func workTimeLeft(_ s: Int) -> String {
    if s < 60 { return "under a minute" }
    let m = Int((Double(s) / 60).rounded())
    if m < 60 { return "about \(m) min" }
    return "about \(m / 60) h" + (m % 60 > 0 ? " \(m % 60) min" : "")
}

/// The menu row's detail: what it does, the bytes and the time left ("340 MB of 1.2 GB, about 3 min left").
func workDetail(_ s: WorkStatus) -> String {
    let bytes = s.total.flatMap { $0 > 0 ? "\(workBytes(s.done ?? 0)) of \(workBytes($0))" : nil }
    let left = s.leftS.map { "\(workTimeLeft($0)) left" }
    return [s.line, bytes, left].compactMap { $0?.isEmpty == false ? $0 : nil }.joined(separator: ", ")
}

/// The Cancel button's verb on a worker's row, `cancel-work:<host>` (Shell.runAgent sends it to that server's worker, not
/// to a LaunchAgent).
let workCancelVerb = "cancel-work"

/// The menu's row for the step this Mac runs for `host`: "Working on <edit>", the bytes and time left, Cancel; it opens the edit.
func workRow(_ s: WorkStatus, host: String) -> ActivityRow {
    ActivityRow(id: "work:\(host)", title: "Working on \(s.edit.isEmpty ? "an edit" : s.edit)", detail: workDetail(s), state: .working,
                href: "/editor/\(s.editId)", actions: [PluginAction(id: "cancel", title: "Cancel", run: "\(workCancelVerb):\(host)", label: "")],
                progress: s.total.flatMap { $0 > 0 ? min(1, Double(s.done ?? 0) / Double($0)) : nil })
}

@MainActor
final class Worker: ObservableObject {
    /// The work package version the bundled worker runs (apps/captions/contracts/work.ts WORK_V): sent with the long poll.
    static let packageVersion = 1

    /// What runs now, for the menu; nil between steps.
    @Published private(set) var status: WorkStatus?
    /// The server wants a newer app: no worker until the app is updated (the relaunch clears it).
    @Published private(set) var needsUpdate = false
    /// Called once when a worker exits asking for a newer app.
    var onNeedsUpdate: (() -> Void)?
    /// The program and its arguments, run in `folder`: the bundled node and dist/boot.js (a test puts a script here).
    var program: (URL, [String])?
    let folder: URL?
    private var process: Process?
    private var input: Pipe?
    private var activity: NSObjectProtocol?
    /// A running worker that printed nothing this long is hung (it says `[work:alive]` every 30 s): twelve missed lines.
    var silentAfter: TimeInterval = 360
    private var lastOutput = Date()
    /// Set while a hung worker's group is being stopped: starts its replacement once it has ended.
    private var replacing: (() -> Void)?

    init(folder: URL?) {
        self.folder = folder
        program = folder.map { ($0.appendingPathComponent("bin/node"), ["dist/boot.js"]) }
    }

    var isRunning: Bool { process != nil }
    var isSilent: Bool { process != nil && Date().timeIntervalSince(lastOutput) > silentAfter }

    /// Starts a worker for `server` unless one runs, the app needs an update first, or the window shows This Mac (the
    /// server here does its own steps). A silent one is replaced: this returns at once, its process group is stopped off
    /// the main thread, and the new one starts when it has ended (never two at once). Whether one runs afterwards.
    @discardableResult
    func start(server: URL, token: String, data: URL, thisMac: Bool,
               plugins: [String: String] = pluginEnvironment(approved: PluginRecord.live.load(), paused: UserDefaults.standard.bool(forKey: pluginsPausedKey))) -> Bool {
        guard !thisMac, !needsUpdate, !DownloadLocation.isMoving, let folder, let program else { return isRunning }
        if let old = process {
            guard isSilent, replacing == nil else { return true }
            AppLog.write("worker: pid \(old.processIdentifier) said nothing for \(Int(silentAfter)) s, replacing it")
            replacing = { [weak self] in
                self?.start(server: server, token: token, data: data, thisMac: thisMac, plugins: plugins)
            }
            try? input?.fileHandleForWriting.close()
            let pid = old.processIdentifier
            DispatchQueue.global().async { Worker.stopGroups([pid]) }
            return true
        }
        try? FileManager.default.createDirectory(at: data, withIntermediateDirectories: true)
        let p = Process()
        p.executableURL = program.0
        p.arguments = program.1
        p.currentDirectoryURL = folder
        p.environment = workerEnvironment(server: server, token: token, data: data, folder: folder,
                                          inherited: ProcessInfo.processInfo.environment, plugins: plugins,
                                          release: releaseEnv(Bundle.main.infoDictionary), proxyDir: ProxyCache.workerDir(server: server))
        // stdin stays open while the app runs (CT_EXIT_WITH_PARENT); stdout carries the status lines
        let stdin = Pipe(), output = Pipe()
        p.standardInput = stdin
        p.standardOutput = output
        p.standardError = output
        nonisolated(unsafe) var rest = Data()   // the handler runs one call at a time
        output.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            if data.isEmpty { handle.readabilityHandler = nil; try? handle.close(); return }
            rest.append(data)
            Task { @MainActor in if self?.process === p { self?.lastOutput = Date() } }
            while let nl = rest.firstIndex(of: UInt8(ascii: "\n")) {
                let line = String(decoding: rest[rest.startIndex..<nl], as: UTF8.self)
                rest = Data(rest[rest.index(after: nl)...])
                if let status = workStatusLine(line[...]) {
                    Task { @MainActor in if self?.process === p { self?.status = status } }
                } else if !line.isEmpty && line != "[work:alive]" {
                    AppLog.write("worker: \(line)")
                }
            }
        }
        p.terminationHandler = { [weak self] ended in
            Task { @MainActor in self?.ended(ended) }
        }
        do {
            try p.run()
        } catch {
            AppLog.write("worker: could not start node: \(error.localizedDescription)")
            return false
        }
        process = p
        input = stdin
        lastOutput = Date()
        // Keep macOS App Nap from throttling background ffmpeg/node renders when Creator Toolset isn't frontmost.
        if activity == nil {
            activity = ProcessInfo.processInfo.beginActivity(
                options: [.userInitiatedAllowingIdleSystemSleep, .latencyCritical],
                reason: "Running Creator Toolset media worker"
            )
        }
        AppLog.write("worker: started pid \(p.processIdentifier) for \(server.absoluteString)")
        return true
    }

    /// Cancel in the menu: the running step stops, its download within a moment, and ends Stopped.
    func cancel() {
        guard let p = process, p.isRunning else { return }
        kill(p.processIdentifier, SIGUSR2)
    }

    /// Stops it and waits: its stdin closed, then its whole group (stopGroups).
    func stop() {
        if let pid = release() { Worker.stopGroups([pid]) }
    }

    /// Lets the process go without waiting: its stdin is closed (it exits with the app's pipe) and its pid is returned for
    /// stopGroups, which the caller runs where it may wait (off the main thread, or once for all workers on quit).
    func release() -> pid_t? {
        replacing = nil
        endActivity()
        guard let p = process else { return nil }
        process = nil
        status = nil
        try? input?.fileHandleForWriting.close()
        input = nil
        return p.processIdentifier
    }

    /// Workers' whole groups (node and the ffmpeg it started), all at once with one grace: half a second for them to
    /// leave by themselves, SIGTERM, up to `grace` s, then SIGKILL. Process starts each child in a group of its own (pgid = pid).
    nonisolated static func stopGroups(_ pids: [pid_t], grace: TimeInterval = 10) {
        let alive = { pids.contains { kill($0, 0) == 0 } }
        let first = Date().addingTimeInterval(0.5)
        while alive() && Date() < first { usleep(20_000) }
        for pid in pids { kill(-pid, SIGTERM) }
        let deadline = Date().addingTimeInterval(grace)
        while alive() && Date() < deadline { usleep(50_000) }
        for pid in pids { kill(-pid, SIGKILL) }   // what is left of each group, children too
    }

    private func endActivity() {
        if let token = activity {
            ProcessInfo.processInfo.endActivity(token)
            activity = nil
        }
    }

    private func ended(_ p: Process) {
        guard process === p else { return }   // stopped on purpose: stop() already let it go
        process = nil
        input = nil
        status = nil
        endActivity()
        AppLog.write("worker: ended (\(p.terminationStatus))")
        if let next = replacing {
            replacing = nil
            next()
            return
        }
        if p.terminationReason == .exit && p.terminationStatus == 3 {
            needsUpdate = true
            onNeedsUpdate?()
        }
    }
}

/// Direct child PIDs of `pid` from libproc (`proc_listchildpids` takes byte capacity and returns PID count).
private func childPids(of pid: pid_t) -> [pid_t] {
    var capacity = 64
    while capacity <= 4096 {
        var pids = [pid_t](repeating: 0, count: capacity)
        let count = Int(proc_listchildpids(pid, &pids, Int32(capacity * MemoryLayout<pid_t>.size)))
        if count <= 0 { return [] }
        if count < capacity {
            return pids.prefix(count).filter { $0 > 0 }
        }
        capacity *= 2
    }
    var pids = [pid_t](repeating: 0, count: 4096)
    let count = Int(proc_listchildpids(pid, &pids, Int32(pids.count * MemoryLayout<pid_t>.size)))
    return count > 0 ? pids.prefix(min(count, pids.count)).filter { $0 > 0 } : []
}

/// Recursively snapshots all descendant PIDs of `root` (children, grandchildren, ...), excluding `root` itself.
func descendantPids(of root: pid_t) -> [pid_t] {
    guard root > 0 else { return [] }
    var seen: Set<pid_t> = [root]
    var result: [pid_t] = []
    var queue: [pid_t] = [root]
    while !queue.isEmpty {
        let parent = queue.removeFirst()
        for child in childPids(of: parent) where seen.insert(child).inserted {
            result.append(child)
            queue.append(child)
        }
    }
    return result
}

/// Stops a spawned `Process` and its entire descendant tree: snapshots descendants via `proc_listchildpids`,
/// sends SIGTERM to its process group (when it leads its own group) and all descendants, waits up to `grace`
/// seconds, escalates to SIGKILL for any survivors, and lets Foundation reap the direct child.
func terminateTree(_ process: Process, grace: TimeInterval = 2) {
    let pid = process.processIdentifier
    guard pid > 0, process.isRunning else { return }
    var descendants = descendantPids(of: pid)
    let pgid = getpgid(pid)
    let ownGroup = pgid == pid && pgid != getpgrp()

    if ownGroup {
        kill(-pgid, SIGTERM)
    } else {
        kill(pid, SIGTERM)
    }
    for child in descendants {
        kill(child, SIGTERM)
    }

    let deadline = Date().addingTimeInterval(max(0, grace))
    while Date() < deadline {
        let anyDescendantAlive = descendants.contains { kill($0, 0) == 0 }
        if !process.isRunning && !anyDescendantAlive { break }
        usleep(50_000)
    }

    if process.isRunning {
        var seen = Set(descendants)
        for child in descendantPids(of: pid) where seen.insert(child).inserted {
            descendants.append(child)
        }
    }
    let stillRunning = process.isRunning
    let survivors = descendants.filter { kill($0, 0) == 0 }
    if stillRunning || !survivors.isEmpty {
        if ownGroup {
            kill(-pgid, SIGKILL)
        }
        if stillRunning {
            kill(pid, SIGKILL)
        }
        for child in survivors {
            kill(child, SIGKILL)
        }
    }
    // Stop runs on a different thread from launch. Once Foundation reports the
    // child has exited, waitUntilExit can still block that thread's run loop and
    // strand the reply waiting for the termination group.
    let killDeadline = Date().addingTimeInterval(2)
    while process.isRunning && Date() < killDeadline {
        usleep(20_000)
    }
}

