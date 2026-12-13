// Native FilmCraft editor bridge: makes the editor inside the main window (`EmbeddedEditorView.swift`, drawn under the
// page by libfilmcraft_embed.dylib), authenticates loopback JSON-lines RPC calls to its control server
// (`craft-control-protocol`), routes `native-editor:*` asks from the web view (`TitleBar.swift` / `Shell.swift`),
// resolves local/cached media (`NativeEditorMedia.swift`), and polls
// user-triggered events (`ct.events.poll`) back into HTTP saves, takes/library fetches, and `mac-native-editor`
// CustomEvents on the page.
import AppKit
import Darwin
import Foundation
import Security

// MARK: - Web ↔ Swift ask parsing

struct NativeEditorAppearance: Decodable {
    let editId: String
    let draftName: String
    let system: Bool
    let accent: [UInt8]
}

enum NativeEditorAsk {
    case status
    case appearance(NativeEditorAppearance)
    case open(editId: String, draftName: String, serverUrl: String?, bundle: [String: Any]?, rect: EditorViewport?)
    case viewport(EditorViewport)
    case focus
    case close
    case relink(localKey: String, versionId: String, source: [String: Any])
    case nleState(options: [String: Any]?)
    case nleLook(params: [String: Any])
    case nleRun(commands: [Any], resolvedSources: [String: [String: Any]]?, audioContext: [String: Any]?)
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
            || ask.hasPrefix("native-editor:appearance:")
            || ask.hasPrefix("native-editor:relink:")
            || ask.hasPrefix("native-editor:nle-state:")
            || ask.hasPrefix("native-editor:nle-look:")
            || ask.hasPrefix("native-editor:nle-run:")
            || ask.hasPrefix("native-editor:viewport:")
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
    case "native-editor:nle-state": return .nleState(options: nil)
    case "native-editor:save": return .save
    case "native-editor:prune-unused": return .pruneUnused
    default: break
    }
    if ask.hasPrefix("native-editor:appearance:") {
        let payload = ask.dropFirst("native-editor:appearance:".count)
        guard let look = try? JSONDecoder().decode(NativeEditorAppearance.self, from: Data(payload.utf8)),
              isValidNativeEditorID(look.editId), isValidNativeEditorID(look.draftName), look.accent.count == 3 else { return nil }
        return .appearance(look)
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
        let rect = (json["rect"] as? [String: Any]).flatMap { EditorViewport($0) }
        return .open(editId: editId, draftName: draftName, serverUrl: serverUrl, bundle: bundle, rect: rect)
    }
    if ask.hasPrefix("native-editor:viewport:") {
        let payload = String(ask.dropFirst("native-editor:viewport:".count))
        guard let json = (try? JSONSerialization.jsonObject(with: Data(payload.utf8))) as? [String: Any],
              let viewport = EditorViewport(json) else {
            return nil
        }
        return .viewport(viewport)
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
    if ask.hasPrefix("native-editor:nle-state:") {
        let payload = String(ask.dropFirst("native-editor:nle-state:".count))
        guard let json = (try? JSONSerialization.jsonObject(with: Data(payload.utf8))) as? [String: Any] else {
            return nil
        }
        return .nleState(options: json)
    }
    if ask.hasPrefix("native-editor:nle-look:") {
        let payload = String(ask.dropFirst("native-editor:nle-look:".count))
        guard let json = (try? JSONSerialization.jsonObject(with: Data(payload.utf8))) as? [String: Any] else {
            return nil
        }
        return .nleLook(params: json)
    }
    if ask.hasPrefix("native-editor:nle-run:") {
        let payload = String(ask.dropFirst("native-editor:nle-run:".count))
        guard let json = (try? JSONSerialization.jsonObject(with: Data(payload.utf8))) as? [String: Any],
              let commands = json["commands"] as? [Any] else {
            return nil
        }
        let resolvedSources = json["resolvedSources"] as? [String: [String: Any]]
        let audioContext = json["audioContext"] as? [String: Any]
        return .nleRun(commands: commands, resolvedSources: resolvedSources, audioContext: audioContext)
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

    /// Calls an RPC method, retrying while the editor is starting up (`connection refused` or `"FilmCraft is still starting"`).
    static func callWithStartupRetry(
        port: UInt16,
        token: String,
        method: String,
        params: [String: Any] = [:],
        timeout: TimeInterval = defaultTimeout,
        startupBudget: TimeInterval = defaultStartupTimeout,
        backoff: TimeInterval = defaultStartupBackoff
    ) async throws -> Any {
        let requestLine = try encodeRequest(token: token, method: method, params: params)
        let deadline = Date().addingTimeInterval(startupBudget)

        while true {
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
    // MARK: Dependencies wired by Shell
    var getSite: (() async -> Site)?
    var getWorkspace: (() async -> String?)?
    var getBaseURL: (() -> URL)?
    var extraAllowedPaths: (() -> [String])?
    var dispatchEvent: (([String: Any]) -> Void)?
    var onShowMainWindow: (() -> Void)?
    /// The window's web view: the editor is drawn under it, where the page says its slot is.
    weak var webView: AppWebView?
    /// Opens the window's access panel at a folder, for a server (TitleBar.swift allowFolder): whether one was allowed.
    var askFolder: (@MainActor (_ folder: String, _ server: String) async -> Bool)?
    /// Folders the access panel was opened for already (askAccess).
    private var askedAccess = Set<String>()
    /// Overrideable cache root for tests.
    var mediaCacheRoot: URL? = nil
    /// Local-first file resolution (Places.shared in production, isolated instance in tests).
    var places: Places = .shared
    /// Overrideable paired device ID lookup for tests.
    var deviceIdForServer: ((URL) -> String?)? = nil

    // MARK: Live editor state
    /// The editor, made at the first open and kept until the app quits.
    private var editorView: EmbeddedEditorView?
    private var controlPort: UInt16?
    private var controlToken: String?
    private var pollTask: Task<Void, Never>?
    private var pollingInFlight = false
    private var sessionGeneration: UInt64 = 0
    private var librarySearchGeneration: UInt64 = 0
    private var eventTasks: [UUID: Task<Void, Never>] = [:]

    private(set) var activeEditId: String?
    private(set) var activeDraftName: String?
    var activeLibraryId: String? { activeLibraryIds.first }
    private(set) var activeLibraryIds: [String] = []
    private(set) var activeWorkspaceId: String?
    private(set) var sessionServerBase: URL?
    private(set) var isDirty: Bool = false
    private(set) var localCount: Int = 0

    /// Shared deadline budget (seconds) for media resolution + `ct.nle.run` RPC; configurable in tests.
    var nleRunDeadlineSeconds: TimeInterval = 23

    /// The editor has been made (in tests: a mock control server is attached).
    var isRunning: Bool { controlPort != nil && controlToken != nil }

    var currentPort: UInt16? { controlPort }

    /// Attach a test control server and, for windowless integration tests, its view.
    func attachForTesting(
        port: UInt16,
        token: String,
        editId: String? = nil,
        draftName: String? = nil,
        libraryId: String? = nil,
        serverBase: URL? = nil,
        view: EmbeddedEditorView? = nil
    ) {
        if let view { bindEditor(view) }
        self.controlPort = port
        self.controlToken = token
        self.activeEditId = editId
        self.activeDraftName = draftName
        self.activeLibraryIds = libraryId.map { [$0] } ?? []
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
        for key in [
            "file_path", "proxy_path", "filePath", "proxyPath",
            "local", "localPath", "localProxyPath", "local_path", "local_proxy_path",
            "thumb_path", "thumbPath",
        ] {
            clean.removeValue(forKey: key)
        }
        if let rawPath = clean["path"] as? String {
            let base = (rawPath as NSString).lastPathComponent
            if base.isEmpty || base == "/" || base == "." || base == ".." {
                clean.removeValue(forKey: "path")
            } else {
                clean["path"] = base
            }
        }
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
        case .appearance(let look):
            // On return from Designer the draft's appearance arrives before its first visible viewport.
            guard look.editId == activeEditId, look.draftName == activeDraftName,
                  let webView, let editorView else { return ["ok": false] }
            editorView.followAppearance(of: webView, system: look.system, accent: look.accent)
            return ["ok": true]
        case .open(let editId, let draftName, _, let bundle, let rect):
            // a page from before the editor was drawn in this window names no slot: the editor would open unseen
            guard let rect else { return ["ok": false, "error": "This server's pages are older than this app. Update the server to edit here."] }
            webView?.editorViewport = rect   // in place before it is shown
            return await openSession(editId: editId, draftName: draftName, providedBundle: bundle)
        case .viewport(let viewport):
            guard let webView, let editorView else { return ["ok": false] }
            if webView.editorView !== editorView {
                // Resuming the same draft bypasses openSession to keep unsaved edits. Only a
                // visible slot can reclaim the view, and never over a still-visible Designer.
                guard viewport.visible, activeEditId != nil, !webView.editorOpen || !webView.editorViewport.visible else {
                    return ["ok": false]
                }
                webView.editorView = editorView
                webView.editorOpen = true
            }
            webView.editorViewport = viewport
            return ["ok": true]
        case .focus:
            return focusEditor()
        case .close:
            await closeSession()
            return ["ok": true]
        case .relink(let localKey, let versionId, let source):
            return await relinkSource(localKey: localKey, versionId: versionId, source: source)
        case .nleState(let options):
            return await nleState(options: options)
        case .nleLook(let params):
            return await nleLook(params: params)
        case .nleRun(let commands, let resolvedSources, let audioContext):
            return await nleRun(commands: commands, resolvedSources: resolvedSources, audioContext: audioContext)
        case .save:
            return await saveSession()
        case .pruneUnused:
            return await pruneUnusedSources()
        }
    }

    func statusReply() -> [String: Any] {
        return [
            "available": FilmcraftEmbed.shared != nil,
            // drawn in this window, under the page: the page opens a draft here only when it reads this
            "embedded": true,
            "running": isRunning,
            "open": isRunning && activeEditId != nil,
            "editId": activeEditId as Any? ?? NSNull(),
            "draftName": activeDraftName as Any? ?? NSNull(),
            "dirty": isDirty,
            "localCount": localCount,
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
        librarySearchGeneration &+= 1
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

        func nonEmpty(_ value: Any?) -> String? {
            guard let s = value as? String, !s.isEmpty else { return nil }
            return s
        }
        let workspaceId = nonEmpty(bundle["projectId"])
            ?? nonEmpty((bundle["edit"] as? [String: Any])?["projectId"])
            ?? nonEmpty(workspace)
        site.workspace = workspaceId

        var libraryIds: [String] = []
        func appendLibrary(_ id: String?) {
            guard let id, !id.isEmpty, isValidNativeEditorID(id), !libraryIds.contains(id) else { return }
            libraryIds.append(id)
        }
        appendLibrary(bundle["libraryId"] as? String)
        appendLibrary((bundle["edit"] as? [String: Any])?["libraryId"] as? String)
        if let libs = bundle["libraries"] as? [[String: Any]] {
            for lib in libs {
                appendLibrary(lib["id"] as? String)
            }
        }
        if libraryIds.isEmpty {
            libraryIds = await discoverLibraryIds(site: site)
            guard sessionGeneration == gen else {
                return ["ok": false, "error": "Editor session was superseded."]
            }
        }
        let hintedPaths = providedBundle == nil ? ((bundle["places"] as? [String: String]) ?? [:]) : [:]

        // 2. Resolve all timeline media sources via Places (local originals first) + NativeEditorMedia
        if let sources = (((bundle["draft"] as? [String: Any])?["timeline"] as? [String: Any])?["sources"] as? [String: [String: Any]]),
           !sources.isEmpty {
            let resolvedMedia = await resolveMediaSources(
                sources,
                existingHints: hintedPaths,
                site: site,
                workspace: workspaceId,
                libraryIds: libraryIds,
                editId: editId,
                generation: gen
            )
            guard sessionGeneration == gen else {
                return ["ok": false, "error": "Editor session was superseded."]
            }
            if !resolvedMedia.isEmpty {
                bundle["mediaMap"] = resolvedMedia.mapValues(\.mediaBinding)
            }
        }

        // 3. The editor, made at the first open; shown from here on, so the draft's first frame is in its place
        let port: UInt16
        let token: String
        do {
            (port, token) = try ensureRunning()
        } catch {
            return ["ok": false, "error": error.localizedDescription]
        }
        if let webView { editorView?.followAppearance(of: webView) }
        webView?.editorOpen = true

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

        do {
            _ = try await NativeEditorRPC.callWithStartupRetry(
                port: port,
                token: token,
                method: "ct.session.open",
                params: openParams
            )
        } catch {
            if sessionGeneration == gen { webView?.editorOpen = activeEditId != nil }
            return ["ok": false, "error": error.localizedDescription]
        }

        guard sessionGeneration == gen else {
            return ["ok": false, "error": "Editor session was superseded."]
        }

        activeEditId = editId
        activeDraftName = draftName
        activeLibraryIds = libraryIds
        activeWorkspaceId = workspaceId
        sessionServerBase = site.base
        isDirty = false
        localCount = countLocalSources(in: bundle)

        // 5. The keyboard goes to the editor & start 200ms event poll
        _ = focusEditor()
        startPolling()

        return [
            "ok": true,
            "port": Int(port),
            "editId": editId,
            "draftName": draftName,
        ]
    }

    private func focusEditor() -> [String: Any] {
        guard isRunning else {
            return ["ok": false, "error": "Native editor is not running."]
        }
        if let editorView, !editorView.isHidden { editorView.window?.makeFirstResponder(editorView) }
        return ["ok": true]
    }

    func closeSession() async {
        sessionGeneration &+= 1
        let gen = sessionGeneration
        librarySearchGeneration &+= 1
        stopPolling()
        cancelEventTasks()
        let prevEdit = activeEditId
        let prevDraft = activeDraftName
        // hidden before the wait, not after: an open that starts meanwhile shows it again and must not be undone
        // (never the Designer, when it has the slot)
        if webView?.editorView === editorView { webView?.editorOpen = false }
        if let port = controlPort, let token = controlToken {
            _ = try? await NativeEditorRPC.call(port: port, token: token, method: "ct.session.close", params: [:], timeout: 3)
        }
        // another openSession started while waiting for ct.session.close: do not wipe its state or schedule an unload
        guard sessionGeneration == gen else { return }
        clearSessionState()
        if let prevEdit, let prevDraft {
            emitEvent(["type": "closed", "editId": prevEdit, "draftName": prevDraft])
        }
        scheduleUnload()
    }

    /// How long a closed editor stays loaded: reopening within it is instant, after it the memory goes back.
    nonisolated static let unloadAfter: Duration = .seconds(300)
    private var unloadTask: Task<Void, Never>?

    /// Unloads the editor once it has been closed for `unloadAfter`; an open meanwhile (a new generation) keeps it.
    private func scheduleUnload() {
        unloadTask?.cancel()
        let generation = sessionGeneration
        unloadTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: Self.unloadAfter)
            guard let self, !Task.isCancelled, self.sessionGeneration == generation, self.activeEditId == nil else { return }
            self.unloadEditor()
        }
    }

    private func unloadEditor() {
        guard let view = editorView, view.destroy() else { return }
        if webView?.editorView === view { webView?.editorView = nil }
        editorView = nil
        controlPort = nil
        controlToken = nil
        AppLog.write("[native-editor] unloaded after \(Self.unloadAfter) closed")
    }

    /// The app quits (`AppDelegate.applicationShouldTerminate` / `willTerminateNotification`): the editor goes with it.
    func terminateSynchronously() {
        sessionGeneration &+= 1
        librarySearchGeneration &+= 1
        unloadTask?.cancel()
        unloadTask = nil
        stopPolling()
        cancelEventTasks()
        if webView?.editorView === editorView { webView?.editorOpen = false }
        editorView?.destroy()
        if webView?.editorView === editorView { webView?.editorView = nil }
        editorView = nil
        controlPort = nil
        controlToken = nil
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

        let resolved = await resolveMediaSources(
            [versionId: cleanSource],
            site: site,
            workspace: activeWorkspaceId,
            libraryIds: activeLibraryIds,
            editId: activeEditId,
            generation: gen
        )[versionId]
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

    private func nleState(options: [String: Any]? = nil) async -> [String: Any] {
        guard isRunning, let port = controlPort, let token = controlToken else {
            return ["ok": false, "error": "Native editor is not running."]
        }
        let gen = sessionGeneration
        do {
            let result = try await NativeEditorRPC.call(
                port: port,
                token: token,
                method: "ct.nle.state",
                params: options ?? [:],
                timeout: 8
            )
            guard sessionGeneration == gen else {
                return ["ok": false, "error": "Editor session changed."]
            }
            return ["ok": true, "result": result]
        } catch {
            return ["ok": false, "error": error.localizedDescription]
        }
    }

    private func nleLook(params: [String: Any]) async -> [String: Any] {
        guard isRunning, let port = controlPort, let token = controlToken else {
            return ["ok": false, "error": "Native editor is not running."]
        }
        let gen = sessionGeneration
        do {
            let result = try await NativeEditorRPC.call(
                port: port,
                token: token,
                method: "ct.nle.look",
                params: params,
                timeout: 20
            )
            guard sessionGeneration == gen else {
                return ["ok": false, "error": "Editor session changed."]
            }
            return ["ok": true, "result": result]
        } catch {
            return ["ok": false, "error": error.localizedDescription]
        }
    }

    private func nleRun(
        commands: [Any],
        resolvedSources: [String: [String: Any]]? = nil,
        audioContext: [String: Any]? = nil
    ) async -> [String: Any] {
        guard isRunning, controlPort != nil, controlToken != nil else {
            return ["ok": false, "error": "Native editor is not running."]
        }
        let gen = sessionGeneration
        // Single shared deadline across media resolution + RPC so we stay under the server's 25s wait and never fire ghost mutations.
        let budget = max(0.1, nleRunDeadlineSeconds)
        let rpcReserve = min(0.5, budget * 0.25)
        let deadline = Date().addingTimeInterval(budget)
        var params: [String: Any] = ["commands": commands]
        if let audioContext {
            params["audioContext"] = audioContext
        }
        if let resolvedSources, !resolvedSources.isEmpty {
            var cleanSources: [String: [String: Any]] = [:]
            for (key, rawSrc) in resolvedSources where !key.isEmpty {
                var clean = Self.stripLocalMediaKeys(from: rawSrc)
                let hasFile = (clean["file"] as? String).map { !$0.isEmpty } ?? false
                if !hasFile && clean["versionId"] == nil && NativeEditorMedia.isValidVersionID(key) {
                    clean["versionId"] = key
                }
                cleanSources[key] = clean
            }
            var resolvedMedia: [String: NativeEditorMedia.ResolvedMedia] = [:]
            if !cleanSources.isEmpty {
                guard let site = await siteForSession() else {
                    return ["ok": false, "error": "No matching server connection available to resolve clips."]
                }
                guard sessionGeneration == gen else {
                    return ["ok": false, "error": "Editor session changed."]
                }
                let resolveBudget = deadline.timeIntervalSinceNow - rpcReserve
                guard resolveBudget > 0 else {
                    return ["ok": false, "error": "Timed out while downloading media for clip placement."]
                }
                let sourcesToResolve = cleanSources
                let workspaceId = activeWorkspaceId
                let libraryIds = activeLibraryIds
                let editId = activeEditId
                let resolvedMediaOpt: [String: NativeEditorMedia.ResolvedMedia]? = await withCheckedContinuation { continuation in
                    var resumed = false
                    var timeoutTask: Task<Void, Never>?
                    let resolveTask = Task { @MainActor [weak self] in
                        let media: [String: NativeEditorMedia.ResolvedMedia]
                        if let self {
                            media = await self.resolveMediaSources(
                                sourcesToResolve,
                                site: site,
                                workspace: workspaceId,
                                libraryIds: libraryIds,
                                editId: editId,
                                generation: gen
                            )
                        } else {
                            media = [:]
                        }
                        if !resumed {
                            resumed = true
                            timeoutTask?.cancel()
                            continuation.resume(returning: media)
                        }
                    }
                    timeoutTask = Task { @MainActor in
                        try? await Task.sleep(nanoseconds: UInt64(resolveBudget * 1_000_000_000))
                        if !resumed {
                            resumed = true
                            resolveTask.cancel()
                            continuation.resume(returning: nil)
                        }
                    }
                }
                guard let resolvedMediaOpt else {
                    return ["ok": false, "error": "Timed out while downloading media for clip placement."]
                }
                resolvedMedia = resolvedMediaOpt
                guard sessionGeneration == gen else {
                    return ["ok": false, "error": "Editor session changed."]
                }
            }
            var sourceBindings: [String: [String: Any]] = [:]
            for (key, cleanSrc) in cleanSources {
                var entry: [String: Any] = ["source": cleanSrc]
                if let resolved = resolvedMedia[key] {
                    entry["file_path"] = resolved.filePath
                    if let proxyPath = resolved.proxyPath {
                        entry["proxy_path"] = proxyPath
                    }
                }
                sourceBindings[key] = entry
            }
            params["sourceBindings"] = sourceBindings
        }
        guard isRunning, sessionGeneration == gen, let currentPort = controlPort, let currentToken = controlToken else {
            return ["ok": false, "error": "Editor session changed."]
        }
        let remaining = deadline.timeIntervalSinceNow
        guard remaining >= rpcReserve else {
            return ["ok": false, "error": "Native editor request timed out before running commands."]
        }
        do {
            let result = try await NativeEditorRPC.call(
                port: currentPort,
                token: currentToken,
                method: "ct.nle.run",
                params: params,
                timeout: remaining
            )
            guard sessionGeneration == gen else {
                return ["ok": false, "error": "Editor session changed."]
            }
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
            guard sessionGeneration == gen else {
                return ["ok": false, "error": "Editor session changed."]
            }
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

            let marked = (try? await NativeEditorRPC.call(
                port: port,
                token: token,
                method: "ct.session.mark_saved",
                params: ["filed": NSNull()]
            )) as? [String: Any]
            guard sessionGeneration == gen else {
                return ["ok": false, "error": "Editor session changed."]
            }
            if let lc = marked?["localCount"] as? Int {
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
            guard sessionGeneration == gen else {
                return ["ok": false, "error": "Editor session changed."]
            }
            let message = error.localizedDescription
            emitEvent(["type": "save_error", "editId": editId, "draftName": draftName, "error": message])
            return ["ok": false, "error": message]
        }
    }

    // MARK: - The editor

    /// The editor's control server, making the editor at the first ask: it lives until the app quits or it has been
    /// closed for `unloadAfter`.
    private func ensureRunning() throws -> (port: UInt16, token: String) {
        unloadTask?.cancel()
        unloadTask = nil
        if let port = controlPort, let token = controlToken {
            // the Designer may have had the slot under the page meanwhile (NativeDesignerBridge.swift)
            if webView?.editorView !== editorView { webView?.editorView = editorView }
            return (port, token)
        }
        guard let embed = FilmcraftEmbed.shared else {
            throw NSError(
                domain: "NativeEditorBridge",
                code: 1,
                userInfo: [NSLocalizedDescriptionKey: "Could not find the editor in this app."]
            )
        }
        let port = try NativeEditorRPC.pickFreePort()
        let token = try NativeEditorRPC.generateToken()
        let view = EmbeddedEditorView(embed)
        webView?.editorView = view   // under the page, at its slot: the editor starts at its real size
        do {
            try view.start(port: port, token: token)
        } catch {
            webView?.editorView = nil
            throw error
        }
        bindEditor(view)
        controlPort = port
        controlToken = token
        AppLog.write("[native-editor] started in the window, control server on 127.0.0.1:\(port)")
        return (port, token)
    }

    private func bindEditor(_ view: EmbeddedEditorView) {
        editorView = view
        view.onThemeChoice = { [weak self] choice in
            guard let self, let id = self.activeEditId, let draft = self.activeDraftName,
                  self.webView?.editorView === self.editorView else { return }
            self.emitEvent(["type": "theme", "editId": id, "draftName": draft, "choice": choice])
        }
    }

    private func clearSessionState() {
        activeEditId = nil
        activeDraftName = nil
        activeLibraryIds = []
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
            // Transient poll failure while closing or busy.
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
                let resolvedMedia = await resolveMediaSources(
                    sources,
                    site: site,
                    workspace: activeWorkspaceId,
                    libraryIds: activeLibraryIds,
                    editId: editId,
                    generation: generation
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
        let isAppend = cursor.map { !$0.isEmpty } ?? false
        if !isAppend {
            librarySearchGeneration &+= 1
        }
        let searchGen = librarySearchGeneration

        func sendError(_ message: String) async {
            guard sessionGeneration == generation, librarySearchGeneration == searchGen, isRunning else { return }
            var params: [String: Any] = ["query": query, "items": [], "error": message]
            if isAppend { params["append"] = true }
            _ = try? await NativeEditorRPC.call(
                port: port,
                token: token,
                method: "ct.library.set",
                params: params
            )
        }

        guard let site = await siteForSession() else {
            await sendError("No matching server connection available.")
            return
        }
        guard sessionGeneration == generation, librarySearchGeneration == searchGen else { return }

        var libId = (event["libraryId"] as? String) ?? activeLibraryId
        if libId == nil {
            let discovered = await discoverLibraryIds(site: site)
            guard sessionGeneration == generation, librarySearchGeneration == searchGen else { return }
            if !discovered.isEmpty {
                activeLibraryIds = discovered
            }
            libId = discovered.first
        }
        guard let libId, isValidNativeEditorID(libId) else {
            await sendError("No library available.")
            return
        }

        let path = Self.libraryAssetsPath(libraryId: libId, query: query, cursor: cursor)
        do {
            let data = try await site.getData(path)
            guard sessionGeneration == generation, librarySearchGeneration == searchGen else { return }
            guard let page = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
                await sendError("Server returned invalid library search results.")
                return
            }
            let rawItems = (page["items"] as? [[String: Any]]) ?? []
            let mappedItems = rawItems.compactMap(Self.mapLibraryAssetCard)
            let thumbVersionIds = rawItems.compactMap { item -> String? in
                guard let thumbUrl = item["thumbUrl"] as? String, !thumbUrl.isEmpty else { return nil }
                return item["versionId"] as? String
            }

            var params: [String: Any] = [
                "query": query,
                "libraryId": libId,
                "items": mappedItems,
            ]
            if let next = page["next"] { params["next"] = next }
            if isAppend { params["append"] = true }
            guard sessionGeneration == generation, librarySearchGeneration == searchGen else { return }
            _ = try? await NativeEditorRPC.call(port: port, token: token, method: "ct.library.set", params: params)
            await sendLibraryThumbs(thumbVersionIds, site: site, generation: generation, searchGeneration: searchGen)
        } catch {
            AppLog.write("[native-editor] library_search failed: \(error.localizedDescription)")
            await sendError(error.localizedDescription)
        }
    }

    /// Downloads the listed clips' thumbnails and hands each batch of 12 to the editor, so the first show early.
    private func sendLibraryThumbs(_ versionIds: [String], site: Site, generation: UInt64, searchGeneration: UInt64) async {
        for batch in stride(from: 0, to: versionIds.count, by: 12).map({ Array(versionIds[$0..<min($0 + 12, versionIds.count)]) }) {
            guard sessionGeneration == generation, librarySearchGeneration == searchGeneration else { return }
            let thumbs = await NativeEditorMedia.resolveThumbs(versionIds: batch, site: site, cacheRoot: mediaCacheRoot)
            guard sessionGeneration == generation, librarySearchGeneration == searchGeneration, isRunning,
                  let port = controlPort, let token = controlToken else { return }
            if !thumbs.isEmpty {
                _ = try? await NativeEditorRPC.call(port: port, token: token, method: "ct.library.thumbs", params: ["thumbs": thumbs])
            }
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
            let resolved = await resolveMediaSources(
                [versionId: cleanSource],
                site: site,
                workspace: activeWorkspaceId,
                libraryIds: activeLibraryIds,
                editId: editId,
                generation: generation
            )[versionId]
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

    private func discoverLibraryIds(site: Site) async -> [String] {
        guard let data = try? await site.getData("/api/library"),
              let raw = try? JSONSerialization.jsonObject(with: data) else { return [] }
        let list: [[String: Any]]
        if let arr = raw as? [[String: Any]] {
            list = arr
        } else if let dict = raw as? [String: Any], let arr = dict["libraries"] as? [[String: Any]] {
            list = arr
        } else {
            return []
        }
        var ids: [String] = []
        for entry in list {
            if let id = entry["id"] as? String, isValidNativeEditorID(id), !ids.contains(id) {
                ids.append(id)
            }
        }
        return ids
    }

    // MARK: - Media Enrichment Helpers

    /// Queries `/api/library/<lib>/places` via `Places` for non-local sources so local originals on this Mac
    /// resolve directly before any fallback to ProxyCache or team-hosted server media.
    private func resolvePlacesHints(
        for sources: [String: [String: Any]],
        existingHints: [String: String] = [:],
        site: Site,
        libraryIds: [String],
        extraGranted: [String]
    ) async -> (hints: [String: String], localOnly: Set<String>) {
        var hints = existingHints
        var localOnly = Set<String>()
        var remaining: [String] = []
        var seen = Set<String>()
        for (key, source) in sources {
            if source["local"] as? Bool == true { continue }
            if let file = source["file"] as? String, !file.isEmpty { continue }
            let explicitVersionId = (source["versionId"] as? String).flatMap { $0.isEmpty ? nil : $0 }
            let ver = explicitVersionId ?? key
            guard NativeEditorMedia.isValidVersionID(ver),
                  hints[ver] == nil, hints[key] == nil,
                  seen.insert(ver).inserted else { continue }
            remaining.append(ver)
        }
        guard !remaining.isEmpty else { return (hints, localOnly) }

        let device = deviceIdForServer?(site.base) ?? DeviceVault.deviceID(for: site.base)
        guard let device, !device.isEmpty else {
            AppLog.write("[native-editor] places skipped: no device id for \(MediaFiles.serverKey(site.base))")
            return (hints, localOnly)
        }

        let serverKey = MediaFiles.serverKey(site.base)
        // Match Shell.swift places:check: all allowed folders for this server (server /places enforces ACLs).
        var granted = MediaFiles.granted(server: serverKey, workspace: nil) + extraGranted
        var answered = Set<String>()
        var needsAccessByLib: [String: [String]] = [:]
        var needsFolder: [String: String] = [:]   // a version here and not allowed: the folder its access panel opens at
        var unresolvedLog: [(ver: String, libId: String, state: String, needs: String?)] = []

        func queryLibrary(_ libId: String, versions batchAll: [String], grantedList: [String], recordNeedsAccess: Bool) async {
            for start in stride(from: 0, to: batchAll.count, by: 200) {
                let batch = Array(batchAll[start..<min(start + 200, batchAll.count)])
                let reply = await places.answerCheck(
                    library: libId,
                    versions: batch,
                    site: site,
                    device: device,
                    cache: false,
                    granted: grantedList,
                    firstRead: true
                )
                let versions = (reply["versions"] as? [String: [String: Any]]) ?? [:]
                for ver in batch where places.isLocalOnly(server: site.base, library: libId, version: ver) {
                    localOnly.insert(ver)
                    answered.insert(ver)
                }
                for (ver, entry) in versions {
                    answered.insert(ver)
                    let state = (entry["state"] as? String) ?? "unknown"
                    let needs = entry["needs"] as? String
                    if state == "here",
                       needs == nil,
                       let path = entry["path"] as? String,
                       !path.isEmpty {
                        hints[ver] = path
                    } else if recordNeedsAccess, state == "here", needs == "access" {
                        needsAccessByLib[libId, default: []].append(ver)
                        needsFolder[ver] = entry["folder"] as? String
                    } else {
                        unresolvedLog.append((ver, libId, state, needs))
                    }
                }
            }
        }

        let initialLibs = libraryIds.isEmpty ? await discoverLibraryIds(site: site) : libraryIds
        var queriedLibs = Set<String>()
        for libId in initialLibs where isValidNativeEditorID(libId) && queriedLibs.insert(libId).inserted {
            guard !remaining.isEmpty else { break }
            await queryLibrary(libId, versions: remaining, grantedList: granted, recordNeedsAccess: true)
            remaining.removeAll { answered.contains($0) }
        }

        // Cross-workspace / multi-library edits: if any versions weren't in edit.projectId's library, check all libraries.
        if !remaining.isEmpty && !libraryIds.isEmpty {
            let discovered = await discoverLibraryIds(site: site)
            for libId in discovered where isValidNativeEditorID(libId) && queriedLibs.insert(libId).inserted {
                guard !remaining.isEmpty else { break }
                await queryLibrary(libId, versions: remaining, grantedList: granted, recordNeedsAccess: true)
                remaining.removeAll { answered.contains($0) }
            }
        }

        // Here and not allowed. First this Mac's own Settings → Folders folders, with no question (the web's
        // allowOwnFolders); then the person is asked for what is left, in the panel the page's player opens, so a clip
        // that is here is never only a MEDIA NOT FOUND slate. After each, what was refused is asked about again.
        for step in 0..<2 where !needsAccessByLib.isEmpty {
            // asked only for a clip nothing else plays: one the server holds a copy of opens with that, and no question
            let folders = Set(needsAccessByLib.values.joined().compactMap { localOnly.contains($0) ? needsFolder[$0] : nil })
            let allowed = step == 0 ? await allowOwnFolders(site: site, device: device) : await askAccess(folders, server: serverKey)
            guard allowed else { continue }
            places.dropAnswers()
            granted = MediaFiles.granted(server: serverKey, workspace: nil) + extraGranted
            let again = needsAccessByLib
            needsAccessByLib = [:]
            for (libId, vers) in again { await queryLibrary(libId, versions: vers, grantedList: granted, recordNeedsAccess: true) }
        }
        for (libId, vers) in needsAccessByLib { for ver in vers { unresolvedLog.append((ver, libId, "here", "access")) } }

        for item in unresolvedLog {
            let needsTag = item.needs.map { " needs=\($0)" } ?? ""
            let localTag = localOnly.contains(item.ver) ? " localOnly=true" : ""
            AppLog.write("[native-editor] local media unresolved for \(item.ver) in \(item.libId): state=\(item.state)\(needsTag)\(localTag)")
        }

        return (hints, localOnly)
    }

    /// Asks for each folder in the window's access panel (`askFolder`), once a folder while the app runs:
    /// a No is not asked again at every drop or take. Whether any was allowed.
    private func askAccess(_ folders: Set<String>, server: String) async -> Bool {
        var any = false
        for folder in folders.sorted() where !askedAccess.contains(folder) {
            guard let askFolder else { break }
            askedAccess.insert(folder)
            if await askFolder(folder, server) { any = true }
        }
        return any
    }

    /// Whether a storage folder's `origin.host` belongs to this Mac on `siteBase` ("this-computer" is only this Mac when
    /// talking to This Mac's own local server, matching Shell.swift's `runsHere` rule).
    nonisolated static func isOwnFolderHost(_ host: String, device: String, siteBase: URL) -> Bool {
        if host == device { return true }
        let localServer = isLocalServerHostKey(HostSwitches.hostKey(for: siteBase), localURL: LocalServer.currentURL)
        return localServer && host == "this-computer"
    }

    /// Auto-allows Settings → Folders folders owned by this Mac on `site` (same rule as web `allowOwnFolders`).
    private func allowOwnFolders(site: Site, device: String) async -> Bool {
        guard let data = try? await site.getData("/api/devices/storage?all=1"),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let folders = json["folders"] as? [[String: Any]] else {
            return false
        }
        let serverKey = MediaFiles.serverKey(site.base)
        var any = false
        for folder in folders {
            guard let origin = folder["origin"] as? [String: Any],
                  let host = origin["host"] as? String,
                  Self.isOwnFolderHost(host, device: device, siteBase: site.base),
                  let path = origin["path"] as? String, !path.isEmpty else { continue }
            if !MediaFiles.isAllowed(path, server: serverKey), MediaFiles.allow(path, server: serverKey) {
                any = true
            }
        }
        if any { LocationAgents.shared.poke() }
        return any
    }

    /// Resolves timeline/take/drop/relink sources via local-first `Places` hints then `NativeEditorMedia`.
    private func resolveMediaSources(
        _ sources: [String: [String: Any]],
        existingHints: [String: String] = [:],
        site: Site,
        workspace: String?,
        libraryIds: [String],
        editId: String?,
        generation: UInt64
    ) async -> [String: NativeEditorMedia.ResolvedMedia] {
        guard !sources.isEmpty else { return [:] }
        // with the app's own folders for this server (its assistant's, This Mac's Review renders), as its page plays them
        let extraGranted = (extraAllowedPaths?() ?? []) + ProjectScheme.extraGranted(page: site.base)
        let placesResult = await resolvePlacesHints(
            for: sources,
            existingHints: existingHints,
            site: site,
            libraryIds: libraryIds,
            extraGranted: extraGranted
        )
        guard sessionGeneration == generation else { return [:] }
        return await NativeEditorMedia.resolveSourcesMedia(
            sources,
            site: site,
            workspace: workspace,
            libraryIds: libraryIds,
            editId: editId,
            hintedPaths: placesResult.hints,
            localOnlyVersions: placesResult.localOnly,
            extraGranted: extraGranted,
            cacheRoot: mediaCacheRoot,
            places: places
        )
    }

    private func countLocalSources(in bundle: [String: Any]) -> Int {
        let srcs = (((bundle["draft"] as? [String: Any])?["timeline"] as? [String: Any])?["sources"] as? [String: [String: Any]]) ?? [:]
        return srcs.values.filter { $0["local"] as? Bool == true }.count
    }

    private func emitEvent(_ detail: [String: Any]) {
        dispatchEvent?(detail)
    }
}
