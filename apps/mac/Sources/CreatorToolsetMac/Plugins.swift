// Plug-ins: the folder plug-ins the person's own AI writes (apps/captions/api/lib/folder-plugins.ts). The server runs one
// only when this app says it is on, so the app does the parts a web page may not: the person's click in the alert, the
// record of that click, the paused flag and the restart of the server. Nothing a page sends can switch a plug-in on:
// only Switch On in the alert below does.
//
// What that does and does not stop. It stops a page (the app's own, a plug-in's, any other site), a tool the app
// offers a connected AI, and an accident: none of them can make a plug-in run without the person seeing the alert. It
// does not stop a program that already runs as the person on this Mac, such as an AI with a shell or a plug-in's own
// server half: in the builds that are released, the record is in the file-based Keychain, and such a program can
// write the approved copy and the record itself (see PluginRecord). Closing that needs a provisioning profile.
import AppKit
import CoreServices
import CreatorToolsetShared
import Darwin
import Foundation
import Security

/// UserDefaults key: plug-ins paused (CT_PLUGINS_PAUSED). It can only make less code run, so it needs no protection.
let pluginsPausedKey = "pluginsPaused"
/// UserDefaults key: the app paused them itself, after its server stopped five times (Server.swift), not the person with
/// Switch All Off. Only what the list says about the pause depends on it.
let pluginsPausedByCrashesKey = "pluginsPausedByCrashes"

/// Where this copy's plug-ins are written (the folder the person's AI fills).
let pluginsFolder = appSupport.appendingPathComponent("plugins")

/// The plug-in asks from the page: "plugin:on:<folder>", "plugin:off:<id>", "plugin:show:<folder>", "plugins:resume",
/// "plugins:state" (what the list shows about Update automatically) and "plugins:auto:on" / "plugins:auto:off".
enum PluginAsk: Equatable {
    case on(String)
    case off(String)
    case show(String)
    case resume
    case state
    case auto(Bool)
}

/// Whether an ask is one of the plug-in asks. Each one gets an answer, even one this file can't read (`ok: false`), so
/// none of them falls through to the default that turns the AI on.
func isPluginAsk(_ ask: String) -> Bool {
    ask.hasPrefix("plugin:") || ask.hasPrefix("plugins:")
}

/// The ask as its parts, or nil when it is malformed. A folder is one name in plugins/: no slash, no backslash, no dot
/// at the start. "show" may name the plugins folder itself (an empty name).
func pluginAsk(_ ask: String) -> PluginAsk? {
    switch ask {
    case "plugins:resume": return .resume
    case "plugins:state": return .state
    case "plugins:auto:on": return .auto(true)
    case "plugins:auto:off": return .auto(false)
    default: break
    }
    let parts = ask.split(separator: ":", maxSplits: 2, omittingEmptySubsequences: false).map(String.init)
    guard parts.count == 3, parts[0] == "plugin" else { return nil }
    let arg = parts[2]
    switch parts[1] {
    case "on": return validFolderName(arg) ? .on(arg) : nil
    case "off": return isPluginID(arg) ? .off(arg) : nil
    case "show": return arg.isEmpty || validFolderName(arg) ? .show(arg) : nil
    default: return nil
    }
}

private func validFolderName(_ name: String) -> Bool {
    !name.isEmpty && !name.contains("/") && !name.contains("\\") && !name.hasPrefix(".")
}

/// A plug-in's id as the server makes it (folder-plugins.ts parseOn): lowercase letters, digits and dashes, 1 to 40 long.
func isPluginID(_ id: String) -> Bool {
    id.range(of: "^[a-z0-9][a-z0-9-]{0,39}$", options: .regularExpression) != nil
}

/// A copy's fingerprint: 64 lowercase hex characters.
func isPluginFingerprint(_ fingerprint: String) -> Bool {
    fingerprint.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil
}

/// One plug-in the person switched on: the fingerprint of the copy that runs, the folder in plugins/ it was taken
/// from, and whether the alert they agreed to said it runs on this Mac (it had a server half). Only that folder's later
/// changes are taken up by themselves: another folder that states the same id is a folder nobody switched on. And a
/// change never gets more than they agreed to: one with web code, or one that adds a server half, waits for their click
/// (pluginChange).
struct PluginApproval: Codable, Equatable {
    var fingerprint: String
    var folder: String
    var server: Bool

    init(fingerprint: String, folder: String, server: Bool) {
        self.fingerprint = fingerprint
        self.folder = folder
        self.server = server
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        fingerprint = try c.decode(String.self, forKey: .fingerprint)
        folder = try c.decode(String.self, forKey: .folder)
        server = try c.decodeIfPresent(Bool.self, forKey: .server) ?? false   // not said: the lesser agreement
    }
}

