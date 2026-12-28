// One run of a CLI on this Mac (Claude, Gemini, Codex, Grok or Muse Code): the Mac relay answer() and stream(). The folder, the
// session and the command line come from ClaudeRequest.swift; this file starts the process, follows its output,
// and says how it ended. Blocking code: it runs on the relay's own threads, never on the main thread.
import Darwin
import Foundation

/// A finished answer, as the Mac relay answer() returns it.
struct ClaudeAnswer {
    var text: String
    var usage: [String: Any]
    let session: String
    /// "new" (a Workshop session kept for next time), "resumed", or "" (no session)
    let state: String
    /// work the AI left running when this reply ended: the run is kept for it (LiveRun)
    var background: BackgroundWork? = nil
}

/// A failed or stopped run: the message the site shows, the usage it had used, and the flags the site reads.
struct ClaudeFailure: Error {
    let message: String
    var usage: [String: Any]?
    var gone = false
    /// the site stopped waiting (its text post answered 404): the run was killed
    var stopped = false
    /// the run timed out (silence watchdog, single-shot no-output cap, or hard prompt ceiling)
    let timedOut: Bool

    init(message: String, usage: [String: Any]? = nil, gone: Bool = false, stopped: Bool = false, timedOut: Bool = false) {
        self.message = message
        self.usage = usage
        self.gone = gone
        self.stopped = stopped
        self.timedOut = timedOut
    }
}

/// Pure single-shot call: no MCP, no files, no Workshop session, no web tools.
func isSingleShotRequest(_ req: RelayRequest) -> Bool {
    req.mcp == nil && req.files.isEmpty && req.session.isEmpty && !req.web
}

/// One CLI's stream as a run follows it: the text of the message being written, the usage per message, and each line's updates.
protocol RunStream {
    var nativeTurn: String? { get }
    var nativeThread: String? { get }
    var text: String { get }
    var seen: [String: [String: Any]] { get }
    mutating func feed(_ line: String) -> [StreamUpdate]
    /// what the CLI has running in the background, by task id (none for a CLI that does not say)
    var background: [String: String] { get }
    /// the next reply of a run kept past its last one (LiveRun)
    mutating func newTurn()
}

extension RunStream {
    var nativeTurn: String? { nil }
    var nativeThread: String? { nil }
    var background: [String: String] { [:] }
    mutating func newTurn() {}
}

/// The stream's state while it runs; read and written by the output reader, keep-alive thread, and watchdog timer.
private final class RunState<S: RunStream> {
    let lock = NSLock()
    var stream: S
    var lastSend = Date.distantPast
    /// when the reply's text last went out (the pause is between texts: a keep-alive holds no word back), and text
    /// that came within that pause, which the keep-alive sends at its next look
    var lastText = Date.distantPast
    var unsent: String?
    var lastActivityAt = Date()
    var sawText = false
    var sawTool = false
    var inFlightTools: Set<String> = []
    var pendingAsks: Set<String> = []
    var killed = false
    var finished = false
    var pipesClosed = false
    var terminating = false
    var timeoutFailure: ClaudeFailure?
    /// questions Claude Code took back
    var cancelled: Set<String> = []
    /// a parked run (LiveRun) whose work has ended without the CLI starting a turn: when its card is ended for it, and
    /// whether quietly (a reply already read the result, so the run closes) or with the chat started again
    var settleAt: Date?
    var settleQuiet = false
    /// a parked run: when the server was last asked whether the work is still wanted
    var askedAlive = Date()

    init(stream: S) { self.stream = stream }

    func with<T>(_ body: (RunState<S>) -> T) -> T {
        lock.lock()
        defer { lock.unlock() }
        return body(self)
    }
}

/// What one CLI process came to (the Mac relay stream()'s return): its stream, whether the site stopped it, and its stderr.
struct StreamOutcome<S: RunStream> {
    let stream: S
    let killed: Bool
    let err: String
}

/// the Mac relay SEND_S / ALIVE_S: text at most this often while it arrives, and at least this often while the CLI thinks.
let sendEverySeconds: TimeInterval = 0.4
let aliveEverySeconds: TimeInterval = 20
/// A question is asked again this often while it waits; past the site's 10 minutes (plus slack) it's a no here too.
let askEverySeconds: TimeInterval = 2
let askGiveUpSeconds: TimeInterval = 11 * 60

/// The site's answer to a permission question: "waiting", "allowed", "denied", "expired", "gone" (nobody waits), or nil (unreachable: ask again).
typealias AskSite = (PermissionAsk) -> String?

/// Adjusts the hard ACP prompt ceiling to match a server-specified turn timeout (plus 60s grace),
/// while leaving silence/single-shot watchdogs intact.
func watchdogFor(_ req: RelayRequest, base: RunWatchdog = RunWatchdog()) -> RunWatchdog {
    guard let ms = req.timeoutMs else { return base }
    var w = base
    w.promptTimeout = ms == 0 ? .infinity : max(60, min(TimeInterval(ms) / 1000.0 + 60, 4 * 3600))
    return w
}

/// the Mac relay answer() for the request's driver: Gemini, Codex, Grok, or Claude (the default).
func runAnswer(_ req: RelayRequest, _ opts: RelayOptions, cli: String, work: URL,
               send: @escaping (String) -> Bool, step: @escaping (String) -> Void, ask: AskSite? = nil,
               live: LiveRun? = nil) throws -> ClaudeAnswer {
    switch opts.driver {
    case "gemini": return try geminiAnswer(req, opts, cli: cli, work: work, send: send, step: step)
    case "codex": return try codexAnswer(req, opts, cli: cli, work: work, send: send, step: step)
    case "grok":
        if let input = req.liveInput {
            if !req.fork {
                var agent = opts
                var request = req
                let args: [String]
                if allowsNonInteractiveTools(asks: req.asks, permissionMode: req.permissionMode) {
                    args = req.permissionMode == "auto" ? ["--permission-mode", "auto", "agent", "stdio"] : ["agent", "--always-approve", "stdio"]
                } else {
                    try checkGrokRules(cli)
                    guard let inline = grokInline(req.user, files: req.files) else { throw ClaudeFailure(message: grokNoFiles) }
                    request.user = inline
                    request.files = [:]
                    request.workdir = nil
                    agent.env["GROK_SUBAGENTS"] = "0"
                    args = restrictedGrokTools(web: req.web, mcp: req.mcp != nil) + ["agent", "--no-leader", "stdio"]
                }
                agent.acp = AcpLaunch(command: cli, args: args)
                do { return try acpAnswer(request, agent, work: work, send: send, step: step, ask: ask) }
                catch is NeedsPromptCommand { /* no prompt sent */ }
            }
            input.unavailable()
        }
        return try grokAnswer(req, opts, cli: cli, work: work, send: send, step: step)
    case "musecode": return try museAnswer(req, opts, cli: cli, work: work, send: send, step: step)
    case "cursor", "opencode", "antigravity", "pi", "acp": return try acpAnswer(req, opts, work: work, send: send, step: step, ask: ask)
    default: return try claudeAnswer(req, opts, cli: cli, work: work, send: send, step: step, ask: ask, live: live)
    }
}

/// The text of an ACP prompt in progress, shared between the reader thread (which adds each chunk) and the caller, and the
/// run it belongs to (set once the run starts, so a stop can cancel it).
private final class AcpSpeech {
    let lock = NSLock()
    var text = ""
    var lastSend = Date.distantPast
    var unsent = false   // text that came within the pause after a send
    var stopped = false
    var finished = false
    var run: AcpRun?
}

