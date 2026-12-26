// Settings → This Mac on the site (apps/captions ThisMacSection.tsx): the page sends `thismac-<what>` on the window
// handler (TitleBar.swift) and every message is answered with this app's state as a `mac-this` event. The app keeps
// all of it (servers, Take work from this server); the page only shows it. Worker buttons are plug-in rows (LaunchAgent.swift).
import AppKit
import AVFoundation
import Foundation

/// The questions the page may ask over the "thisMac" handler (TitleBar.swift); any other is answered as off.
/// "dropped" is answered by the window itself (AppWebView.dragItems). These have parts of their own:
/// "install:<claude|codex>:<key>" (installAsk), "ai-install:<id>" (aiInstallAsk), "native-editor:…" (NativeEditorBridge.swift),
/// and the Media Library's "import:…" (Import.swift).
let thisMacAsks = ["state", "start", "access", "access:off", "folder", "folder:copy", "download:location", "download:choose", "download:show", "cache:location", "cache:choose", "cache:show", "dropped", "files", "picked", "connect", "connect.link", "connect.unlink", "ai-install-progress", "disk-space", "recent-incidents", "pair"]

/// The files picked in this app's open panel for the page (Shell runOpenPanelWith), newest first, each once, at most
/// `cap` unless the current pick alone is larger. A second pick must not lose the first's while that
/// one is still being added.
func rememberPicks(_ new: [URL], in old: [URL], cap: Int = 1000) -> [URL] {
    let fresh = new.map(\.standardizedFileURL)
    let selected = Set(fresh)
    return Array((fresh + old.filter { !selected.contains($0) }).prefix(max(cap, fresh.count)))
}

/// "picked" lets the page index its selection on this computer even with a remote server.
/// Never return the history of files granted to other tools or another page.
final class PanelPicks {
    private(set) var current: [URL] = []
    private(set) var recent: [URL] = []

    func remember(_ urls: [URL], fromPanel: Bool) {
        if fromPanel { current = urls }
        recent = rememberPicks(urls, in: recent)
    }

    func files(for ask: String, here: Bool) -> [URL] {
        if ask == "picked" { return current }
        return here ? recent : []
    }
}

/// Match the chosen files to the page's File objects. Skip directories and missing files.
func pickedFilesReply(_ urls: [URL]) -> [String: Any] {
    let files: [[String: Any]] = urls.compactMap { url in
        guard let v = try? url.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey, .contentModificationDateKey]),
              v.isRegularFile == true, let size = v.fileSize else { return nil }
        return ["path": url.path, "name": url.lastPathComponent, "size": size,
                "modified": ((v.contentModificationDate?.timeIntervalSince1970 ?? 0) * 1000).rounded()]
    }
    return ["files": files]
}

/// "install:<claude|codex>:<key>" from Settings → Headless access, as its parts; nil for anything else. The key is the
/// one the page just made for that AI app (ctk_ and letters or digits), so nothing else can be put on a command line.
func installAsk(_ ask: String) -> (app: String, key: String)? {
    let parts = ask.split(separator: ":", omittingEmptySubsequences: false).map(String.init)
    guard parts.count == 3, parts[0] == "install", ["claude", "codex"].contains(parts[1]),
          parts[2].range(of: "^ctk_[A-Za-z0-9]{16,}$", options: .regularExpression) != nil else { return nil }
    return (parts[1], parts[2])
}

/// Codex's config.toml with one MCP server's table set to this address and key, and every other line as it was. Codex
/// has no flag for the header, so the table is written here: the same lines the page's own command writes.
func codexConfig(_ text: String, name: String, url: String, key: String) -> String {
    var kept: [Substring] = []
    var skipping = false
    for line in text.split(separator: "\n", omittingEmptySubsequences: false) {
        let t = line.trimmingCharacters(in: .whitespaces)
        if t.hasPrefix("[") { skipping = t == "[mcp_servers.\(name)]" || t.hasPrefix("[mcp_servers.\(name).") }
        if !skipping { kept.append(line) }
    }
    var out = kept.joined(separator: "\n")
    while out.hasSuffix("\n") { out.removeLast() }
    return (out.isEmpty ? "" : out + "\n\n") + "[mcp_servers.\(name)]\nurl = \"\(url)\"\nhttp_headers = { Authorization = \"Bearer \(key)\" }\n"
}