/// What the Keychain item holds: the plug-ins that are on, and whether their later changes wait for a click.
struct PluginApprovals: Codable, Equatable {
    var on: [String: PluginApproval] = [:]
    /// Update automatically is off: a changed folder waits for Use the new version. Left out of the item = it is on.
    var waits = false

    init(on: [String: PluginApproval] = [:], waits: Bool = false) {
        self.on = on
        self.waits = waits
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        on = try c.decode([String: PluginApproval].self, forKey: .on)
        waits = try c.decodeIfPresent(Bool.self, forKey: .waits) ?? false
    }

    var fingerprints: [String: String] { on.mapValues(\.fingerprint) }
}

/// The record of the person's clicks on Switch On (id → the copy they switched on) and of the Update automatically
/// switch. It decides what runs, so it lives in the Keychain, never in UserDefaults or a file: a plug-in's own code can
/// write both of those.
///
/// A build with a provisioning profile keeps it in the data-protection Keychain, which no other program can reach. A
/// build without one can't use that Keychain (errSecMissingEntitlement, -34018) and keeps the record in the file-based
/// one. That is the weaker place: another program can change an item there with SecItemUpdate and no prompt (checked
/// on a throwaway item). It stops an edit to a file, not a program that calls the Keychain on purpose.
struct PluginRecord {
    let service: String
    static let account = "approved"
    static let live = PluginRecord(service: AppIdentity.keychain("plugins"))

    static func encode(_ approved: PluginApprovals) -> Data? {
        try? JSONEncoder().encode(approved)
    }

    static func decode(_ data: Data) -> PluginApprovals? {
        try? JSONDecoder().decode(PluginApprovals.self, from: data)
    }

    /// Whether this build can use the data-protection Keychain, as the Keychain itself answers. When it can, the
    /// file-based Keychain is never read or written: a record another program planted there must not count.
    /// A build without the entitlement is told "not found" when it reads there and errSecMissingEntitlement only when
    /// it writes or deletes (measured), so the question is asked with a delete of an item that is never made.
    var protected: Bool { KeychainItem.dataProtectionAvailable(service: service) }

    /// The record, or nothing approved when it can't be read (fewer plug-ins run, never more).
    func load() -> PluginApprovals {
        KeychainItem.read(service: service, account: Self.account, dataProtection: protected).flatMap(Self.decode) ?? PluginApprovals()
    }

    @discardableResult
    func save(_ approved: PluginApprovals) -> Bool {
        guard let data = Self.encode(approved) else { return false }
        return KeychainItem.write(data, service: service, account: Self.account, accessible: kSecAttrAccessibleAfterFirstUnlock,
                                  dataProtection: protected) == errSecSuccess
    }

    /// Deletes the record from both Keychains (the tests use it on their own service).
    func remove() {
        for dataProtection in [true, false] {
            KeychainItem.delete(service: service, account: Self.account, dataProtection: dataProtection)
        }
    }
}

/// CT_PLUGINS_ON for the server: "id:fingerprint" pairs sorted by id, a malformed pair dropped.
func pluginsOnValue(_ approved: [String: String]) -> String {
    approved.filter { isPluginID($0.key) && isPluginFingerprint($0.value) }
        .sorted { $0.key < $1.key }
        .map { "\($0.key):\($0.value)" }
        .joined(separator: ",")
}

/// CT_PLUGINS_FOLDERS for the server: { id: folder } as JSON with sorted keys, for the same plug-ins as CT_PLUGINS_ON.
/// The server's list uses it to tell the folder that is on from another folder stating the same id.
func pluginsFoldersValue(_ approved: PluginApprovals) -> String {
    let folders = approved.on.filter { isPluginID($0.key) && isPluginFingerprint($0.value.fingerprint) }.mapValues(\.folder)
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
    return (try? encoder.encode(folders)).flatMap { String(data: $0, encoding: .utf8) } ?? "{}"
}

/// What the app adds to the server's environment: CT_PLUGINS_ON with CT_PLUGINS_FOLDERS (both left out when none is on)
/// and CT_PLUGINS_PAUSED=1 when paused. With paused, the server lists the plug-ins that are on and loads none.
func pluginEnvironment(approved: PluginApprovals, paused: Bool) -> [String: String] {
    var env: [String: String] = [:]
    let on = pluginsOnValue(approved.fingerprints)
    if !on.isEmpty {
        env["CT_PLUGINS_ON"] = on
        env["CT_PLUGINS_FOLDERS"] = pluginsFoldersValue(approved)
    }
    if paused { env["CT_PLUGINS_PAUSED"] = "1" }
    return env
}

/// The fifth crash in five minutes: pause the plug-ins and start again, once, when at least one is on and they are not
/// paused yet. Otherwise the server stops trying, as before.
func pluginsPauseInsteadOfStopping(on: Int, paused: Bool) -> Bool {
    on > 0 && !paused
}

