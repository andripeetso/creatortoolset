// Native FilmCraft editor bridge (CreatorToolsetEditor): manages the bundled Rust editor helper's lifecycle,
// authenticates loopback JSON-lines RPC calls (`craft-control-protocol`), routes `native-editor:*` asks from the
// web view (`TitleBar.swift` / `Shell.swift`), resolves local/cached media (`NativeEditorMedia.swift`), and polls
// user-triggered events (`ct.events.poll`) back into HTTP saves, takes/library fetches, and `mac-native-editor`
// CustomEvents on the page.
import AppKit
import Darwin
import Foundation
import Security

// MARK: - Web ↔ Swift ask parsing

enum NativeEditorAsk {
    case status
    case open(editId: String, draftName: String, serverUrl: String?, bundle: [String: Any]?)
    case focus
    case close
    case relink(localKey: String, versionId: String, source: [String: Any])
    case nleState
    case nleRun(commands: [Any])
    case save
    case pruneUnused
}

/// Exact prefix/name check used by TitleBar's `thisMac` allow-list and Shell's dispatcher.
func isNativeEditorAsk(_ ask: String) -> Bool {
    switch ask {
    case "native-editor:status", "native-editor:focus", "native-editor:close",
         "native-editor:nle-state", "native-editor:save", "native-editor:prune-unused":
        return true
    default:
        return ask.hasPrefix("native-editor:open:")
            || ask.hasPrefix("native-editor:relink:")
            || ask.hasPrefix("native-editor:nle-run:")
    }
}

/// Validates an edit id or draft name interpolated into `/api/editor/<editId>/drafts/<draftName>/...`.
func isValidNativeEditorID(_ value: String) -> Bool {
    !value.isEmpty && value.count <= 100 && !value.contains("..")
        && value.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "_" || $0 == "-" || $0 == ".") }
}

/// Parses a `native-editor:*` ask into a typed command, or nil if malformed.
func nativeEditorAsk(_ ask: String) -> NativeEditorAsk? {
    switch ask {
    case "native-editor:status": return .status
    case "native-editor:focus": return .focus
    case "native-editor:close": return .close
    case "native-editor:nle-state": return .nleState
    case "native-editor:save": return .save
    case "native-editor:prune-unused": return .pruneUnused
    default: break
    }
    if ask.hasPrefix("native-editor:open:") {
        let payload = String(ask.dropFirst("native-editor:open:".count))
        guard let json = (try? JSONSerialization.jsonObject(with: Data(payload.utf8))) as? [String: Any],
              let editId = (json["editId"] as? String) ?? (json["edit"] as? String),
              let draftName = (json["draftName"] as? String) ?? (json["draft"] as? String),
              isValidNativeEditorID(editId), isValidNativeEditorID(draftName) else {
            return nil
        }
        let serverUrl = json["serverUrl"] as? String
        let bundle = json["bundle"] as? [String: Any]
        return .open(editId: editId, draftName: draftName, serverUrl: serverUrl, bundle: bundle)
    }
    if ask.hasPrefix("native-editor:relink:") {
        let payload = String(ask.dropFirst("native-editor:relink:".count))
        guard let json = (try? JSONSerialization.jsonObject(with: Data(payload.utf8))) as? [String: Any],
              let localKey = json["localKey"] as? String, !localKey.isEmpty,
              let versionId = json["versionId"] as? String, NativeEditorMedia.isValidVersionID(versionId),
              let source = json["source"] as? [String: Any] else {
            return nil
        }
        return .relink(localKey: localKey, versionId: versionId, source: source)
    }
    if ask.hasPrefix("native-editor:nle-run:") {
        let payload = String(ask.dropFirst("native-editor:nle-run:".count))
        guard let json = (try? JSONSerialization.jsonObject(with: Data(payload.utf8))) as? [String: Any],
              let commands = json["commands"] as? [Any] else {
            return nil
        }
        return .nleRun(commands: commands)
    }
    return nil
}

// MARK: - Loopback JSON-lines RPC (craft-control-protocol)

enum NativeEditorRPCError: LocalizedError, Equatable {
    case tokenGenerationFailed
    case portAllocationFailed
    case encodingFailed
    case connectionFailed(String)
    case timeout
    case invalidResponse(String)
    case remoteError(String)
    case startupTimeout(String)

    var errorDescription: String? {
        switch self {
        case .tokenGenerationFailed: return "Could not generate control token."
        case .portAllocationFailed: return "Could not allocate a local control port."
        case .encodingFailed: return "Could not encode control request."
        case .connectionFailed(let msg): return "Could not connect to native editor: \(msg)"
        case .timeout: return "Native editor request timed out."
        case .invalidResponse(let msg): return "Invalid response from native editor: \(msg)"
        case .remoteError(let msg): return msg
        case .startupTimeout(let msg): return "Native editor did not finish starting: \(msg)"
        }
    }

    var isStartingError: Bool {
        switch self {
        case .connectionFailed: return true
        case .remoteError(let msg): return msg.contains("FilmCraft is still starting")
        default: return false
        }
    }
}

enum NativeEditorRPC {
    /// Maximum reply line size (16 MiB) so large EDJ exports never truncate.
    static let maxLineBytes = 16 * 1024 * 1024
    static let defaultTimeout: TimeInterval = 30
    static let defaultStartupTimeout: TimeInterval = 15
    static let defaultStartupBackoff: TimeInterval = 0.15

    /// Converts a `TimeInterval` into a valid POSIX `timeval` (clamped >= 50ms, exact sec + usec).
    static func socketTimeoutValue(_ timeout: TimeInterval) -> timeval {
        let clamped = max(0.05, timeout)
        let whole = floor(clamped)
        var sec = Int(whole)
        var usec = Int32(((clamped - whole) * 1_000_000).rounded())
        if usec >= 1_000_000 {
            sec += 1
            usec = 0
        }
        return timeval(tv_sec: sec, tv_usec: max(0, usec))
    }

    /// Generates a cryptographically random 64-lowercase-hex session token via SecRandomCopyBytes.
    static func generateToken() throws -> String {
        var bytes = [UInt8](repeating: 0, count: 32)
        guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else {
            throw NativeEditorRPCError.tokenGenerationFailed
        }
        return bytes.map { String(format: "%02x", $0) }.joined()
    }

    /// Validates that a token is 64 lowercase/uppercase hex characters (matching craft_control_protocol::valid_token).
    static func isValidToken(_ token: String) -> Bool {
        token.count == 64 && token.allSatisfy { $0.isASCII && ($0.isHexDigit) }
    }