/// Installs the open server (its /api/mcp address, with the key the page just made) in Claude Code or Codex on this Mac:
/// what the page's Install does on a server that is not this computer. nil when it is done, else one sentence.
func installInAI(app: String, name: String = "creator-toolset", url: String, key: String,
                 home: URL = FileManager.default.homeDirectoryForCurrentUser) -> String? {
    let label = app == "claude" ? "Claude Code" : "Codex"
    guard let bin = binary(app, home: home) else { return "\(label) isn't on this Mac." }
    if app == "claude" {
        // Keep the credential off the process command line and out of project files.
        let folder = home.appendingPathComponent(".config/creator-toolset")
        let file = folder.appendingPathComponent(name + "-claude.json")
        let entry: String
        do {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true,
                                                    attributes: [.posixPermissions: 0o700])
            let headers = try JSONSerialization.data(withJSONObject: ["Authorization": "Bearer " + key])
            try headers.write(to: file, options: .atomic)
            try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file.path)
            let helper = "cat '" + file.path.replacingOccurrences(of: "'", with: "'\\''") + "'"
            let settings = ["type": "http", "url": url, "headersHelper": helper]
            entry = String(decoding: try JSONSerialization.data(withJSONObject: settings), as: UTF8.self)
        } catch {
            return "Could not save the private connection for Claude Code."
        }
        _ = runResult(bin, ["mcp", "remove", "--scope", "user", name], seconds: 20)
        guard let added = runResult(bin, ["mcp", "add-json", "--scope", "user", name, entry], seconds: 30) else {
            return "Claude Code did not answer. Try again."
        }
        if added.status == 0 { return nil }
        // its own words, without the key it may repeat
        let said = added.text.split(separator: "\n").first.map(String.init)?.replacingOccurrences(of: key, with: "…") ?? ""
        return said.isEmpty ? "Claude Code could not add it." : String(said.prefix(200))
    }
    let file = home.appendingPathComponent(".codex/config.toml")
    do {
        let old = FileManager.default.fileExists(atPath: file.path) ? try String(contentsOf: file, encoding: .utf8) : ""
        try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        let next = codexConfig(old, name: name, url: url, key: key)
        let current = FileManager.default.fileExists(atPath: file.path) ? try String(contentsOf: file, encoding: .utf8) : ""
        guard current == old else { return "Codex settings changed. Try again." }
        try next.write(to: file, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file.path)
        return nil
    } catch {
        return "Could not write Codex's settings at ~/.codex/config.toml."
    }
}

/// GET /api/voice-prefs' languages, the ones the person speaks (Settings → AI → Voice), for dictation's language
/// hint. A server without that page answers with an error, and dictation then chooses among the Mac's own languages.
struct VoiceLanguages: Decodable { let languages: [String] }

extension Shell {
    func voiceLanguages() async -> [String]? {
        guard let reply: VoiceLanguages = try? await client().get("/api/voice-prefs") else { return nil }
        return reply.languages.isEmpty ? nil : reply.languages
    }