/// The Switch On alert's words: the name in the message, then the folder it is and what the plug-in can reach (nil when
/// it adds nothing). The name is whatever the plug-in's own files say, so the folder's name is shown too: that one the
/// person can find in Finder. With Update automatically on (`auto`), the click also covers what the folder holds later,
/// and the alert says so.
func switchOnAlertText(name: String, folder: String, server: Bool, web: Bool, auto: Bool) -> (message: String, detail: String?) {
    // one sentence for both halves: a plug-in's page is drawn as the app's own page, signed in as the person, so it
    // can press everything they can, the settings that start a program on this Mac and the assistant included. Pages
    // only is no lesser kind, and the alert never says it is.
    var detail: String? = server || web
        ? "This plug-in was not made by Creator Toolset. It runs on this Mac inside the app, with the app's access to your files, your keys and the internet."
        : nil
    if detail != nil { detail = "It is the folder “\(folder)” in your plug-ins folder. " + detail! }
    if auto, detail != nil { detail! += " Later changes to its folder run by themselves unless you switch off Update automatically." }
    return ("Switch on “\(name)”?", detail)
}

/// The app's own alert for a plug-in question: Cancel, then the button that agrees. Built this way AppKit gives Cancel the
/// Escape key and gives the other button no key at all, so the alert has no default button: Return does nothing, and
/// only a click on the second button agrees (asked of AppKit itself in PluginsTests).
func pluginAlert(message: String, detail: String?, agree: String) -> NSAlert {
    let alert = NSAlert()
    alert.messageText = message
    if let detail { alert.informativeText = detail }
    alert.addButton(withTitle: "Cancel")
    alert.addButton(withTitle: agree)
    return alert
}

/// The alert for switching Update automatically back on. It is this app's own alert because the ask comes from the page,
/// where a plug-in's pages run too.
let autoOnAlertText = (message: "Update plug-ins automatically?",
                       detail: "A plug-in that is on will run later changes to its folder by itself.")

// MARK: changes taken up by themselves

/// Seconds between two looks at the folders of the plug-ins that are on. A folder is looked into once it is the same
/// at two looks in a row, so a change comes in 5 to 10 s after the last file was written.
let pluginLookSeconds: TimeInterval = 5

/// A folder's files as a cheap stamp (each path with its size and change time; hidden files and node_modules left out,
/// as the server's fingerprint leaves them out). nil when the folder is gone. It only says "something moved": whether
/// the plug-in really changed is the server's fingerprint to say.
func pluginFolderStamp(_ folder: URL) -> String? {
    let keys: [URLResourceKey] = [.isRegularFileKey, .fileSizeKey, .contentModificationDateKey]
    guard let walk = FileManager.default.enumerator(at: folder, includingPropertiesForKeys: keys) else { return nil }
    var isFolder: ObjCBool = false
    guard FileManager.default.fileExists(atPath: folder.path, isDirectory: &isFolder), isFolder.boolValue else { return nil }
    let root = folder.standardizedFileURL.path
    var lines: [String] = []
    for case let file as URL in walk {
        let name = file.lastPathComponent
        if name.hasPrefix(".") || name == "node_modules" {
            walk.skipDescendants()
            continue
        }
        guard let v = try? file.resourceValues(forKeys: Set(keys)), v.isRegularFile == true else { continue }
        let at = String(file.standardizedFileURL.path.dropFirst(root.count))
        lines.append("\(at) \(v.fileSize ?? 0) \(v.contentModificationDate?.timeIntervalSince1970 ?? 0)")
        if lines.count > 2000 { break }   // the server refuses a folder this big
    }
    return lines.sorted().joined(separator: "\n")
}

/// Watches the plugins root directory with macOS FSEvents so unchanged plugin folders reuse their cached stamp instead
/// of re-statting every file on every look. Falls back automatically to `pluginFolderStamp` on startup, when FSEvents
/// is unavailable or stopped, or when the kernel reports dropped/root-changed events.
final class PluginFolderWatcher: @unchecked Sendable {
    private final class StreamBox {
        weak var watcher: PluginFolderWatcher?
        let rootPath: String
        init(_ watcher: PluginFolderWatcher, rootPath: String) {
            self.watcher = watcher
            self.rootPath = rootPath
        }
    }

    private static let queueKey = DispatchSpecificKey<Void>()

    let root: URL
    private let onRootChanged: (() -> Void)?
    private let lock = NSLock()
    private let queue = DispatchQueue(label: "creatortoolset.plugins.fsevents", qos: .utility)
    private var stream: FSEventStreamRef?
    private var running = false
    /// Monotonic counter bumped on start/stop/invalidation so a `stamp(for:)` scan never writes a stale entry.
    private var generation: UInt64 = 0
    /// Monotonic counter bumped on `stop()` so a concurrent `start()` tears down its stream instead of installing it.
    private var stopGeneration: UInt64 = 0
    /// Top-level folder name -> cached stamp (`.some(nil)` means the folder was verified absent).
    private var cached: [String: String?] = [:]
    private var scans = 0