    /// Picks an ephemeral free TCP port on 127.0.0.1.
    static func pickFreePort() throws -> UInt16 {
        let fd = socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { throw NativeEditorRPCError.portAllocationFailed }
        defer { close(fd) }
        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_addr.s_addr = inet_addr("127.0.0.1")
        addr.sin_port = 0
        var len = socklen_t(MemoryLayout<sockaddr_in>.size)
        let bound = withUnsafeMutablePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(fd, $0, len) }
        }
        guard bound == 0 else { throw NativeEditorRPCError.portAllocationFailed }
        let named = withUnsafeMutablePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { getsockname(fd, $0, &len) }
        }
        guard named == 0 else { throw NativeEditorRPCError.portAllocationFailed }
        let port = UInt16(bigEndian: addr.sin_port)
        guard port > 0 else { throw NativeEditorRPCError.portAllocationFailed }
        return port
    }

    /// Encodes one JSON-lines request: `{"token":"...","method":"...","params":{...}}\n`.
    static func encodeRequest(token: String, method: String, params: [String: Any]) throws -> Data {
        let payload: [String: Any] = [
            "token": token,
            "method": method,
            "params": params,
        ]
        guard JSONSerialization.isValidJSONObject(payload),
              var data = try? JSONSerialization.data(withJSONObject: payload, options: []) else {
            throw NativeEditorRPCError.encodingFailed
        }
        // JSONSerialization produces single-line compact JSON by default; verify no raw newlines slip in.
        guard !data.contains(UInt8(ascii: "\n")), !data.contains(UInt8(ascii: "\r")) else {
            throw NativeEditorRPCError.encodingFailed
        }
        data.append(UInt8(ascii: "\n"))
        return data
    }

    /// Decodes one JSON-lines reply: `{"ok":true,"result":...}` or `{"ok":false,"error":"..."}`.
    static func decodeReply(_ lineData: Data) throws -> Any {
        guard let obj = (try? JSONSerialization.jsonObject(with: lineData)) as? [String: Any],
              let ok = obj["ok"] as? Bool else {
            throw NativeEditorRPCError.invalidResponse("malformed JSON reply")
        }
        if ok {
            return obj["result"] ?? NSNull()
        }
        let message = (obj["error"] as? String) ?? "unknown error"
        throw NativeEditorRPCError.remoteError(message)
    }

    /// Sends one request line over 127.0.0.1:<port> and reads one reply line (blocking, run off MainActor).
    static func sendRawLine(_ requestLine: Data, port: UInt16, timeout: TimeInterval = defaultTimeout) throws -> Data {
        let fd = socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else {
            throw NativeEditorRPCError.connectionFailed(String(cString: strerror(errno)))
        }
        defer { close(fd) }

        var yes: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &yes, socklen_t(MemoryLayout<Int32>.size))

        var tv = socketTimeoutValue(timeout)
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))
        setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))

        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_addr.s_addr = inet_addr("127.0.0.1")
        addr.sin_port = port.bigEndian

        let connected = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                connect(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        guard connected == 0 else {
            let err = errno
            if err == ETIMEDOUT || err == EAGAIN || err == EWOULDBLOCK { throw NativeEditorRPCError.timeout }
            throw NativeEditorRPCError.connectionFailed(String(cString: strerror(err)))
        }

        // Write full line
        try requestLine.withUnsafeBytes { rawBuf in
            guard let base = rawBuf.baseAddress else { return }
            var sent = 0
            while sent < requestLine.count {
                let n = send(fd, base.advanced(by: sent), requestLine.count - sent, 0)
                if n < 0 {
                    let err = errno
                    if err == EINTR { continue }
                    if err == EAGAIN || err == EWOULDBLOCK || err == ETIMEDOUT { throw NativeEditorRPCError.timeout }
                    throw NativeEditorRPCError.connectionFailed(String(cString: strerror(err)))
                }
                if n == 0 {
                    throw NativeEditorRPCError.connectionFailed("connection closed while sending")
                }
                sent += n
            }
        }

        // Read until '\n'
        var received = Data()
        var buf = [UInt8](repeating: 0, count: 65536)
        while received.count < maxLineBytes {
            let n = recv(fd, &buf, buf.count, 0)
            if n < 0 {
                let err = errno
                if err == EINTR { continue }
                if err == EAGAIN || err == EWOULDBLOCK || err == ETIMEDOUT { throw NativeEditorRPCError.timeout }
                throw NativeEditorRPCError.connectionFailed(String(cString: strerror(err)))
            }
            if n == 0 { break }
            received.append(buf, count: n)
            if let nl = received.firstIndex(of: UInt8(ascii: "\n")) {
                return Data(received[..<nl])
            }
        }
        if received.isEmpty {
            throw NativeEditorRPCError.invalidResponse("empty reply (EOF)")
        }
        if received.count >= maxLineBytes {
            throw NativeEditorRPCError.invalidResponse("reply exceeded \(maxLineBytes) bytes")
        }
        return received
    }

    /// Async single RPC call; runs socket I/O off the cooperative main actor.
    static func call(
        port: UInt16,
        token: String,
        method: String,
        params: [String: Any] = [:],
        timeout: TimeInterval = defaultTimeout
    ) async throws -> Any {
        let requestLine = try encodeRequest(token: token, method: method, params: params)
        let replyLine = try await Task.detached(priority: .userInitiated) {
            try sendRawLine(requestLine, port: port, timeout: timeout)
        }.value
        return try decodeReply(replyLine)
    }

    /// Calls an RPC method, retrying while the helper is starting up (`connection refused` or `"FilmCraft is still starting"`).
    static func callWithStartupRetry(
        port: UInt16,
        token: String,
        method: String,
        params: [String: Any] = [:],
        timeout: TimeInterval = defaultTimeout,
        startupBudget: TimeInterval = defaultStartupTimeout,
        backoff: TimeInterval = defaultStartupBackoff,
        isAlive: @Sendable () -> Bool = { true }
    ) async throws -> Any {
        let requestLine = try encodeRequest(token: token, method: method, params: params)
        let deadline = Date().addingTimeInterval(startupBudget)

        while true {
            guard isAlive() else {
                throw NativeEditorRPCError.connectionFailed("native editor exited during startup")
            }
            do {
                let replyLine = try await Task.detached(priority: .userInitiated) {
                    try sendRawLine(requestLine, port: port, timeout: timeout)
                }.value
                return try decodeReply(replyLine)
            } catch let rpcError as NativeEditorRPCError where rpcError.isStartingError {
                if Date() >= deadline {
                    throw NativeEditorRPCError.startupTimeout(rpcError.localizedDescription)
                }
                let nanos = UInt64(max(0.01, backoff) * 1_000_000_000)
                try await Task.sleep(nanoseconds: nanos)
            }
        }
    }
}