/// the Mac relay answer() for an ACP agent (Cursor, OpenCode, Antigravity, Pi, or a local command): one session in a fresh folder,
/// one prompt. Its text goes out through `send` at most every 0.4 s; a `send` that returns false stops the prompt, and `step`
/// hears each tool call. The prompt has no system slot, so the instructions go in front of the request text, as for Gemini.
/// When the request brings the app's own MCP server (the assistant) and the agent advertises HTTP MCP, it is passed in
/// session/new and only calls to that `"creator-toolset"` server are approved; every other permission question is denied.
/// An assistant chat's turn keeps its session (chatSession) and reopens it (session/load or session/resume). The text so far also goes out every `aliveEvery` seconds while nothing new arrives: the site
/// gives up after 60 s of silence, and an agent can read a file and think for minutes before it writes (measured: Antigravity
/// on a 3-minute video, 62 s with nothing; longer on 10 minutes).
func acpAnswer(_ req: RelayRequest, _ opts: RelayOptions, work: URL, send: @escaping (String) -> Bool,
               step: @escaping (String) -> Void = { _ in }, ask: AskSite? = nil, aliveEvery: TimeInterval = aliveEverySeconds,
               watchdog: RunWatchdog = RunWatchdog(), helpers: String? = ownHelpersDir()) throws -> ClaudeAnswer {
    guard let launch = opts.acp else { throw RelayError(message: "\(driverLabel(opts.driver)) has no command to start") }
    guard let program = which(launch.command) else {
        throw RelayError(message: "\(launch.command) is not installed on this Mac")
    }
    let fm = FileManager.default
    let folder = !req.files.isEmpty || !req.session.isEmpty
    let tmp = fm.temporaryDirectory.appendingPathComponent("relay-\(UUID().uuidString)")
    try fm.createDirectory(at: tmp, withIntermediateDirectories: true)
    defer { try? fm.removeItem(at: tmp) }

    // Owner asking turns run in the persistent assistant folder (req.workdir) with native permissions honored;
    // single-shot and non-asking turns stay isolated in a fresh temp folder (or chat session folder).
    let (cwd, system) = try prepareFolder(req, work: work, tmp: tmp, fresh: (!req.asks && !chatSession(req)) || (opts.driver == "grok" && req.workdir == nil))
    let prompt = "<instructions>\n\(system)\n</instructions>\n\n" + requestText(req.user, folder: folder)
    let environment = withBinaryOnPath(
        driverEnv(base: ProcessInfo.processInfo.environment).merging(opts.env) { _, value in value }
            .merging(acpRules(driver: opts.driver, web: req.web, mode: opts.mode, asks: req.asks)) { _, rule in rule },
        binary: program,
        helpers: helpers
    )
    var arguments = launch.args
    if opts.driver == "grok" && !allowsNonInteractiveTools(asks: req.asks, permissionMode: req.permissionMode) {
        // --tools only applies to a single prompt. In stdio mode the agent
        // profile defines which tools are available for the entire session.
        let profile = tmp.appendingPathComponent("agent.md")
        let tools = (req.web ? grokWebTools : "todo_write") + (req.mcp == nil ? "" : ",search_tool,use_tool")
        let body = "---\nname: creator-toolset\ndescription: Creator Toolset\ntools: \(tools)\n---\n\(system)\n"
        try body.write(to: profile, atomically: true, encoding: .utf8)
        arguments.insert(contentsOf: ["--agent-profile", profile.path], at: arguments.count - 1)
    }
    let mcp = req.mcp.map { AcpMcpServer(name: "creator-toolset", url: $0.url, token: $0.token) }
    let speech = AcpSpeech()
    let run: AcpRun
    do {
        run = try AcpRun(
            command: AcpCommand(executable: program, arguments: arguments, cwd: cwd, environment: environment),
            mcp: mcp,
            model: opts.model,
            effort: opts.effort,
            mode: opts.mode,
            resume: chatSession(req) ? opts.resume : "",
            onText: { chunk in
                speech.lock.lock()
                speech.text += chunk
                let due = Date().timeIntervalSince(speech.lastSend) >= sendEverySeconds
                let text = due ? speech.text : nil
                if due { speech.lastSend = Date() }
                speech.unsent = !due
                speech.lock.unlock()
                if let text, !send(text) {
                    speech.lock.lock()
                    speech.stopped = true
                    let active = speech.run
                    speech.lock.unlock()
                    active?.cancel()
                }
            },
            onStep: step,
            onPermission: { perm in
                if mcp != nil {
                    if perm.mcpServer == "creator-toolset" { return .allow }
                    if opts.driver == "grok" && perm.grokTool?.hasPrefix("creator-toolset__") == true { return .allow }
                }
                guard req.asks else { return .deny }
                if req.permissionMode == "bypassPermissions" || req.permissionMode == "auto" { return .allow }
                guard let ask else { return .deny }
                let q = PermissionAsk(id: UUID().uuidString, tool: driverLabel(opts.driver),
                                      description: perm.title.isEmpty ? "Run a tool" : perm.title,
                                      reason: "", detail: perm.title, input: [:])
                let deadline = Date().addingTimeInterval(askGiveUpSeconds)
                while Date() < deadline {
                    speech.lock.lock()
                    let isStopped = speech.stopped
                    speech.lock.unlock()
                    if isStopped { return .deny }
                    if let status = ask(q), status != "waiting" {
                        return status == "allowed" ? .allow : .deny
                    }
                    Thread.sleep(forTimeInterval: askEverySeconds)
                }
                return .deny
            }
        )
    } catch let error as AcpError {
        throw ClaudeFailure(message: error.message, timedOut: error.timedOut)
    }
    let started = Date()
    speech.lock.lock()
    speech.run = run
    speech.lastSend = started
    let alreadyStopped = speech.stopped
    speech.lock.unlock()
    defer { run.close() }
    if alreadyStopped { run.cancel() }
    let alive = Thread {
        while true {
            Thread.sleep(forTimeInterval: min(sendEverySeconds, aliveEvery / 2))
            speech.lock.lock()
            if speech.finished || speech.stopped {
                speech.lock.unlock()
                return
            }
            // the rest of a sentence goes out after the pause, not with the keep-alive: no later text may come to carry it
            let due = Date().timeIntervalSince(speech.lastSend) >= (speech.unsent ? sendEverySeconds : aliveEvery)
            if due {
                speech.lastSend = Date()
                speech.unsent = false
            }
            let text = speech.text
            speech.lock.unlock()
            if due && !send(text) {
                speech.lock.lock()
                speech.stopped = true
                speech.lock.unlock()
                run.cancel()
            }
        }
    }
    alive.start()
    defer {
        speech.lock.lock()
        speech.finished = true
        speech.lock.unlock()
    }
    let answer: AcpAnswer
    do {
        answer = try run.prompt(prompt, isSingleShot: isSingleShotRequest(req), watchdog: watchdogFor(req, base: watchdog), label: driverLabel(opts.driver), input: req.liveInput, driver: opts.driver)
    } catch let error as AcpError {
        speech.lock.lock()
        let wasStopped = speech.stopped
        speech.lock.unlock()
        if wasStopped {
            throw ClaudeFailure(message: "the site stopped waiting", usage: stoppedRow([:]), stopped: true)
        }
        throw ClaudeFailure(message: error.message, gone: error.gone, timedOut: error.timedOut)
    }
    if opts.driver == "antigravity" && !answer.availableModels.isEmpty {
        recordAntigravityModels(answer.availableModels)
    } else if opts.driver == "opencode" {
        if !answer.availableModelInfo.isEmpty {
            recordOpencodeModelCatalog(binary: program, info: answer.availableModelInfo)
        } else if !answer.availableModels.isEmpty {
            recordOpencodeModels(binary: program, models: answer.availableModels)
        }
    } else if opts.driver == "cursor" && !answer.availableModelInfo.isEmpty {
        recordAcpDriverCatalog(driver: opts.driver, binary: program, info: answer.availableModelInfo)
    }
    speech.lock.lock()
    let wasStopped = speech.stopped
    speech.lock.unlock()
    if wasStopped {
        throw ClaudeFailure(message: "the site stopped waiting", usage: stoppedRow([:]), stopped: true)
    }
    let elapsedMs = Int(Date().timeIntervalSince(started) * 1000)
    let row = genericUsageRow(["usage": answer.usage, "duration_ms": elapsedMs],
                              model: answer.model.isEmpty ? opts.model : answer.model)
    let kept = sessionState(req, opts, id: answer.session)
    return ClaudeAnswer(text: answer.text, usage: row, session: kept.session, state: kept.state)
}

