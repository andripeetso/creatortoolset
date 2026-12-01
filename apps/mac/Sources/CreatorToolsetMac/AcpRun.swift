// One Agent Client Protocol (ACP) agent on this Mac: an agent program (Cursor, OpenCode, Antigravity, Pi, or a local command)
// that speaks JSON-RPC 2.0 over its stdin and stdout, one message per line. This file starts the agent, runs the
// handshake (initialize, session/new, model/thinking config options), sends prompts (session/prompt), streams the text
// and tool-call steps the agent writes, forwards HTTP MCP servers when the agent supports them, and answers its
// permission questions through a callback. Blocking code: it runs on the relay's own threads, never on the main thread.
// The client handles no terminals and no elicitation; an agent that asks for them gets "method not found".
import Foundation

/// The agent program to start: an absolute path, its arguments, the folder it runs in, and its environment.
struct AcpCommand {
    let executable: String
    var arguments: [String] = []
    let cwd: URL
    var environment: [String: String] = ProcessInfo.processInfo.environment
}

/// An HTTP MCP server passed to an ACP agent in session/new (only when the agent advertises mcpCapabilities.http).
struct AcpMcpServer: Equatable {
    let name: String
    let url: String
    let token: String
}

/// An agent's permission question: the tool call's title, the options it offers in the agent's order, and the MCP server
/// name from toolCall._meta.mcp.server when the call targets an MCP tool.
struct AcpPermissionRequest {
    let sessionId: String
    let title: String
    /// the options as the agent sent them; kind is "allow_once", "allow_always", "reject_once" or "reject_always"
    let options: [(id: String, kind: String)]
    let mcpServer: String?

    init(sessionId: String, title: String, options: [(id: String, kind: String)], mcpServer: String? = nil) {
        self.sessionId = sessionId
        self.title = title
        self.options = options
        self.mcpServer = mcpServer
    }
}

/// The answer to a permission question. The default is `deny`: a write is never approved unless the caller says so.
enum AcpPermission {
    case allow
    case deny
}

/// One prompt's result: the text the agent wrote, its stopReason ("end_turn", "cancelled", ...), its usage in the relay
/// shape (empty when the agent reported none), and the model id the session ran on ("" when unknown).
struct AcpAnswer {
    let text: String
    let stopReason: String
    var usage: [String: Any] = [:]
    var model: String = ""
    var availableModels: [String] = []
}

/// A failed ACP step: the message the caller shows.
struct AcpError: Error {
    let message: String
}

/// A request the client sent and is waiting on: signalled when its response arrives or the agent's output ends.
private final class AcpPending {
    let done = DispatchSemaphore(value: 0)
    var reply: [String: Any]?
}

/// The agent process and its JSON-RPC connection. Requests block until the agent answers; the reader thread
/// delivers notifications and agent requests in the order the agent wrote them. `onPermission` runs on the reader
/// thread, so it must return quickly and must not call `request`.
private final class AcpConnection {
    private let process = Process()
    private let input = Pipe()
    private let output = Pipe()
    private let errors = Pipe()
    private let writeLock = NSLock()
    private let stateLock = NSLock()
    private var nextId = 1
    private var waiting: [Int: AcpPending] = [:]
    private var closed = false
    /// the end of the agent's stderr, shown when it stops
    private var stderrTail = ""
    private let onUpdate: ([String: Any]) -> Void
    private let onPermission: (AcpPermissionRequest) -> AcpPermission

    init(command: AcpCommand, onUpdate: @escaping ([String: Any]) -> Void,
         onPermission: @escaping (AcpPermissionRequest) -> AcpPermission) throws {
        self.onUpdate = onUpdate
        self.onPermission = onPermission
        process.executableURL = URL(fileURLWithPath: command.executable)
        process.arguments = command.arguments
        process.currentDirectoryURL = command.cwd
        process.environment = command.environment
        process.standardInput = input
        process.standardOutput = output
        process.standardError = errors
        signal(SIGPIPE, SIG_IGN)   // a write to an agent that already exited is an error, not a crash
        do {
            try process.run()
        } catch {
            throw AcpError(message: "\(URL(fileURLWithPath: command.executable).lastPathComponent) is not installed on this Mac (\(error.localizedDescription))")
        }
        Thread { self.readOutput() }.start()
        Thread { self.readErrors() }.start()
    }

