// One run of a CLI on this Mac (Claude, Gemini, Codex, Grok or Muse Code): the Mac relay answer() and stream(). The folder, the
// session and the command line come from ClaudeRequest.swift; this file starts the process, follows its output,
// and says how it ended. Blocking code: it runs on the relay's own threads, never on the main thread.
import Foundation

/// A finished answer, as the Mac relay answer() returns it.
struct ClaudeAnswer {
    let text: String
    let usage: [String: Any]
    let session: String
    /// "new" (a Workshop session kept for next time), "resumed", or "" (no session)
    let state: String
}

/// A failed or stopped run: the message the site shows, the usage it had used, and the flags the site reads.
struct ClaudeFailure: Error {
    let message: String
    var usage: [String: Any]?
    var gone = false
    /// the site stopped waiting (its text post answered 404): the run was killed
    var stopped = false
}

/// One CLI's stream as a run follows it: the text of the message being written, the usage per message, and each line's updates.
protocol RunStream {
    var text: String { get }
    var seen: [String: [String: Any]] { get }
    mutating func feed(_ line: String) -> [StreamUpdate]
}

/// The stream's state while it runs; read and written by the output reader and the keep-alive thread.
private final class RunState<S: RunStream> {
    let lock = NSLock()
    var stream: S
    var lastSend = Date.distantPast
    var killed = false
    var finished = false
    /// questions Claude Code took back
    var cancelled: Set<String> = []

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

/// the Mac relay answer() for the request's driver: Gemini, Codex, Grok, or Claude (the default).
func runAnswer(_ req: RelayRequest, _ opts: RelayOptions, cli: String, work: URL,
               send: @escaping (String) -> Bool, step: @escaping (String) -> Void, ask: AskSite? = nil) throws -> ClaudeAnswer {
    switch opts.driver {
    case "gemini": return try geminiAnswer(req, opts, cli: cli, work: work, send: send, step: step)
    case "codex": return try codexAnswer(req, opts, cli: cli, work: work, send: send, step: step)
    case "grok": return try grokAnswer(req, opts, cli: cli, work: work, send: send, step: step)
    case "musecode": return try museAnswer(req, opts, cli: cli, work: work, send: send, step: step)
    case "cursor", "opencode", "antigravity", "pi", "acp": return try acpAnswer(req, opts, work: work, send: send, step: step)
    default: return try claudeAnswer(req, opts, cli: cli, work: work, send: send, step: step, ask: ask)
    }
}

/// The text of an ACP prompt in progress, shared between the reader thread (which adds each chunk) and the caller, and the
/// run it belongs to (set once the run starts, so a stop can cancel it).
private final class AcpSpeech {
    let lock = NSLock()
    var text = ""
    var lastSend = Date.distantPast
    var stopped = false
    var finished = false
    var run: AcpRun?
}

/// the Mac relay answer() for an ACP agent (Cursor, OpenCode, Antigravity, Pi, or a local command): one session in a fresh folder,
/// one prompt. Its text goes out through `send` at most every 0.4 s; a `send` that returns false stops the prompt, and `step`
/// hears each tool call. The prompt has no system slot, so the instructions go in front of the request text, as for Gemini.
/// When the request brings the app's own MCP server (the assistant) and the agent advertises HTTP MCP, it is passed in
/// session/new and only calls to that `"creator-toolset"` server are approved; every other permission question is denied.
/// No session is kept (state ""). The text so far also goes out every `aliveEvery` seconds while nothing new arrives: the site
/// gives up after 60 s of silence, and an agent can read a file and think for minutes before it writes (measured: Antigravity
/// on a 3-minute video, 62 s with nothing; longer on 10 minutes).
func acpAnswer(_ req: RelayRequest, _ opts: RelayOptions, work: URL, send: @escaping (String) -> Bool,
               step: @escaping (String) -> Void = { _ in }, aliveEvery: TimeInterval = aliveEverySeconds) throws -> ClaudeAnswer {
    guard let launch = opts.acp else { throw RelayError(message: "\(driverLabel(opts.driver)) has no command to start") }
    guard let program = which(launch.command) else {
        throw RelayError(message: "\(launch.command) is not installed on this Mac")
    }
    let fm = FileManager.default
    let folder = !req.files.isEmpty || !req.session.isEmpty
    let tmp = fm.temporaryDirectory.appendingPathComponent("relay-\(UUID().uuidString)")
    try fm.createDirectory(at: tmp, withIntermediateDirectories: true)
    defer { try? fm.removeItem(at: tmp) }

    // always a fresh folder of the run's own in the temporary folder, never a Workshop session's kept one: these agents
    // keep no session, the request's files are written each turn, and OpenCode reads up to the top of a git repository
    // its folder sits in (measured; a home folder that is one would open the whole home)
    let (cwd, system) = try prepareFolder(req, work: work, tmp: tmp, fresh: true)
    let prompt = "<instructions>\n\(system)\n</instructions>\n\n" + requestText(req.user, folder: folder)
    let environment = driverEnv(base: ProcessInfo.processInfo.environment).merging(opts.env) { _, value in value }
        .merging(acpRules(driver: opts.driver, web: req.web)) { _, rule in rule }
    let mcp = req.mcp.map { AcpMcpServer(name: "creator-toolset", url: $0.url, token: $0.token) }
    let speech = AcpSpeech()
    let run: AcpRun
    do {
        run = try AcpRun(
            command: AcpCommand(executable: program, arguments: launch.args, cwd: cwd, environment: environment),
            mcp: mcp,
            model: opts.model,
            effort: opts.effort,
            onText: { chunk in
                speech.lock.lock()
                speech.text += chunk
                let due = Date().timeIntervalSince(speech.lastSend) >= sendEverySeconds
                let text = due ? speech.text : nil
                if due { speech.lastSend = Date() }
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
            onPermission: { ask in
                mcp != nil && ask.mcpServer == "creator-toolset" ? .allow : .deny
            }
        )
    } catch let error as AcpError {
        throw ClaudeFailure(message: error.message)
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
            Thread.sleep(forTimeInterval: min(1, aliveEvery / 2))
            speech.lock.lock()
            if speech.finished || speech.stopped {
                speech.lock.unlock()
                return
            }
            let due = Date().timeIntervalSince(speech.lastSend) >= aliveEvery
            if due { speech.lastSend = Date() }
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
        answer = try run.prompt(prompt)
    } catch let error as AcpError {
        throw ClaudeFailure(message: error.message)
    }
    if opts.driver == "antigravity" && !answer.availableModels.isEmpty {
        recordAntigravityModels(answer.availableModels)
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
    return ClaudeAnswer(text: answer.text, usage: row, session: "", state: "")
}

/// the Mac relay answer() for Claude: one `claude -p` run for a request. `send(text)` returns false when the site no longer
/// waits (the run stops); `step(label)` hears each tool call. A Workshop turn with a folder or a session runs in that folder.
/// With `req.asks` (the assistant), Claude runs in the assistant's own folder with this Mac's tools, and each question it
/// would ask a person goes to `ask` (no `ask` = every question is a no).
func claudeAnswer(_ req: RelayRequest, _ opts: RelayOptions, cli: String, work: URL,
                  send: @escaping (String) -> Bool, step: @escaping (String) -> Void, ask: AskSite? = nil) throws -> ClaudeAnswer {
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
    let args = claudeArguments(model: opts.model, effort: opts.effort, systemFile: systemFile.path,
                               tools: tools, session: !req.session.isEmpty, resume: resume, mcpConfigFile: mcpFile, asks: req.asks)
    let home = claudeConfigDir(home: opts.home)
    // asks: the chat's text streams as it comes (only a Workshop folder waits for its JSON answer)
    let outcome = try runStream(cli: cli, args: args, cwd: cwd, env: claudeEnv(base: ProcessInfo.processInfo.environment, home: home, baseUrl: opts.baseUrl, extra: opts.env),
                                prompt: requestText(req.user, folder: folder), folder: folder && !req.asks, send: send, step: step, tmp: tmp,
                                stream: ClaudeStream(cwd: cwd.path), ask: req.asks ? (ask ?? { _ in "denied" }) : nil)
    let stream = outcome.stream

    var state = req.session.isEmpty ? "" : "new"
    if !req.session.isEmpty && !resume.isEmpty {
        state = "resumed"
        if !outcome.killed && isGone(text: stream.text, result: stream.result, err: outcome.err) {
            throw ClaudeFailure(message: "the Claude session this turn resumes is gone", gone: true)
        }
    }
    if outcome.killed {
        throw ClaudeFailure(message: "the site stopped waiting", usage: stoppedRow(stream.seen), stopped: true)
    }
    guard let result = stream.result else {
        throw ClaudeFailure(message: "Claude gave no result: \(String(outcome.err.suffix(500)))")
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
        let usage = try usageRow(result, model: opts.model)
        let text = (result["result"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? stream.text
        return ClaudeAnswer(text: text, usage: usage, session: result["session_id"] as? String ?? "", state: state)
    } catch let error as RelayError {
        throw ClaudeFailure(message: error.message)
    }
}

/// the Mac relay answer() for Gemini: one `gemini` run in plan mode (its read tools only) in a fresh folder, or the
/// Workshop session's; the last message is the answer. No resume: a Gemini turn keeps no session ("" state).
func geminiAnswer(_ req: RelayRequest, _ opts: RelayOptions, cli: String, work: URL,
                  send: @escaping (String) -> Bool, step: @escaping (String) -> Void) throws -> ClaudeAnswer {
    let fm = FileManager.default
    let folder = !req.files.isEmpty || !req.session.isEmpty
    let tmp = fm.temporaryDirectory.appendingPathComponent("relay-\(UUID().uuidString)")
    try fm.createDirectory(at: tmp, withIntermediateDirectories: true)
    defer { try? fm.removeItem(at: tmp) }

    let (cwd, system) = try prepareFolder(req, work: work, tmp: tmp)
    let prompt = "<instructions>\n\(system)\n</instructions>\n\n" + requestText(req.user, folder: folder)
    // the assistant: the app's MCP server for this run, in the run's own fresh folder (never a Workshop session's)
    var env = driverEnv(base: ProcessInfo.processInfo.environment).merging(geminiSignInEnv) { _, new in new }
    // its rules live in a policy file: a Gemini CLI that takes none could leave plan mode and run a shell command, so it is not run
    guard let takesPolicy = geminiTakesPolicy(cli) else { throw ClaudeFailure(message: "Gemini didn't start in time. Try again.") }
    guard takesPolicy else { throw ClaudeFailure(message: geminiTooOld) }
    let mcp = req.mcp.flatMap { cwd.path.hasPrefix(tmp.path) ? $0 : nil }
    if let mcp {
        try runMcpFiles(driver: "gemini", url: mcp.url, cwd: cwd)
        env.merge(runMcpEnv(driver: "gemini", token: mcp.token)) { _, new in new }
    }
    let file = tmp.appendingPathComponent("policy.toml")
    try geminiPolicy(mcp: mcp != nil).write(to: file, atomically: true, encoding: .utf8)
    let policy = file.path
    let outcome = try runStream(cli: cli, args: geminiArguments(model: opts.model, policy: policy, mcp: mcp != nil), cwd: cwd,
                                env: env, prompt: prompt, folder: folder,
                                send: send, step: step, tmp: tmp, stream: GeminiStream(cwd: cwd.path))
    if outcome.killed {
        throw ClaudeFailure(message: "the site stopped waiting", usage: stoppedRow(outcome.stream.seen), stopped: true)
    }
    let result = outcome.stream.result(err: outcome.err)
    let usage = genericUsageRow(result, model: opts.model)
    if result["is_error"] as? Bool == true {
        throw ClaudeFailure(message: "Gemini: \(resultText(result))", usage: usage)
    }
    return ClaudeAnswer(text: result["result"] as? String ?? "", usage: usage, session: "", state: "")
}

/// the Mac relay answer() for Codex: one `codex exec --json` run, read-only, in a fresh folder or the Workshop session's; the
/// last message is the answer. Codex keeps no session here (state ""), and its home is CODEX_HOME.
func codexAnswer(_ req: RelayRequest, _ opts: RelayOptions, cli: String, work: URL,
                 send: @escaping (String) -> Bool, step: @escaping (String) -> Void) throws -> ClaudeAnswer {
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
    // its fence is a permission profile: a Codex without profiles is not run, and neither is one that gave no answer in
    // time (never unfenced by a slow start). A program that isn't there fails below, in runStream's words
    switch codexTakesProfile(cli) {
    case .some(false): throw ClaudeFailure(message: codexTooOld)
    case .none where FileManager.default.isExecutableFile(atPath: cli): throw ClaudeFailure(message: "Codex didn't start in time. Try again.")
    default: break
    }
    // the assistant: the app's MCP server for this run, its token only in this process's environment
    let mcp = req.mcp
    var env = driverEnv(base: ProcessInfo.processInfo.environment, home: opts.home)
    if let mcp { env[codexTokenEnv] = mcp.token }
    let args = codexArguments(cwd: cwd.path, model: opts.model, effort: opts.effort, pictures: pictures, mcpURL: mcp?.url ?? "")
    let outcome = try runStream(cli: cli, args: args, cwd: cwd, env: env, prompt: prompt, folder: folder,
                                send: send, step: step, tmp: tmp, stream: CodexStream())
    if outcome.killed {
        throw ClaudeFailure(message: "the site stopped waiting", usage: stoppedRow(outcome.stream.seen), stopped: true)
    }
    let result = outcome.stream.result(err: outcome.err)
    let usage = genericUsageRow(result, model: opts.model)
    if result["is_error"] as? Bool == true {
        throw ClaudeFailure(message: "Codex: \(resultText(result))", usage: usage)
    }
    return ClaudeAnswer(text: result["result"] as? String ?? "", usage: usage, session: "", state: "")
}

/// the Mac relay answer() for Grok: one `grok -p` run, its stream read as Claude's (the same JSON lines). Grok keeps no session
/// (state ""). The prompt goes in a file in the run's temp folder; the system text is an override flag.
func grokAnswer(_ req: RelayRequest, _ opts: RelayOptions, cli: String, work: URL,
                send: @escaping (String) -> Bool, step: @escaping (String) -> Void) throws -> ClaudeAnswer {
    let fm = FileManager.default
    // a picture or another file: Grok has no folder to be handed one in (grokInline)
    guard let prompt = grokInline(req.user, files: req.files) else { throw ClaudeFailure(message: grokNoFiles) }
    let tmp = fm.temporaryDirectory.appendingPathComponent("relay-\(UUID().uuidString)")
    try fm.createDirectory(at: tmp, withIntermediateDirectories: true)
    defer { try? fm.removeItem(at: tmp) }

    // always the run's own fresh, empty folder: never a Workshop session's or the assistant's, whose files it could read
    let cwd = tmp.appendingPathComponent("folder")
    try fm.createDirectory(at: cwd, withIntermediateDirectories: true)
    let system = req.files["sessions/INDEX.md"] != nil ? req.system + piecesNote : req.system
    let promptFile = tmp.appendingPathComponent("prompt.txt")
    try prompt.write(to: promptFile, atomically: true, encoding: .utf8)
    // the assistant: the app's MCP server for this run, in that folder
    var env = driverEnv(base: ProcessInfo.processInfo.environment)
    // ponytail: no version check; grok 1.0.4 and 1.0.77 measured. Add one like geminiTakesPolicy if an older grok turns up.
    if let mcp = req.mcp {
        try runMcpFiles(driver: "grok", url: mcp.url, cwd: cwd)
        env.merge(runMcpEnv(driver: "grok", token: mcp.token)) { _, new in new }
    }
    let args = grokArguments(cwd: cwd.path, model: opts.model, effort: opts.effort, system: system, web: req.web,
                             promptFile: promptFile.path, mcp: req.mcp != nil)
    let outcome = try runStream(cli: cli, args: args, cwd: cwd, env: env,
                                prompt: "", folder: false, send: send, step: step, tmp: tmp, stream: ClaudeStream(cwd: cwd.path))
    if outcome.killed {
        throw ClaudeFailure(message: "the site stopped waiting", usage: stoppedRow(outcome.stream.seen), stopped: true)
    }
    guard let result = outcome.stream.result else {
        throw ClaudeFailure(message: "Grok gave no result: \(String(outcome.err.suffix(500)))")
    }
    let usage = genericUsageRow(result, model: opts.model)
    if result["is_error"] as? Bool == true {
        throw ClaudeFailure(message: "Grok: \(resultText(result))", usage: usage)
    }
    let text = (result["result"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? outcome.stream.text
    return ClaudeAnswer(text: text, usage: usage, session: "", state: "")
}

/// the Mac relay answer() for Muse Code: one `muse serve` for one session and one turn, in a fresh folder or the Workshop
/// session's; then its stdin closes and it exits. Its turns have no system slot, so the instructions go in front of the request
/// text, as for Gemini. A stop kills it, as for the others. No session is kept (state "").
func museAnswer(_ req: RelayRequest, _ opts: RelayOptions, cli: String, work: URL,
                send: @escaping (String) -> Bool, step: @escaping (String) -> Void) throws -> ClaudeAnswer {
    let fm = FileManager.default
    let folder = !req.files.isEmpty || !req.session.isEmpty
    let tmp = fm.temporaryDirectory.appendingPathComponent("relay-\(UUID().uuidString)")
    try fm.createDirectory(at: tmp, withIntermediateDirectories: true)
    defer { try? fm.removeItem(at: tmp) }

    let (cwd, system) = try prepareFolder(req, work: work, tmp: tmp)
    let prompt = "<instructions>\n\(system)\n</instructions>\n\n" + requestText(req.user, folder: folder)
    let stream = MuseStream(prompt: prompt, model: opts.model, effort: opts.effort, cwd: realPath(cwd.path))
    let outcome = try runStream(cli: cli, args: museArguments(tools: folder || req.web), cwd: cwd, env: driverEnv(base: ProcessInfo.processInfo.environment),
                                prompt: stream.opening, folder: folder, send: send, step: step, tmp: tmp, stream: stream, held: true)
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

/// the Mac relay stream(): one CLI run followed as it streams. Text goes out at most every 0.4 s and at least every 20 s;
/// with a folder only the JSON answer streams (the CLI may talk between reads). With `ask` the prompt is one stream-json
/// message and stdin stays open for the answers to Claude Code's questions until its result line. `held`: the prompt is the
/// first protocol line, and stdin stays open for the stream's own lines (`.write`) until its result (Muse Code).
private func runStream<S: RunStream>(cli: String, args: [String], cwd: URL, env: [String: String], prompt: String, folder: Bool,
                                     send: @escaping (String) -> Bool, step: @escaping (String) -> Void, tmp: URL,
                                     stream: S, ask: AskSite? = nil, held: Bool = false) throws -> StreamOutcome<S> {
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
        throw ClaudeFailure(message: "\(URL(fileURLWithPath: cli).lastPathComponent) is not installed on this Mac (\(error.localizedDescription))")
    }
    // stdin: the prompt, then (asks) the answers; one writer at a time, nothing after it's closed
    let stdin = StdinWriter(input.fileHandleForWriting)
    // The prompt goes in on its own thread: a long one must not hold the reader back.
    DispatchQueue.global(qos: .utility).async {
        if ask == nil {
            stdin.write(Data(prompt.utf8))
            if !held { stdin.close() }
        } else {
            stdin.write(userMessageLine(prompt))
        }
    }

    let state = RunState(stream: stream)
    /// One question: asked of the site every 2 s until it's answered, then the answer goes to Claude Code. Its own
    /// thread, so the output keeps flowing and several questions can wait at once.
    func answer(_ question: PermissionAsk, _ ask: @escaping AskSite) {
        Thread {
            let started = Date()
            var status = "expired"
            while Date().timeIntervalSince(started) < askGiveUpSeconds {
                if state.with({ $0.finished || $0.killed || $0.cancelled.contains(question.id) }) { return }
                if let got = ask(question), got != "waiting" {
                    status = got
                    break
                }
                Thread.sleep(forTimeInterval: askEverySeconds)
            }
            if state.with({ $0.cancelled.contains(question.id) }) { return }
            stdin.write(askAnswer(question, status: status))
        }.start()
    }
    let stopRun = {
        state.with { $0.killed = true }
        Darwin.kill(process.processIdentifier, SIGKILL)
    }
    // Keep-alive: the site gives up after 60 s of silence, so the current text goes out at least every 20 s.
    let alive = Thread {
        while !state.with({ $0.finished }) {
            Thread.sleep(forTimeInterval: 1)
            let due = state.with { s -> Bool in
                guard Date().timeIntervalSince(s.lastSend) >= aliveEverySeconds else { return false }
                s.lastSend = Date()
                return true
            }
            guard due else { continue }
            let shown = state.with { s in folder && !looksLikeJSON(s.stream.text) ? "" : s.stream.text }
            if !send(shown) { stopRun() }
        }
    }
    alive.start()

    let handle = output.fileHandleForReading
    var buffer = Data()
    reading: while true {
        let chunk = handle.availableData
        if chunk.isEmpty { break }
        buffer.append(chunk)
        while let newline = buffer.firstIndex(of: 0x0A) {
            let line = String(decoding: buffer[buffer.startIndex..<newline], as: UTF8.self)
            buffer.removeSubrange(buffer.startIndex...newline)
            let updates = state.with { $0.stream.feed(line) }
            for update in updates {
                switch update {
                case .step(let label):
                    step(label)
                case .ask(let question):
                    if let ask { answer(question, ask) }
                case .cancelAsk(let id):
                    state.with { _ = $0.cancelled.insert(id) }
                case .result:
                    if ask != nil || held { stdin.close() }   // nothing more to answer: the CLI ends
                case .write(let line):
                    stdin.write(line)
                case .text(let text):
                    let go = state.with { s -> Bool in
                        guard !(folder && !looksLikeJSON(text)), Date().timeIntervalSince(s.lastSend) > sendEverySeconds else { return false }
                        s.lastSend = Date()
                        return true
                    }
                    if go, !send(text) {
                        stopRun()
                        break reading
                    }
                }
            }
        }
    }
    process.waitUntilExit()
    stdin.close()
    state.with { $0.finished = true }
    try? errFile.close()
    let err = (try? String(contentsOf: errURL, encoding: .utf8)) ?? ""
    return state.with { s in StreamOutcome(stream: s.stream, killed: s.killed, err: err) }
}

/// The CLI's stdin, written from several threads (the prompt, each answer), closed once.
private final class StdinWriter {
    private let handle: FileHandle
    private let lock = NSLock()
    private var closed = false

    init(_ handle: FileHandle) { self.handle = handle }

    func write(_ data: Data) {
        lock.lock()
        defer { lock.unlock() }
        if !closed { try? handle.write(contentsOf: data) }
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