// MARK: - NativeEditorBridge

@MainActor
final class NativeEditorBridge {
    /// Binary discovery order:
    /// 1. `Bundle.main.bundleURL/Contents/Helpers/CreatorToolsetEditor`
    /// 2. `CT_NATIVE_EDITOR_BIN` environment override
    /// 3. Dev fallback relative to repo root (`apps/editor-native/target/{release,debug}/filmcraft`)
    nonisolated static func binaryURL(
        bundleURL: URL = Bundle.main.bundleURL,
        environment: [String: String] = ProcessInfo.processInfo.environment,
        devSearchRoots: [URL]? = nil,
        isExecutable: (String) -> Bool = { FileManager.default.isExecutableFile(atPath: $0) }
    ) -> URL? {
        // 1. Bundled helper inside the .app
        let bundled = bundleURL.appendingPathComponent("Contents/Helpers/CreatorToolsetEditor")
        if isExecutable(bundled.path) { return bundled }

        // 2. Explicit environment override
        if let override = environment["CT_NATIVE_EDITOR_BIN"]?.trimmingCharacters(in: .whitespacesAndNewlines),
           !override.isEmpty {
            let url = URL(fileURLWithPath: override)
            if isExecutable(url.path) { return url }
        }

        // 3. Dev fallback relative to repo root
        let roots: [URL]
        if let devSearchRoots {
            roots = devSearchRoots
        } else {
            var seeds: [URL] = [
                URL(fileURLWithPath: FileManager.default.currentDirectoryPath),
                bundleURL,
                URL(fileURLWithPath: #filePath).deletingLastPathComponent(),
            ]
            var walked: [URL] = []
            var seen = Set<String>()
            for seed in seeds {
                var dir = seed.standardizedFileURL
                for _ in 0..<8 {
                    if seen.insert(dir.path).inserted { walked.append(dir) }
                    let parent = dir.deletingLastPathComponent()
                    if parent.path == dir.path { break }
                    dir = parent
                }
            }
            seeds = walked
            roots = seeds
        }

        for root in roots {
            for rel in ["apps/editor-native/target/release/filmcraft", "apps/editor-native/target/debug/filmcraft"] {
                let candidate = root.appendingPathComponent(rel)
                if isExecutable(candidate.path) { return candidate }
            }
        }
        return nil
    }

    // MARK: Dependencies wired by Shell
    var getSite: (() async -> Site)?
    var getWorkspace: (() async -> String?)?
    var getBaseURL: (() -> URL)?
    var extraAllowedPaths: (() -> [String])?
    var dispatchEvent: (([String: Any]) -> Void)?
    var onShowMainWindow: (() -> Void)?
    /// Overrideable cache root for tests.
    var mediaCacheRoot: URL? = nil

    // MARK: Live helper state
    private var process: Process?
    private var stdinPipe: Pipe?
    private var controlPort: UInt16?
    private var controlToken: String?
    private var pollTask: Task<Void, Never>?
    private var pollingInFlight = false
    private var shuttingDown = false
    private var sessionGeneration: UInt64 = 0
    private var eventTasks: [UUID: Task<Void, Never>] = [:]

    private(set) var activeEditId: String?
    private(set) var activeDraftName: String?
    private(set) var activeLibraryId: String?
    private(set) var activeWorkspaceId: String?
    private(set) var sessionServerBase: URL?
    private(set) var isDirty: Bool = false
    private(set) var localCount: Int = 0

    var isRunning: Bool {
        if let process { return process.isRunning }
        // Supports mock RPC server attachment in unit tests
        return controlPort != nil && controlToken != nil
    }

    var currentPort: UInt16? { controlPort }

    /// Test helper: attaches the bridge to a mock loopback RPC server without spawning a child process.
    func attachForTesting(
        port: UInt16,
        token: String,
        editId: String? = nil,
        draftName: String? = nil,
        libraryId: String? = nil,
        serverBase: URL? = nil
    ) {
        self.controlPort = port
        self.controlToken = token
        self.activeEditId = editId
        self.activeDraftName = draftName
        self.activeLibraryId = libraryId
        self.sessionServerBase = serverBase
    }

    /// Waits for any in-flight polled event child tasks to finish (for deterministic tests).
    func waitForEventTasks() async {
        while !eventTasks.isEmpty {
            let current = Array(eventTasks.values)
            for task in current { await task.value }
        }
    }

    // MARK: - Static pure helpers (testable)

    /// Builds a whitelisted environment for the helper process so arbitrary parent `FILMCRAFT_*` vars never leak.
    nonisolated static func helperEnvironment(
        parent: [String: String] = ProcessInfo.processInfo.environment,
        token: String,
        runtimePath: String? = nil
    ) -> [String: String] {
        let allowedExact: Set<String> = ["HOME", "USER", "LOGNAME", "PATH", "TMPDIR", "LANG"]
        var env: [String: String] = [:]
        for (key, value) in parent {
            if allowedExact.contains(key) || key.hasPrefix("LC_") {
                env[key] = value
            }
        }
        env["FILMCRAFT_CONTROL_TOKEN"] = token
        if let runtimePath, !runtimePath.isEmpty {
            let currentPath = env["PATH"] ?? "/usr/bin:/bin:/usr/sbin:/sbin"
            env["PATH"] = "\(runtimePath):\(currentPath)"
        }
        return env
    }

    /// Builds `/api/library/<libId>/assets` with `URLComponents` + `[URLQueryItem]` and escapes `+` and `;`.
    nonisolated static func libraryAssetsPath(libraryId: String, query: String, cursor: String?) -> String {
        var components = URLComponents()
        components.path = "/api/library/\(libraryId)/assets"
        var items = [URLQueryItem(name: "kind", value: "video,audio,image")]
        if !query.isEmpty {
            items.append(URLQueryItem(name: "q", value: query))
        }
        if let cursor, !cursor.isEmpty {
            items.append(URLQueryItem(name: "cursor", value: cursor))
        }
        components.queryItems = items
        if let encoded = components.percentEncodedQuery {
            components.percentEncodedQuery = encoded
                .replacingOccurrences(of: "+", with: "%2B")
                .replacingOccurrences(of: ";", with: "%3B")
        }
        return components.string ?? "/api/library/\(libraryId)/assets?kind=video,audio,image"
    }

    /// Maps a server `AssetCard` item onto FilmCraft's `LibraryClipMeta` shape.
    nonisolated static func mapLibraryAssetCard(_ item: [String: Any]) -> [String: Any]? {
        guard let versionId = item["versionId"] as? String, !versionId.isEmpty else { return nil }
        var mapped: [String: Any] = [
            "versionId": versionId,
            "name": (item["title"] as? String) ?? (item["name"] as? String) ?? "",
        ]
        if let assetId = (item["assetId"] as? String) ?? (item["id"] as? String), !assetId.isEmpty {
            mapped["assetId"] = assetId
        }
        if let mediaKind = (item["kind"] as? String) ?? (item["mediaKind"] as? String), !mediaKind.isEmpty {
            mapped["mediaKind"] = mediaKind
        }
        if let duration = item["durationS"] ?? item["duration"], !(duration is NSNull) {
            mapped["duration"] = duration
        }
        if let w = item["width"] ?? item["w"], !(w is NSNull) {
            mapped["w"] = w
        }
        if let h = item["height"] ?? item["h"], !(h is NSNull) {
            mapped["h"] = h
        }
        if let fps = item["fps"], !(fps is NSNull) {
            mapped["fps"] = fps
        }
        return mapped
    }

    /// Strips any local disk path bindings from a source dictionary so they never leak into persisted timelines.
    nonisolated static func stripLocalMediaKeys(from source: [String: Any]) -> [String: Any] {
        var clean = source
        clean.removeValue(forKey: "file_path")
        clean.removeValue(forKey: "proxy_path")
        clean.removeValue(forKey: "filePath")
        clean.removeValue(forKey: "proxyPath")
        return clean
    }

    // MARK: - thisMac ask dispatcher

    func handleAsk(_ rawAsk: String) async -> [String: Any] {
        guard let ask = nativeEditorAsk(rawAsk) else {
            return ["ok": false, "error": "Invalid native editor request."]
        }
        switch ask {
        case .status:
            return statusReply()
        case .open(let editId, let draftName, _, let bundle):
            return await openSession(editId: editId, draftName: draftName, providedBundle: bundle)
        case .focus:
            return await focusEditor()
        case .close:
            await closeSession()
            return ["ok": true]
        case .relink(let localKey, let versionId, let source):
            return await relinkSource(localKey: localKey, versionId: versionId, source: source)
        case .nleState:
            return await nleState()
        case .nleRun(let commands):
            return await nleRun(commands: commands)
        case .save:
            return await saveSession()
        case .pruneUnused:
            return await pruneUnusedSources()
        }
    }

    func statusReply() -> [String: Any] {
        let bin = Self.binaryURL()
        return [
            "available": bin != nil,
            "running": isRunning,
            "open": isRunning && activeEditId != nil,
            "editId": activeEditId as Any? ?? NSNull(),
            "draftName": activeDraftName as Any? ?? NSNull(),
            "dirty": isDirty,
            "localCount": localCount,
            "binaryPath": bin?.path as Any? ?? NSNull(),
        ]
    }

    // MARK: - Session Open / Focus / Close

    private func openSession(
        editId: String,
        draftName: String,
        providedBundle: [String: Any]?
    ) async -> [String: Any] {
        guard let getSite else {
            return ["ok": false, "error": "No server connection available."]
        }

        sessionGeneration &+= 1
        let gen = sessionGeneration
        stopPolling()
        cancelEventTasks()

        var site = await getSite()
        guard sessionGeneration == gen else {
            return ["ok": false, "error": "Editor session was superseded."]
        }
        let workspace = await getWorkspace?()
        guard sessionGeneration == gen else {
            return ["ok": false, "error": "Editor session was superseded."]
        }
        site.workspace = workspace

        // 1. Fetch bundle from server if not provided inline
        var bundle: [String: Any]
        if let providedBundle {
            bundle = providedBundle
        } else {
            do {
                let data = try await site.getData("/api/editor/\(editId)/drafts/\(draftName)/native-bundle")
                guard sessionGeneration == gen else {
                    return ["ok": false, "error": "Editor session was superseded."]
                }
                guard let parsed = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
                    return ["ok": false, "error": "Server returned an invalid native editor bundle."]
                }
                bundle = parsed
            } catch {
                return ["ok": false, "error": "Could not load draft bundle: \(error.localizedDescription)"]
            }
        }

        let libraryId = (bundle["libraryId"] as? String)
            ?? ((bundle["edit"] as? [String: Any])?["libraryId"] as? String)
            ?? ((bundle["libraries"] as? [[String: Any]])?.first?["id"] as? String)
        let workspaceId = (bundle["workspaceId"] as? String)
            ?? ((bundle["edit"] as? [String: Any])?["workspaceId"] as? String)
            ?? workspace
        site.workspace = workspaceId
        let hintedPaths = (bundle["places"] as? [String: String]) ?? [:]
        let extraPaths = extraAllowedPaths?() ?? []

        // 2. Resolve all timeline media sources via NativeEditorMedia (passing paths ONLY in top-level mediaMap)
        bundle = await enrichBundleWithMediaPaths(
            bundle,
            editId: editId,
            site: site,
            workspace: workspaceId,
            libraryId: libraryId,
            hintedPaths: hintedPaths,
            extraGranted: extraPaths
        )
        guard sessionGeneration == gen else {
            return ["ok": false, "error": "Editor session was superseded."]
        }

        // 3. Ensure helper is running (spawns if needed)
        let port: UInt16
        let token: String
        let spawnedFresh: Bool
        do {
            (port, token, spawnedFresh) = try ensureRunning()
        } catch {
            return ["ok": false, "error": error.localizedDescription]
        }

        // 4. Send `ct.session.open` with startup retry; always bind serverUrl to the authenticated site.base
        var openParams = bundle
        openParams["editId"] = editId
        openParams["draftName"] = draftName
        openParams["serverUrl"] = site.base.absoluteString
        if openParams["edj"] == nil,
           let draft = bundle["draft"] as? [String: Any],
           let tl = draft["timeline"] as? [String: Any] {
            openParams["edj"] = tl
        }

        let runningProcess = process
        do {
            _ = try await NativeEditorRPC.callWithStartupRetry(
                port: port,
                token: token,
                method: "ct.session.open",
                params: openParams,
                isAlive: { runningProcess?.isRunning ?? true }
            )
        } catch {
            if spawnedFresh {
                await terminateHelperAsync(graceSeconds: 1.0)
            }
            return ["ok": false, "error": error.localizedDescription]
        }

        guard sessionGeneration == gen else {
            if spawnedFresh {
                await terminateHelperAsync(graceSeconds: 1.0)
            }
            return ["ok": false, "error": "Editor session was superseded."]
        }

        activeEditId = editId
        activeDraftName = draftName
        activeLibraryId = libraryId
        activeWorkspaceId = workspaceId
        sessionServerBase = site.base
        isDirty = false
        localCount = countLocalSources(in: bundle)

        // 5. Bring native editor window to front & start 200ms event poll
        _ = await focusEditor()
        guard sessionGeneration == gen else {
            return ["ok": false, "error": "Editor session was superseded."]
        }
        startPolling()

        return [
            "ok": true,
            "port": Int(port),
            "editId": editId,
            "draftName": draftName,
        ]
    }