    /// One `thismac-<what>` message: state, ai:on|off, select:<id>, add:<text>, rename:<id>:<name>, remove:<id>, forget,
    /// shortcut (opens the recording shortcut's chooser, RecordShortcut.swift), limits:on|off (Plan limits reading),
    /// dictation:<what>:<value> (Settings → AI → Voice → Dictation), shares:on|off (Settings → Computers → Shared drives).
    func thisMacCommand(_ what: String) {
        let parts = what.split(separator: ":", maxSplits: 2, omittingEmptySubsequences: false).map(String.init)
        let arg = parts.count > 1 ? parts[1] : ""
        var problem: String?
        switch parts[0] {
        case "ai":
            if arg == "on" {
                guard !aiOn else { break }
                confirmStart { [weak self] agreed in
                    guard let self else { return }
                    if agreed { self.setAI(true) }
                    self.pushThisMac()
                }
                return
            }
            setAI(false)
        case "select": select(arg)
        // the address may hold colons itself (https://…): everything after "add:"
        case "add": problem = addServer(String(what.dropFirst(4)))
        case "rename": if parts.count > 2 { renameServer(arg, to: parts[2]) }
        case "remove": removeServer(arg)
        case "forget": forgetThisMac()
        case "shortcut": RecordShortcut.shared.choose()
        case "limits": UserDefaults.standard.set(arg == "on", forKey: limitsReadingKey)
        case "page": break  // an older page's page:calm|busy: nothing opens by itself
        // dictation:<what>:<value> (Dictation.swift `command`)
        // dictation:test:1|0 runs Settings' microphone level as `mac-mic-level` events
        case "dictation" where arg == "test":
            let recorderUsingMic: Bool = switch recorder.phase {
            case .toolbar, .countdown, .recording, .paused: true
            case .idle, .saving, .uploading: false
            }
            let busy = Dictation.shared.phase == .recording || recorderUsingMic
            MicTest.run(parts.count > 2 && parts[2] == "1", busy: busy) { [weak self] level, name, error in
                let detail: [String: Any] = [
                    "level": level.map { Double($0) } ?? NSNull(),
                    "name": name ?? NSNull(),
                    "error": error ?? NSNull(),
                ]
                guard let data = try? JSONSerialization.data(withJSONObject: detail), let json = String(data: data, encoding: .utf8) else { return }
                self?.webView.evaluateJavaScript("window.dispatchEvent(new CustomEvent('mac-mic-level', {detail: \(json)}))")
            }
        case "dictation": Dictation.shared.command(arg, parts.count > 2 ? parts[2] : "")
        // recorder:<what>:<value> (Settings → Screen Recorder, RecordTypes.swift RecordPrefs)
        case "recorder": RecordPrefs.command(arg, parts.count > 2 ? parts[2] : "")
        // shares:on|off: connect the shared drives this Mac had when they answer (Places.swift)
        case "shares":
            Places.connectOn = arg == "on"
            if arg == "on" { Places.shared.lookAgain() }
        default: break
        }
        pushThisMac(problem: problem)
    }

    /// "access" from the page: turns on Network access (no password: phones pair with a link or the account).
    func accessFromOtherDevices() async -> [String: Any] {
        guard let server else { return thisMacState(problem: "There is no server on this Mac.") }
        if server.otherDevices { return thisMacState() }
        return thisMacState(problem: await setOtherDevices(true))
    }

    /// "folder" or "folder:copy" from the page (FootageFolderCard, "Choose a folder", setup's Library folder, or an import
    /// with no Media folder yet): this Mac's own open panel for one folder. The reply is { path, children, siblings } (the
    /// folder names in it and beside it), or { path: null } when cancelled. Choosing it is what lets this app read the
    /// folder; the server then adds it to the Library's watch list (api/library/watch.ts), which reads it in place.
    @MainActor func chooseFolder(copy: Bool = false) -> [String: Any] {
        let open = NSOpenPanel()
        open.canChooseDirectories = true
        open.canChooseFiles = false
        open.canCreateDirectories = true
        open.prompt = "Choose"
        open.message = copy
            ? "Choose a Source media folder for this workspace, separate from Project files and Final exports."
            : "Choose the folder with your videos. Nothing is moved."
        guard open.runModal() == .OK, let url = open.url else { return ["path": NSNull()] }
        Imports.chose(url.path)   // a Media Library copy may write into it (Import.swift)
        MediaFiles.add(url.path, server: MediaFiles.serverKey(base))  // and its videos are read here later: shot descriptions, transcripts, playing originals
        // the names of the folders in it and beside it: setup finds Source media, Project files and Final exports by them
        return ["path": url.path, "children": Imports.subfolders(url.path), "siblings": Imports.subfolders(url.deletingLastPathComponent().path)]
    }