    var isRunning: Bool { lock.withLock { running } }
    var scanCount: Int { lock.withLock { scans } }

    init(root: URL, onRootChanged: (() -> Void)? = nil) {
        self.root = root
        self.onRootChanged = onRootChanged
        queue.setSpecific(key: Self.queueKey, value: ())
    }

    deinit { stop() }

    private static func canonicalPath(_ path: String) -> String {
        if let resolved = realpath(path, nil) {
            defer { free(resolved) }
            return String(cString: resolved)
        }
        return URL(fileURLWithPath: path).resolvingSymlinksInPath().standardizedFileURL.path
    }

    private func teardown(_ s: FSEventStreamRef) {
        if DispatchQueue.getSpecific(key: Self.queueKey) != nil {
            queue.async {
                FSEventStreamStop(s)
                FSEventStreamInvalidate(s)
                FSEventStreamRelease(s)
            }
            return
        }
        FSEventStreamStop(s)
        FSEventStreamInvalidate(s)
        queue.sync {}
        FSEventStreamRelease(s)
    }

    @discardableResult
    func start() -> Bool {
        let startStopGen: UInt64? = lock.withLock {
            if running { return nil }
            return stopGeneration
        }
        guard let startStopGen else { return true }
        var isDir: ObjCBool = false
        guard FileManager.default.fileExists(atPath: root.path, isDirectory: &isDir), isDir.boolValue else { return false }

        let resolved = Self.canonicalPath(root.path)
        let rootPrefix = resolved.hasSuffix("/") ? resolved : resolved + "/"
        let box = StreamBox(self, rootPath: rootPrefix)
        var context = FSEventStreamContext(
            version: 0,
            info: Unmanaged.passUnretained(box).toOpaque(),
            retain: { ptr in
                guard let ptr else { return nil }
                _ = Unmanaged<StreamBox>.fromOpaque(ptr).retain()
                return ptr
            },
            release: { ptr in
                guard let ptr else { return }
                Unmanaged<StreamBox>.fromOpaque(ptr).release()
            },
            copyDescription: nil
        )
        let flags = FSEventStreamCreateFlags(
            kFSEventStreamCreateFlagUseCFTypes |
            kFSEventStreamCreateFlagFileEvents |
            kFSEventStreamCreateFlagNoDefer |
            kFSEventStreamCreateFlagWatchRoot
        )
        let paths = [resolved] as CFArray
        let callback: FSEventStreamCallback = { _, info, numEvents, eventPaths, eventFlags, _ in
            guard let info else { return }
            let box = Unmanaged<StreamBox>.fromOpaque(info).takeUnretainedValue()
            guard let watcher = box.watcher else { return }
            let cfPaths = unsafeBitCast(eventPaths, to: NSArray.self)
            var changed: [String] = []
            changed.reserveCapacity(numEvents)
            var mustRescanAll = false
            var rootChanged = false
            let rootChangedFlag = FSEventStreamEventFlags(kFSEventStreamEventFlagRootChanged)
            let rescanMask = FSEventStreamEventFlags(
                kFSEventStreamEventFlagMustScanSubDirs |
                kFSEventStreamEventFlagUserDropped |
                kFSEventStreamEventFlagKernelDropped |
                kFSEventStreamEventFlagMount |
                kFSEventStreamEventFlagUnmount
            )
            for i in 0..<numEvents {
                if (eventFlags[i] & rootChangedFlag) != 0 {
                    rootChanged = true
                    break
                }
                if (eventFlags[i] & rescanMask) != 0 {
                    mustRescanAll = true
                } else if let p = cfPaths[i] as? String {
                    changed.append(p)
                }
            }
            if rootChanged {
                watcher.handleRootChanged()
                return
            }
            watcher.handleEvents(paths: changed, mustRescanAll: mustRescanAll, rootPath: box.rootPath)
        }
        let created: FSEventStreamRef? = withExtendedLifetime(box) {
            FSEventStreamCreate(kCFAllocatorDefault, callback, &context, paths, FSEventStreamEventId(kFSEventStreamEventIdSinceNow), 0.25, flags)
        }
        guard let created else { return false }
        FSEventStreamSetDispatchQueue(created, queue)
        guard FSEventStreamStart(created) else {
            FSEventStreamInvalidate(created)
            FSEventStreamRelease(created)
            return false
        }
        let installed: (didInstall: Bool, isRunning: Bool) = lock.withLock {
            if !running, stream == nil, stopGeneration == startStopGen {
                stream = created
                running = true
                generation &+= 1
                cached.removeAll()   // startup verification: force one initial stat per folder
                return (true, true)
            }
            return (false, running)
        }
        if !installed.didInstall {
            teardown(created)
            return installed.isRunning
        }
        return true
    }