    private func focusEditor() async -> [String: Any] {
        guard isRunning, let port = controlPort, let token = controlToken else {
            return ["ok": false, "error": "Native editor is not running."]
        }
        _ = try? await NativeEditorRPC.call(port: port, token: token, method: "ui.focus", params: [:], timeout: 5)
        if let pid = process?.processIdentifier,
           let app = NSRunningApplication(processIdentifier: pid) {
            app.activate()
        }
        return ["ok": true]
    }

    func closeSession() async {
        sessionGeneration &+= 1
        stopPolling()
        cancelEventTasks()
        let prevEdit = activeEditId
        let prevDraft = activeDraftName
        if let port = controlPort, let token = controlToken {
            _ = try? await NativeEditorRPC.call(port: port, token: token, method: "ct.session.close", params: [:], timeout: 3)
        }
        await terminateHelperAsync(graceSeconds: 1.5)
        clearSessionState()
        if let prevEdit, let prevDraft {
            emitEvent(["type": "closed", "editId": prevEdit, "draftName": prevDraft])
        }
    }

    /// Synchronous bounded teardown strictly for app quit (`AppDelegate.applicationShouldTerminate` / `willTerminateNotification`).
    func terminateSynchronously() {
        sessionGeneration &+= 1
        stopPolling()
        cancelEventTasks()
        terminateHelperSynchronously(graceSeconds: 1.0)
        clearSessionState()
    }