    /// "download:choose" from the page (Settings → Storage › This computer, Download location › Change…): this Mac's open
    /// panel for the download cache's folder. Reply { path } or { path: null }. The worker reads it when it next starts.
    @MainActor func chooseDownloadFolder() -> [String: Any] {
        // the launch move to the default folder is still going: a second move now would split the files between the two
        if DownloadLocation.isMoving { return ["path": NSNull(), "error": "Your downloads are being moved. Try again in a minute."] }
        let open = NSOpenPanel()
        open.canChooseDirectories = true
        open.canChooseFiles = false
        open.canCreateDirectories = true
        open.prompt = "Choose"
        var notes: [String] = []
        if let old = DownloadLocation.chosen(), DownloadLocation.path() == nil {
            notes.append("Existing downloads will stay on the disconnected drive at \(old). Reconnect it and choose that folder again to use them.")
        }
        let prior = DownloadLocation.previous()
        if !prior.isEmpty {
            notes.append("To use previous downloads, reconnect their drive and select the folder below.\n" + prior.joined(separator: "\n"))
        }
        if !notes.isEmpty { open.message = notes.joined(separator: "\n\n") }
        guard open.runModal() == .OK, let url = open.url else { return ["path": NSNull()] }
        // a disk event while the panel was open may have started one (from here on the main thread, none can start)
        if DownloadLocation.isMoving { return ["path": NSNull(), "error": "Your downloads are being moved. Try again in a minute."] }
        // the cache's files come along first (a kept proxy may be the only copy); the new folder is kept only once they are there
        let from = DownloadLocation.path()
        do {
            let roots = cacheRoots(into: url.path)
            if let from {
                let servers = roots.map { $0.1.lastPathComponent } + ProxyCache.relays().map { $0.lastPathComponent }
                try ProxyCacheMove.changeLocation(from: URL(fileURLWithPath: from), to: url, servers: Set(servers))
            } else {
                try ProxyCacheMove.move(roots: roots)
            }
        } catch ProxyCacheMoveError.conflict(let name) {
            return ["path": NSNull(), "error": "The other folder has a different copy of \(name). Both files were kept. Choose another folder or resolve the conflict first."]
        } catch ProxyCacheMoveError.noSpace(let needed, let free) {
            return ["path": NSNull(), "error": "That disk has \(workBytes(free)) free; the downloads need \(workBytes(needed))."]
        } catch ProxyCacheMoveError.inside {
            return ["path": NSNull(), "error": "Choose a folder outside the one your downloads are in now."]
        } catch {
            return ["path": NSNull(), "error": error.localizedDescription]
        }
        DownloadLocation.didChoose(url.path, movedFrom: from)
        locationMoved()
        return ["path": url.path]
    }

    /// Settings → Storage › This computer (KeptRows.tsx): where the open server's download cache is, the Cache folder, and
    /// Change… / Show in Finder for each. Nil for any other ask.
    @MainActor func storageAsk(_ ask: String) -> [String: Any]? {
        switch ask {
        case "download:location": return ["path": downloadRoot().path]
        case "download:choose": return chooseDownloadFolder()
        case "download:show": return reveal(downloadRoot())
        // the folder the editor worker is told (the pick even while its disk is away)
        case "cache:location": let p = CacheFolder.reported(); return ["path": p.isEmpty ? NSNull() : p]
        case "cache:choose": return chooseCacheFolder()
        // the row's folder, only while its disk is there (reveal makes the folder: never one under /Volumes for a disk away)
        case "cache:show": let p = CacheFolder.reported(); return !p.isEmpty && CacheFolder.connected(p, mountPaths()) ? reveal(URL(fileURLWithPath: p)) : ["ok": false]
        default: return nil
        }
    }

    /// The open server's download cache: the Download location, else its own default folder.
    @MainActor private func downloadRoot() -> URL {
        if let p = DownloadLocation.path() { return URL(fileURLWithPath: p) }
        let local = server.flatMap { $0.url.host == base.host && $0.url.port == base.port ? $0.dataDir : nil }
        return ProxyCache.defaultRoot(server: base, localData: local)
    }

    /// Opens the folder in the Finder (made first: it may not exist before its first file).
    private func reveal(_ folder: URL) -> [String: Any] {
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        NSWorkspace.shared.activateFileViewerSelecting([folder])
        return ["ok": true]
    }

    /// Cache folder › Change…: this Mac's open panel. Nothing moves (the cache is disposable; the old folder can be deleted
    /// by hand); the open server hears of it at once (the editor worker reads it there). Reply { path } or { path: null }.
    @MainActor func chooseCacheFolder() -> [String: Any] {
        let open = NSOpenPanel()
        open.canChooseDirectories = true
        open.canChooseFiles = false
        open.canCreateDirectories = true
        open.prompt = "Choose"
        guard open.runModal() == .OK, let url = open.url else { return ["path": NSNull()] }
        UserDefaults.standard.set(url.path, forKey: CacheFolder.key)
        runner?.reportNow()
        return ["path": url.path]
    }