    /// Sends a request and waits for its response. `timeout` is how long the agent may take to answer.
    func request(_ method: String, _ params: [String: Any], timeout: TimeInterval) throws -> [String: Any] {
        let pending = AcpPending()
        let id: Int = try stateLock.withLock {
            if closed { throw AcpError(message: "the agent stopped\(stderrNote())") }
            let id = nextId
            nextId += 1
            waiting[id] = pending
            return id
        }
        do {
            try send(["jsonrpc": "2.0", "id": id, "method": method, "params": params])
        } catch {
            stateLock.withLock { waiting[id] = nil }
            throw error
        }
        guard pending.done.wait(timeout: .now() + timeout) == .success else {
            stateLock.withLock { waiting[id] = nil }
            throw AcpError(message: "the agent did not answer \(method) in time")
        }
        guard let reply = pending.reply else { throw AcpError(message: "the agent stopped\(stderrNote())") }
        if let error = reply["error"] as? [String: Any] {
            throw AcpError(message: "\(method): \(error["message"] as? String ?? "the agent returned an error")")
        }
        return reply["result"] as? [String: Any] ?? [:]
    }

    /// Sends a notification: no answer is expected.
    func notify(_ method: String, _ params: [String: Any]) throws {
        try send(["jsonrpc": "2.0", "method": method, "params": params])
    }

    /// Ends the connection: the agent's input closes, and the process is terminated if it is still running.
    func close() {
        try? input.fileHandleForWriting.close()
        if process.isRunning { process.terminate() }
    }

    private func send(_ message: [String: Any]) throws {
        let data = try JSONSerialization.data(withJSONObject: message) + Data("\n".utf8)
        writeLock.lock()
        defer { writeLock.unlock() }
        do {
            try input.fileHandleForWriting.write(contentsOf: data)
        } catch {
            throw AcpError(message: "the agent stopped reading\(stderrNote())")
        }
    }

    private func stderrNote() -> String {
        let tail = stateLock.withLock { stderrTail.trimmingCharacters(in: .whitespacesAndNewlines) }
        return tail.isEmpty ? "" : ": \(tail)"
    }

    /// Reads the agent's stdout line by line until it ends, then fails every request still waiting.
    private func readOutput() {
        let reader = output.fileHandleForReading
        var buffer = Data()
        while true {
            let chunk = reader.availableData
            if chunk.isEmpty { break }
            buffer.append(chunk)
            while let newline = buffer.firstIndex(of: 0x0A) {
                let line = Data(buffer[buffer.startIndex..<newline])
                buffer.removeSubrange(buffer.startIndex...newline)
                if let message = (try? JSONSerialization.jsonObject(with: line)) as? [String: Any] {
                    handle(message)
                }
            }
        }
        let pending = stateLock.withLock { () -> [AcpPending] in
            closed = true
            let all = Array(waiting.values)
            waiting = [:]
            return all
        }
        pending.forEach { $0.done.signal() }
    }

    /// Keeps the last 2000 characters of the agent's stderr. The pipe is read all the time so the agent never blocks on it.
    private func readErrors() {
        let handle = errors.fileHandleForReading
        while true {
            let chunk = handle.availableData
            if chunk.isEmpty { break }
            stateLock.withLock {
                stderrTail = String((stderrTail + String(decoding: chunk, as: UTF8.self)).suffix(2000))
            }
        }
    }

    private func handle(_ message: [String: Any]) {
        if let method = message["method"] as? String {
            let params = message["params"] as? [String: Any] ?? [:]
            if let id = message["id"] {
                answerAgent(id: id, method: method, params: params)
            } else if method == "session/update", let update = params["update"] as? [String: Any] {
                onUpdate(update)
            }
            return
        }
        // a response to one of our requests
        guard let id = message["id"] as? Int, let pending = stateLock.withLock({ waiting.removeValue(forKey: id) }) else { return }
        pending.reply = message
        pending.done.signal()
    }