    // MARK: - Relink / Prune / NLE Bridge / Save

    private func siteForSession() async -> Site? {
        guard let getSite else { return nil }
        var site = await getSite()
        if let expected = sessionServerBase, site.base != expected {
            return nil
        }
        site.workspace = activeWorkspaceId
        return site
    }

    private func relinkSource(localKey: String, versionId: String, source: [String: Any]) async -> [String: Any] {
        guard isRunning, let port = controlPort, let token = controlToken else {
            return ["ok": false, "error": "Native editor is not running."]
        }
        let gen = sessionGeneration
        guard let site = await siteForSession() else {
            return ["ok": false, "error": "No matching server connection available."]
        }
        guard sessionGeneration == gen else {
            return ["ok": false, "error": "Editor session changed."]
        }

        var cleanSource = Self.stripLocalMediaKeys(from: source)
        cleanSource["versionId"] = versionId
        cleanSource["local"] = false

        let resolved = await NativeEditorMedia.resolveSourceMedia(
            key: versionId,
            source: cleanSource,
            site: site,
            workspace: activeWorkspaceId,
            libraryId: activeLibraryId,
            editId: activeEditId,
            extraGranted: extraAllowedPaths?() ?? [],
            cacheRoot: mediaCacheRoot
        )
        guard sessionGeneration == gen else {
            return ["ok": false, "error": "Editor session changed."]
        }

        var params: [String: Any] = [
            "localKey": localKey,
            "versionId": versionId,
            "source": cleanSource,
        ]
        if let resolved {
            params["file_path"] = resolved.filePath
            if let proxyPath = resolved.proxyPath {
                params["proxy_path"] = proxyPath
            }
        }

        do {
            let result = try await NativeEditorRPC.call(port: port, token: token, method: "ct.relink", params: params)
            if var dict = result as? [String: Any] {
                if let lc = dict["localCount"] as? Int, sessionGeneration == gen {
                    self.localCount = lc
                }
                if dict["ok"] == nil { dict["ok"] = true }
                return dict
            }
            return ["ok": true]
        } catch {
            return ["ok": false, "error": error.localizedDescription]
        }
    }

    func pruneUnusedSources() async -> [String: Any] {
        guard isRunning, let port = controlPort, let token = controlToken else {
            return ["ok": false, "error": "Native editor is not running."]
        }
        let gen = sessionGeneration
        do {
            let result = try await NativeEditorRPC.call(port: port, token: token, method: "ct.sources.prune_unused", params: [:])
            guard sessionGeneration == gen else {
                return ["ok": false, "error": "Editor session changed."]
            }
            if var dict = result as? [String: Any] {
                if let lc = dict["localCount"] as? Int {
                    self.localCount = lc
                }
                dict["ok"] = true
                return dict
            }
            return ["ok": true, "result": result]
        } catch {
            return ["ok": false, "error": error.localizedDescription]
        }
    }

    private func nleState() async -> [String: Any] {
        guard isRunning, let port = controlPort, let token = controlToken else {
            return ["ok": false, "error": "Native editor is not running."]
        }
        do {
            let result = try await NativeEditorRPC.call(port: port, token: token, method: "ct.nle.state", params: [:])
            return ["ok": true, "result": result]
        } catch {
            return ["ok": false, "error": error.localizedDescription]
        }
    }

    private func nleRun(commands: [Any]) async -> [String: Any] {
        guard isRunning, let port = controlPort, let token = controlToken else {
            return ["ok": false, "error": "Native editor is not running."]
        }
        do {
            let result = try await NativeEditorRPC.call(
                port: port,
                token: token,
                method: "ct.nle.run",
                params: ["commands": commands]
            )
            return ["ok": true, "result": result]
        } catch {
            return ["ok": false, "error": error.localizedDescription]
        }
    }