    func stop() {
        let toStop: FSEventStreamRef? = lock.withLock {
            running = false
            stopGeneration &+= 1
            generation &+= 1
            cached.removeAll()
            let s = stream
            stream = nil
            return s
        }
        guard let toStop else { return }
        teardown(toStop)
    }

    func handleRootChanged() {
        stop()
        onRootChanged?()
    }

    func invalidate(folder: String) {
        lock.withLock {
            generation &+= 1
            cached.removeValue(forKey: folder)
        }
    }

    func invalidateAll() {
        lock.withLock {
            generation &+= 1
            cached.removeAll()
        }
    }

    /// Returns the folder's cached stamp when FSEvents is active and observed no change inside it;
    /// otherwise performs a stat scan via `pluginFolderStamp` and caches the result.
    func stamp(for folderName: String) -> String? {
        let lookup: (hit: String??, gen: UInt64) = lock.withLock {
            if running, let entry = cached[folderName] {
                return (entry, generation)
            }
            return (nil, generation)
        }
        if let hit = lookup.hit {
            return hit
        }
        let fresh = pluginFolderStamp(root.appendingPathComponent(folderName))
        lock.withLock {
            scans += 1
            if running, generation == lookup.gen {
                cached[folderName] = fresh
            }
        }
        return fresh
    }

    private func handleEvents(paths: [String], mustRescanAll: Bool, rootPath: String) {
        if mustRescanAll {
            invalidateAll()
            return
        }
        var dirty: Set<String> = []
        for raw in paths {
            if raw == rootPath || raw + "/" == rootPath {
                invalidateAll()
                return
            }
            guard raw.hasPrefix(rootPath) else { continue }
            let rel = String(raw.dropFirst(rootPath.count))
            let parts = rel.split(separator: "/").map(String.init)
            guard let top = parts.first, !top.isEmpty, !top.hasPrefix(".") else { continue }
            // Ignore changes inside hidden paths or node_modules (pluginFolderStamp skips both).
            if parts.dropFirst().contains(where: { $0.hasPrefix(".") || $0 == "node_modules" }) { continue }
            dirty.insert(top)
        }
        guard !dirty.isEmpty else { return }
        lock.withLock {
            generation &+= 1
            for folder in dirty { cached.removeValue(forKey: folder) }
        }
    }
}

/// Whether a folder is looked into now: it is there, it stood still since the last look, and this state of it has not
/// been looked into yet (taken, found the same, or refused).
func pluginFolderSettled(stamp: String?, last: String?, handled: String?) -> Bool {
    stamp != nil && stamp == last && stamp != handled
}

/// What a prepared copy of a changed folder is to the plug-in that is on.
enum PluginChange: Equatable {
    /// the same copy, or not this plug-in at all: nothing happens
    case none
    /// another version within what the person agreed to: it comes in by itself
    case takes
    /// another version that reaches further than the alert they agreed to said: it waits for their click on that alert
    case asks
}

/// A prepared copy comes in by itself only as another version of a plug-in that is on, and only when it carries no web
/// code and adds no server half. Web code runs in the person's signed-in window, and a server half runs on the Mac with
/// the app's access to files, keys and the internet; neither is taken up without the person's click, whatever Update
/// automatically says.
func pluginChange(_ prepared: PluginPrepared, id: String, on: PluginApproval) -> PluginChange {
    guard prepared.id == id, isPluginFingerprint(prepared.fingerprint), prepared.fingerprint != on.fingerprint else { return .none }
    return prepared.web || (prepared.server && !on.server) ? .asks : .takes
}

/// What the row of a changed plug-in says when its change does not come in by itself (the page shows it as it is).
let pluginAsksNote = "The new version waits for you."
func pluginLeftOutNote(_ why: String) -> String { "The new version was left out: \(why)" }

/// Seconds after which a folder state that was refused is looked into once more. A refusal can be the moment's doing
/// (the Mac busy, the build slow for once), and without a second look that version would stay out until the folder
/// changes again. One more try per state, never a loop.
let pluginRetrySeconds: TimeInterval = 30

/// Whether a refused state gets its one more try now.
func pluginRetriesNow(refused: String?, stamp: String?, retried: Bool, since: TimeInterval) -> Bool {
    refused != nil && refused == stamp && !retried && since >= pluginRetrySeconds
}

/// A plug-in taken up five times in five minutes changes faster than an AI writes: most likely it writes into its own
/// folder, and every take-up would restart the server for good. Its next change waits for a click.
func pluginChangesTooOften(_ takeUps: [Date], now: Date) -> Bool {
    takeUps.filter { now.timeIntervalSince($0) < 300 }.count >= 5
}

