// One Agent Client Protocol (ACP) agent on this Mac: an agent program (Cursor, OpenCode, Antigravity, Pi, or a local command)
// that speaks JSON-RPC 2.0 over its stdin and stdout, one message per line. This file starts the agent, runs the
// handshake (initialize, session/new, model/thinking config options), sends prompts (session/prompt), streams the text
// and tool-call steps the agent writes, forwards HTTP MCP servers when the agent supports them, and answers its
// permission questions through a callback. Blocking code: it runs on the relay's own threads, never on the main thread.
// The client handles no terminals and no elicitation; an agent that asks for them gets "method not found".
import Darwin
import Foundation

/// Watchdog thresholds for an AI turn: 5-minute silence-of-any-event cap, 7-minute zero-output cap on pure
/// single-shot turns, and an optional deadline for ACP prompts. Overridable for fast unit tests.
struct RunWatchdog {
    var silenceTimeout: TimeInterval = 5 * 60
    var singleShotNoOutputTimeout: TimeInterval = 7 * 60
    var promptTimeout: TimeInterval = 21 * 60
    var checkInterval: TimeInterval = 5
    /// A run kept past its reply for work its AI left running (LiveRun): how often the server is asked whether the
    /// work is still wanted, how long a turn the CLI started by itself waits for the reply that carries it, how long
    /// work that ended is given to start that turn, and how long a run may stay with nothing happening at all.
    var aliveEvery: TimeInterval = 30
    var wakeTimeout: TimeInterval = 5 * 60
    var settleTime: TimeInterval = 15
    var parkTimeout: TimeInterval = 4 * 3600
}

/// Formats a watchdog duration in plain words ("5 minutes", or milliseconds for sub-second test thresholds).
func watchdogDurationText(_ seconds: TimeInterval) -> String {
    if seconds >= 60 {
        let mins = Int((seconds / 60).rounded())
        return mins == 1 ? "1 minute" : "\(mins) minutes"
    }
    if seconds >= 1 {
        let secs = Int(seconds.rounded())
        return secs == 1 ? "1 second" : "\(secs) seconds"
    }
    return "\(max(1, Int((seconds * 1000).rounded())))ms"
}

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
    var grokTool: String?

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
    var availableModelInfo: [[String: Any]] = []
    /// the session the turn ran in, which the agent keeps for a chat's next turn
    var session: String = ""
}

/// A CLI also has a one-shot command. Select it only before sending any user input.
struct NeedsPromptCommand: Error {}

/// A failed ACP step: the message the caller shows.
struct AcpError: Error {
    let message: String
    let timedOut: Bool
    /// the session the turn was to reopen is not there (or the agent can't reopen one)
    let gone: Bool

    init(message: String, timedOut: Bool = false, gone: Bool = false) {
        self.message = message
        self.timedOut = timedOut
        self.gone = gone
    }
}

/// A request the client sent and is waiting on: signalled when its response arrives or the agent's output ends.
private final class AcpPending {
    let done = DispatchSemaphore(value: 0)
    var reply: [String: Any]?
    var error: Error?
}