    /// An agent's request to us. Permission questions go to the callback; anything else is refused, so the agent does not wait.
    private func answerAgent(id: Any, method: String, params: [String: Any]) {
        guard method == "session/request_permission" else {
            reply(id, error: (-32601, "this client does not handle \(method)"))
            return
        }
        let options = (params["options"] as? [[String: Any]] ?? []).compactMap { option -> (id: String, kind: String)? in
            guard let optionId = option["optionId"] as? String else { return nil }
            return (optionId, option["kind"] as? String ?? "")
        }
        let toolCall = params["toolCall"] as? [String: Any]
        let title = toolCall?["title"] as? String ?? ""
        let mcpServer = ((toolCall?["_meta"] as? [String: Any])?["mcp"] as? [String: Any])?["server"] as? String
        let request = AcpPermissionRequest(sessionId: params["sessionId"] as? String ?? "", title: title, options: options, mcpServer: mcpServer)
        // the agent's own option for the answer: the first of the kinds wanted, in that order; none offered = cancelled
        let wanted = onPermission(request) == .allow ? ["allow_once", "allow_always"] : ["reject_once", "reject_always"]
        let chosen = wanted.lazy.compactMap { kind in options.first { $0.kind == kind } }.first
        let outcome: [String: Any] = chosen.map { ["outcome": "selected", "optionId": $0.id] } ?? ["outcome": "cancelled"]
        reply(id, result: ["outcome": outcome])
    }

    private func reply(_ id: Any, result: [String: Any]? = nil, error: (code: Int, message: String)? = nil) {
        var message: [String: Any] = ["jsonrpc": "2.0", "id": id]
        if let result { message["result"] = result }
        if let error { message["error"] = ["code": error.code, "message": error.message] }
        try? send(message)
    }
}

/// One ACP agent run: the handshake on the first prompt, then one `prompt` per message. `onText` gets each text chunk the
/// agent writes as it arrives; `onStep` gets each tool call label once. Call `close` when the run is over.
final class AcpRun {
    private let connection: AcpConnection
    /// the folder the session runs in (session/new cwd)
    private let cwd: URL
    private let mcp: AcpMcpServer?
    private let model: String
    private let effort: String
    /// the text and seen tool-call ids of the prompt in progress, written by the reader thread
    private let box: TurnBox
    private var sessionId: String?
    private var initialized = false
    private var activeModel = ""
    private var availableModels: [String] = []

    /// Starts the agent process. Throws if the program can't be started.
    init(command: AcpCommand, mcp: AcpMcpServer? = nil, model: String = "", effort: String = "",
         onText: @escaping (String) -> Void = { _ in }, onStep: @escaping (String) -> Void = { _ in },
         onPermission: @escaping (AcpPermissionRequest) -> AcpPermission = { _ in .deny }) throws {
        let box = TurnBox()
        self.box = box
        self.mcp = mcp
        self.model = model
        self.effort = effort
        cwd = command.cwd
        let cwdPath = command.cwd.path
        connection = try AcpConnection(command: command, onUpdate: { update in
            switch update["sessionUpdate"] as? String {
            case "agent_message_chunk":
                guard let content = update["content"] as? [String: Any], content["type"] as? String == "text",
                      let chunk = content["text"] as? String else { return }
                box.append(chunk)
                onText(chunk)
            case "tool_call":
                let id = update["toolCallId"] as? String ?? ""
                let label = acpToolStep(update, cwd: cwdPath)
                if !label.isEmpty && box.markStep(id: id) { onStep(label) }
            default:
                break
            }
        }, onPermission: onPermission)
    }

    /// Sends one prompt and returns when the agent ends its turn. The first call runs initialize, session/new (with HTTP
    /// MCP when advertised), and sets model / thinking level via session/set_config_option when supported. A prompt in
    /// progress keeps streaming through `onText` and `onStep` until it ends.
    func prompt(_ message: String) throws -> AcpAnswer {
        let session: String
        if let sessionId {
            session = sessionId
        } else {
            let initResult = try connection.request("initialize", ["protocolVersion": 1, "clientCapabilities": [:]], timeout: 60)
            initialized = true
            let mcpHttp = ((initResult["agentCapabilities"] as? [String: Any])?["mcpCapabilities"] as? [String: Any])?["http"] as? Bool == true
            var mcpServers: [[String: Any]] = []
            if mcpHttp, let mcp {
                mcpServers.append([
                    "type": "http",
                    "name": mcp.name,
                    "url": mcp.url,
                    "headers": [["name": "Authorization", "value": "Bearer " + mcp.token]],
                ])
            }
            let created = try connection.request("session/new", ["cwd": cwd.path, "mcpServers": mcpServers], timeout: 60)
            guard let id = created["sessionId"] as? String else { throw AcpError(message: "the agent gave no session") }
            session = id
            configureSession(session, created: created)
            sessionId = id
        }
        box.reset()
        let result = try connection.request("session/prompt",
                                            ["sessionId": session, "prompt": [["type": "text", "text": message]]],
                                            timeout: 30 * 60)
        let usage = (result["usage"] as? [String: Any]).map(acpUsage) ?? [:]
        return AcpAnswer(text: box.value, stopReason: result["stopReason"] as? String ?? "", usage: usage, model: activeModel, availableModels: availableModels)
    }