let pluginChangesTooOftenNote = "It changed five times in five minutes, so its changes wait for you."

/// Taking a change up restarts the server, which ends whatever it is doing. So it waits while the menu bar's Active
/// list has a row (a Workshop reply being written, a plug-in's own work, an AI request on this Mac), while the
/// recorder is open, and while the server runs another program (ffmpeg for an export or an enhance, a plug-in
/// being built). Not seen: an upload in flight, and work inside the server that starts no program.
func serverBusyHere(active: Int, recording: Bool, runsPrograms: Bool) -> Bool {
    active > 0 || recording || runsPrograms
}

private final class WeakPluginWatcher: @unchecked Sendable {
    weak var watcher: PluginFolderWatcher?
}

/// What the watcher remembers between looks (Shell.pluginLook). Nothing here decides what runs: that is the record.
@MainActor
final class PluginWatch {
    /// id → the folder's stamp at the look before this one
    var last: [String: String] = [:]
    /// id → the stamp of the state that was looked into
    var handled: [String: String] = [:]
    /// id → a new version that is copied and builds, waiting for the server to have nothing running
    var waiting: [String: PluginApproval] = [:]
    /// id → why the folder's newest state was not taken (its row says it)
    var notes: [String: String] = [:]
    /// id → when its changes were taken up by themselves
    var takeUps: [String: [Date]] = [:]
    /// id → the folder state the server refused, when, and whether it has had its one more try
    var refused: [String: (stamp: String, at: Date, retried: Bool)] = [:]
    var looking = false
    /// The page the window was on when the server was restarted, to go back to when it answers.
    var returnTo: URL?
    /// Active FSEvents watchers keyed by standardized plugins root path, evicted when a root is moved or deleted.
    private(set) var watchers: [String: PluginFolderWatcher] = [:]

    func stamp(for folderName: String, in root: URL) -> String? {
        let key = root.standardizedFileURL.path
        if let existing = watchers[key], !existing.isRunning {
            existing.stop()
            watchers.removeValue(forKey: key)
        }
        let watcher: PluginFolderWatcher
        if let existing = watchers[key] {
            watcher = existing
        } else {
            let ref = WeakPluginWatcher()
            let created = PluginFolderWatcher(root: root) { [weak self] in
                Task { @MainActor [weak self] in
                    guard let self else { return }
                    if let target = ref.watcher {
                        if self.watchers[key] === target {
                            self.watchers.removeValue(forKey: key)
                        }
                    } else if let current = self.watchers[key], !current.isRunning {
                        self.watchers.removeValue(forKey: key)
                    }
                }
            }
            ref.watcher = created
            if created.start() {
                watchers[key] = created
            }
            watcher = created
        }
        return watcher.stamp(for: folderName)
    }

    func forget(_ id: String) {
        last[id] = nil
        handled[id] = nil
        notes[id] = nil
        waiting[id] = nil
        takeUps[id] = nil
        refused[id] = nil
        watchers.values.forEach { $0.invalidateAll() }
    }
}

/// What the server answers to a prepare (the Mac app's Switch On, first step): the copy's id, name and fingerprint, and
/// what it has (a server half runs on this Mac, a web half adds pages).
struct PluginPrepared: Decodable {
    let id: String
    let name: String
    let fingerprint: String
    let server: Bool
    let web: Bool
}

private let recordProblem: [String: Any] = ["ok": false, "problem": "The Keychain did not keep the plug-in's record."]

/// The server's own sentence for a failed prepare ({ error }), or a plain one when there is none.
private func prepareProblem(_ body: Data) -> String {
    (try? JSONDecoder().decode([String: String].self, from: body))?["error"] ?? "Could not prepare the plug-in."
}

/// A POST to the open server with the window's cookies, whatever the status: the status and the body.
private func postPlugin(_ site: Site, _ path: String) async throws -> (Int, Data) {
    var request = URLRequest(url: URL(string: path, relativeTo: site.base) ?? site.base, timeoutInterval: 180)
    request.httpMethod = "POST"
    request.httpShouldHandleCookies = false
    request.allHTTPHeaderFields = HTTPCookie.requestHeaderFields(with: site.cookies)
    let (data, response) = try await URLSession.shared.data(for: request)
    return ((response as? HTTPURLResponse)?.statusCode ?? 0, data)
}