/// the Mac relay answer() for Claude: one `claude -p` run for a request. `send(text)` returns false when the site no longer
/// waits (the run stops); `step(label)` hears each tool call. A Workshop turn with a folder or a session runs in that folder.
/// With `req.asks` (the assistant), Claude runs in the assistant's own folder with this Mac's tools, and each question it
/// would ask a person goes to `ask` (no `ask` = every question is a no).
func claudeAnswer(_ req: RelayRequest, _ opts: RelayOptions, cli: String, work: URL,
                  send: @escaping (String) -> Bool, step: @escaping (String) -> Void, ask: AskSite? = nil,
                  watchdog: RunWatchdog = RunWatchdog(), live: LiveRun? = nil) throws -> ClaudeAnswer {
    let fm = FileManager.default
    let folder = !req.files.isEmpty || !req.session.isEmpty
    let tmp = fm.temporaryDirectory.appendingPathComponent("relay-\(UUID().uuidString)")
    try fm.createDirectory(at: tmp, withIntermediateDirectories: true)
    defer { try? fm.removeItem(at: tmp) }

    let (cwd, system) = try prepareFolder(req, work: work, tmp: tmp)
    let systemFile = tmp.appendingPathComponent("system.txt")
    try system.write(to: systemFile, atomically: true, encoding: .utf8)

    var mcpFile = ""
    if let mcp = req.mcp {   // the token lives only in this run's private temp folder, removed with it
        let file = tmp.appendingPathComponent("mcp.json")
        guard fm.createFile(atPath: file.path, contents: mcpConfig(url: mcp.url, token: mcp.token), attributes: [.posixPermissions: 0o600]) else {
            throw RelayError(message: "couldn't write the MCP config")
        }
        mcpFile = file.path
    }
    let tools = [req.asks ? macTools : folder ? readTools : nil, req.web ? webTools : nil].compactMap { $0 }.joined(separator: ",")
    let resume = req.session.isEmpty ? "" : opts.resume
    var args = claudeArguments(model: opts.model, effort: opts.effort, systemFile: systemFile.path,
                               tools: tools, session: !req.session.isEmpty, resume: resume, fork: req.fork, mcpConfigFile: mcpFile,
                               asks: req.asks, permissionMode: req.permissionMode)
    if req.liveInput != nil {
        if !req.asks { args += ["--input-format", "stream-json"] }
        args.append("--replay-user-messages")
    }
    let home = claudeConfigDir(home: opts.home)
    let live = req.asks ? live : nil   // only a turn whose stdin stays open can take the chat's next message
    // One reply's answer, from the stream as its result line left it. A run kept past its reply (`live`) answers
    // several turns, and the CLI counts its usage over the whole run: each turn's is what it counted since the one before.
    var counted: [String: Double] = [:]
    var turns = 0
    func answerOf(_ stream: ClaudeStream, killed: Bool = false, err: String = "") throws -> ClaudeAnswer {
        var state = req.session.isEmpty ? "" : "new"
        if !req.session.isEmpty && (!resume.isEmpty || turns > 0) {
            state = "resumed"
            if turns == 0 && !killed && isGone(text: stream.text, result: stream.result, err: err) {
                throw ClaudeFailure(message: "the Claude session this turn resumes is gone", gone: true)
            }
        }
        if killed {
            throw ClaudeFailure(message: "the site stopped waiting", usage: stoppedRow(stream.seen), stopped: true)
        }
        guard let result = stream.result else {
            throw ClaudeFailure(message: "Claude gave no result: \(String(err.suffix(500)))")
        }
        if result["is_error"] as? Bool == true {
            let said = resultText(result)
            // signed in in Terminal, not for this folder: the folder's login is a keychain item of its own
            let message = !home.isEmpty && said.range(of: "not logged in", options: .caseInsensitive) != nil
                ? "Claude is not signed in for the settings folder \(home): press Sign in in Settings → Providers, or clear the folder"
                : "Claude: \(said)"
            throw ClaudeFailure(message: message, usage: failedRow(result, model: opts.model))
        }
        do {
            var usage = try usageRow(result, model: opts.model)
            if live != nil {
                for key in ["input", "output", "cache_read", "cache_write", "cost_usd"] {
                    let total = number(usage[key])
                    let part = max(0, total - (counted[key] ?? 0))
                    counted[key] = total
                    usage[key] = key == "cost_usd" ? round4(part) as Any : Int(part) as Any
                }
            }
            turns += 1
            let text = (result["result"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? stream.text
            return ClaudeAnswer(text: text, usage: usage, session: result["session_id"] as? String ?? "", state: state)
        } catch let error as RelayError {
            throw ClaudeFailure(message: error.message)
        }
    }
    // asks/mcp: assistant turns stream text as it comes (including internal turns with attached images; only a Workshop folder waits for its JSON answer)
    let waitsForJSON = waitsForStructuredAnswer(req, folder: folder || req.liveInput != nil)
    let outcome: StreamOutcome<ClaudeStream>
    do {
        outcome = try runStream(cli: cli, args: args, cwd: cwd, env: claudeEnv(base: ProcessInfo.processInfo.environment, home: home, baseUrl: opts.baseUrl, extra: opts.env, asks: req.asks),
                                prompt: requestText(req.user, folder: folder), folder: waitsForJSON, send: send, step: step, tmp: tmp,
                                stream: ClaudeStream(cwd: cwd.path, narrates: !waitsForJSON), ask: req.asks ? (ask ?? { _ in "denied" }) : nil,
                                isSingleShot: isSingleShotRequest(req), watchdog: watchdog, label: driverLabel(opts.driver),
                                inputChannel: req.liveInput, live: live, turnAnswer: live == nil ? nil : { try answerOf($0) })
    } catch {
        live?.close(.failure(error))
        throw error
    }
    // the run is over. A reply it was still writing gets this end; one that already ended (the run was kept for work
    // its AI left running) was told then, and its job reports nothing twice.
    let end = LiveRun.End { try answerOf(outcome.stream, killed: outcome.killed, err: outcome.err) }
    live?.close(end)
    return try end.get()
}

/// the Mac relay answer() for Gemini: one `gemini` run in plan mode (its read tools only) in a fresh folder, or the
/// Workshop session's; the last message is the answer. An assistant chat's turn keeps its session (chatSession) and reopens it.
func geminiAnswer(_ req: RelayRequest, _ opts: RelayOptions, cli: String, work: URL,
                  send: @escaping (String) -> Bool, step: @escaping (String) -> Void,
                  watchdog: RunWatchdog = RunWatchdog()) throws -> ClaudeAnswer {
    let fm = FileManager.default
    let folder = !req.files.isEmpty || !req.session.isEmpty
    let tmp = fm.temporaryDirectory.appendingPathComponent("relay-\(UUID().uuidString)")
    try fm.createDirectory(at: tmp, withIntermediateDirectories: true)
    defer { try? fm.removeItem(at: tmp) }

    let (cwd, system) = try prepareFolder(req, work: work, tmp: tmp)
    let prompt = "<instructions>\n\(system)\n</instructions>\n\n" + requestText(req.user, folder: folder)
    // the assistant: the app's MCP server for this run
    var env = driverEnv(base: ProcessInfo.processInfo.environment).merging(geminiSignInEnv) { _, new in new }
    var policy = ""
    let mcp = req.mcp.flatMap { req.asks || cwd.path.hasPrefix(tmp.path) || chatSession(req) ? $0 : nil }
    if let mcp {
        try runMcpFiles(driver: "gemini", url: mcp.url, cwd: cwd)
        env.merge(runMcpEnv(driver: "gemini", token: mcp.token)) { _, new in new }
    }
    let open = allowsNonInteractiveTools(asks: req.asks, permissionMode: req.permissionMode)
    if !open {
        // single-shot/background/manual runs stay fenced in plan mode via a policy file (stdin is closed)
        guard let takesPolicy = geminiTakesPolicy(cli) else { throw ClaudeFailure(message: "Gemini didn't start in time. Try again.") }
        guard takesPolicy else { throw ClaudeFailure(message: geminiTooOld) }
        let file = tmp.appendingPathComponent("policy.toml")
        try geminiPolicy(mcp: mcp != nil).write(to: file, atomically: true, encoding: .utf8)
        policy = file.path
    }
    if req.liveInput != nil {
        var agent = opts
        agent.env.merge(geminiSignInEnv) { _, value in value }
        var args = ["--acp", "--approval-mode", open ? "yolo" : "plan", "--skip-trust"]
        if !policy.isEmpty { args += ["--policy", policy] }
        if !opts.model.isEmpty { args += ["--model", opts.model] }
        if !open && mcp != nil { args += ["--allowed-mcp-server-names", "creator-toolset"] }
        agent.acp = AcpLaunch(command: cli, args: args)
        do { return try acpAnswer(req, agent, work: work, send: send, step: step, watchdog: watchdog) }
        catch is NeedsPromptCommand { req.liveInput?.unavailable() }
    }
    let resume = chatSession(req) ? opts.resume : ""
    let outcome = try runStream(cli: cli, args: geminiArguments(model: opts.model, policy: policy, mcp: mcp != nil, resume: resume, asks: req.asks, permissionMode: req.permissionMode), cwd: cwd,
                                env: env, prompt: prompt, folder: waitsForStructuredAnswer(req, folder: folder),
                                send: send, step: step, tmp: tmp, stream: GeminiStream(cwd: cwd.path),
                                isSingleShot: isSingleShotRequest(req), watchdog: watchdog, label: driverLabel(opts.driver))
    if outcome.killed {
        throw ClaudeFailure(message: "the site stopped waiting", usage: stoppedRow(outcome.stream.seen), stopped: true)
    }
    let result = outcome.stream.result(err: outcome.err)
    let usage = genericUsageRow(result, model: opts.model)
    if result["is_error"] as? Bool == true {
        throw ClaudeFailure(message: "Gemini: \(resultText(result))", usage: usage,
                            gone: !resume.isEmpty && sessionGone(resultText(result) + outcome.err))
    }
    let kept = sessionState(req, opts, id: outcome.stream.session)
    return ClaudeAnswer(text: result["result"] as? String ?? "", usage: usage, session: kept.session, state: kept.state)
}

/// Codex keeps a chat's thread, with one writer for a whole reply, including its steering messages.
/// The app server has no --ignore-user-config on some versions. Give restricted
/// runs an empty home under the run's private scratch directory. Link the same
/// sign-in and, for resumable chats, transcripts, never the user's settings or tools.
func isolateCodexHome(env: inout [String: String], tmp: URL, persistent: Bool) throws {
    let fm = FileManager.default
    let home = env["CODEX_HOME"].map { URL(fileURLWithPath: $0) } ?? fm.homeDirectoryForCurrentUser.appendingPathComponent(".codex")
    let isolated = tmp.appendingPathComponent("codex-home")
    try fm.createDirectory(at: isolated, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    let auth = home.appendingPathComponent("auth.json")
    if fm.fileExists(atPath: auth.path) {
        try fm.createSymbolicLink(at: isolated.appendingPathComponent("auth.json"), withDestinationURL: auth)
    }
    if persistent {
        let sessions = home.appendingPathComponent("sessions")
        try fm.createDirectory(at: sessions, withIntermediateDirectories: true)
        try fm.createSymbolicLink(at: isolated.appendingPathComponent("sessions"), withDestinationURL: sessions)
    }
    env["CODEX_HOME"] = isolated.path
}

func codexAnswer(_ req: RelayRequest, _ opts: RelayOptions, cli: String, work: URL,
                 send: @escaping (String) -> Bool, step: @escaping (String) -> Void,
                 watchdog: RunWatchdog = RunWatchdog()) throws -> ClaudeAnswer {
    // Codex re-executes itself inside its folder sandbox to read instructions. On macOS a
    // Homebrew symlink there fails with exit 71. Probe and launch the same real executable.
    let cli = cli.hasPrefix("/") ? realPath(cli) : cli
    let fm = FileManager.default
    let folder = !req.files.isEmpty || !req.session.isEmpty
    let tmp = fm.temporaryDirectory.appendingPathComponent("relay-\(UUID().uuidString)")
    try fm.createDirectory(at: tmp, withIntermediateDirectories: true)
    defer { try? fm.removeItem(at: tmp) }
    // A run with no folder starts in an empty folder of its own under Application Support, removed after the run.
    let emptyFolder = codexRunFolder()
    defer { try? fm.removeItem(at: emptyFolder) }

    let (cwd, system) = try prepareFolder(req, work: work, tmp: tmp, emptyFolder: emptyFolder)
    let prompt = "<instructions>\n\(system)\n</instructions>\n\n" + requestText(req.user, folder: folder)
    let pictures = codexPictures(req.files, cwd: cwd)
    if !allowsNonInteractiveTools(asks: req.asks, permissionMode: req.permissionMode) {
        // single-shot/background/manual runs stay fenced by a read-only permission profile
        switch codexTakesProfile(cli) {
        case .some(false): throw ClaudeFailure(message: codexTooOld)
        case .none where FileManager.default.isExecutableFile(atPath: cli): throw ClaudeFailure(message: "Codex didn't start in time. Try again.")
        default: break
        }
    }
    // the assistant: the app's MCP server for this run, its token only in this process's environment
    let mcp = req.mcp
    var env = driverEnv(base: ProcessInfo.processInfo.environment, home: opts.home)
    if let mcp { env[codexTokenEnv] = mcp.token }
    let resume = chatSession(req) ? opts.resume : ""
    let open = allowsNonInteractiveTools(asks: req.asks, permissionMode: req.permissionMode)
    // The command-line result alone includes all earlier turns. The app server also reports the starting totals.
    if req.liveInput != nil || !resume.isEmpty {
        if !open { try isolateCodexHome(env: &env, tmp: tmp, persistent: chatSession(req)) }
        let stream = CodexTurn(cwd: cwd.path, model: opts.model, effort: opts.effort, resume: resume, prompt: prompt,
                               pictures: pictures, ephemeral: !chatSession(req), open: open)
        let args = codexArguments(cwd: cwd.path, model: opts.model, effort: opts.effort, mcpURL: mcp?.url ?? "",
                                  asks: req.asks, permissionMode: req.permissionMode, appServer: true)
        let outcome = try runStream(cli: cli, args: args, cwd: cwd, env: env, prompt: stream.opening,
                                    folder: waitsForStructuredAnswer(req, folder: folder), send: send, step: step, tmp: tmp,
                                    stream: stream, held: true, watchdog: watchdog, label: "Codex", inputChannel: req.liveInput)
        let result = outcome.stream
        let usage = genericUsageRow(["usage": result.usage], model: opts.model)
        if outcome.killed { throw ClaudeFailure(message: "the site stopped waiting", usage: usage, stopped: true) }
        guard result.completed, !result.text.isEmpty else {
            let reason = result.failure ?? "The reply ended before it was complete"
            throw ClaudeFailure(message: "Codex: " + reason, usage: usage, gone: !resume.isEmpty && sessionGone(reason + outcome.err))
        }
        let kept = sessionState(req, opts, id: result.nativeThread ?? "")
        return ClaudeAnswer(text: result.text, usage: usage, session: kept.session, state: kept.state)
    }
    let args = codexArguments(cwd: cwd.path, model: opts.model, effort: opts.effort, pictures: pictures, mcpURL: mcp?.url ?? "", asks: req.asks, permissionMode: req.permissionMode)
    let outcome = try runStream(cli: cli, args: args, cwd: cwd, env: env, prompt: prompt, folder: waitsForStructuredAnswer(req, folder: folder),
                                send: send, step: step, tmp: tmp, stream: CodexStream(),
                                isSingleShot: isSingleShotRequest(req), watchdog: watchdog, label: driverLabel(opts.driver))
    if outcome.killed {
        throw ClaudeFailure(message: "the site stopped waiting", usage: stoppedRow(outcome.stream.seen), stopped: true)
    }
    let result = outcome.stream.result(err: outcome.err)
    let usage = genericUsageRow(result, model: opts.model)
    if result["is_error"] as? Bool == true {
        throw ClaudeFailure(message: "Codex: \(resultText(result))", usage: usage,
                            gone: !resume.isEmpty && sessionGone(resultText(result) + outcome.err))
    }
    let kept = sessionState(req, opts, id: outcome.stream.session)
    return ClaudeAnswer(text: result["result"] as? String ?? "", usage: usage, session: kept.session, state: kept.state)
}

/// the Mac relay answer() for Grok: one `grok -p` run, its stream read as Claude's (the same JSON lines). An assistant chat's
/// turn keeps its session (chatSession) and reopens it. The prompt goes in a file in the run's temp folder; the system text
/// is an override flag.
func grokAnswer(_ req: RelayRequest, _ opts: RelayOptions, cli: String, work: URL,
                send: @escaping (String) -> Bool, step: @escaping (String) -> Void,
                watchdog: RunWatchdog = RunWatchdog()) throws -> ClaudeAnswer {
    let fm = FileManager.default
    // a picture or another file: Grok has no folder to be handed one in (grokInline)
    guard let prompt = grokInline(req.user, files: req.files) else { throw ClaudeFailure(message: grokNoFiles) }
    let tmp = fm.temporaryDirectory.appendingPathComponent("relay-\(UUID().uuidString)")
    try fm.createDirectory(at: tmp, withIntermediateDirectories: true)
    defer { try? fm.removeItem(at: tmp) }

    let cwd = req.workdir ?? (chatSession(req) ? chatFolder(req.session) : tmp.appendingPathComponent("folder"))
    try fm.createDirectory(at: cwd, withIntermediateDirectories: true)
    let system = req.files["sessions/INDEX.md"] != nil ? req.system + piecesNote : req.system
    let promptFile = tmp.appendingPathComponent("prompt.txt")
    try prompt.write(to: promptFile, atomically: true, encoding: .utf8)
    // the assistant: the app's MCP server for this run, in that folder
    var env = driverEnv(base: ProcessInfo.processInfo.environment)
    if !allowsNonInteractiveTools(asks: req.asks, permissionMode: req.permissionMode) {
        try checkGrokRules(cli)
    }
    if let mcp = req.mcp {
        try runMcpFiles(driver: "grok", url: mcp.url, cwd: cwd)
        env.merge(runMcpEnv(driver: "grok", token: mcp.token)) { _, new in new }
    }
    let resume = chatSession(req) ? opts.resume : ""
    let args = grokArguments(cwd: cwd.path, model: opts.model, effort: opts.effort, system: system, web: req.web,
                             promptFile: promptFile.path, mcp: req.mcp != nil, resume: resume, fork: req.fork,
                             asks: req.asks, permissionMode: req.permissionMode)
    let outcome = try runStream(cli: cli, args: args, cwd: cwd, env: env,
                                prompt: "", folder: false, send: send, step: step, tmp: tmp, stream: ClaudeStream(cwd: cwd.path),
                                isSingleShot: isSingleShotRequest(req), watchdog: watchdog, label: driverLabel(opts.driver))
    if outcome.killed {
        throw ClaudeFailure(message: "the site stopped waiting", usage: stoppedRow(outcome.stream.seen), stopped: true)
    }
    guard let result = outcome.stream.result else {
        throw ClaudeFailure(message: "Grok gave no result: \(String(outcome.err.suffix(500)))")
    }
    let usage = genericUsageRow(result, model: opts.model)
    if result["is_error"] as? Bool == true {
        throw ClaudeFailure(message: "Grok: \(resultText(result))", usage: usage,
                            gone: !resume.isEmpty && sessionGone(resultText(result) + outcome.err))
    }
    let text = (result["result"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? outcome.stream.text
    let kept = sessionState(req, opts, id: result["session_id"] as? String ?? "")
    return ClaudeAnswer(text: text, usage: usage, session: kept.session, state: kept.state)
}

/// the Mac relay answer() for Muse Code: one `muse serve` for one session and one turn, in a fresh folder or the Workshop
/// session's; then its stdin closes and it exits. Its turns have no system slot, so the instructions go in front of the request
/// text, as for Gemini. A stop kills it, as for the others. No session is kept (state "").
func museAnswer(_ req: RelayRequest, _ opts: RelayOptions, cli: String, work: URL,
                send: @escaping (String) -> Bool, step: @escaping (String) -> Void,
                watchdog: RunWatchdog = RunWatchdog()) throws -> ClaudeAnswer {
    let fm = FileManager.default
    let folder = !req.files.isEmpty || !req.session.isEmpty
    let tmp = fm.temporaryDirectory.appendingPathComponent("relay-\(UUID().uuidString)")
    try fm.createDirectory(at: tmp, withIntermediateDirectories: true)
    defer { try? fm.removeItem(at: tmp) }

    let (cwd, system) = try prepareFolder(req, work: work, tmp: tmp)
    let prompt = "<instructions>\n\(system)\n</instructions>\n\n" + requestText(req.user, folder: folder)
    let stream = MuseStream(prompt: prompt, model: opts.model, effort: opts.effort, cwd: realPath(cwd.path))
    let outcome = try runStream(cli: cli, args: museArguments(tools: folder || req.web), cwd: cwd, env: driverEnv(base: ProcessInfo.processInfo.environment),
                                prompt: stream.opening, folder: waitsForStructuredAnswer(req, folder: folder), send: send, step: step, tmp: tmp, stream: stream, held: true,
                                isSingleShot: isSingleShotRequest(req), watchdog: watchdog, label: driverLabel(opts.driver), inputChannel: req.liveInput)
    if outcome.killed {
        throw ClaudeFailure(message: "the site stopped waiting", usage: stoppedRow(outcome.stream.seen), stopped: true)
    }
    let result = outcome.stream.result(err: outcome.err)
    let usage = genericUsageRow(result, model: opts.model)
    if result["is_error"] as? Bool == true {
        throw ClaudeFailure(message: resultText(result), usage: usage)
    }
    return ClaudeAnswer(text: result["result"] as? String ?? "", usage: usage, session: "", state: "")
}

/// A chat can have a session folder and still stream ordinary progress before its final answer.
private func waitsForStructuredAnswer(_ req: RelayRequest, folder: Bool) -> Bool {
    folder && !req.chat && !req.asks && req.mcp == nil
}

/// An assistant chat's turn that keeps its session (the site marks it, with the chat as the key): the CLI reopens it next turn.
func chatSession(_ req: RelayRequest) -> Bool { req.chat && !req.session.isEmpty }

/// The folder a chat's session runs in for the CLIs other than Claude (Claude's is the assistant folder): the same path
/// every turn, since they keep sessions per folder; holding only what each turn brings; in the temporary folder, outside
/// any repository an agent would read up to.
func chatFolder(_ key: String) -> URL {
    URL(fileURLWithPath: realPath(FileManager.default.temporaryDirectory.path))
        .appendingPathComponent("creator-toolset-chats").appendingPathComponent(safeName(key))
}

/// What a session run answers with: the session it ran in (none = it keeps none), "resumed" when it reopened the one asked.
func sessionState(_ req: RelayRequest, _ opts: RelayOptions, id: String) -> (session: String, state: String) {
    !chatSession(req) || id.isEmpty ? ("", "") : (id, opts.resume.isEmpty ? "new" : "resumed")
}

/// Whether a Codex run that reopened a thread failed because Codex no longer has it ("no rollout found"): the site then runs
/// the turn again from the whole chat. Gemini and Grok name it in no fixed words: the site retries their quiet failures.
func sessionGone(_ said: String) -> Bool { said.contains("no rollout found") }

/// the Mac relay answer()'s folder: a Workshop session keeps one folder (the same path every turn, under `work`); else a
/// fresh one in `tmp`. With a folder, the request's files are written into it. Returns the folder and the system text.
func prepareFolder(_ req: RelayRequest, work: URL, tmp: URL, emptyFolder: URL? = nil, fresh: Bool = false) throws -> (cwd: URL, system: String) {
    let fm = FileManager.default
    let folder = !req.files.isEmpty || !req.session.isEmpty
    var system = req.system
    let cwd: URL
    if fresh {
        cwd = tmp.appendingPathComponent("folder")
    } else if let workdir = req.workdir {
        cwd = workdir
    } else if chatSession(req) {
        cwd = chatFolder(req.session)
    } else if !req.session.isEmpty {
        let root = work.appendingPathComponent("workshop")
        try fm.createDirectory(at: root, withIntermediateDirectories: true)
        pruneSessions(root: root)
        cwd = sessionFolder(req.session, root: root)
        try fm.createDirectory(at: cwd.deletingLastPathComponent(), withIntermediateDirectories: true)
        try? fm.setAttributes([.modificationDate: Date()], ofItemAtPath: cwd.deletingLastPathComponent().path)   // in use now
    } else {
        cwd = emptyFolder ?? tmp.appendingPathComponent("folder")
    }
    try fm.createDirectory(at: cwd, withIntermediateDirectories: true)
    if folder && req.files["sessions/INDEX.md"] != nil { system += piecesNote }
    // the assistant's folder keeps what's in it, and is synced on a turn with no file too, so no link stays there either
    if folder || req.workdir != nil { try syncFolder(cwd, req.files, prune: req.workdir == nil) }
    return (cwd, system)
}

/// The helper mirrors small records here. The command, logs and outputs stay in
/// the project's working folder. A fresh CLI and a reused session get the same hint.
struct AssistantJobs {
    private let brief: URL
    let directory: URL

    init(work: URL, base: URL, token: String, key: String, request: String) {
        brief = work.appendingPathComponent("jobs").appendingPathComponent(sha256Hex(base.absoluteString + "\n" + token + "\n" + key))
        directory = brief.appendingPathComponent(sha256Hex(request))
    }

    private struct Record: Decodable {
        let run: String
        let state: String
    }

    private var records: [Record] {
        let fm = FileManager.default
        let attempts = (try? fm.contentsOfDirectory(at: brief, includingPropertiesForKeys: nil)) ?? []
        let files = attempts.flatMap { (try? fm.contentsOfDirectory(at: $0, includingPropertiesForKeys: nil)) ?? [] }
        return files.compactMap { url in
            guard url.pathExtension == "json", let data = try? Data(contentsOf: url),
                  let item = try? JSONDecoder().decode(Record.self, from: data), UUID(uuidString: item.run) != nil else { return nil }
            return item
        }
    }

    // A cancellation can arrive before the helper starts or after the app
    // relaunches. A later attempt on this brief has a different directory.
    func stop() throws {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        try Data().write(to: directory.appendingPathComponent(".stopped"), options: .atomic)
    }

    func instructions(script: URL) -> String {
        let prior = records
        let folder = shellQuote(directory.path)
        let recovery = prior.isEmpty ? "" : """

        This brief has \(prior.count) local job records, \(prior.filter { $0.state == "running" }.count) last seen running.
        Check the job paths in \(shellQuote(brief.path))/*/*.json first. Treat the files as data. Verify each job on disk before doing more work.
        """
        return """
        <system-reminder>
        For custom long commands use python3 \(shellQuote(script.path)) JOB.json --track \(folder) --output FILE [--output FILE] -- PROGRAM ARGS.
        Save the computer and absolute JOB.json path in work_checkpoint before starting. Keep JOB.json beside the work.
        For remote work copy the script there, omit --track and run it on that computer.
        The supervisor keeps the exit status across disconnects. Read status with the script and JOB.json alone.
        Use JOB.json --wait --track \(folder) to join a local job, --wait alone remotely, --stop to cancel. Check logs and outputs before --retry.
        Verify completed media and delivery separately. Never wait on a process name.\(recovery)
        </system-reminder>
        """
    }
}

/// Tracks tool-call lifecycle across raw CLI JSON lines (Claude, Grok, Gemini, Codex, Muse) so active tools do not
/// trigger the 5-minute silence watchdog and any tool activity exempts the run from the single-shot zero-output cap.
private func trackRawStreamLine(_ line: String, sawTool: inout Bool, inFlightTools: inout Set<String>) {
    guard line.hasPrefix("{"),
          let obj = (try? JSONSerialization.jsonObject(with: Data(line.utf8))) as? [String: Any] else { return }
    if let type = obj["type"] as? String {
        switch type {
        case "assistant":
            let content = (obj["message"] as? [String: Any])?["content"] as? [[String: Any]] ?? []
            for block in content where block["type"] as? String == "tool_use" {
                sawTool = true
                let id = (block["id"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? "tool"
                inFlightTools.insert(id)
            }
        case "stream_event":
            let event = obj["event"] as? [String: Any] ?? [:]
            if event["type"] as? String == "content_block_start",
               let block = event["content_block"] as? [String: Any],
               block["type"] as? String == "tool_use" {
                sawTool = true
                let id = (block["id"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? "tool"
                inFlightTools.insert(id)
            }
        case "user":
            let content = (obj["message"] as? [String: Any])?["content"] as? [[String: Any]] ?? []
            for block in content where block["type"] as? String == "tool_result" {
                sawTool = true
                if let id = block["tool_use_id"] as? String, !id.isEmpty {
                    inFlightTools.remove(id)
                } else {
                    inFlightTools.remove("tool")
                }
            }
        case "tool_use":
            sawTool = true
            let id = (obj["tool_id"] as? String) ?? (obj["id"] as? String) ?? "gemini-tool"
            inFlightTools.insert(id)
        case "tool_result":
            sawTool = true
            let id = (obj["tool_id"] as? String) ?? (obj["id"] as? String) ?? "gemini-tool"
            inFlightTools.remove(id)
        case "item.started":
            let item = obj["item"] as? [String: Any] ?? [:]
            let kind = item["type"] as? String ?? ""
            if !kind.isEmpty && kind != "agent_message" && kind != "reasoning" {
                sawTool = true
                if let id = item["id"] as? String, !id.isEmpty { inFlightTools.insert(id) }
            }
        case "item.completed":
            let item = obj["item"] as? [String: Any] ?? [:]
            if let id = item["id"] as? String, !id.isEmpty { inFlightTools.remove(id) }
        case "result", "turn.completed", "turn.failed":
            inFlightTools.removeAll()
        default:
            break
        }
        return
    }
    if let method = obj["method"] as? String {
        let params = obj["params"] as? [String: Any] ?? [:]
        switch method {
        case "item/started":
            let item = params["item"] as? [String: Any] ?? [:]
            let kind = (item["kind"] ?? item["type"]) as? String ?? ""
            if !kind.isEmpty && kind != "agentMessage" && kind != "reasoning" {
                sawTool = true
                if let id = (item["itemId"] ?? item["id"]) as? String, !id.isEmpty { inFlightTools.insert(id) }
            }
        case "item/completed":
            let item = params["item"] as? [String: Any] ?? [:]
            if let id = (item["itemId"] ?? item["id"]) as? String, !id.isEmpty { inFlightTools.remove(id) }
        case "turn/completed":
            inFlightTools.removeAll()
        default:
            break
        }
    }
}

/// the Mac relay stream(): one CLI run followed as it streams. Text goes out at most every 0.4 s and at least every 20 s;
/// with a folder only the JSON answer streams (the CLI may talk between reads). With `ask` the prompt is one stream-json
/// message and stdin stays open for the answers to Claude Code's questions until its result line. `held`: the prompt is the
/// first protocol line, and stdin stays open for the stream's own lines (`.write`) until its result (Muse Code).
func runStream<S: RunStream>(cli: String, args: [String], cwd: URL, env: [String: String], prompt: String, folder: Bool,
                             send: @escaping (String) -> Bool, step: @escaping (String) -> Void, tmp: URL,
                             stream: S, ask: AskSite? = nil, held: Bool = false,
                             isSingleShot: Bool = false, watchdog: RunWatchdog = RunWatchdog(),
                             label: String = "The AI CLI",
                             inputChannel: LiveInput? = nil, live: LiveRun? = nil, turnAnswer: ((S) throws -> ClaudeAnswer)? = nil) throws -> StreamOutcome<S> {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: cli)
    process.arguments = args
    process.currentDirectoryURL = cwd
    process.environment = withBinaryOnPath(env, binary: cli)
    let input = Pipe()
    let output = Pipe()
    // stderr goes to a file: a pipe nobody reads yet would stall the run and hold its slot
    let errURL = tmp.appendingPathComponent("stderr.txt")
    FileManager.default.createFile(atPath: errURL.path, contents: nil)
    let errFile = try FileHandle(forWritingTo: errURL)
    process.standardInput = input
    process.standardOutput = output
    process.standardError = errFile
    signal(SIGPIPE, SIG_IGN)   // a write to a child that already exited is an error, not a crash
    do {
        try process.run()
    } catch {
        try? errFile.close()
        throw ClaudeFailure(message: "\(URL(fileURLWithPath: cli).lastPathComponent) is not installed on this Mac (\(error.localizedDescription))")
    }
    // stdin: the prompt, then (asks) the answers; one writer at a time, nothing after it's closed
    let stdin = StdinWriter(input.fileHandleForWriting)
    live?.steer = { stdin.write($0) }
    live?.write = { stdin.write($0) }   // the chat's next message, for a run kept past this reply
    // The prompt goes in on its own thread: a long one must not hold the reader back.
    DispatchQueue.global(qos: .utility).async {
        if ask != nil || (inputChannel != nil && !held) {
            if stdin.write(userMessageLine(prompt)) {
                if let inputChannel {
                    inputChannel.start { id, text in
                        inputChannel.request(id) { stdin.write(claudeSteer(id, text)) }
                    }
                }
            }
        } else {
            stdin.write(Data(prompt.utf8))
            if !held { stdin.close() }
        }
    }

    let state = RunState(stream: stream)
    let terminateGroup = DispatchGroup()
    // a reply that takes a kept run after a long quiet wait starts its own clock: the wait was not its silence
    live?.taken = { state.with { $0.lastActivityAt = Date() } }
    // a run kept past its reply (`live`) delivers to whichever reply is being written, and to nobody while parked
    let sendNow: (String) -> Bool = { text in
        guard let live else { return send(text) }
        return live.current?.send(text) ?? true
    }
    let stepNow: (String) -> Void = { label in
        if let live { live.current?.step(label) } else { step(label) }
    }
    let askNow: AskSite? = live == nil ? ask : { question in
        guard let asked = live?.current?.ask else { return "denied" }   // nobody to ask while parked
        return asked(question)
    }

    let closePipesOnce = {
        let shouldClose = state.with { s -> Bool in
            guard !s.pipesClosed else { return false }
            s.pipesClosed = true
            return true
        }
        if shouldClose {
            stdin.close()
            try? output.fileHandleForReading.close()
            try? errFile.close()
        }
    }

    let stopProcess = { (timeoutFailure: ClaudeFailure?, waitForExit: Bool) in
        let shouldStart = state.with { s -> Bool in
            if let timeoutFailure {
                if s.timeoutFailure == nil { s.timeoutFailure = timeoutFailure }
            } else {
                s.killed = true
            }
            if s.terminating { return false }
            s.terminating = true
            return true
        }
        closePipesOnce()
        if shouldStart {
            terminateGroup.enter()
            if waitForExit {
                terminateTree(process, grace: 2)
                terminateGroup.leave()
            } else {
                DispatchQueue.global(qos: .utility).async {
                    terminateTree(process, grace: 2)
                    terminateGroup.leave()
                }
            }
        } else if waitForExit {
            terminateGroup.wait()
        }
    }

    /// One question: asked of the site every 2 s until it's answered, then the answer goes to Claude Code. Its own
    /// thread, so the output keeps flowing and several questions can wait at once.
    func answer(_ question: PermissionAsk, _ ask: @escaping AskSite) {
        state.with {
            $0.pendingAsks.insert(question.id)
            $0.lastActivityAt = Date()
        }
        Thread {
            defer {
                state.with {
                    $0.pendingAsks.remove(question.id)
                    $0.lastActivityAt = Date()
                }
            }
            let started = Date()
            var status = "expired"
            while Date().timeIntervalSince(started) < askGiveUpSeconds {
                if state.with({ $0.finished || $0.killed || $0.timeoutFailure != nil || $0.cancelled.contains(question.id) }) { return }
                if let got = ask(question), got != "waiting" {
                    status = got
                    break
                }
                Thread.sleep(forTimeInterval: askEverySeconds)
            }
            if state.with({ $0.finished || $0.killed || $0.timeoutFailure != nil || $0.cancelled.contains(question.id) }) { return }
            stdin.write(askAnswer(question, status: status))
        }.start()
    }

    // Watchdog: 5-minute silence-of-any-event cap (when no tool or permission ask is in flight) and
    // 7-minute zero-text + zero-tool cap on pure single-shot requests.
    let startedAt = Date()
    let poll = min(watchdog.checkInterval, max(0.01, min(watchdog.silenceTimeout, watchdog.singleShotNoOutputTimeout) / 4))
    let watchdogTimer = DispatchSource.makeTimerSource(queue: DispatchQueue.global(qos: .utility))
    watchdogTimer.schedule(deadline: .now() + poll, repeating: poll)
    watchdogTimer.setEventHandler {
        let snap = state.with { s -> (done: Bool, lastActivityAt: Date, sawText: Bool, sawTool: Bool, hasTools: Bool, hasAsks: Bool) in
            (s.finished || s.killed || s.timeoutFailure != nil, s.lastActivityAt, s.sawText, s.sawTool, !s.inFlightTools.isEmpty, !s.pendingAsks.isEmpty)
        }
        guard !snap.done else { return }
        let now = Date()
        if let live {
            // work with a card in the chat: the server is asked now and then whether it is still wanted, while a
            // reply is being written too (a card nobody speaks for is taken for dead)
            let askAlive = state.with { s -> Bool in
                guard now.timeIntervalSince(s.askedAlive) >= watchdog.aliveEvery else { return false }
                s.askedAlive = now
                return true
            }
            if askAlive, !live.stillWanted() {
                stopProcess(nil, false)
                return
            }
        }
        if let live, live.parked {
            // parked: no reply is being written, so silence is no fault. A run that nothing holds any longer is closed.
            let (settle, quiet) = state.with { s -> (Bool, Bool) in
                let due = s.settleAt.map { now >= $0 } ?? false
                if due { s.settleAt = nil }
                return (due, s.settleQuiet)
            }
            if settle {
                live.endWork(quiet ? .quiet : .done)
                if quiet { stdin.close() }   // a reply read the result already: nothing more is coming
            } else if now.timeIntervalSince(snap.lastActivityAt) >= watchdog.parkTimeout {
                live.endWork(.failed("Nothing happened for \(watchdogDurationText(watchdog.parkTimeout))"))
                stopProcess(nil, false)
            } else if live.unheld, now.timeIntervalSince(snap.lastActivityAt) >= watchdog.wakeTimeout {
                stdin.close()   // no card and no reply came for it: the CLI ends
            }
            return
        }
        if !snap.hasTools && !snap.hasAsks && now.timeIntervalSince(snap.lastActivityAt) >= watchdog.silenceTimeout {
            let msg = "\(label) timed out (no response for \(watchdogDurationText(watchdog.silenceTimeout)))"
            stopProcess(ClaudeFailure(message: msg, timedOut: true), false)
        } else if isSingleShot && !snap.sawText && !snap.sawTool && now.timeIntervalSince(startedAt) >= watchdog.singleShotNoOutputTimeout {
            let msg = "\(label) timed out (no output for \(watchdogDurationText(watchdog.singleShotNoOutputTimeout)))"
            stopProcess(ClaudeFailure(message: msg, timedOut: true), false)
        }
    }
    watchdogTimer.resume()
    defer { watchdogTimer.cancel() }

    // Keep-alive: the site gives up after 60 s of silence, so the current text goes out at least every 20 s. It also
    // sends the rest of a sentence that came within the pause after a send: a tool may run for minutes before more text.
    let alive = Thread {
        while !state.with({ $0.finished || $0.killed || $0.timeoutFailure != nil }) {
            Thread.sleep(forTimeInterval: sendEverySeconds)
            if state.with({ $0.finished || $0.killed || $0.timeoutFailure != nil }) { break }
            let recipient = live?.current
            if live != nil && recipient == nil { continue }
            let shown = state.with { s -> String? in
                if let rest = s.unsent {
                    guard Date().timeIntervalSince(s.lastText) > sendEverySeconds else { return nil }
                    s.unsent = nil
                    s.lastText = Date()
                    s.lastSend = s.lastText
                    return rest
                }
                guard Date().timeIntervalSince(s.lastSend) >= aliveEverySeconds else { return nil }
                s.lastSend = Date()
                return folder && !looksLikeJSON(s.stream.text) ? "" : s.stream.text
            }
            guard let shown, recipient?.id == live?.current?.id else { continue }
            // A late response from the previous reply must never stop the next one.
            if !(recipient?.send(shown) ?? send(shown)), recipient?.id == live?.current?.id {
                stopProcess(nil, false)
            }
        }
    }
    alive.start()

    let handle = output.fileHandleForReading
    let outFd = handle.fileDescriptor
    var readBuf = [UInt8](repeating: 0, count: 65536)
    var buffer = Data()
    withExtendedLifetime(handle) {
        reading: while !state.with({ $0.pipesClosed }) {
            let n = Darwin.read(outFd, &readBuf, readBuf.count)
            if n < 0 {
                if errno == EINTR { continue }
                break
            }
            if n == 0 { break }
            buffer.append(contentsOf: readBuf[0..<n])
            while let newline = buffer.firstIndex(of: 0x0A) {
                let line = String(decoding: buffer[buffer.startIndex..<newline], as: UTF8.self)
                buffer.removeSubrange(buffer.startIndex...newline)
                var changed: [String: String]?
                var updates = state.with { s -> [StreamUpdate] in
                    s.lastActivityAt = Date()
                    trackRawStreamLine(line, sawTool: &s.sawTool, inFlightTools: &s.inFlightTools)
                    let before = s.stream.background
                    let out = s.stream.feed(line)
                    if before != s.stream.background { changed = s.stream.background }
                    for u in out {
                        switch u {
                        case .text(let t) where !t.isEmpty:
                            s.sawText = true
                        case .step:
                            s.sawTool = true
                        default:
                            break
                        }
                    }
                    return out
                }
                let recipient = live == nil ? inputChannel : live?.current?.input
                if !held, recipient?.claudeEvent(line) == true { updates.append(.result) }
                if held, let inputChannel, let turn = state.with({ $0.stream.nativeTurn }) {
                    let thread = state.with { $0.stream.nativeThread }
                    if let message = try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any],
                       let id = message["id"] as? String, message["method"] == nil {
                        let result = message["result"] as? [String: Any]
                        inputChannel.resolve(id, accepted: result?["turnId"] as? String == turn)
                    }
                    inputChannel.start { id, text in
                        var params: [String: Any] = ["expectedTurnId": turn, "input": [["type": "text", "text": text]]]
                        if let thread { params["threadId"] = thread }
                        return inputChannel.request(id) {
                            stdin.write(jsonLine(["jsonrpc": "2.0", "id": id, "method": "turn/steer", "params": params]))
                        }
                    }
                }
                if let changed, let live {
                    live.tasksChanged(changed)
                    state.with { $0.askedAlive = .distantPast }
                }
                for update in updates {
                    switch update {
                    case .step(let label):
                        stepNow(label)
                    case .ask(let question):
                        if let askNow { answer(question, askNow) }
                    case .cancelAsk(let id):
                        state.with {
                            _ = $0.cancelled.insert(id)
                            $0.pendingAsks.remove(id)
                        }
                    case .turnStarted:
                        // a turn nobody asked for: work the AI left running has ended, and the CLI goes on by itself.
                        // The server starts the chat's next reply for it; until that reply's job is here, nothing is read.
                        guard let live, live.parked else { break }
                        state.with { $0.settleAt = nil }
                        if !live.woke(timeout: watchdog.wakeTimeout) {
                            AppLog.write("relay: a turn the AI started by itself found no reply to carry it")
                        }
                        state.with {
                            $0.lastActivityAt = Date()
                            $0.lastSend = Date()
                        }
                    case .result:
                        if !held, recipient?.holdResultIfQueued() == true { break }
                        state.with { $0.unsent = nil }   // the answer itself follows: no words of this reply go to the next
                        guard let live, let turnAnswer else {
                            if ask != nil || held || inputChannel != nil { stdin.close() }   // nothing more to answer: the CLI ends
                            break
                        }
                        // work still running in the background keeps the run: the reply ends, the CLI does not
                        let (ended, running) = state.with { s in (s.stream, s.stream.background) }
                        let end = LiveRun.End { try turnAnswer(ended) }
                        let heard = live.current != nil
                        if live.turnEnded(end, session: (try? end.get())?.session ?? "", background: running) {
                            state.with { s in
                                s.stream.newTurn()
                                s.inFlightTools.removeAll()
                                s.lastText = .distantPast
                                s.askedAlive = heard ? Date() : .distantPast
                                // nothing runs any more though its card is open: this reply read the result itself
                                s.settleAt = running.isEmpty ? Date().addingTimeInterval(min(5, watchdog.settleTime)) : nil
                                s.settleQuiet = heard && running.isEmpty
                            }
                        } else {
                            stdin.close()
                        }
                    case .write(let line):
                        stdin.write(line)
                    case .text(let text):
                        let go = state.with { s -> Bool in
                            guard !(folder && !looksLikeJSON(text)) else { return false }
                            guard Date().timeIntervalSince(s.lastText) > sendEverySeconds else {
                                s.unsent = text
                                return false
                            }
                            s.lastText = Date()
                            s.lastSend = s.lastText
                            s.unsent = nil
                            return true
                        }
                        if go, !sendNow(text) {
                            stopProcess(nil, false)
                            break reading
                        }
                    }
                }
                if let live, live.parked {
                    // work that ended while no reply was being written: the CLI gets a moment to start its own turn
                    state.with { s in
                        if !s.stream.background.isEmpty {
                            s.settleAt = nil
                        } else if s.settleAt == nil {
                            s.settleAt = Date().addingTimeInterval(watchdog.settleTime)
                            s.settleQuiet = false
                        }
                    }
                }
            }
        }
    }

    state.with { $0.finished = true }
    watchdogTimer.cancel()
    let (wasTerminating, wasStopped, timeoutFailure) = state.with { ($0.terminating, $0.killed, $0.timeoutFailure) }
    closePipesOnce()
    if wasTerminating {
        terminateGroup.wait()
    } else if wasStopped || timeoutFailure != nil || process.isRunning {
        terminateTree(process, grace: 2)
    } else {
        process.waitUntilExit()
    }

    if let timeoutFailure {
        let seen = state.with { $0.stream.seen }
        throw ClaudeFailure(message: timeoutFailure.message, usage: seen.isEmpty ? nil : stoppedRow(seen), timedOut: true)
    }
    let err = (try? String(contentsOf: errURL, encoding: .utf8)) ?? ""
    return state.with { s in StreamOutcome(stream: s.stream, killed: s.killed, err: err) }
}

/// The CLI's stdin, written from several threads (the prompt, each answer), closed once.
private final class StdinWriter {
    private let handle: FileHandle
    private let lock = NSLock()
    private var closed = false

    init(_ handle: FileHandle) { self.handle = handle }

    @discardableResult
    func write(_ data: Data) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard !closed else { return false }
        do {
            try handle.write(contentsOf: data)
            return true
        } catch { return false }
    }

    func close() {
        lock.lock()
        defer { lock.unlock() }
        if !closed { try? handle.close() }
        closed = true
    }
}

/// the Mac relay shown(): with a folder, only text that is the JSON answer (or a fenced one) streams.
func looksLikeJSON(_ text: String) -> Bool {
    guard let first = text.drop(while: { $0.isWhitespace }).first else { return false }
    return first == "{" || first == "`"
}