    @discardableResult
    func saveSession() async -> [String: Any] {
        guard isRunning, let port = controlPort, let token = controlToken,
              let editId = activeEditId, let draftName = activeDraftName else {
            return ["ok": false, "error": "No native editor session is open."]
        }
        let gen = sessionGeneration
        guard let site = await siteForSession() else {
            let err = "Active server changed; reopen the draft before saving."
            emitEvent(["type": "save_error", "editId": editId, "draftName": draftName, "error": err])
            return ["ok": false, "error": err]
        }
        guard sessionGeneration == gen else {
            return ["ok": false, "error": "Editor session changed."]
        }

        do {
            let exported = try await NativeEditorRPC.call(port: port, token: token, method: "ct.session.export_edj", params: [:])
            guard sessionGeneration == gen else {
                return ["ok": false, "error": "Editor session changed."]
            }
            let timeline: Any
            if let dict = exported as? [String: Any] {
                if let lc = dict["localCount"] as? Int {
                    self.localCount = lc
                }
                timeline = dict["timeline"] ?? dict["edj"] ?? dict
            } else {
                timeline = exported
            }
            guard let timelineDict = timeline as? [String: Any] else {
                let err = "Native editor exported an invalid timeline."
                emitEvent(["type": "save_error", "editId": editId, "draftName": draftName, "error": err])
                return ["ok": false, "error": err]
            }

            let responseData = try await site.putData(
                "/api/editor/\(editId)/drafts/\(draftName)/timeline",
                ["timeline": timelineDict]
            )
            guard sessionGeneration == gen else {
                return ["ok": false, "error": "Editor session changed."]
            }
            let editObj = (try? JSONSerialization.jsonObject(with: responseData)) as? [String: Any]

            if let marked = (try? await NativeEditorRPC.call(
                port: port,
                token: token,
                method: "ct.session.mark_saved",
                params: ["filed": NSNull()]
            )) as? [String: Any],
               let lc = marked["localCount"] as? Int {
                self.localCount = lc
            }
            isDirty = false

            var event: [String: Any] = [
                "type": "saved",
                "editId": editId,
                "draftName": draftName,
                "localCount": self.localCount,
                "filed": NSNull(),
            ]
            if let editObj { event["edit"] = editObj }
            emitEvent(event)

            var reply: [String: Any] = ["ok": true, "localCount": self.localCount]
            if let editObj { reply["edit"] = editObj }
            return reply
        } catch {
            let message = error.localizedDescription
            emitEvent(["type": "save_error", "editId": editId, "draftName": draftName, "error": message])
            return ["ok": false, "error": message]
        }
    }

    // MARK: - Helper Process Lifecycle

    private func ensureRunning() throws -> (port: UInt16, token: String, spawnedFresh: Bool) {
        if let p = process, p.isRunning, let port = controlPort, let token = controlToken {
            return (port, token, false)
        }
        // If attached to a test server without a spawned Process, reuse it
        if process == nil, let port = controlPort, let token = controlToken {
            return (port, token, false)
        }

        guard let binary = Self.binaryURL() else {
            throw NSError(
                domain: "NativeEditorBridge",
                code: 1,
                userInfo: [NSLocalizedDescriptionKey: "Native editor binary is not available on this Mac."]
            )
        }

        let port = try NativeEditorRPC.pickFreePort()
        let token = try NativeEditorRPC.generateToken()

        let proc = Process()
        proc.executableURL = binary
        proc.arguments = [
            "--creator-toolset",
            "--control", String(port),
            "--exit-on-stdin-eof",
            "--no-recover",
        ]

        // Secret control token is passed ONLY via whitelisted Process.environment, never on argv or logged.
        proc.environment = Self.helperEnvironment(
            token: token,
            runtimePath: LocalServer.folder?.appendingPathComponent("runtime").path
        )

        let stdin = Pipe()
        let output = Pipe()
        proc.standardInput = stdin
        proc.standardOutput = output
        proc.standardError = output

        output.fileHandleForReading.readabilityHandler = { handle in
            let data = handle.availableData
            if data.isEmpty {
                handle.readabilityHandler = nil
                return
            }
            let text = String(decoding: data, as: UTF8.self)
            for line in text.split(whereSeparator: \.isNewline) where !line.isEmpty {
                let sanitized = line.replacingOccurrences(of: token, with: "<redacted>")
                AppLog.write("[native-editor] \(sanitized)")
            }
        }

        shuttingDown = false
        proc.terminationHandler = { [weak self] ended in
            Task { @MainActor [weak self] in
                self?.handleProcessTerminated(ended)
            }
        }

        do {
            try proc.run()
        } catch {
            output.fileHandleForReading.readabilityHandler = nil
            throw error
        }

        self.process = proc
        self.stdinPipe = stdin
        self.controlPort = port
        self.controlToken = token
        AppLog.write("[native-editor] launched pid \(proc.processIdentifier) on 127.0.0.1:\(port)")
        return (port, token, true)
    }

    private func handleProcessTerminated(_ ended: Process) {
        guard process === ended else { return }
        AppLog.write("[native-editor] exited (status \(ended.terminationStatus))")
        sessionGeneration &+= 1
        stopPolling()
        cancelEventTasks()
        let prevEdit = activeEditId
        let prevDraft = activeDraftName
        let wasIntentional = shuttingDown
        process = nil
        stdinPipe = nil
        controlPort = nil
        controlToken = nil
        clearSessionState()
        if !wasIntentional, let prevEdit, let prevDraft {
            emitEvent(["type": "closed", "editId": prevEdit, "draftName": prevDraft])
        }
    }

    private func terminateHelperAsync(graceSeconds: TimeInterval) async {
        shuttingDown = true
        let proc = process
        let pipe = stdinPipe
        let port = controlPort
        let token = controlToken
        process = nil
        stdinPipe = nil
        controlPort = nil
        controlToken = nil

        if let port, let token, proc?.isRunning == true {
            _ = try? await NativeEditorRPC.call(port: port, token: token, method: "app.quit", params: [:], timeout: 1.5)
        }
        // Closing stdin triggers `--exit-on-stdin-eof` for a clean helper shutdown.
        try? pipe?.fileHandleForWriting.close()
        guard let proc, proc.isRunning else { return }

        let exitedAfterEof = await Self.waitForProcessExit(proc, timeout: min(0.4, graceSeconds))
        if !exitedAfterEof && proc.isRunning {
            proc.terminate()
            let exitedAfterTerm = await Self.waitForProcessExit(proc, timeout: graceSeconds)
            if !exitedAfterTerm && proc.isRunning {
                kill(proc.processIdentifier, SIGKILL)
                await Task.detached(priority: .utility) {
                    proc.waitUntilExit()
                }.value
            }
        }
    }