extension Shell {
    /// Answers a plug-in ask from the page (TitleBar.swift → onThisMacAsk). Only This Mac's own server answers; a malformed
    /// ask, or any other server, gets { ok: false }. A failure carries a `problem` sentence.
    func pluginAnswer(_ ask: PluginAsk?, done: @escaping ([String: Any]) -> Void) {
        guard let ask, runsHere, server != nil else { return done(["ok": false]) }
        switch ask {
        case .on(let folder):
            switchOn(folder, done: done)
        case .off(let id):
            var approved = PluginRecord.live.load()
            approved.on[id] = nil
            guard PluginRecord.live.save(approved) else { return done(recordProblem) }
            pluginWatch.forget(id)
            approvalsChanged()
            done(["ok": true])
        case .resume:
            setPluginsPaused(false)
            done(["ok": true])
        case .state:
            let record = PluginRecord.live.load()
            done(["ok": true, "auto": !record.waits, "folders": record.on.mapValues(\.folder),
                  "waiting": pluginWatch.waiting.keys.sorted(), "notes": pluginWatch.notes,
                  "crashed": UserDefaults.standard.bool(forKey: pluginsPausedByCrashesKey)])
        case .auto(false):
            // less runs by itself: no question asked
            var approved = PluginRecord.live.load()
            approved.waits = true
            guard PluginRecord.live.save(approved) else { return done(recordProblem) }
            pluginWatch.waiting = [:]
            done(["ok": true])
        case .auto(true):
            setAutoOn(done: done)
        case .show(let folder):
            done(["ok": showPluginFolder(folder)])
        }
    }

    /// This Mac's Switch All Off and Switch Back On (ThisMac.swift): the flag, then the server starts again with it.
    func setPluginsPaused(_ paused: Bool) {
        UserDefaults.standard.set(paused, forKey: pluginsPausedKey)
        UserDefaults.standard.set(false, forKey: pluginsPausedByCrashesKey)   // the person's own switch, either way
        restartServerHere()
    }

    /// The server here starts again (a restart, not a crash: the crash list stays). The window shows the starting page
    /// and loads the page it was on again when the server answers (serverReady), so the page sees the new set of plug-ins.
    func restartServerHere() {
        guard runsHere, let server else { return }
        if let url = webView.url, isSite(url, base) { pluginWatch.returnTo = url }
        webView.loadHTMLString(splashPage(), baseURL: nil)
        Task { await server.restart() }
    }

    /// Switch On, in two steps: the server takes a copy and builds it (nothing runs), then this app's own alert asks the
    /// person. The alert has no default button (pluginAlert): Return never approves, Escape cancels.
    private func switchOn(_ folder: String, done: @escaping ([String: Any]) -> Void) {
        Task {
            let site = await client()
            let path = "/api/plugins/folder/" + (folder.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? folder) + "/prepare"
            let prepared: PluginPrepared
            do {
                let (status, body) = try await postPlugin(site, path)
                guard status == 200, let ok = try? JSONDecoder().decode(PluginPrepared.self, from: body) else {
                    return done(["ok": false, "problem": prepareProblem(body)])
                }
                prepared = ok
            } catch {
                return done(["ok": false, "problem": "The server did not answer: \(error.localizedDescription)"])
            }
            guard let window = webView.window else { return done(["ok": false]) }
            let text = switchOnAlertText(name: prepared.name, folder: folder, server: prepared.server, web: prepared.web, auto: !PluginRecord.live.load().waits)
            let alert = pluginAlert(message: text.message, detail: text.detail, agree: "Switch On")
            alert.beginSheetModal(for: window) { [weak self] response in
                guard response == .alertSecondButtonReturn, let self else { return done(["ok": false]) }
                var approved = PluginRecord.live.load()
                approved.on[prepared.id] = PluginApproval(fingerprint: prepared.fingerprint, folder: folder, server: prepared.server)
                guard PluginRecord.live.save(approved) else { return done(recordProblem) }
                self.pluginWatch.forget(prepared.id)
                self.approvalsChanged()
                done(["ok": true])
            }
        }
    }

    /// Update automatically, back on: this app's own alert first (no default button: Return does nothing), because the ask comes from
    /// the page. Nothing restarts: the next look takes up what has changed.
    private func setAutoOn(done: @escaping ([String: Any]) -> Void) {
        guard let window = webView.window else { return done(["ok": false]) }
        let alert = pluginAlert(message: autoOnAlertText.message, detail: autoOnAlertText.detail, agree: "Switch On")
        alert.beginSheetModal(for: window) { [weak self] response in
            guard response == .alertSecondButtonReturn, let self else { return done(["ok": false]) }
            var approved = PluginRecord.live.load()
            approved.waits = false
            guard PluginRecord.live.save(approved) else { return done(recordProblem) }
            self.pluginWatch.handled = [:]
            self.pluginWatch.notes = [:]
            self.pluginWatch.takeUps = [:]
            done(["ok": true])
        }
    }

    /// The record changed: This Mac's count is updated and the server starts again with the new set.
    private func approvalsChanged() {
        pluginCount = PluginRecord.live.load().on.count
        restartServerHere()
    }