    /// What a Download location change moves when none was chosen: each server's default folder (ProxyCache.defaultRoot)
    /// to its own folder in the new one (ProxyCache.root).
    @MainActor private func cacheRoots(into location: String) -> [(URL, URL)] {
        let local = server.map { (ProxyCache.defaultRoot(server: $0.url, localData: $0.dataDir), ProxyCache.root(server: $0.url, location: location)) }
        return [local].compactMap { $0 } + servers.compactMap { URL(string: $0.url) }.map { (ProxyCache.root(server: $0, location: nil), ProxyCache.root(server: $0, location: location)) }
    }

    func pushThisMac(problem: String? = nil) {
        guard let data = try? JSONSerialization.data(withJSONObject: thisMacState(problem: problem)),
              let json = String(data: data, encoding: .utf8) else { return }
        webView.evaluateJavaScript("window.dispatchEvent(new CustomEvent('mac-this', {detail: \(json)}))")
    }

    /// Dispatches a `mac-native-editor` CustomEvent to the page (NativeEditorBridge.swift).
    func pushNativeEditorEvent(_ detail: [String: Any]) {
        guard let page = webView.url, isSite(page, base),
              let data = try? JSONSerialization.data(withJSONObject: detail),
              let json = String(data: data, encoding: .utf8) else { return }
        webView.evaluateJavaScript("window.dispatchEvent(new CustomEvent('mac-native-editor', {detail: \(json)}))")
    }

    func pushNativeDesignerEvent(_ detail: [String: Any]) {
        guard let page = webView.url, isSite(page, base),
              let data = try? JSONSerialization.data(withJSONObject: detail),
              let json = String(data: data, encoding: .utf8) else { return }
        webView.evaluateJavaScript("window.dispatchEvent(new CustomEvent('mac-native-designer', {detail: \(json)}))")
    }

    func thisMacState(problem: String? = nil) -> [String: Any] {
        [
            "answer": aiLine,
            "aiOn": aiOn,
            "running": ai.running,
            "lastError": ai.lastError ?? NSNull(),
            "notice": notice ?? NSNull(),
            "paired": pairedHere,
            // answers "pair": adds this Mac to the open server with the AI left as it is (its folders, LocationAgent.swift)
            "pairs": true,
            // on an account through the connect service (setup's Add this computer hides once it is); none = no service set
            "linked": connectService == nil ? NSNull() : linkedHere,
            // Settings → Computers → Reach from anywhere (Connect.swift): signed-out | off | unreachable | available |
            // removed (the page has the words); none = no connect service set
            "reach": connectService == nil ? NSNull() : reach.rawValue,
            // this Mac's names as the site matches its records: the name it pairs with, and the host name its worker reports
            "computer": Host.current().localizedName ?? macHostName(),
            "host": macHostName(),
            // this Mac's device id on the open server: the page's Connect binds its AI to it (setup's AI step)
            "device": deviceID(for: base) ?? NSNull(),
            "problem": problem ?? NSNull(),
            "servers": listed.map { ["id": $0.id, "name": $0.name, "url": $0.url, "current": $0.id == current] as [String: Any] },
            // the recording shortcut as shown ("" = none) and the plan-limits switch (Settings → General, Usage)
            "shortcut": RecordShortcut.shared.shortcut?.display ?? "",
            "limits": limitsReadingOn(),
            // Settings → General → Version
            "version": appVersion,
            // Settings → General → Dictation (Dictation.swift)
            "dictation": Dictation.shared.bridgeState(),
            // Settings → Screen Recorder
            "recorder": RecordPrefs.bridgeState(),
            // Settings → Computers → Shared drives (Places.swift)
            "shares": Places.connectOn,
        ]
    }
}

/// Settings → Providers can install or update a known program on this Mac, never supply a command or path.
func aiInstallAsk(_ ask: String) -> String? {
    if ask.hasPrefix("ai-update:") {
        let id = String(ask.dropFirst("ai-update:".count))
        return ["claude", "codex", "gemini", "antigravity", "opencode", "grok", "cursor", "musecode"].contains(id) ? id : nil
    }
    guard ask.hasPrefix("ai-install:") else { return nil }
    let id = String(ask.dropFirst("ai-install:".count))
    return ["claude", "codex", "gemini", "antigravity"].contains(id) ? id : nil
}