    nonisolated private static func waitForProcessExit(_ proc: Process, timeout: TimeInterval) async -> Bool {
        if !proc.isRunning { return true }
        final class OnceGate: @unchecked Sendable {
            private let lock = NSLock()
            private var done = false
            func claim() -> Bool {
                lock.lock()
                defer { lock.unlock() }
                guard !done else { return false }
                done = true
                return true
            }
        }
        return await withCheckedContinuation { cont in
            let gate = OnceGate()
            let timer = DispatchWorkItem {
                guard gate.claim() else { return }
                cont.resume(returning: !proc.isRunning)
            }
            proc.terminationHandler = { _ in
                guard gate.claim() else { return }
                timer.cancel()
                cont.resume(returning: true)
            }
            if !proc.isRunning, gate.claim() {
                cont.resume(returning: true)
                return
            }
            DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + max(0.05, timeout), execute: timer)
        }
    }

    private func terminateHelperSynchronously(graceSeconds: TimeInterval) {
        shuttingDown = true
        let proc = process
        let pipe = stdinPipe
        process = nil
        stdinPipe = nil
        controlPort = nil
        controlToken = nil

        // Closing stdin triggers `--exit-on-stdin-eof` for a clean helper shutdown.
        try? pipe?.fileHandleForWriting.close()
        guard let proc, proc.isRunning else { return }

        let eofDeadline = Date().addingTimeInterval(min(0.4, graceSeconds))
        while proc.isRunning && Date() < eofDeadline { usleep(20_000) }
        if proc.isRunning {
            proc.terminate()
            let termDeadline = Date().addingTimeInterval(graceSeconds)
            while proc.isRunning && Date() < termDeadline { usleep(25_000) }
        }
        if proc.isRunning {
            kill(proc.processIdentifier, SIGKILL)
            proc.waitUntilExit()
        }
    }

    private func clearSessionState() {
        activeEditId = nil
        activeDraftName = nil
        activeLibraryId = nil
        activeWorkspaceId = nil
        sessionServerBase = nil
        isDirty = false
        localCount = 0
    }

    // MARK: - 200ms Event Polling & Event Routing

    func startPolling() {
        stopPolling()
        pollTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                guard let self, self.isRunning else { break }
                await self.pollOnce()
                try? await Task.sleep(for: .milliseconds(200))
            }
        }
    }

    func stopPolling() {
        pollTask?.cancel()
        pollTask = nil
    }

    private func launchEventTask(_ operation: @escaping @MainActor () async -> Void) {
        let id = UUID()
        let task = Task { @MainActor [weak self] in
            defer { self?.eventTasks.removeValue(forKey: id) }
            await operation()
        }
        eventTasks[id] = task
    }

    private func cancelEventTasks() {
        for task in eventTasks.values { task.cancel() }
        eventTasks.removeAll()
    }

    /// Runs a single `ct.events.poll` cycle and handles all returned events. Exposed internally for tests.
    func pollOnce() async {
        guard !pollingInFlight, isRunning, let port = controlPort, let token = controlToken else { return }
        let gen = sessionGeneration
        pollingInFlight = true
        defer { pollingInFlight = false }

        do {
            let reply = try await NativeEditorRPC.call(port: port, token: token, method: "ct.events.poll", params: [:], timeout: 5)
            guard sessionGeneration == gen else { return }
            let events: [[String: Any]]
            if let list = reply as? [[String: Any]] {
                events = list
            } else if let dict = reply as? [String: Any], let list = dict["events"] as? [[String: Any]] {
                events = list
            } else {
                return
            }
            for event in events {
                guard sessionGeneration == gen else { break }
                await handlePolledEvent(event, generation: gen)
            }
        } catch {
            // Transient poll failure while closing or busy; terminationHandler handles real exits.
        }
    }

    private func handlePolledEvent(_ event: [String: Any], generation: UInt64) async {
        guard let type = event["type"] as? String else { return }
        let editId = (event["editId"] as? String) ?? activeEditId ?? ""
        let draftName = (event["draftName"] as? String) ?? activeDraftName ?? ""

        switch type {
        case "save", "save_requested":
            await saveSession()

        case "fetch_takes":
            launchEventTask { [weak self] in
                await self?.handleFetchTakes(event, editId: editId, generation: generation)
            }

        case "library_search":
            launchEventTask { [weak self] in
                await self?.handleLibrarySearch(event, generation: generation)
            }

        case "library_drop":
            launchEventTask { [weak self] in
                await self?.handleLibraryDrop(event, editId: editId, generation: generation)
            }

        case "dirty":
            let dirty = (event["dirty"] as? Bool) ?? isDirty
            let local = (event["localCount"] as? Int) ?? (event["local_count"] as? Int) ?? localCount
            isDirty = dirty
            localCount = local
            emitEvent([
                "type": "dirty",
                "editId": editId,
                "draftName": draftName,
                "dirty": dirty,
                "localCount": local,
            ])

        case "point_chat", "send_back", "approve", "open_review",
             "ingest_local", "open_captions", "design_on_frame", "switch_version":
            var detail = event
            detail["type"] = type
            detail["editId"] = editId
            detail["draftName"] = draftName
            onShowMainWindow?()
            emitEvent(detail)

        case "saved", "save_error", "closed":
            var detail = event
            detail["type"] = type
            detail["editId"] = editId
            detail["draftName"] = draftName
            emitEvent(detail)

        default:
            var detail = event
            detail["editId"] = editId
            detail["draftName"] = draftName
            emitEvent(detail)
        }
    }

    private func handleFetchTakes(_ event: [String: Any], editId: String, generation: UInt64) async {
        guard let line = (event["line"] as? String) ?? (event["lineId"] as? String),
              isValidNativeEditorID(editId), isValidNativeEditorID(line),
              let port = controlPort, let token = controlToken else { return }

        func sendError(_ message: String) async {
            guard sessionGeneration == generation, isRunning else { return }
            _ = try? await NativeEditorRPC.call(
                port: port,
                token: token,
                method: "ct.takes.set",
                params: ["line": line, "takes": [], "error": message]
            )
        }

        guard let site = await siteForSession() else {
            await sendError("No matching server connection available.")
            return
        }
        guard sessionGeneration == generation else { return }

        do {
            let data = try await site.getData("/api/editor/\(editId)/takes/\(line)")
            guard sessionGeneration == generation else { return }
            guard var payload = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
                await sendError("Server returned invalid takes data.")
                return
            }
            if let sources = payload["sources"] as? [String: [String: Any]] {
                let resolvedMedia = await NativeEditorMedia.resolveSourcesMedia(
                    sources,
                    site: site,
                    workspace: activeWorkspaceId,
                    libraryId: activeLibraryId,
                    editId: editId,
                    extraGranted: extraAllowedPaths?() ?? [],
                    cacheRoot: mediaCacheRoot
                )
                guard sessionGeneration == generation else { return }
                if !resolvedMedia.isEmpty {
                    payload["mediaMap"] = resolvedMedia.mapValues(\.mediaBinding)
                }
            }
            guard sessionGeneration == generation else { return }
            _ = try? await NativeEditorRPC.call(port: port, token: token, method: "ct.takes.set", params: payload)
        } catch {
            AppLog.write("[native-editor] fetch_takes failed for \(editId)/\(line): \(error.localizedDescription)")
            await sendError(error.localizedDescription)
        }
    }

    private func handleLibrarySearch(_ event: [String: Any], generation: UInt64) async {
        guard let port = controlPort, let token = controlToken else { return }
        let query = ((event["query"] as? String) ?? (event["q"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let cursor = event["cursor"] as? String

        func sendError(_ message: String) async {
            guard sessionGeneration == generation, isRunning else { return }
            _ = try? await NativeEditorRPC.call(
                port: port,
                token: token,
                method: "ct.library.set",
                params: ["query": query, "items": [], "error": message]
            )
        }

        guard let site = await siteForSession() else {
            await sendError("No matching server connection available.")
            return
        }
        guard sessionGeneration == generation else { return }

        var libId = (event["libraryId"] as? String) ?? activeLibraryId
        if libId == nil {
            libId = await discoverLibraryId(site: site, workspaceId: activeWorkspaceId)
            guard sessionGeneration == generation else { return }
            activeLibraryId = libId
        }
        guard let libId, isValidNativeEditorID(libId) else {
            await sendError("No library available.")
            return
        }

        let path = Self.libraryAssetsPath(libraryId: libId, query: query, cursor: cursor)
        do {
            let data = try await site.getData(path)
            guard sessionGeneration == generation else { return }
            guard let page = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
                await sendError("Server returned invalid library search results.")
                return
            }
            let rawItems = (page["items"] as? [[String: Any]]) ?? []
            let mappedItems = rawItems.compactMap(Self.mapLibraryAssetCard)

            var params: [String: Any] = [
                "query": query,
                "libraryId": libId,
                "items": mappedItems,
            ]
            if let next = page["next"] { params["next"] = next }
            guard sessionGeneration == generation else { return }
            _ = try? await NativeEditorRPC.call(port: port, token: token, method: "ct.library.set", params: params)
        } catch {
            AppLog.write("[native-editor] library_search failed: \(error.localizedDescription)")
            await sendError(error.localizedDescription)
        }
    }

    private func handleLibraryDrop(_ event: [String: Any], editId: String, generation: UInt64) async {
        guard let versionId = (event["versionId"] as? String) ?? (event["version_id"] as? String),
              isValidNativeEditorID(editId), NativeEditorMedia.isValidVersionID(versionId),
              let port = controlPort, let token = controlToken else { return }
        guard let site = await siteForSession() else { return }
        guard sessionGeneration == generation else { return }

        do {
            let data = try await site.getData("/api/editor/\(editId)/clips/\(versionId)")
            guard sessionGeneration == generation else { return }
            guard let parsed = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
                  let rawSource = parsed["source"] as? [String: Any] else {
                AppLog.write("[native-editor] library_drop invalid clip payload for \(editId)/\(versionId)")
                return
            }
            let cleanSource = Self.stripLocalMediaKeys(from: rawSource)
            let resolved = await NativeEditorMedia.resolveSourceMedia(
                key: versionId,
                source: cleanSource,
                site: site,
                workspace: activeWorkspaceId,
                libraryId: activeLibraryId,
                editId: editId,
                extraGranted: extraAllowedPaths?() ?? [],
                cacheRoot: mediaCacheRoot
            )
            guard sessionGeneration == generation else { return }

            var params: [String: Any] = [
                "versionId": versionId,
                "source": cleanSource,
                "hasAudio": (parsed["sound"] as? Bool) ?? true,
            ]
            if let resolved {
                params["file_path"] = resolved.filePath
                if let proxyPath = resolved.proxyPath {
                    params["proxy_path"] = proxyPath
                }
            }
            _ = try? await NativeEditorRPC.call(port: port, token: token, method: "ct.library.insert", params: params)
        } catch {
            AppLog.write("[native-editor] library_drop failed for \(editId)/\(versionId): \(error.localizedDescription)")
        }
    }

    private func discoverLibraryId(site: Site, workspaceId: String?) async -> String? {
        guard let data = try? await site.getData("/api/library"),
              let raw = try? JSONSerialization.jsonObject(with: data) else { return nil }
        let list: [[String: Any]]
        if let arr = raw as? [[String: Any]] {
            list = arr
        } else if let dict = raw as? [String: Any], let arr = dict["libraries"] as? [[String: Any]] {
            list = arr
        } else {
            return nil
        }
        if let workspaceId,
           let match = list.first(where: { ($0["workspaceId"] as? String) == workspaceId || ($0["workspace_id"] as? String) == workspaceId }),
           let id = match["id"] as? String {
            return id
        }
        return list.first?["id"] as? String
    }

    // MARK: - Media Enrichment Helpers

    private func enrichBundleWithMediaPaths(
        _ bundle: [String: Any],
        editId: String,
        site: Site,
        workspace: String?,
        libraryId: String?,
        hintedPaths: [String: String],
        extraGranted: [String]
    ) async -> [String: Any] {
        var result = bundle
        let sources = (((result["draft"] as? [String: Any])?["timeline"] as? [String: Any])?["sources"] as? [String: [String: Any]]) ?? [:]
        guard !sources.isEmpty else { return result }

        let resolvedMedia = await NativeEditorMedia.resolveSourcesMedia(
            sources,
            site: site,
            workspace: workspace,
            libraryId: libraryId,
            editId: editId,
            hintedPaths: hintedPaths,
            extraGranted: extraGranted,
            cacheRoot: mediaCacheRoot
        )
        if !resolvedMedia.isEmpty {
            result["mediaMap"] = resolvedMedia.mapValues(\.mediaBinding)
        }
        return result
    }

    private func countLocalSources(in bundle: [String: Any]) -> Int {
        let srcs = (((bundle["draft"] as? [String: Any])?["timeline"] as? [String: Any])?["sources"] as? [String: [String: Any]]) ?? [:]
        return srcs.values.filter { $0["local"] as? Bool == true }.count
    }

    private func emitEvent(_ detail: [String: Any]) {
        dispatchEvent?(detail)
    }
}