    /// One look at the folders of the plug-ins that are on (every pluginLookSeconds). A folder that changed and stood
    /// still is copied and test-built by the server (prepare: nothing of it runs). A copy that builds waits until the
    /// server has nothing running, then the record takes its fingerprint and the server starts again with it. One that
    /// does not build is left out: the copy that is on keeps running and the row says why.
    func pluginLook() async {
        guard runsHere, let server, server.state == .running, !pluginWatch.looking else { return }
        let watch = pluginWatch
        let record = PluginRecord.live.load()
        guard !record.waits, !record.on.isEmpty, !UserDefaults.standard.bool(forKey: pluginsPausedKey) else {
            watch.waiting = [:]
            return
        }
        watch.looking = true
        defer { watch.looking = false }
        for (id, on) in record.on {
            guard runsHere else { return }   // another server was opened during the look: nothing is prepared there
            let folder = pluginsFolder.appendingPathComponent(on.folder)
            let stamp = watch.stamp(for: on.folder, in: pluginsFolder)
            defer { watch.last[id] = stamp }
            if let r = watch.refused[id], pluginRetriesNow(refused: r.stamp, stamp: stamp, retried: r.retried, since: Date().timeIntervalSince(r.at)) {
                watch.refused[id]?.retried = true
                watch.handled[id] = nil
            }
            guard pluginFolderSettled(stamp: stamp, last: watch.last[id], handled: watch.handled[id]) else { continue }
            watch.handled[id] = stamp
            watch.waiting[id] = nil
            let site = await client()
            let path = "/api/plugins/folder/" + (on.folder.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? on.folder) + "/prepare"
            guard let (status, body) = try? await postPlugin(site, path) else {
                watch.handled[id] = nil   // no answer: the next look asks again
                continue
            }
            guard status == 200, let prepared = try? JSONDecoder().decode(PluginPrepared.self, from: body) else {
                watch.notes[id] = pluginLeftOutNote(prepareProblem(body))
                if let stamp, watch.refused[id]?.stamp != stamp { watch.refused[id] = (stamp, Date(), false) }
                continue
            }
            watch.notes[id] = nil
            watch.refused[id] = nil
            let change = pluginChange(prepared, id: id, on: on)
            if change == .none { continue }
            if pluginFolderStamp(folder) != stamp {
                watch.handled[id] = nil   // it moved while it was copied: not a state that stood still
            } else if change == .asks {
                watch.notes[id] = pluginAsksNote
            } else if pluginChangesTooOften(watch.takeUps[id] ?? [], now: Date()) {
                watch.notes[id] = pluginChangesTooOftenNote
            } else {
                watch.waiting[id] = PluginApproval(fingerprint: prepared.fingerprint, folder: on.folder, server: prepared.server)
            }
        }
        guard !watch.waiting.isEmpty, await !busyHere() else { return }
        // read again: the person may have switched something while this look ran
        var now = PluginRecord.live.load()
        var taken: [String] = []
        for (id, new) in watch.waiting where !now.waits && now.on[id]?.folder == new.folder && now.on[id]?.fingerprint != new.fingerprint {
            now.on[id] = new
            taken.append(id)
        }
        watch.waiting = [:]
        guard !taken.isEmpty, PluginRecord.live.save(now) else { return }
        for id in taken { watch.takeUps[id, default: []].append(Date()) }
        ServerLog.note("plug-ins changed in their folders (\(taken.sorted().joined(separator: ", "))): starting again with the new versions")
        approvalsChanged()
    }

    /// Whether the server here is in the middle of something a restart would end (serverBusyHere), asked now. No answer
    /// from the server counts as busy: nothing is restarted blind.
    private func busyHere() async -> Bool {
        guard runsHere, let server else { return true }
        let site = await client()
        guard let sessions: [SessionRow] = try? await site.get("/api/workshop/sessions/summary"),
              let rows: [PluginRow] = try? await site.get("/api/activity") else { return true }
        let active = activityRows(sessions: sessions, aiRunning: runners.running, plugin: rows, drawing: runners.drawing).active.count
        return serverBusyHere(active: active, recording: recorder.busy, runsPrograms: server.runsPrograms)
    }

    /// Show in Finder: the plug-in's folder, or the plugins folder itself for "". The plugins folder is made when missing.
    private func showPluginFolder(_ folder: String) -> Bool {
        let fm = FileManager.default
        do {
            try fm.createDirectory(at: pluginsFolder, withIntermediateDirectories: true)
        } catch {
            return false
        }
        let inside = pluginsFolder.appendingPathComponent(folder)
        let target = folder.isEmpty || !fm.fileExists(atPath: inside.path) ? pluginsFolder : inside
        NSWorkspace.shared.activateFileViewerSelecting([target])
        return true
    }
}