/// The JSON lines the install program printed (apps/captions api/install-bin.ts): the last { done, total, phase? }, and the
/// page's reply from its last { ok, message } ({ ok } or { ok: false, problem }; nil while there is none).
func aiInstallOutput(_ text: String) -> (progress: [String: Any]?, reply: [String: Any]?) {
    var progress: [String: Any]?, reply: [String: Any]?
    for line in text.split(separator: "\n") {
        guard let o = (try? JSONSerialization.jsonObject(with: Data(line.utf8))) as? [String: Any] else { continue }
        if let ok = o["ok"] as? Bool {
            var result: [String: Any] = ["ok": ok]
            if !ok { result["problem"] = o["message"] as? String ?? "Could not install it." }
            for key in ["before", "after", "manager", "skipped", "category"] {
                if let value = o[key] as? String { result[key] = value }
            }
            reply = result
        } else if o["done"] != nil, o["total"] != nil {
            var p: [String: Any] = ["done": o["done"]!, "total": o["total"]!]
            if let phase = o["phase"] as? String { p["phase"] = phase }
            progress = p
        }
    }
    return (progress, reply)
}

/// Installs an AI on this Mac with the server's own installer (server/dist/install.js on the bundled node), for a window
/// on another server: this Mac's server is not running then. One install at a time.
final class AiInstall: @unchecked Sendable {
    static let shared = AiInstall()
    private let lock = NSLock()
    private var output = ""
    private var running = false
    private var activeId: String?
    private var process: Process?

    private init() {
        // an installer is never left running once the app quits (a relaunch would start a second one beside it)
        NotificationCenter.default.addObserver(forName: NSApplication.willTerminateNotification, object: nil, queue: nil) { [weak self] _ in
            guard let self else { return }
            self.lock.lock(); defer { self.lock.unlock() }
            if self.process?.isRunning == true { self.process?.terminate() }
        }
    }

    /// { done, total, phase?, active? } of the install running now; 0 of 0 when none runs.
    var progress: [String: Any] {
        lock.lock(); defer { lock.unlock() }
        guard running else { return ["done": 0, "total": 0] }
        var p = aiInstallOutput(output).progress ?? ["done": 0, "total": 0]
        if let activeId { p["active"] = activeId }
        return p
    }

    func run(_ id: String, update: Bool, folder: URL, done: @escaping ([String: Any], @escaping () -> Void) -> Void) {
        lock.lock()
        if running { lock.unlock(); return done(["ok": false, "problem": "An install is running. Try again when it ends."], {}) }
        running = true
        activeId = id
        output = ""
        lock.unlock()
        let p = Process()
        p.executableURL = folder.appendingPathComponent("bin/node")
        p.arguments = ["dist/install.js", id] + (update ? ["update"] : [])
        p.currentDirectoryURL = folder
        var env = ProcessInfo.processInfo.environment.filter { ["HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "LANG", "LC_ALL"].contains($0.key) }
        env["PATH"] = "/usr/bin:/bin:/usr/sbin:/sbin"
        env["NODE_ENV"] = "production"
        env["CT_LOCAL"] = "1"
        env["CT_APP_FOLDER"] = appSupport.path   // where Antigravity and the managed Node.js go, as for the server (Server.swift)
        p.environment = env
        let pipe = Pipe()
        p.standardOutput = pipe
        p.standardError = FileHandle.nullDevice
        // the output is read here only, and the answer is its last line: read once the installer closes its output,
        // so no second reader can take that line first
        pipe.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            guard let self else { handle.readabilityHandler = nil; return }
            self.lock.lock()
            guard data.isEmpty else {
                self.output += String(decoding: data, as: UTF8.self)
                return self.lock.unlock()
            }
            handle.readabilityHandler = nil
            try? handle.close()
            let reply = aiInstallOutput(self.output).reply ?? ["ok": false, "problem": "Could not install it. Try again."]
            self.process = nil
            self.lock.unlock()
            // Keep running/activeId set until the caller finishes reporting the installed tool to the server.
            let finish = { [weak self] in
                guard let self else { return }
                self.lock.lock()
                self.running = false
                self.activeId = nil
                self.lock.unlock()
            }
            DispatchQueue.main.async { done(reply, finish) }
        }
        do {
            try p.run()
            lock.lock(); process = p; lock.unlock()
            // as the page waits for it: an install that hangs is stopped after an hour, and its answer is then a failure
            DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + 60 * 60) { if p.isRunning { p.terminate() } }
        } catch {
            pipe.fileHandleForReading.readabilityHandler = nil
            lock.lock(); running = false; activeId = nil; lock.unlock()
            done(["ok": false, "problem": "Could not start the installer."], {})
        }
    }
}