/// The agent process and its JSON-RPC connection. Requests block until the agent answers; the reader thread
/// delivers notifications and agent requests in the order the agent wrote them. `onPermission` runs on the reader
/// thread, so it must return quickly and must not call `request`.
final class AcpConnection {
    private let process = Process()
    private let input = Pipe()
    private let output = Pipe()
    private let errors = Pipe()
    private let writeLock = NSLock()
    private let stateLock = NSLock()
    private var nextId = 1
    private var waiting: [Int: AcpPending] = [:]
    private var closed = false
    private var pipesClosed = false
    private var closeError: Error?
    private var terminateStarted = false
    private let terminateGroup = DispatchGroup()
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
        try begin(method, params, timeout: timeout)()
    }

    /// Write before returning. A prompt can keep streaming while the caller delivers more input.
    typealias Response = () throws -> [String: Any]
    func begin(_ method: String, _ params: [String: Any], timeout: TimeInterval) throws -> Response {
        let pending = AcpPending()
        let registration: (id: Int?, closedErr: Error?) = stateLock.withLock {
            if closed { return (nil, closeError) }
            let id = nextId
            nextId += 1
            waiting[id] = pending
            return (id, nil)
        }
        guard let id = registration.id else {
            throw registration.closedErr ?? AcpError(message: "the agent stopped\(stderrNote())")
        }
        do {
            try send(["jsonrpc": "2.0", "id": id, "method": method, "params": params])
        } catch {
            let reason = stateLock.withLock { () -> Error? in
                waiting[id] = nil
                return closeError
            }
            throw reason ?? error
        }
        let deadline: DispatchTime = timeout.isInfinite ? .distantFuture : .now() + timeout
        return { [self] in try response(pending, id: id, method: method, deadline: deadline) }
    }

    private func response(_ pending: AcpPending, id: Int, method: String, deadline: DispatchTime) throws -> [String: Any] {
        guard pending.done.wait(timeout: deadline) == .success else {
            stateLock.withLock { waiting[id] = nil }
            throw AcpError(message: "the agent did not answer \(method) in time", timedOut: true)
        }
        if let err = pending.error { throw err }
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

    /// Ends the connection: atomically drains all pending waiters, closes stdin/stdout/stderr pipes so no orphaned
    /// grandchild can hold the reader blocked, and terminates the entire process tree. When `wait` is false (e.g.
    /// from non-blocking `cancel()`), tree termination runs asynchronously so the caller never blocks.
    func close(force: Bool = false, reason: Error? = nil, wait: Bool = true) {
        let state = stateLock.withLock { () -> (pending: [AcpPending], storedReason: Error?, shouldClosePipes: Bool, shouldStartTerminate: Bool) in
            closed = true
            if closeError == nil {
                if let reason {
                    closeError = reason
                } else if force {
                    closeError = AcpError(message: "the agent run was cancelled")
                }
            }
            let all = Array(waiting.values)
            waiting = [:]
            let closePipes = !pipesClosed
            pipesClosed = true
            let startTerminate = !terminateStarted
            if startTerminate {
                terminateStarted = true
                terminateGroup.enter()
            }
            return (all, closeError, closePipes, startTerminate)
        }
        let err = state.storedReason ?? AcpError(message: force ? "the agent run was cancelled" : "the agent stopped\(stderrNote())")
        for p in state.pending {
            p.error = err
            p.done.signal()
        }
        if state.shouldClosePipes {
            try? input.fileHandleForWriting.close()
            try? output.fileHandleForReading.close()
            try? errors.fileHandleForReading.close()
        }
        if state.shouldStartTerminate {
            let grace: TimeInterval = force ? 1.0 : 2.0
            let proc = process
            let group = terminateGroup
            if wait {
                terminateTree(proc, grace: grace)
                group.leave()
            } else {
                DispatchQueue.global(qos: .utility).async {
                    terminateTree(proc, grace: grace)
                    group.leave()
                }
            }
        } else if wait {
            terminateGroup.wait()
        }
    }

    private func send(_ message: [String: Any]) throws {
        let data = try JSONSerialization.data(withJSONObject: message) + Data("\n".utf8)
        writeLock.lock()
        defer { writeLock.unlock() }
        if stateLock.withLock({ closed }) {
            throw stateLock.withLock({ closeError }) ?? AcpError(message: "the agent stopped reading\(stderrNote())")
        }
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

    /// Reads the agent's stdout line by line until it ends (or the pipe is closed), then fails every request still waiting.
    private func readOutput() {
        let reader = output.fileHandleForReading
        let fd = reader.fileDescriptor
        var buf = [UInt8](repeating: 0, count: 65536)
        var buffer = Data()
        withExtendedLifetime(reader) {
            while !stateLock.withLock({ pipesClosed }) {
                let n = Darwin.read(fd, &buf, buf.count)
                if n > 0 {
                    buffer.append(contentsOf: buf[0..<n])
                    while let newline = buffer.firstIndex(of: 0x0A) {
                        let line = Data(buffer[buffer.startIndex..<newline])
                        buffer.removeSubrange(buffer.startIndex...newline)
                        if let message = (try? JSONSerialization.jsonObject(with: line)) as? [String: Any] {
                            handle(message)
                        }
                    }
                } else if n < 0 && errno == EINTR {
                    continue
                } else {
                    break
                }
            }
        }
        let (pending, reason) = stateLock.withLock { () -> ([AcpPending], Error?) in
            closed = true
            let all = Array(waiting.values)
            waiting = [:]
            return (all, closeError)
        }
        let err = reason ?? AcpError(message: "the agent stopped\(stderrNote())")
        for p in pending {
            p.error = err
            p.done.signal()
        }
    }

    /// Keeps the last 2000 characters of the agent's stderr. The pipe is read all the time so the agent never blocks on it.
    private func readErrors() {
        let handle = errors.fileHandleForReading
        let fd = handle.fileDescriptor
        var buf = [UInt8](repeating: 0, count: 8192)
        withExtendedLifetime(handle) {
            while !stateLock.withLock({ pipesClosed }) {
                let n = Darwin.read(fd, &buf, buf.count)
                if n > 0 {
                    let chunk = String(decoding: buf[0..<n], as: UTF8.self)
                    stateLock.withLock {
                        stderrTail = String((stderrTail + chunk).suffix(2000))
                    }
                } else if n < 0 && errno == EINTR {
                    continue
                } else {
                    break
                }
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
        var request = AcpPermissionRequest(sessionId: params["sessionId"] as? String ?? "", title: title, options: options, mcpServer: mcpServer)
        // Grok supplies the qualified MCP name in UseTool, without _meta.mcp.
        if let metadata = (toolCall?["_meta"] as? [String: Any])?["x.ai/tool"] as? [String: Any],
           metadata["name"] as? String == "use_tool",
           let input = toolCall?["rawInput"] as? [String: Any], input["variant"] as? String == "UseTool" {
            request.grokTool = input["tool_name"] as? String
        }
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
    private let mode: String
    /// a chat's kept session to reopen ("" = a new one)
    private let resume: String
    /// the text, seen tool-call ids, and watchdog activity of the prompt in progress, written by the reader thread
    private let box: TurnBox
    /// guards `sessionId`, `cancelled`, `closed`, `promptActive`, and `promptGeneration` across threads
    private let stateLock = NSLock()
    private var sessionId: String?
    private var cancelled = false
    private var closed = false
    private var promptActive = false
    private var promptGeneration = 0
    private var initialized = false
    private var steeringSupported = false
    private var promptSteering = false
    private var activeModel = ""
    private var availableModels: [String] = []
    private var availableModelInfo: [[String: Any]] = []
    /// How long `cancel()` waits after sending `session/cancel` before force-closing an unresponsive agent.
    var cancelGrace: TimeInterval = 3
    /// After session/load: the replay is over once the agent has sent nothing for `replayQuiet`, or after `replayWaitMax`.
    var replayQuiet: TimeInterval = 2
    var replayWaitMax: TimeInterval = 15

    /// Starts the agent process. Throws if the program can't be started.
    init(command: AcpCommand, mcp: AcpMcpServer? = nil, model: String = "", effort: String = "", mode: String = "", resume: String = "",
         onText: @escaping (String) -> Void = { _ in }, onStep: @escaping (String) -> Void = { _ in },
         onPermission: @escaping (AcpPermissionRequest) -> AcpPermission = { _ in .deny }) throws {
        let box = TurnBox()
        self.box = box
        self.mcp = mcp
        self.model = model
        self.effort = effort
        self.mode = mode
        self.resume = resume
        cwd = command.cwd
        let cwdPath = command.cwd.path
        connection = try AcpConnection(command: command, onUpdate: { update in
            // a loaded session's history, replayed: what was said then, not this turn
            if box.replaying {
                box.touchActivity()
                return
            }
            switch update["sessionUpdate"] as? String {
            case "user_message_chunk", "agent_message_chunk", "agent_thought_chunk", "tool_call":
                box.promptStarted()
            default: break
            }
            switch update["sessionUpdate"] as? String {
            case "agent_message_chunk":
                box.touchActivity()
                guard let content = update["content"] as? [String: Any], content["type"] as? String == "text",
                      let chunk = content["text"] as? String else { return }
                box.recordText(chunk)
                onText(chunk)
            case "agent_thought_chunk":
                box.touchActivity()
            case "tool_call":
                let id = update["toolCallId"] as? String ?? ""
                let status = (update["status"] as? String ?? "").lowercased()
                box.recordToolCall(id: id, status: status)
                let label = acpToolStep(update, cwd: cwdPath)
                if !label.isEmpty && box.markStep(id: id) { onStep(label) }
            case "tool_call_update":
                let id = update["toolCallId"] as? String ?? ""
                let status = (update["status"] as? String ?? "").lowercased()
                box.recordToolCall(id: id, status: status)
            default:
                break
            }
        }, onPermission: { req in
            box.enterPermission()
            defer { box.leavePermission() }
            return onPermission(req)
        })
    }

    /// Sends one prompt and returns when the agent ends its turn. The first call runs initialize, session/new (with HTTP
    /// MCP when advertised), and sets model / thinking level via session/set_config_option when supported. A prompt in
    /// progress keeps streaming through `onText` and `onStep` until it ends.
    func prompt(_ message: String, isSingleShot: Bool = false, watchdog: RunWatchdog = RunWatchdog(),
                label: String = "The AI agent", input: LiveInput? = nil, driver: String = "") throws -> AcpAnswer {
        let session: String
        if let existing = stateLock.withLock({ sessionId }) {
            session = existing
        } else {
            if stateLock.withLock({ cancelled }) {
                connection.close(force: true, reason: AcpError(message: "the agent run was cancelled"), wait: false)
                throw AcpError(message: "the agent run was cancelled")
            }
            let initResult: [String: Any]
            do {
                initResult = try connection.request("initialize", ["protocolVersion": 1, "clientCapabilities": [:]], timeout: 60)
            } catch {
                if driver == "gemini" || driver == "grok" { throw NeedsPromptCommand() }
                throw error
            }
            initialized = true
            let meta = initResult["_meta"] as? [String: Any]
            steeringSupported = (meta?["steering"] as? [String: Any])?["supported"] as? Bool == true
            if driver == "antigravity", let version = (initResult["agentInfo"] as? [String: Any])?["version"] as? String {
                let parts = version.split(separator: ".").prefix(2).compactMap { Int($0) }
                promptSteering = parts.count == 2 && (parts[0], parts[1]) >= (1, 5)
            }
            let mcpHttp = ((initResult["agentCapabilities"] as? [String: Any])?["mcpCapabilities"] as? [String: Any])?["http"] as? Bool == true
            if driver == "gemini" || driver == "grok" {
                if driver == "gemini" && !steeringSupported { throw NeedsPromptCommand() }
                if mcp != nil && !mcpHttp { throw NeedsPromptCommand() }
            }
            var mcpServers: [[String: Any]] = []
            if mcpHttp, let mcp {
                mcpServers.append([
                    "type": "http",
                    "name": mcp.name,
                    "url": mcp.url,
                    "headers": [["name": "Authorization", "value": "Bearer " + mcp.token]],
                ])
            }
            let created: [String: Any]
            if resume.isEmpty {
                created = try connection.request("session/new", ["cwd": cwd.path, "mcpServers": mcpServers], timeout: 60)
                guard let id = created["sessionId"] as? String else { throw AcpError(message: "the agent gave no session") }
                session = id
            } else {
                // a chat's kept session: resumed (no replay), else loaded, its history replayed and skipped. One the agent
                // can't reopen is gone, and the site runs the turn again from the whole chat
                let caps = initResult["agentCapabilities"] as? [String: Any] ?? [:]
                let method = (caps["sessionCapabilities"] as? [String: Any])?["resume"] != nil ? "session/resume"
                    : caps["loadSession"] as? Bool == true ? "session/load" : ""
                guard !method.isEmpty else { throw AcpError(message: "the agent can't reopen a session", gone: true) }
                box.replaying = true
                defer { box.replaying = false }
                do {
                    created = try connection.request(method, ["sessionId": resume, "cwd": cwd.path, "mcpServers": mcpServers], timeout: 120)
                } catch let error as AcpError where !error.timedOut {
                    throw AcpError(message: error.message, gone: true)
                }
                // an agent may go on replaying after it answers the load: skipped until it has been quiet a while
                if method == "session/load" {
                    box.touchActivity()
                    let until = Date().addingTimeInterval(replayWaitMax)
                    while Date() < until && Date().timeIntervalSince(box.snapshot().lastActivityAt) < replayQuiet {
                        Thread.sleep(forTimeInterval: 0.05)
                    }
                }
                session = resume
            }
            configureSession(session, created: created)
            stateLock.withLock { sessionId = session }
        }
        if stateLock.withLock({ cancelled }) {
            connection.close(force: true, reason: AcpError(message: "the agent run was cancelled"), wait: false)
            throw AcpError(message: "the agent run was cancelled")
        }
        // An interjection before Grok echoes the first message starts a second
        // independent prompt. Wait for evidence that this prompt is running.
        let ready = DispatchGroup()
        ready.enter()
        box.reset { ready.leave() }
        defer { box.promptStarted() }
        let gen = stateLock.withLock { () -> Int in
            promptActive = true
            promptGeneration += 1
            return promptGeneration
        }
        defer {
            stateLock.withLock {
                if promptGeneration == gen { promptActive = false }
            }
        }
        let startedAt = Date()
        let poll = min(watchdog.checkInterval, max(0.01, min(watchdog.silenceTimeout, watchdog.singleShotNoOutputTimeout) / 4))
        let timer = DispatchSource.makeTimerSource(queue: DispatchQueue.global(qos: .utility))
        timer.schedule(deadline: .now() + poll, repeating: poll)
        timer.setEventHandler { [weak self] in
            guard let self else { return }
            let active = self.stateLock.withLock { self.promptActive && self.promptGeneration == gen && !self.closed }
            guard active else { return }
            let now = Date()
            let snap = self.box.snapshot()
            let failure: ClaudeFailure?
            if snap.inFlightTools.isEmpty && snap.waitingForPermission == 0 && now.timeIntervalSince(snap.lastActivityAt) >= watchdog.silenceTimeout {
                failure = ClaudeFailure(message: "\(label) timed out (no response for \(watchdogDurationText(watchdog.silenceTimeout)))", timedOut: true)
            } else if isSingleShot && !snap.sawText && !snap.sawTool && now.timeIntervalSince(startedAt) >= watchdog.singleShotNoOutputTimeout {
                failure = ClaudeFailure(message: "\(label) timed out (no output for \(watchdogDurationText(watchdog.singleShotNoOutputTimeout)))", timedOut: true)
            } else {
                failure = nil
            }
            if let failure {
                self.connection.close(force: true, reason: failure, wait: false)
            }
        }
        timer.resume()
        defer { timer.cancel() }

        var result: [String: Any] = [:]
        var usage: [String: Any] = [:]
        do {
            func params(_ text: String) -> [String: Any] {
                ["sessionId": session, "prompt": [["type": "text", "text": text]]]
            }
            let first = try connection.begin("session/prompt", params(message), timeout: watchdog.promptTimeout)
            // Some agents accept another prompt on the same active session. Wait
            // for its response too, even if the first prompt has finished by then.
            var followup: (id: String, read: AcpConnection.Response)?
            if steeringSupported || driver == "grok" || promptSteering {
                input?.start { [weak self, weak input] id, text in
                    guard let self, let input else { return false }
                    let active = { self.promptActive && self.promptGeneration == gen && !self.closed && !self.cancelled }
                    if driver == "grok" && !self.steeringSupported { ready.wait() }
                    guard self.stateLock.withLock(active) else { return false }
                    if self.steeringSupported {
                        let reply = try? self.connection.request("_session/steering", params(text).merging([
                            "_meta": ["steering": ["idleBehavior": "promptRequired"]]
                        ]) { _, new in new }, timeout: watchdog.promptTimeout)
                        return reply?["outcome"] as? String == "injected"
                    }
                    if driver == "grok" {
                        let reply = try? self.connection.request("_x.ai/interject", ["sessionId": session, "text": text], timeout: watchdog.promptTimeout)
                        let outcome = reply?["result"] as? [String: Any] ?? reply
                        return outcome?["status"] as? String == "queued"
                    }
                    // A successful write says nothing about whether the agent
                    // accepted this prompt. Its own response settles delivery.
                    return input.request(id) {
                        self.stateLock.withLock {
                            guard active(), let read = try? self.connection.begin("session/prompt", params(text), timeout: watchdog.promptTimeout) else { return false }
                            followup = (id, read)
                            return true
                        }
                    }
                }
            } else {
                input?.unavailable()
            }
            var next: (id: String?, read: AcpConnection.Response)? = (nil, first)
            while let response = next {
                do {
                    let answer = try response.read()
                    let reason = answer["stopReason"] as? String
                    let accepted = reason == "end_turn" || reason == "max_tokens" || reason == "max_turn_requests"
                    if let id = response.id { input?.resolve(id, accepted: accepted) }
                    if response.id == nil || accepted { result = answer }
                    if let raw = answer["usage"] as? [String: Any] {
                        for (key, n) in acpUsage(raw) { usage[key] = Int(number(usage[key]) + number(n)) }
                    }
                } catch {
                    guard let id = response.id else { throw error }
                    input?.resolve(id, accepted: false)
                }
                next = stateLock.withLock {
                    if let pending = followup {
                        followup = nil
                        return (pending.id, pending.read)
                    }
                    promptActive = false
                    return nil
                }
            }
        } catch let error as AcpError where error.timedOut {
            let failure = ClaudeFailure(message: "\(label) timed out (exceeded \(watchdogDurationText(watchdog.promptTimeout)))", timedOut: true)
            connection.close(force: true, reason: failure, wait: false)
            throw failure
        }
        return AcpAnswer(text: box.value, stopReason: result["stopReason"] as? String ?? "", usage: usage, model: activeModel, availableModels: availableModels, availableModelInfo: availableModelInfo, session: session)
    }

    /// Applies requested model, thinking level, and agent/session mode from the agent's advertised configOptions (or legacy models/modes).
    /// Only values advertised by the session are sent, and an error falls back to the session's default so an unsupported
    /// option or missing model never fails the turn.
    private func configureSession(_ session: String, created: [String: Any]) {
        availableModelInfo = acpModelCatalog(from: created)
        availableModels = availableModelInfo.isEmpty ? acpModelIds(from: created) : availableModelInfo.compactMap { $0["id"] as? String }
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
        if let e = explicitEffort(effort),
           let thoughtOpt = acpConfigOption(options, category: "thought_level", ids: acpEffortConfigIds),
           let target = acpMatchEffort(e, in: thoughtOpt.values),
           target.lowercased() != thoughtOpt.currentValue.lowercased() {
            if let res = try? connection.request("session/set_config_option",
                                                 ["sessionId": session, "configId": thoughtOpt.id, "value": target],
                                                 timeout: 30),
               let updated = res["configOptions"] as? [[String: Any]] {
                options = updated
            }
        }
        if !mode.isEmpty {
            if let modeOpt = acpConfigOption(options, category: "mode", ids: ["mode", "agent"]),
               let target = modeOpt.values.first(where: { $0.lowercased() == mode.lowercased() }),
               target.lowercased() != modeOpt.currentValue.lowercased() {
                _ = try? connection.request("session/set_config_option",
                                            ["sessionId": session, "configId": modeOpt.id, "value": target],
                                            timeout: 30)
            } else if let legacyModes = created["modes"] as? [String: Any],
                      let available = legacyModes["availableModes"] as? [[String: Any]] {
                let current = legacyModes["currentModeId"] as? String ?? ""
                let ids = available.compactMap { $0["id"] as? String }
                if let target = ids.first(where: { $0.lowercased() == mode.lowercased() }), target.lowercased() != current.lowercased() {
                    _ = try? connection.request("session/set_mode", ["sessionId": session, "modeId": target], timeout: 30)
                }
            }
        }
    }

    /// The handshake, then `authenticate` with one of the agent's sign-in methods: a browser sign-in waits there until it
    /// is done or `timeout` runs out. An error from the agent throws.
    func signIn(method: String, timeout: Double) throws {
        _ = try connection.request("initialize", ["protocolVersion": 1, "clientCapabilities": [:]], timeout: 60)
        initialized = true
        _ = try connection.request("authenticate", ["methodId": method], timeout: timeout)
    }

    /// Queries the agent's live model catalog via `initialize` (if not already done) + `session/new` without sending any prompt.
    func listCatalog(timeout: TimeInterval = 15) throws -> (models: [String], modelInfo: [[String: Any]]) {
        let deadline = Date().addingTimeInterval(timeout)
        if !initialized {
            _ = try connection.request("initialize", ["protocolVersion": 1, "clientCapabilities": [:]], timeout: max(0.1, deadline.timeIntervalSinceNow))
            initialized = true
        }
        let created = try connection.request("session/new", ["cwd": cwd.path, "mcpServers": []], timeout: max(0.1, deadline.timeIntervalSinceNow))
        let info = acpModelCatalog(from: created)
        let models = info.isEmpty ? acpModelIds(from: created) : info.compactMap { $0["id"] as? String }
        availableModelInfo = info
        availableModels = models
        return (models, info)
    }

    /// Queries the agent's live model list via `initialize` (if not already done) + `session/new` without sending any prompt.
    func listModels(timeout: TimeInterval = 15) throws -> [String] {
        try listCatalog(timeout: timeout).models
    }

    /// Non-blocking cancellation (safe to call from `onText` on `readOutput()`'s thread).
    /// During handshake (`sessionId == nil`), immediately force-closes the connection.
    /// During an active session, sends `session/cancel` non-blockingly and escalates to `close(force: true)` after `cancelGrace` (3s).
    func cancel() {
        let state = stateLock.withLock { () -> (sid: String?, closed: Bool, gen: Int, grace: TimeInterval) in
            cancelled = true
            return (sessionId, closed, promptGeneration, cancelGrace)
        }
        guard !state.closed else { return }
        guard let sid = state.sid else {
            connection.close(force: true, reason: AcpError(message: "the agent run was cancelled"), wait: false)
            return
        }
        DispatchQueue.global(qos: .utility).async { [weak self] in
            guard let self else { return }
            try? self.connection.notify("session/cancel", ["sessionId": sid])
        }
        DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + state.grace) { [weak self] in
            guard let self else { return }
            let stillActive = self.stateLock.withLock { !self.closed && self.promptActive && self.promptGeneration == state.gen }
            if stillActive {
                self.connection.close(force: true, reason: AcpError(message: "the agent run was cancelled"), wait: false)
            }
        }
    }

    /// Ends the run and stops the agent process tree.
    func close() {
        stateLock.withLock {
            closed = true
            promptActive = false
        }
        connection.close(force: false, wait: true)
    }
}

/// Config option IDs recognized as thinking/reasoning effort controls across ACP agents.
let acpEffortConfigIds = ["thinking_level", "thought_level", "reasoning_effort", "effort"]

/// Rich ModelInfo dictionaries parsed from an ACP `session/new` response (`configOptions` model/thought_level/mode, else legacy `models`/`modes`).
func acpModelCatalog(from created: [String: Any]) -> [[String: Any]] {
    let options = created["configOptions"] as? [[String: Any]] ?? []
    let explicitEfforts: Set<String> = ["low", "medium", "high", "xhigh", "max"]
    func mapEffort(_ raw: String) -> String? {
        let s = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if s == "extra_high" || s == "extra-high" { return "xhigh" }
        return explicitEfforts.contains(s) ? s : nil
    }
    func flattenEntries(_ raw: Any?) -> [(value: String, name: String?, group: String?)] {
        guard let list = raw as? [[String: Any]] else { return [] }
        var out: [(String, String?, String?)] = []
        for item in list {
            if let v = item["value"] as? String {
                out.append((v, item["name"] as? String, nil))
            } else if let nested = item["options"] as? [[String: Any]] {
                let g = (item["name"] as? String) ?? (item["group"] as? String)
                for n in nested {
                    if let v = n["value"] as? String { out.append((v, n["name"] as? String, g)) }
                }
            }
        }
        return out
    }
    func rawConfig(_ categories: [String], ids: [String]) -> [String: Any]? {
        let cats = Set(categories.map { $0.lowercased() })
        let idSet = Set(ids.map { $0.lowercased() })
        return options.first { ($0["category"] as? String).map { cats.contains($0.lowercased()) } ?? false }
            ?? options.first { ($0["id"] as? String).map { idSet.contains($0.lowercased()) } ?? false }
    }

    var efforts: [String] = []
    if let thoughtOpt = rawConfig(["thought_level", "thinking"], ids: acpEffortConfigIds) {
        var seen = Set<String>()
        for entry in flattenEntries(thoughtOpt["options"]) {
            if let mapped = mapEffort(entry.value), seen.insert(mapped).inserted { efforts.append(mapped) }
        }
    }

    var modes: [[String: String]] = []
    var seenModes = Set<String>()
    let rawModeEntries: [(value: String, name: String?)]
    if let modeOpt = rawConfig(["mode"], ids: ["mode", "agent"]) {
        rawModeEntries = flattenEntries(modeOpt["options"]).map { ($0.value, $0.name) }
    } else if let legacyModes = created["modes"] as? [String: Any], let avail = legacyModes["availableModes"] as? [[String: Any]] {
        rawModeEntries = avail.compactMap { m in (m["id"] as? String).map { ($0, m["name"] as? String) } }
    } else {
        rawModeEntries = []
    }
    for m in rawModeEntries {
        let id = m.value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !id.isEmpty, id.range(of: #"^[A-Za-z0-9._:-]{1,40}$"#, options: .regularExpression) != nil, seenModes.insert(id).inserted else { continue }
        let label = (m.name?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { $0.isEmpty ? nil : String($0.prefix(60)) } ?? id
        modes.append(["id": id, "label": label])
        if modes.count >= 16 { break }
    }

    let rawModels: [(value: String, name: String?, group: String?)]
    if let modelOpt = rawConfig(["model"], ids: ["model"]) {
        rawModels = flattenEntries(modelOpt["options"])
    } else if let legacy = created["models"] as? [String: Any], let avail = legacy["availableModels"] as? [[String: Any]] {
        rawModels = avail.compactMap { m in (m["modelId"] as? String).map { ($0, m["name"] as? String, nil) } }
    } else {
        rawModels = []
    }

    var seen = Set<String>()
    var out: [[String: Any]] = []
    for item in rawModels {
        let id = item.value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !id.isEmpty, id.range(of: #"^[A-Za-z0-9._/:-]{1,80}$"#, options: .regularExpression) != nil, seen.insert(id).inserted else { continue }
        var row: [String: Any] = ["id": id]
        let rawName = (item.name ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if !rawName.isEmpty && rawName != id {
            if id.contains("/"), let sep = rawName.range(of: " / ") {
                let sp = String(rawName[..<sep.lowerBound]).trimmingCharacters(in: .whitespaces)
                let nm = String(rawName[sep.upperBound...]).trimmingCharacters(in: .whitespaces)
                if !sp.isEmpty { row["subProvider"] = String(sp.prefix(80)) }
                if !nm.isEmpty { row["name"] = String(nm.prefix(80)) }
            } else {
                row["name"] = String(rawName.prefix(80))
            }
        }
        if row["subProvider"] == nil, let g = item.group?.trimmingCharacters(in: .whitespacesAndNewlines), !g.isEmpty {
            row["subProvider"] = String(g.prefix(80))
        }
        if !efforts.isEmpty { row["efforts"] = efforts }
        if modes.count > 1 { row["modes"] = modes }
        out.append(row)
        if out.count >= 200 { break }
    }
    return out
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
func acpConfigOption(_ list: [[String: Any]], category: String, ids: [String] = []) -> (id: String, currentValue: String, values: [String])? {
    let loweredCategory = category.lowercased()
    let effectiveIds = loweredCategory == "thought_level" ? ids + acpEffortConfigIds : ids
    let loweredIds = Set(effectiveIds.map { $0.lowercased() })
    let match = list.first { ($0["category"] as? String)?.lowercased() == loweredCategory }
        ?? list.first { opt in (opt["id"] as? String).map { loweredIds.contains($0.lowercased()) } ?? false }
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

/// Matches a requested model id against the session's advertised model values: exact, without `-preview`, family prefix, or bare model suffix after `/`.
func acpMatchModel(_ requested: String, in values: [String]) -> String? {
    if values.contains(requested) { return requested }
    if requested.hasSuffix("-preview") {
        let base = String(requested.dropLast("-preview".count))
        if values.contains(base) { return base }
    }
    if let prefixed = values.first(where: { $0.hasPrefix(requested + "-") }) { return prefixed }
    if !requested.contains("/") {
        return values.first { $0.hasSuffix("/" + requested) }
    }
    return nil
}

/// Matches a Creator Toolset effort ("low", "medium", "high", "xhigh", "max") to the closest supported thinking level
/// advertised by the session (case-insensitively): exact first, else the highest advertised level at or below the
/// requested rank, else lowest. Preserves the agent's original advertised value casing.
func acpMatchEffort(_ requested: String, in values: [String]) -> String? {
    let req = requested.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if let exact = values.first(where: { $0.lowercased() == req }) { return exact }
    let order = ["minimal", "low", "medium", "high", "xhigh", "extra_high", "max"]
    guard let want = order.firstIndex(of: req) else { return nil }
    let ranked = values.compactMap { v -> (String, Int)? in
        order.firstIndex(of: v.lowercased()).map { (v, $0) }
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

/// The text, reported tool-call ids, and watchdog activity of the prompt in progress: the reader thread writes,
/// the watchdog and caller read.
private final class TurnBox {
    private static let terminalToolStatuses: Set<String> = ["completed", "failed", "cancelled", "error"]
    private let lock = NSLock()
    private var text = ""
    private var seenSteps: Set<String> = []
    private var lastActivityAt = Date()
    private var sawText = false
    private var sawTool = false
    private var inFlightTools: Set<String> = []
    private var waitingForPermission = 0
    private var replay = false

    var value: String { lock.withLock { text } }
    /// a session's history is being replayed (session/load): its updates are not this turn's
    var replaying: Bool {
        get { lock.withLock { replay } }
        set { lock.withLock { replay = newValue } }
    }

    func touchActivity() {
        lock.withLock { lastActivityAt = Date() }
    }

    func recordText(_ chunk: String) {
        lock.withLock {
            lastActivityAt = Date()
            text += chunk
            if !chunk.isEmpty { sawText = true }
        }
    }

    func recordToolCall(id: String, status: String) {
        lock.withLock {
            lastActivityAt = Date()
            sawTool = true
            guard !id.isEmpty else { return }
            if Self.terminalToolStatuses.contains(status) {
                inFlightTools.remove(id)
            } else {
                inFlightTools.insert(id)
            }
        }
    }

    func enterPermission() {
        lock.withLock {
            lastActivityAt = Date()
            waitingForPermission += 1
        }
    }

    func leavePermission() {
        lock.withLock {
            lastActivityAt = Date()
            waitingForPermission = max(0, waitingForPermission - 1)
        }
    }

    func markStep(id: String) -> Bool {
        guard !id.isEmpty else { return true }
        return lock.withLock { seenSteps.insert(id).inserted }
    }

    func snapshot() -> (lastActivityAt: Date, sawText: Bool, sawTool: Bool, inFlightTools: Set<String>, waitingForPermission: Int) {
        lock.withLock { (lastActivityAt, sawText, sawTool, inFlightTools, waitingForPermission) }
    }

    private var signalStart: (() -> Void)?
    func promptStarted() {
        lock.withLock {
            signalStart?()
            signalStart = nil
        }
    }

    func reset(_ signal: @escaping () -> Void) {
        lock.withLock {
            signalStart = signal
            text = ""
            seenSteps = []
            lastActivityAt = Date()
            sawText = false
            sawTool = false
            inFlightTools = []
            waitingForPermission = 0
        }
    }
}