    /// Applies requested model and thinking level from the agent's advertised configOptions (or legacy models list).
    /// Only values advertised by the session are sent, and an error falls back to the session's default so an unsupported
    /// option or missing model never fails the turn.
    private func configureSession(_ session: String, created: [String: Any]) {
        availableModels = acpModelIds(from: created)
        var options = created["configOptions"] as? [[String: Any]] ?? []
        if let modelOpt = acpConfigOption(options, category: "model", ids: ["model"]) {
            activeModel = modelOpt.currentValue
            if !model.isEmpty, let target = acpMatchModel(model, in: modelOpt.values), target != modelOpt.currentValue,
               let res = try? connection.request("session/set_config_option",
                                                 ["sessionId": session, "configId": modelOpt.id, "value": target],
                                                 timeout: 30) {
                activeModel = target
                if let updated = res["configOptions"] as? [[String: Any]] { options = updated }
            }
        } else if let legacy = created["models"] as? [String: Any] {
            let current = legacy["currentModelId"] as? String ?? ""
            activeModel = current
            let available = (legacy["availableModels"] as? [[String: Any]] ?? []).compactMap { $0["modelId"] as? String }
            if !model.isEmpty, let target = acpMatchModel(model, in: available), target != current,
               (try? connection.request("session/set_model", ["sessionId": session, "modelId": target], timeout: 30)) != nil {
                activeModel = target
            }
        }
        if !effort.isEmpty,
           let thoughtOpt = acpConfigOption(options, category: "thought_level", ids: ["thinking_level", "thought_level"]),
           let target = acpMatchEffort(effort, in: thoughtOpt.values),
           target != thoughtOpt.currentValue {
            _ = try? connection.request("session/set_config_option",
                                        ["sessionId": session, "configId": thoughtOpt.id, "value": target],
                                        timeout: 30)
        }
    }

    /// The handshake, then `authenticate` with one of the agent's sign-in methods: a browser sign-in waits there until it
    /// is done or `timeout` runs out. An error from the agent throws.
    func signIn(method: String, timeout: Double) throws {
        _ = try connection.request("initialize", ["protocolVersion": 1, "clientCapabilities": [:]], timeout: 60)
        initialized = true
        _ = try connection.request("authenticate", ["methodId": method], timeout: timeout)
    }

    /// Queries the agent's live model list via `initialize` (if not already done) + `session/new` without sending any prompt.
    func listModels(timeout: TimeInterval = 15) throws -> [String] {
        let deadline = Date().addingTimeInterval(timeout)
        if !initialized {
            _ = try connection.request("initialize", ["protocolVersion": 1, "clientCapabilities": [:]], timeout: max(0.1, deadline.timeIntervalSinceNow))
            initialized = true
        }
        let created = try connection.request("session/new", ["cwd": cwd.path, "mcpServers": []], timeout: max(0.1, deadline.timeIntervalSinceNow))
        let models = acpModelIds(from: created)
        availableModels = models
        return models
    }

    /// Asks the agent to stop the prompt in progress (session/cancel). The prompt then ends with stopReason "cancelled".
    func cancel() {
        guard let sessionId else { return }
        try? connection.notify("session/cancel", ["sessionId": sessionId])
    }

    /// Ends the run and stops the agent process.
    func close() {
        connection.close()
    }
}

/// Model ids advertised by an ACP `session/new` response (`configOptions` model select, else legacy `models.availableModels`).
func acpModelIds(from created: [String: Any]) -> [String] {
    var seen = Set<String>()
    var out: [String] = []
    func add(_ raw: String) {
        let s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if !s.isEmpty && seen.insert(s).inserted { out.append(s) }
    }
    let options = created["configOptions"] as? [[String: Any]] ?? []
    if let modelOpt = acpConfigOption(options, category: "model", ids: ["model"]) {
        for v in modelOpt.values { add(v) }
    }
    if !out.isEmpty { return out }
    if let legacy = created["models"] as? [String: Any],
       let available = legacy["availableModels"] as? [[String: Any]] {
        for m in available {
            if let id = m["modelId"] as? String { add(id) }
        }
    }
    return out
}