/// Settings → Dictation's microphone test: the microphone dictation would record (Settings' choice while connected, else
/// the default input) and its level, 0...1, about 20 times a second; a nil level when it stops or cannot start (with
/// `error` explaining why it could not start).
@MainActor enum MicTest {
    enum StartPlan<Device: Equatable>: Equatable {
        case pause
        case ask
        case use(Device)
        case fail(String)
    }

    private nonisolated static let deniedMessage = "Allow microphone access in System Settings."
    private nonisolated static let meter = MicMeter()
    private nonisolated static let queue = DispatchQueue(label: "mic-test")
    private nonisolated static let lock = NSLock()
    private nonisolated(unsafe) static var latestID = 0
    private static var active = false
    private static var activeSend: (@MainActor (Float?, String?, String?) -> Void)?

    /// Pure decision for starting the test: stay paused while a recording uses the mic, ask for mic permission, pick the chosen/default device, or say why it cannot start.
    nonisolated static func plan<Device: Equatable>(
        busy: Bool = false, status: AVAuthorizationStatus, chosen: Device?, fallback: Device?
    ) -> StartPlan<Device> {
        if busy { return .pause }
        switch status {
        case .notDetermined: return .ask
        case .authorized:
            if let device = chosen ?? fallback { return .use(device) }
            return .fail("No microphone found.")
        default:
            return .fail(deniedMessage)
        }
    }

    private static func nextID() -> Int {
        lock.lock(); defer { lock.unlock() }
        latestID += 1
        return latestID
    }

    private nonisolated static func isCurrent(_ id: Int) -> Bool {
        lock.lock(); defer { lock.unlock() }
        return latestID == id
    }

    static func run(_ on: Bool, busy: Bool = false, send: @escaping @MainActor (Float?, String?, String?) -> Void) {
        guard on else { return stop(notify: false) }
        active = true
        activeSend = send
        begin(id: nextID(), busy: busy, send: send)
    }

    /// Stops any running test. `wait: true` drains the capture queue so the device is released before dictation or
    /// screen recording opens it, even if an earlier async stop is still finishing.
    static func stop(wait: Bool = false, notify: Bool = true, error: String? = nil, ifCurrent id: Int? = nil) {
        if let id, !isCurrent(id) { return }
        if !active {
            if wait { queue.sync {} }
            return
        }
        active = false
        _ = nextID()
        let send = activeSend
        activeSend = nil
        if notify || error != nil { send?(nil, nil, error) }
        if wait { queue.sync { meter.stop() } } else { queue.async { meter.stop() } }
    }

    private static func begin(id: Int, busy: Bool = false, send: @escaping @MainActor (Float?, String?, String?) -> Void) {
        let uid = UserDefaults.standard.string(forKey: InputDevice.micKey) ?? ""
        let chosen = uid.isEmpty ? nil : AVCaptureDevice(uniqueID: uid)
        let fallback = AVCaptureDevice.default(for: .audio)
        switch plan(busy: busy, status: AVCaptureDevice.authorizationStatus(for: .audio), chosen: chosen, fallback: fallback) {
        case .pause:
            stop(ifCurrent: id)
        case .ask:
            Task { @MainActor in
                let granted = await AVCaptureDevice.requestAccess(for: .audio)
                guard isCurrent(id) else { return }
                if granted { begin(id: id, send: send) }
                else { stop(error: deniedMessage, ifCurrent: id) }
            }
        case .fail(let message):
            stop(error: message, ifCurrent: id)
        case .use(let device):
            let name = device.localizedName
            queue.async {
                guard isCurrent(id) else { return }
                do {
                    try meter.start(device: device) { level in
                        Task { @MainActor in
                            guard isCurrent(id) else { return }
                            send(level, name, nil)
                        }
                    }
                    Task { @MainActor in
                        guard isCurrent(id) else { return }
                        send(0, name, nil)
                    }
                } catch {
                    Task { @MainActor in stop(error: "Could not open the microphone.", ifCurrent: id) }
                }
            }
        }
    }
}