/// Finds a select config option in `session/new`'s `configOptions`, matching by ACP category first, then known ids.
/// Flattens grouped options (`{ group, options: [...] }`) as well as flat ones (`{ value, name }`).
func acpConfigOption(_ list: [[String: Any]], category: String, ids: [String]) -> (id: String, currentValue: String, values: [String])? {
    let match = list.first { ($0["category"] as? String) == category }
        ?? list.first { opt in (opt["id"] as? String).map { ids.contains($0) } ?? false }
    guard let match, let id = match["id"] as? String else { return nil }
    let current = match["currentValue"] as? String ?? ""
    var values: [String] = []
    for item in match["options"] as? [[String: Any]] ?? [] {
        if let v = item["value"] as? String {
            values.append(v)
        } else if let nested = item["options"] as? [[String: Any]] {
            values += nested.compactMap { $0["value"] as? String }
        }
    }
    return (id, current, values)
}

/// Matches a requested model id against the session's advertised model values: exact, without `-preview`, or family prefix.
func acpMatchModel(_ requested: String, in values: [String]) -> String? {
    if values.contains(requested) { return requested }
    if requested.hasSuffix("-preview") {
        let base = String(requested.dropLast("-preview".count))
        if values.contains(base) { return base }
    }
    return values.first { $0.hasPrefix(requested + "-") }
}

/// Matches a Creator Toolset effort ("low", "medium", "high", "xhigh", "max") to the closest supported thinking level
/// advertised by the session: exact first, else the highest advertised level at or below the requested rank, else lowest.
func acpMatchEffort(_ requested: String, in values: [String]) -> String? {
    if values.contains(requested) { return requested }
    let order = ["minimal", "low", "medium", "high", "xhigh", "extra_high", "max"]
    guard let want = order.firstIndex(of: requested) else { return nil }
    let ranked = values.compactMap { v -> (String, Int)? in
        order.firstIndex(of: v).map { (v, $0) }
    }
    if let best = ranked.filter({ $0.1 <= want }).max(by: { $0.1 < $1.1 }) { return best.0 }
    return ranked.min(by: { $0.1 < $1.1 })?.0
}

/// Translates an ACP PromptResponse `usage` object into the Mac relay's usage shape (empty when no tokens were reported).
/// Gemini/Antigravity's `inputTokens` includes `cachedReadTokens`, so `input_tokens` is the uncached part.
func acpUsage(_ raw: [String: Any]) -> [String: Any] {
    let input = Int(number(raw["inputTokens"]))
    let output = Int(number(raw["outputTokens"]))
    let cacheRead = Int(number(raw["cachedReadTokens"]))
    let cacheWrite = Int(number(raw["cachedWriteTokens"]))
    let thinking = Int(number(raw["thoughtTokens"]))
    guard input > 0 || output > 0 || cacheRead > 0 || cacheWrite > 0 || thinking > 0 else { return [:] }
    return [
        "input_tokens": max(input - cacheRead - cacheWrite, 0),
        "cache_read_input_tokens": cacheRead,
        "cache_creation_input_tokens": cacheWrite,
        "output_tokens": output,
        "reasoning_tokens": thinking,
    ]
}

/// Formats one ACP `tool_call` update as a step label, keeping paths inside `cwd` relative; "" when unnamed.
func acpToolStep(_ update: [String: Any], cwd: String) -> String {
    var title = (update["title"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    guard !title.isEmpty else { return "" }
    if title.hasSuffix("?") { title.removeLast() }
    if !cwd.isEmpty {
        let root = realPath(cwd)
        if root != "/" { title = title.replacingOccurrences(of: root + "/", with: "") }
        if cwd != "/" { title = title.replacingOccurrences(of: cwd + "/", with: "") }
    }
    return String(title.prefix(200))
}

/// The text and reported tool-call ids of the prompt in progress: the reader thread writes, the caller reads when it ends.
private final class TurnBox {
    private let lock = NSLock()
    private var text = ""
    private var seenSteps: Set<String> = []

    var value: String { lock.withLock { text } }

    func append(_ chunk: String) { lock.withLock { text += chunk } }

    func markStep(id: String) -> Bool {
        guard !id.isEmpty else { return true }
        return lock.withLock { seenSteps.insert(id).inserted }
    }

    func reset() {
        lock.withLock {
            text = ""
            seenSteps = []
        }
    }
}

