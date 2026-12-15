// What the Mac relay does with one request, as plain functions of their inputs: the
// request's options, the `claude -p` command line and environment, the stream-json reading, the
// usage row, the folder a Workshop turn reads. No process and no network here (ClaudeRun.swift and
// Relay.swift do those); the tests cover this file. the Mac relay is the reference for every rule.
import CryptoKit
import Foundation

/// A request that fails before or during its run; the message is what the site shows.
struct RelayError: LocalizedError {
    let message: String
    var errorDescription: String? { message }
}

/// llm.MODEL and llm.EFFORT.
let defaultModel = "claude-opus-5-5"
let defaultEffort = "recommended"
let claudeEfforts = ["recommended", "low", "medium", "high", "xhigh", "max"]
/// Non-nil only when an explicit thinking level was picked; "recommended" (and empty) omits the CLI flag so each tool uses its model default.
func explicitEffort(_ effort: String) -> String? {
    effort.isEmpty || effort == defaultEffort ? nil : effort
}
let readTools = "Read,Glob,Grep"
let webTools = "WebSearch,WebFetch"
/// This Mac's own tools for the assistant (RelayRequest.asks): Claude Code's permission rules decide what asks first.
let macTools = "Read,Glob,Grep,Bash,Edit,Write"
let folderNote = "The files this request needs are in the current folder: read them there."
let piecesNote = "\n- sessions/INDEX.md — every Workshop project that became a post, with the post and its numbers (the app links them)."
/// The drivers this Mac runs (Claude, Gemini, Codex, Grok and Muse Code natively; the ACP kinds over stdio). The rest get the message below.
let runnableDrivers = ["claude", "gemini", "codex", "grok", "musecode", "cursor", "opencode", "antigravity", "pi", "acp"]
let onlyRunnableMessage = "This Mac runs Claude, Gemini, Codex, Grok, Muse Code, Cursor, OpenCode, Antigravity, Pi and local ACP commands only for now"
/// The ACP kinds (contracts/providers.ts isAcpDriver): each starts its agent over stdio (AcpRun.swift). "acp" is the local command
/// from the setup, Antigravity the program this app downloaded (Antigravity.swift); the others start the command below, plus the launch arguments. Versions are a snapshot from 2026-11-08: re-check before shipping.
let acpDrivers = ["cursor", "opencode", "antigravity", "pi", "acp"]
let acpDefaults: [String: AcpLaunch] = [
    "cursor": AcpLaunch(command: "cursor-agent", args: ["acp"]),
    "opencode": AcpLaunch(command: "opencode", args: ["acp"]),
    "pi": AcpLaunch(command: "npx", args: ["-y", "pi-acp@0.0.34"]),
]

/// An ACP agent's own rules for one run, as environment variables, set last (over the provider's own values). OpenCode
/// (measured 2026-11-10, OpenCode 1.18.31 over ACP, a stand-in model calling its tools, through acpAnswer): its shell and
/// file writes ran unasked, so a shell command that hides its path (`cat $(printf …)`, python, a link in the folder to a
/// file outside) read files outside the run folder and wrote one there; its web fetch reached any address; the person's
/// own MCP servers were offered; a read outside asked first (refused here, which ended the turn), and a sub-agent's
/// question never reached this client, so that run waited until the prompt's time ran out. These rules allow only its
/// read, search, listing and to-do tools (and the web fetch when the request has the web), a read outside the folder is
/// refused and the turn goes on. They are its own permission rules and, merged over the person's config, the rules of
/// its build agent, which every run uses: a person's own default agent or rules that allow the shell did not undo them.
/// Not kept in: a run folder inside a git repository (OpenCode reads up to that repository's top); app run folders sit
/// under ~/Library and the temporary folder. The other ACP kinds were not measured (not installed here).
func acpRules(driver: String, web: Bool, mode: String = "", asks: Bool = false) -> [String: String] {
    guard driver == "opencode", !asks else { return [:] }
    let rules = ["*": "deny", "external_directory": "deny", "read": "allow", "glob": "allow", "grep": "allow", "list": "allow",
                 "todowrite": "allow", "webfetch": web ? "allow" : "deny"]
    let chosen = mode.isEmpty ? "build" : mode
    var agents: [String: Any] = ["build": ["permission": rules], "plan": ["permission": rules]]
    agents[chosen] = ["permission": rules]
    func json(_ value: [String: Any]) -> String {
        (try? JSONSerialization.data(withJSONObject: value, options: .sortedKeys)).map { String(decoding: $0, as: UTF8.self) } ?? ""
    }
    return ["OPENCODE_PERMISSION": json(rules), "OPENCODE_CONFIG_CONTENT": json(["default_agent": chosen, "agent": agents])]
}

/// An ACP agent's program and its arguments, as the job carries them.
struct AcpLaunch: Equatable {
    let command: String
    let args: [String]
}

/// One job from POST /api/devices/relay/wait (contracts/providers.ts).
struct RelayRequest {
    let canSteer: Bool
    var liveInput: LiveInput?
    let id: String
    let system: String
    var user: String
    /// Stable across passes and reconnects for the same brief.
    let jobKey: String
    let web: Bool
    /// var: big files arrive as "sha256:…" and are swapped for the kept text before the run (resolveBlobs)
    var files: [String: String]
    let driver: String
    let model: String
    let effort: String
    let mode: String
    let home: String
    let session: String
    let resume: String
    /// Reopen `resume` as a new session (a branched chat), leaving the original as it was.
    let fork: Bool
    /// the reply the server started by itself because work the AI left running has ended (LiveRun): it carries the turn the CLI began for that
    let wake: Bool
    /// An assistant chat's turn: its `session` is the chat's, kept by whichever CLI runs it (chatSession).
    let chat: Bool
    /// The endpoint a plug-in instance sends its Claude requests to (ANTHROPIC_BASE_URL); "" = the CLI's own. Checked in requestOptions.
    let baseUrl: String
    /// The provider instance's id and the names of its environment variables. The values never come from the server:
    /// the Mac reads each from its own Keychain (providerEnv).
    let instance: String
    let envNames: [String]
    /// The ACP kinds: the local command ("acp" driver), the launch arguments, and the program a manual setup gave ("" = none).
    let acp: AcpLaunch?
    let launchArgs: [String]
    let binaryPath: String
    /// The app's own MCP server for this run (the assistant): its /api/mcp and a job token for one turn. Never logged.
    let mcp: (url: String, token: String)?
    /// The assistant with someone there to answer: this Mac's tools, and each permission question goes to the site
    /// (only with `mcp`; the Workshop, automations and the rest never get it).
    let asks: Bool
    /// Claude Code `--permission-mode` for an assistant turn (`"manual"`, `"auto"`, or `"bypassPermissions"`).
    /// Non-manual modes are honored only when this Mac has granted chat-approval consent (effectivePermissionMode).
    var permissionMode: String
    /// Turn duration in milliseconds. Zero leaves only the liveness watchdogs. Nil uses defaults.
    let timeoutMs: Int?
    /// The assistant's own folder on this Mac for this server (assistantFolder), set by the runner when `asks`.
    var workdir: URL?

    init?(json: Data) {
        guard let obj = (try? JSONSerialization.jsonObject(with: json)) as? [String: Any],
              let id = obj["id"] as? String, !id.isEmpty else { return nil }
        self.id = id
        canSteer = obj["steer"] as? Bool == true
        system = obj["system"] as? String ?? ""
        user = obj["user"] as? String ?? ""
        jobKey = obj["jobKey"] as? String ?? id
        web = obj["web"] as? Bool ?? false
        files = (obj["files"] as? [String: Any] ?? [:]).compactMapValues { $0 as? String }
        driver = (obj["driver"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? "claude"
        model = obj["model"] as? String ?? ""
        effort = (obj["effort"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? defaultEffort
        mode = obj["mode"] as? String ?? ""
        home = obj["home"] as? String ?? ""
        session = obj["session"] as? String ?? ""
        resume = obj["resume"] as? String ?? ""
        fork = obj["fork"] as? Bool ?? false
        wake = obj["wake"] as? Bool ?? false
        chat = obj["chat"] as? Bool ?? false
        baseUrl = obj["baseUrl"] as? String ?? ""
        instance = obj["instance"] as? String ?? ""
        envNames = obj["envNames"] as? [String] ?? []
        acp = (obj["acp"] as? [String: Any]).flatMap { a in
            (a["command"] as? String).map { AcpLaunch(command: $0, args: a["args"] as? [String] ?? []) }
        }
        launchArgs = obj["launchArgs"] as? [String] ?? []
        binaryPath = obj["binaryPath"] as? String ?? ""
        if let m = obj["mcp"] as? [String: Any], let url = m["url"] as? String, let token = m["token"] as? String,
           matches(url, "^https?://[^\\s\"\\\\]+/api/mcp\\z"), matches(token, "^ctj_[a-f0-9]{48}\\z") {   // no quote: Codex gets it as a TOML string
            mcp = (url, token)
        } else {
            mcp = nil
        }
        asks = mcp != nil && obj["asks"] as? Bool == true
        let rawMode = obj["permissionMode"] as? String ?? "manual"
        permissionMode = asks && claudePermissionModes.contains(rawMode) ? rawMode : "manual"
        let rawTimeout = (obj["timeoutMs"] as? NSNumber)?.intValue
        timeoutMs = rawTimeout.flatMap { $0 >= 0 ? $0 : nil }
    }

    /// The id of a request this Mac can't read as JSON, from its first characters (the site writes `{"id":"…"` first),
    /// so it can be failed at once instead of after the site's 60 s of silence. Nil when there is none.
    static func id(unreadable data: Data) -> String? {
        let head = String(decoding: data.prefix(160), as: UTF8.self)
        guard head.hasPrefix(#"{"id":""#) else { return nil }
        let id = head.dropFirst(7).prefix { $0 != "\"" }
        return !id.isEmpty && id.count <= 100 && id.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "_") }) ? String(id) : nil
    }
}

/// The --mcp-config file for the app's own MCP server: its tools then show up as mcp__creator-toolset__*.
func mcpConfig(url: String, token: String) -> Data {
    let config: [String: Any] = ["mcpServers": ["creator-toolset": ["type": "http", "url": url, "headers": ["Authorization": "Bearer " + token]]]]
    return (try? JSONSerialization.data(withJSONObject: config)) ?? Data()
}
let mcpTools = "mcp__creator-toolset__*"

/// The request's checked options (the Mac relay request_options).
struct RelayOptions: Equatable {
    let model: String
    let effort: String
    var mode = ""
    let home: String
    let resume: String
    /// the driver the request names: "claude", "gemini", "codex" or "grok"
    var driver = "claude"
    /// the plug-in instance's endpoint for the Claude CLI ("" = none)
    var baseUrl = ""
    /// the instance's environment variables and their values from this Mac's Keychain (providerEnv); none for the other drivers
    var env: [String: String] = [:]
    /// the ACP kinds: the program and its arguments, launch arguments included (nil for the other drivers)
    var acp: AcpLaunch? = nil
    /// the names of the `env` values read from this Mac's Keychain (not the app's own runtime values): what the owner allows
    var keychain: [String] = []
}

/// The Keychain service that keeps provider environment values, one item per instance and variable. Its account is
/// "<instance id>/<NAME>". The values are written from this Mac only, never sent to the server.
let providerEnvService = AppIdentity.keychain("env")

/// The Keychain value of one provider environment variable, or nil when none is kept here.
func providerEnvValue(_ account: String) -> String? {
    DeviceVault.token(for: account, service: providerEnvService)
}

/// The values of an instance's environment variables from `read` (the Keychain by default). A name that is not a
/// variable name, or has no value here, is left out; no instance id means none.
func providerEnv(instance: String, names: [String], read: (String) -> String?) -> [String: String] {
    guard !instance.isEmpty else { return [:] }
    var env: [String: String] = [:]
    for name in names where matches(name, "^[A-Za-z_][A-Za-z0-9_]{0,63}\\z") {
        if let value = read("\(instance)/\(name)"), !value.isEmpty { env[name] = value }
    }
    return env
}

/// the Mac relay request_options: the driver, model, effort, home and resume, checked. A bad one fails the request.
/// Claude, Gemini, Codex and Grok run on this Mac; any other driver fails with the message above.
func requestOptions(_ req: RelayRequest, root: URL = FileManager.default.homeDirectoryForCurrentUser,
                    read: (String) -> String? = providerEnvValue, antigravity: URL = antigravityRoot) throws -> RelayOptions {
    guard runnableDrivers.contains(req.driver) else { throw RelayError(message: onlyRunnableMessage) }
    guard claudeEfforts.contains(req.effort) else { throw RelayError(message: "not an effort: \(req.effort)") }
    let isClaude = req.driver == "claude"
    let model = req.model.isEmpty ? (isClaude ? defaultModel : "") : req.model
    if isClaude {
        guard matches(model, "^claude-[a-z0-9-]+\\z") else { throw RelayError(message: "not a Claude model: \(model)") }
    } else if !model.isEmpty && !matches(model, "^[A-Za-z0-9._/:-]{1,80}\\z") {
        throw RelayError(message: "not a \(driverLabel(req.driver)) model: \(model)")
    }
    let home = req.home.isEmpty ? "" : try checkedHome(req.home, root: root)
    var acp: AcpLaunch? = nil
    var own: [String: String] = [:]
    if acpDrivers.contains(req.driver) {
        guard home.isEmpty else { throw RelayError(message: "\(driverLabel(req.driver)) keeps its own setup: it takes no home") }
        let base: AcpLaunch?
        if req.driver == "acp" {
            base = req.acp
        } else if req.driver == "antigravity" {
            // the copy this app downloaded, or the person's own program with its harness beside it; its own profile
            // folder holds the sign-in, and a run without one stops here rather than waiting on a browser
            guard let runtime = antigravityRuntime(custom: req.binaryPath, root: antigravity) else { throw RelayError(message: antigravityMissing) }
            guard antigravitySignedIn(root: antigravity) else { throw RelayError(message: antigravitySignedOut) }
            base = AcpLaunch(command: runtime.program, args: [])
            own = antigravityEnv(runtime, root: antigravity)
        } else if !req.binaryPath.isEmpty {
            base = AcpLaunch(command: req.binaryPath, args: [])   // a manual setup's program replaces the default command
        } else {
            base = acpDefaults[req.driver]
        }
        guard let base else { throw RelayError(message: "\(driverLabel(req.driver)) has no command to start") }
        acp = AcpLaunch(command: base.command, args: base.args + req.launchArgs)
    }
    if req.driver == "gemini" && !home.isEmpty {
        throw RelayError(message: "Gemini keeps its own folder (~/.gemini): it takes no home")
    }
    if req.driver == "grok" && !home.isEmpty {
        throw RelayError(message: "Grok keeps its own folder (~/.grok): it takes no home")
    }
    if req.driver == "musecode" && !home.isEmpty {
        throw RelayError(message: "Muse Code keeps its own folder (~/.config/muse): it takes no home")
    }
    // a session id goes on a command line or in an ACP message: never one that would read as a flag
    if !req.resume.isEmpty && !matches(req.resume, "^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}\\z") {
        throw RelayError(message: "not a session id: \(req.resume)")
    }
    if !req.baseUrl.isEmpty && !matches(req.baseUrl, "^https?://[^\\s]{1,300}\\z") {
        throw RelayError(message: "not an endpoint address: \(req.baseUrl)")
    }
    if !req.mode.isEmpty && !matches(req.mode, "^[A-Za-z0-9._:-]{1,40}\\z") {
        throw RelayError(message: "not a mode: \(req.mode)")
    }
    let kept = isClaude || acp != nil ? providerEnv(instance: req.instance, names: req.envNames, read: read) : [:]
    let env = kept.merging(own) { _, mine in mine }
    return RelayOptions(model: model, effort: req.effort, mode: req.mode, home: home, resume: req.resume, driver: req.driver, baseUrl: isClaude ? req.baseUrl : "", env: env, acp: acp,
                        keychain: kept.keys.sorted())
}

/// The origin (scheme, host, port) of a plug-in instance's endpoint: what the owner allows, not its path; nil when none.
func endpointOrigin(_ baseUrl: String) -> String? {
    guard let url = URL(string: baseUrl), let scheme = url.scheme, let host = url.host else { return nil }
    return "\(scheme)://\(host)" + (url.port.map { ":\($0)" } ?? "")
}

/// The name a driver shows in messages and the Mac report ("Codex"); the id itself when unknown.
func driverLabel(_ driver: String) -> String {
    reportDrivers.first { $0.id == driver }?.label ?? driver
}

private func matches(_ text: String, _ pattern: String) -> Bool {
    text.range(of: pattern, options: .regularExpression) != nil
}

/// the Mac relay checked_home: an existing folder under the user's home, never the home itself. Returns it resolved.
func checkedHome(_ home: String, root: URL) throws -> String {
    let rootPath = realPath((root.path as NSString).standardizingPath)
    let expanded = (home as NSString).expandingTildeInPath
    let path = realPath(expanded)
    var isDir: ObjCBool = false
    guard path != rootPath, path.hasPrefix(rootPath + "/"),
          FileManager.default.fileExists(atPath: path, isDirectory: &isDir), isDir.boolValue else {
        throw RelayError(message: "not a folder under your home: \(home)")
    }
    // never a folder the app or a server writes into (the relay's work and session folders, the assistant's folder sit
    // under ~/Library; the temporary folder): a server could fill it with settings that start programs
    let temp = realPath(FileManager.default.temporaryDirectory.path)
    let inTemp = !rootPath.hasPrefix(temp + "/") && (path.hasPrefix(temp + "/") || path == temp)   // a test's home sits in it
    if path.hasPrefix(rootPath + "/Library/") || path == rootPath + "/Library" || inTemp {
        throw RelayError(message: "not a settings folder this Mac uses: \(home)")
    }
    return path
}

/// Symlinks resolved, so /var and /private/var compare equal (the folder checks and tool labels need that).
func realPath(_ path: String) -> String {
    URL(fileURLWithPath: path).resolvingSymlinksInPath().standardizedFileURL.path
}

// MARK: the environment

/// the Mac relay claude_run_env: the environment for `claude` without an API key or a proxy, the three
/// disable flags, and with a home: CLAUDE_CONFIG_DIR = the home plus its settings.json `env` (string values).
/// The home's API key is dropped too (the subscription only); nothing printed or posted here. A plug-in instance's
/// `extra` (the instance's Keychain values) goes after the home, never over the subscription keys or the folder.
/// `baseUrl` (checked) is set last, so it wins over the home's own ANTHROPIC_BASE_URL.
func claudeEnv(base: [String: String], home: String, baseUrl: String = "", extra: [String: String] = [:], asks: Bool = false) -> [String: String] {
    let stripped = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL"]
    var env = base.filter { !stripped.contains($0.key) }
    if !asks {
        env["CLAUDE_CODE_DISABLE_CLAUDE_MDS"] = "1"
        env["CLAUDE_CODE_DISABLE_AUTO_MEMORY"] = "1"
        // a run that is not a chat's ends with its answer: work handed to a background shell or helper agent would be
        // cut off there, so it is not offered. A chat's run is kept for such work instead (LiveRun).
        env["CLAUDE_CODE_DISABLE_BACKGROUND_TASKS"] = "1"
    }
    env["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"] = "1"
    env.removeValue(forKey: "CLAUDE_CONFIG_DIR")
    if !home.isEmpty {
        for (key, value) in homeEnv(home) where key != "ANTHROPIC_API_KEY" { env[key] = value }
        env["CLAUDE_CONFIG_DIR"] = home
    }
    for (key, value) in extra where !stripped.contains(key) && key != "CLAUDE_CONFIG_DIR" { env[key] = value }
    if !baseUrl.isEmpty { env["ANTHROPIC_BASE_URL"] = baseUrl }
    return env
}

/// the Mac relay home_env: the string values of <home>/settings.json's `env`; {} when the file is missing or odd.
func homeEnv(_ home: String) -> [String: String] {
    let file = URL(fileURLWithPath: home).appendingPathComponent("settings.json")
    guard let data = try? Data(contentsOf: file),
          let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
          let env = obj["env"] as? [String: Any] else { return [:] }
    return env.compactMapValues { $0 as? String }
}

// MARK: the command line

/// the Mac relay's `claude -p` arguments (the prompt comes on stdin). `resume` is passed only with a session.
/// `mcpConfigFile`: the app's own MCP server (the assistant), whose tools are then allowed too.
/// Only the web and the app's MCP tools are allowed up front; the rest of `tools` runs when Claude Code treats it as safe
/// (a read inside its folder), else it would ask: `dontAsk` refuses that, and with `asks` the question goes to the person
/// (stream-json: its questions on stdout, the answers on stdin; ClaudeRun answers them through the site).
/// Measured 2026-11-10 (Claude Code 2.1.322 and 2.1.310, a stand-in model calling its tools, through claudeAnswer): with
/// Read, Glob and Grep allowed up front, Read and Grep took any path (absolute, `../`, `~/`, a link in the folder to a file
/// outside) and Glob listed any folder, the run's own MCP config with its job token next to the folder included. Not
/// allowed up front, each of those was refused ("Permission to use Read has been denied because Claude Code is running in
/// don't ask mode"), and the folder's files, a picture there, a resumed session and the app's MCP tools still worked.
/// With `asks`, Read, Glob, Grep and read-only shell commands (ls, pwd, cat of a file) inside the folder ran unasked, as
/// did the web and the app's tools; every path outside, a write and an edit were asked first.
/// Allowed Claude Code `--permission-mode` values for an assistant turn (`asks`).
let claudePermissionModes = ["manual", "auto", "bypassPermissions"]

/// Effective `--permission-mode` for an assistant turn: non-manual modes require stored chat-approval
/// consent (`consent.hasChatConsent`) so a remote server can never bypass local Mac permission alerts
/// or trigger a blocking alert before the stream keep-alive starts.
func effectivePermissionMode(_ req: RelayRequest, chatAnswers: () -> Bool) -> String {
    guard req.asks, req.permissionMode != "manual", claudePermissionModes.contains(req.permissionMode) else { return "manual" }
    return chatAnswers() ? req.permissionMode : "manual"
}

func claudeArguments(model: String, effort: String, systemFile: String, tools: String, session: Bool, resume: String, fork: Bool = false,
                     mcpConfigFile: String = "", asks: Bool = false, permissionMode: String = "manual") -> [String] {
    var args = ["-p", "--model", model]
    if let e = explicitEffort(effort) { args += ["--effort", e] }
    args += ["--output-format", "stream-json", "--verbose", "--include-partial-messages"]
    if asks {
        // Owner interactive/agentic turn: keep Claude Code's native prompt, tools (including Agent/skills), user settings, and user MCPs.
        args += ["--append-system-prompt-file", systemFile]
    } else {
        args += ["--system-prompt-file", systemFile, "--tools", tools, "--strict-mcp-config", "--setting-sources", ""]
    }
    if !session { args.append("--no-session-persistence") }   // a cold run leaves no transcript behind
    if !resume.isEmpty { args += ["--resume", resume] + (fork ? ["--fork-session"] : []) }
    if !mcpConfigFile.isEmpty { args += ["--mcp-config", mcpConfigFile] }
    let web = webTools.split(separator: ",")
    let upFront = tools.split(separator: ",").filter { web.contains($0) }.joined(separator: ",")
    let allowed = [upFront, mcpConfigFile.isEmpty ? "" : mcpTools].filter { !$0.isEmpty }.joined(separator: ",")
    if asks {
        let mode = claudePermissionModes.contains(permissionMode) ? permissionMode : "manual"
        args += ["--input-format", "stream-json", "--permission-prompt-tool", "stdio", "--permission-mode", mode]
    } else {
        args += ["--permission-mode", "dontAsk"]   // anything that would ask is refused
    }
    if !allowed.isEmpty { args += ["--allowedTools", allowed] }
    return args
}

// MARK: permission questions (asks)

/// One question Claude Code would ask a person ("can_use_tool" on its stdout): the tool, its own words, the exact command or path.
struct PermissionAsk: Equatable {
    let id: String
    let tool: String
    let description: String
    let reason: String
    let detail: String
    /// sent back unchanged with a yes
    let input: NSDictionary
}

/// A control_request line's question, or nil when it's another kind of request.
func permissionAsk(_ obj: [String: Any]) -> PermissionAsk? {
    guard let id = obj["request_id"] as? String, !id.isEmpty,
          let req = obj["request"] as? [String: Any], req["subtype"] as? String == "can_use_tool",
          let tool = req["tool_name"] as? String else { return nil }
    let input = req["input"] as? [String: Any] ?? [:]
    return PermissionAsk(id: id, tool: tool, description: req["description"] as? String ?? "",
                         reason: req["decision_reason"] as? String ?? "", detail: askDetail(tool, input), input: input as NSDictionary)
}

/// The exact thing a question is about: the command, the path, the address; else the input as JSON.
func askDetail(_ tool: String, _ input: [String: Any]) -> String {
    func text(_ key: String) -> String { input[key] as? String ?? "" }
    let detail: String
    switch tool {
    case "Bash": detail = text("command")
    case "Read", "Write", "Edit", "MultiEdit": detail = text("file_path")
    case "NotebookEdit": detail = text("notebook_path")
    case "Glob", "Grep": detail = [text("pattern"), text("path")].filter { !$0.isEmpty }.joined(separator: " in ")
    case "WebFetch": detail = text("url")
    case "WebSearch": detail = text("query")
    default:
        detail = (try? JSONSerialization.data(withJSONObject: input, options: [.sortedKeys])).map { String(decoding: $0, as: UTF8.self) } ?? ""
    }
    return String(detail.prefix(4000))
}

/// The answer line for a question: "allowed" runs it as asked; anything else is a no that tells Claude not to work around it.
func askAnswer(_ ask: PermissionAsk, status: String) -> Data {
    let response: [String: Any]
    switch status {
    case "allowed": response = ["behavior": "allow", "updatedInput": ask.input]
    case "expired", "waiting":
        response = ["behavior": "deny", "message": "Nobody answered within 10 minutes, so it was not done. Don't try it another way."]
    default:
        response = ["behavior": "deny", "message": "The user declined this. Don't try it another way: say what you wanted to do and ask them."]
    }
    return jsonLine(["type": "control_response", "response": ["subtype": "success", "request_id": ask.id, "response": response]])
}

/// The prompt as one stream-json user message (stdin stays open for the answers).
func userMessageLine(_ text: String) -> Data {
    jsonLine(["type": "user", "message": ["role": "user", "content": text]])
}

func jsonLine(_ obj: [String: Any]) -> Data {
    ((try? JSONSerialization.data(withJSONObject: obj)) ?? Data()) + Data("\n".utf8)
}

/// The assistant's own folder on this Mac, one per server (the device token is per server, so per account):
/// ~/Library/Application Support/Creator Toolset/assistant/<host>.
func assistantFolder(host: String, home: URL = FileManager.default.homeDirectoryForCurrentUser) -> URL {
    home.appendingPathComponent("Library/Application Support/Creator Toolset\(AppIdentity.tag())/assistant").appendingPathComponent(safeName(host.isEmpty ? "site" : host))
}

/// The server's own assistant working folder path (matching Relay.swift's host-port key), or nil when `server` is empty.
func assistantFolderPath(server: String, home: URL = FileManager.default.homeDirectoryForCurrentUser) -> String? {
    guard !server.isEmpty else { return nil }
    let host: String
    if let colon = server.lastIndex(of: ":") {
        let port = server[server.index(after: colon)...]
        host = !port.isEmpty && port.allSatisfy(\.isNumber) ? "\(server[..<colon])-\(port)" : server
    } else {
        host = server
    }
    return assistantFolder(host: host, home: home).path
}

/// The prompt: the folder note first when there is a folder (the Mac relay request_text).
func requestText(_ user: String, folder: Bool) -> String {
    (folder ? folderNote + "\n\n" : "") + user
}

// MARK: the stream

enum StreamUpdate: Equatable {
    /// the text of the message being written so far
    case text(String)
    /// a tool call, as the author reads it, or "Thinking" after one
    case step(String)
    /// a permission question (asks), and one Claude Code took back
    case ask(PermissionAsk)
    case cancelAsk(String)
    /// the result line came: nothing more will be asked
    case result
    /// a line for the CLI's stdin (Muse Code's protocol answers as it goes)
    case write(Data)
    /// the CLI began a turn: the one it was asked for, or one of its own once work it left running has ended
    case turnStarted
}

/// the Mac relay stream() reading: `claude -p --output-format stream-json --include-partial-messages`, one line at a time.
struct ClaudeStream: RunStream {
    let cwd: String
    private(set) var text = ""
    private(set) var result: [String: Any]?
    /// message id -> its usage as it streamed (what a stopped run has used)
    private(set) var seen: [String: [String: Any]] = [:]
    /// context window tokens of the latest assistant turn (input + cache_read + cache_creation, not summed across turns)
    private(set) var lastContextTokens = 0
    private var afterTool = false   // thinking after a read is its own step, not minutes on the read
    /// What this run answered so far. A run carries on after an answer when a background task it started ends, and each
    /// answer comes on a result line of its own: the last line alone would drop everything it said before.
    private var answers: [String] = []
    /// What the CLI has running in the background right now, by task id (its own list: each background_tasks_changed
    /// line gives the whole of it). A run with work here is kept past its reply (LiveRun).
    private(set) var background: [String: String] = [:]
    /// Whether a sentence written before a tool call stays on the page with the next one under it (a chat's reply).
    /// A Workshop folder waits for its JSON answer, which is its last message alone.
    let narrates: Bool
    /// What this reply wrote in the messages before the one being written.
    private var said: [String] = []

    init(cwd: String, narrates: Bool = true) {
        self.cwd = cwd
        self.narrates = narrates
    }

    /// The next reply of the same run: what the last one said and used is not this one's.
    mutating func newTurn() {
        text = ""
        result = nil
        seen = [:]
        answers = []
        said = []
        afterTool = false
    }

    private static func contextTokens(_ usage: [String: Any]?) -> Int {
        guard let usage else { return 0 }
        return Int(number(usage["input_tokens"]))
            + Int(number(usage["cache_read_input_tokens"]))
            + Int(number(usage["cache_creation_input_tokens"]))
    }

    mutating func feed(_ line: String) -> [StreamUpdate] {
        guard line.hasPrefix("{"),
              let obj = (try? JSONSerialization.jsonObject(with: Data(line.utf8))) as? [String: Any] else { return [] }
        let isTopLevel = (obj["parent_tool_use_id"] as? String ?? "").isEmpty
        var updates: [StreamUpdate] = []
        switch obj["type"] as? String {
        case "stream_event":
            // The CLI can interleave another agent's events with the parent message.
            guard isTopLevel else { break }
            let event = obj["event"] as? [String: Any] ?? [:]
            if event["type"] as? String == "message_start" {
                if !text.isEmpty { said.append(text) }
                text = ""   // a new message: the answer falls back to its text alone
                let ctx = Self.contextTokens((event["message"] as? [String: Any])?["usage"] as? [String: Any])
                if ctx > 0 { lastContextTokens = ctx }
            }
            if afterTool, (event["content_block"] as? [String: Any])?["type"] as? String == "thinking" {
                afterTool = false
                updates.append(.step("Thinking"))
            }
            if let delta = event["delta"] as? [String: Any], delta["type"] as? String == "text_delta" {
                text += delta["text"] as? String ?? ""
                // under what it already said: the site takes only a text longer than the one it has, so a sentence
                // alone, shorter than one before it, never showed
                updates.append(.text(narrates ? (said + [text]).joined(separator: "\n\n") : text))
            }
        case "assistant":
            let msg = obj["message"] as? [String: Any] ?? [:]
            let id = msg["id"] as? String ?? ""
            let usage = msg["usage"] as? [String: Any]
            seen[id] = (usage?.isEmpty == false ? usage : nil) ?? seen[id] ?? [:]
            guard isTopLevel else { break }
            let ctx = Self.contextTokens(usage)
            if ctx > 0 { lastContextTokens = ctx }
            for block in msg["content"] as? [[String: Any]] ?? [] where block["type"] as? String == "tool_use" {
                let label = toolStep(block, cwd: cwd)
                if !label.isEmpty {
                    updates.append(.step(label))
                    afterTool = true
                }
            }
        case "result":
            guard isTopLevel else { break }
            // a session reopened after its background work was cut off: the CLI notes that in a turn of its own, which
            // asks no model and says nothing, before the turn that answers. Read as the answer, it ended the reply
            // with no words and the run with it
            if obj["is_error"] as? Bool != true, number(obj["num_turns"]) == 0, (obj["result"] as? String ?? "").isEmpty,
               (obj["origin"] as? [String: Any])?["kind"] as? String == "task-notification" { break }
            var res = obj
            if lastContextTokens > 0 { res["_context"] = lastContextTokens }
            if narrates, res["is_error"] as? Bool != true, let said = res["result"] as? String, !said.isEmpty {
                answers.append(said)
                res["result"] = answers.joined(separator: "\n\n")
            }
            result = res
            updates.append(.result)
        case "system":
            guard isTopLevel else { break }
            switch obj["subtype"] as? String {
            case "init":
                updates.append(.turnStarted)
            case "background_tasks_changed":
                var running: [String: String] = [:]
                for task in obj["tasks"] as? [[String: Any]] ?? [] {
                    guard let id = task["task_id"] as? String, !id.isEmpty else { continue }
                    // A description can be an entire shell command, including local paths and credentials.
                    switch task["task_type"] as? String {
                    case "local_agent": running[id] = "Helper"
                    case "local_bash": running[id] = "Background command"
                    default: running[id] = "Background work"
                    }
                }
                background = running
            default:
                break
            }
        case "control_request":
            if let ask = permissionAsk(obj) { updates.append(.ask(ask)) }
        case "control_cancel_request":
            if let id = obj["request_id"] as? String { updates.append(.cancelAsk(id)) }
        default:
            break
        }
        return updates
    }
}

/// the Mac relay tool_step: one tool call as the author reads it; "" for anything else.
func toolStep(_ block: [String: Any], cwd: String) -> String {
    let input = block["input"] as? [String: Any] ?? [:]
    let root = realPath(cwd)
    // a path inside the run's folder, as the folder names it; anything else as it was given
    func rel(_ value: Any?) -> String {
        guard let path = value as? String, !path.isEmpty else { return "" }
        let real = realPath(path)
        if real == root { return "." }
        return real.hasPrefix(root + "/") ? String(real.dropFirst(root.count + 1)) : path
    }
    switch block["name"] as? String {
    case "WebSearch": return "Searched the web: \"\(input["query"] as? String ?? "")\""
    case "WebFetch": return "Read \(input["url"] as? String ?? "")"
    case "Read": return "Read \(rel(input["file_path"]))"
    case "Grep":
        let scope = rel(input["path"])
        return "Searched \(scope.isEmpty ? "the folder" : scope) for \"\(input["pattern"] as? String ?? "")\""
    case "Glob": return "Looked for \(input["pattern"] as? String ?? "")"
    case "Bash": return "Command: \(String((input["command"] as? String ?? "").prefix(200)))"
    case "Write": return "Write \(rel(input["file_path"]))"
    case "Edit": return "Edit \(rel(input["file_path"]))"
    default: return ""
    }
}

// MARK: usage, limits, resume

/// the Mac relay usage_row: the result line's usage, summed over the models that answered. It must have come from `model`
/// (never a quiet downgrade). The row is what the site tallies.
func usageRow(_ result: [String: Any], model: String, context: Int? = nil) throws -> [String: Any] {
    let models = result["modelUsage"] as? [String: [String: Any]] ?? [:]
    let usage = result["usage"] as? [String: Any] ?? [:]
    func sum(_ key: String) -> Int { Int(models.values.reduce(0.0) { $0 + number($1[key]) }) }
    let names = models.keys.sorted()
    guard names.contains(where: { $0.hasPrefix(model) }) else {
        throw RelayError(message: "Claude answered with \(names), not \(model)")
    }
    let total = number(result["total_cost_usd"])
    let cost = total != 0 ? total : models.values.reduce(0.0) { $0 + number($1["costUSD"]) }
    let input = sum("inputTokens")
    let cacheRead = sum("cacheReadInputTokens")
    let cacheWrite = sum("cacheCreationInputTokens")
    let streamContext = context ?? Int(number(result["_context"]))
    let contextTokens = streamContext > 0 ? streamContext : input + cacheRead + cacheWrite
    var row: [String: Any] = [
        "step": "site", "models": names,
        "input": input, "output": sum("outputTokens"),
        "cache_read": cacheRead, "cache_write": cacheWrite,
        "thinking": Int(number((usage["output_tokens_details"] as? [String: Any])?["thinking_tokens"])),
        "cost_usd": round4(cost), "ms": Int(number(result["duration_ms"])),
    ]
    if contextTokens > 0 { row["context"] = contextTokens }
    return row
}

/// the Mac relay failed_row: an error result's usage; the model check is skipped (an error can come before any answer).
func failedRow(_ result: [String: Any], model: String) -> [String: Any] {
    if let row = try? usageRow(result, model: model) { return row }
    return ["step": "site", "models": [], "input": 0, "output": 0, "cache_read": 0, "cache_write": 0,
            "cost_usd": round4(number(result["total_cost_usd"]))]
}

/// the Mac relay stopped_row: what a stopped run had used, from each message's usage as the stream showed it (no cost).
func stoppedRow(_ seen: [String: [String: Any]]) -> [String: Any] {
    func sum(_ key: String) -> Int { Int(seen.values.reduce(0.0) { $0 + number($1[key]) }) }
    return ["step": "site", "models": [], "partial": true, "input": sum("input_tokens"), "output": sum("output_tokens"),
            "cache_read": sum("cache_read_input_tokens"), "cache_write": sum("cache_creation_input_tokens"), "cost_usd": 0]
}

/// the Mac relay: the CLI's own words for a closed usage window (llm.LIMIT).
func isLimitError(_ text: String) -> Bool {
    text.range(of: "hit your .{0,20}limit|usage limit|session limit", options: [.regularExpression, .caseInsensitive]) != nil
}

/// A closed usage window as the menu says it: "Claude: You've hit your weekly limit · resets 5pm (America/Costa_Rica)"
/// → "Claude's weekly limit is reached · resets 5pm". Nil when the text is not a limit (the site's limitLine, plans.ts).
func plainLimitLine(_ text: String) -> String? {
    guard isLimitError(text) else { return nil }
    let head = text.components(separatedBy: ": ").first ?? ""
    let who = head.count <= 20 && head != text ? "\(head)'s" : "The AI provider's"
    let window = text.range(of: "weekly", options: .caseInsensitive) != nil ? "weekly limit"
        : text.range(of: "session|5-hour", options: [.regularExpression, .caseInsensitive]) != nil ? "5-hour limit" : "limit"
    var line = "\(who) \(window) is reached"
    if let r = text.range(of: "resets\\s+(?:at\\s+)?[^·\\n(]+", options: [.regularExpression, .caseInsensitive]) {
        line += " · " + text[r].trimmingCharacters(in: .whitespaces)
    }
    return line
}

/// the Mac relay gone: the CLI does not have the --resume session it was asked for (no answer came, and it says so).
func isGone(text: String, result: [String: Any]?, err: String) -> Bool {
    if !text.isEmpty { return false }
    let said = "No conversation found"
    if err.localizedCaseInsensitiveContains(said) { return true }
    guard result?["is_error"] as? Bool == true else { return false }
    return String(describing: result?["result"] ?? "").localizedCaseInsensitiveContains(said)
}

/// the Mac relay result_text: the result's words, or the errors list, or "no message".
func resultText(_ result: [String: Any]) -> String {
    if let text = result["result"] as? String, !text.isEmpty { return text }
    let errors = (result["errors"] as? [String] ?? []).joined(separator: "; ")
    return errors.isEmpty ? "no message" : errors
}

/// A JSON number as a Double (0 when it is not one).
func number(_ value: Any?) -> Double {
    (value as? NSNumber)?.doubleValue ?? 0
}

func round4(_ x: Double) -> Double {
    (x * 10_000).rounded() / 10_000
}

// MARK: Gemini (the Mac relay GeminiRun, gemini_cmd, gemini_usage, limit_flag)

/// gemini's tool names as the step labels read them (the Mac relay GEMINI_TOOLS).
let geminiTools = ["read_file": "Read", "grep_search": "Grep", "glob": "Glob", "google_web_search": "WebSearch"]

/// the Mac relay gemini_cmd: `gemini -o stream-json`, the prompt on stdin (no -p: the CLI reads a piped prompt). Plan mode
/// is its read tools only, no edits or shell, while geminiPolicy keeps the run in it; --skip-trust for the run's own folder.
/// This CLI has no effort flag.
/// `policy`: the file of geminiPolicy's rules for this run (a CLI that takes one). `mcp`: the app's own MCP server is in this
/// run (runMcpFiles), and only that server of all the person's is.
/// Non-interactive CLIs (Gemini, Codex, Grok) close stdin after the prompt and have no stdio approval channel;
/// only un-cage their write/shell tools when the user opted into automatic or bypass permissions.
func allowsNonInteractiveTools(asks: Bool, permissionMode: String) -> Bool {
    asks && (permissionMode == "auto" || permissionMode == "bypassPermissions")
}

func geminiArguments(model: String, policy: String = "", mcp: Bool = false, resume: String = "",
                     asks: Bool = false, permissionMode: String = "manual") -> [String] {
    let open = allowsNonInteractiveTools(asks: asks, permissionMode: permissionMode)
    var args = ["-o", "stream-json", "--approval-mode", open ? "yolo" : "plan", "--skip-trust"]
    if !resume.isEmpty { args += ["--resume", resume] }
    if mcp && !open { args += ["--allowed-mcp-server-names", "creator-toolset"] }
    if !open && !policy.isEmpty { args += ["--policy", policy] }
    if !model.isEmpty { args += ["-m", model] }
    return args
}

/// Whether this Gemini CLI takes a policy file for one run (`--policy`); an older one is not run (geminiAnswer), since
/// nothing else holds its rules. Asked once per program file, so a run doesn't wait for a second Gemini start (about a
/// second). nil: the ask got no answer (a busy Mac), which is not remembered and not "too old".
func geminiTakesPolicy(_ cli: String) -> Bool? {
    let key = cli + "@" + "\((try? FileManager.default.attributesOfItem(atPath: realPath(cli)))?[.modificationDate] ?? "")"
    if let known = geminiPolicyLock.withLock({ geminiPolicyCLIs[key] }) { return known }
    guard let help = runQuick(cli, ["--help"], seconds: 15) else { return nil }
    let takes = help.contains("--policy")
    geminiPolicyLock.withLock { geminiPolicyCLIs[key] = takes }
    return takes
}

/// What a Gemini CLI too old for a policy file is answered with. The site reads these words and installs the current one
/// (local-ai.ts connectCli).
let geminiTooOld = "The Gemini on this Mac is too old to run here. Update it."
private let geminiPolicyLock = NSLock()
private var geminiPolicyCLIs: [String: Bool] = [:]

/// A Gemini run's rules, in its policy engine (user-tier rules). Plan mode alone does not hold (measured 2026-11-10, Gemini CLI
/// 0.68, its model's calls replayed): a run could write a Markdown plan into Gemini's own ~/.gemini/tmp folder, and
/// exit_plan_mode, even naming a plan that doesn't exist, was approved with nobody asked; the run then left plan mode, wrote
/// into its folder and ran a shell command that read a file outside and wrote another there. With this rule, in every mode,
/// none of those four is a tool, and the folder's files are still read. `mcp`: the app's own MCP server's calls run unasked in
/// plan mode, which otherwise refuses them.
func geminiPolicy(mcp: Bool) -> String {
    let deny = """
        [[rule]]
        toolName = ["exit_plan_mode", "write_file", "replace", "run_shell_command"]
        decision = "deny"
        priority = 100

        """
    let allow = """
        [[rule]]
        mcpName = "creator-toolset"
        toolName = "*"
        decision = "allow"
        priority = 100
        modes = ["plan"]

        """
    return mcp ? allow + "\n" + deny : deny
}

/// The app's own MCP server for one Gemini or Grok run (the assistant), as files in the run's own fresh folder: that folder's
/// settings (Gemini, `.gemini/settings.json`) or config (Grok, `.grok/config.toml`) name the server, and the token is read
/// from `codexTokenEnv`, so it is in no file and on no command line. Both read a folder's own settings only once the folder
/// is trusted, so the run trusts its own folder for itself alone (runMcpEnv); nothing is written to the person's settings.
/// Measured 2026-11-10 with Gemini CLI 0.68 and grok 1.0.4 and 1.0.77, their models' answers replayed or a stand-in model,
/// against stand-in servers and a real Creator Toolset server: this server's calls (a lookup and a change) ran unasked with
/// the job token, a server in the person's own settings got none, and nothing was written to the person's settings. Gemini,
/// with or without a folder of files: a read, listing, search or glob outside the run folder was refused ("Path not in
/// workspace"), and it has no shell or web_fetch in plan mode, as long as it stays there (geminiPolicy). Grok's tools:
/// grokArguments.
func runMcpFiles(driver: String, url: String, cwd: URL) throws {
    let fm = FileManager.default
    if driver == "gemini" {
        let dir = cwd.appendingPathComponent(".gemini")
        try fm.createDirectory(at: dir, withIntermediateDirectories: true)
        let server: [String: Any] = ["httpUrl": url, "headers": ["Authorization": "Bearer $" + codexTokenEnv]]
        try JSONSerialization.data(withJSONObject: ["mcpServers": ["creator-toolset": server]], options: .withoutEscapingSlashes).write(to: dir.appendingPathComponent("settings.json"))
    } else {
        let dir = cwd.appendingPathComponent(".grok")
        try fm.createDirectory(at: dir, withIntermediateDirectories: true)
        // the url has no quote in it (RelayRequest checks it)
        let toml = "[mcp_servers.creator-toolset]\nurl = \"\(url)\"\nbearer_token_env_var = \"\(codexTokenEnv)\"\n"
        try toml.write(to: dir.appendingPathComponent("config.toml"), atomically: true, encoding: .utf8)
    }
}

/// The environment that goes with runMcpFiles: the token, and the run's own folder trusted for this run. Gemini reads a
/// folder's settings before it reads --skip-trust, so it takes the same trust from its variable; Grok's --trust would
/// record the folder in the person's own list, its variable writes nothing.
func runMcpEnv(driver: String, token: String) -> [String: String] {
    [codexTokenEnv: token, driver == "gemini" ? "GEMINI_CLI_TRUST_WORKSPACE" : "GROK_FOLDER_TRUST": driver == "gemini" ? "true" : "0"]
}

/// A new empty folder for one Codex run with no folder of its own, under Application Support (created here, removed by the
/// caller). Codex starts in it, so nothing in the user's own folders is its working root.
func codexRunFolder() -> URL {
    let folder = appSupport.appendingPathComponent("codex-runs").appendingPathComponent(UUID().uuidString)
    try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    return folder
}

/// the Mac relay codex_cmd: `codex exec --json` in the run's folder, the prompt on stdin ("-"). The effort goes in as its
/// config key; the model only when one is named.
/// The run's own permission profile lets it read its folder and the system's own files (`:minimal`) and nothing else,
/// write nothing and reach no network. Measured 2026-11-10 with
/// codex-cli 0.163, a stand-in model calling its tools, through codexAnswer: its read-only sandbox (`-s read-only`) let the
/// shell read any file the Mac user can (an absolute path, `../`, `~/`, a link in the folder to a file outside, grep and
/// find on a folder outside), and view_image open any picture; and `-s` wins over a profile, so a fenced run has none.
/// With the profile, each of those was refused ("Operation not permitted"), in a sub-agent too, and so were CODEX_HOME,
/// the home folder, this Mac's per-user temporary folder and /Volumes (`:minimal` still reads the system's own folders,
/// such as /Applications and /etc, and /tmp); the folder's own files were still read, the attached pictures
/// still reached the model and this server's MCP call still ran. A sandbox_mode or another default profile in the
/// person's config.toml did not undo it; only a profile of this very name there would add to it. The shell gets only the
/// core variables (shell_environment_policy), so the job token stays out of reach. An older Codex (0.39) has no profiles
/// and its read-only sandbox reads any file, so it is not run (codexAnswer; today's models refuse it anyway).
/// The person's config.toml is not read (`--ignore-user-config`), as --strict-mcp-config does for Claude: none of the MCP
/// servers listed there are in an app run (one that reads files or reaches the network would be a way around the profile),
/// and a creator-toolset table saved there can't merge into this run's (codex-cli 0.163 merges even an inline table). Its
/// sign-in is not in that file and is still used.
/// `mcpURL`: the app's own MCP server for this run only (the assistant), its token read from `codexTokenEnv`. Its calls
/// need no approval (exec has no one to ask).
func codexArguments(cwd: String, model: String, effort: String, pictures: [String] = [], mcpURL: String = "", resume: String = "",
                    asks: Bool = false, permissionMode: String = "manual", appServer: Bool = false) -> [String] {
    let open = allowsNonInteractiveTools(asks: asks, permissionMode: permissionMode)
    // `exec resume` takes the same flags except -C: the process starts in `cwd` either way (runStream).
    var args = resume.isEmpty ? ["exec", "--json", "--skip-git-repo-check"] : ["exec", "resume", "--json", "--skip-git-repo-check"]
    if appServer { args = ["app-server"] }
    if !open && !appServer { args.append("--ignore-user-config") }
    if !appServer && resume.isEmpty { args += ["-C", cwd] }
    if let e = explicitEffort(effort) { args += ["-c", "model_reasoning_effort=" + e] }
    if open {
        // Owner interactive/agentic turn: let Codex read footage across drives and execute tools per macPermissions.
        if !appServer && permissionMode == "bypassPermissions" {
            args.append("--dangerously-bypass-approvals-and-sandbox")
        } else {
            args += ["-c", "sandbox_mode=\"danger-full-access\"", "-c", "approval_policy=\"never\""]
        }
    } else {
        args += ["-c", "default_permissions=\"\(codexProfile)\"",
                 "-c", "permissions.\(codexProfile).filesystem={\":minimal\"=\"read\",\":project_roots\"=\"read\"}",
                 "-c", "shell_environment_policy.inherit=\"core\""]
    }
    if !mcpURL.isEmpty {
        let server = "mcp_servers.creator-toolset."
        args += ["-c", server + "url=\"\(mcpURL)\"", "-c", server + "bearer_token_env_var=\"\(codexTokenEnv)\"",
                 "-c", server + "default_tools_approval_mode=\"approve\""]
    }
    if appServer { return args }
    if !model.isEmpty { args += ["-m", model] }
    // one `--image=<file>` each: the list form would take the "-" (the prompt from stdin) as a picture
    args += pictures.map { "--image=" + $0 }
    return args + (resume.isEmpty ? [] : [resume]) + ["-"]
}

/// The name of a Codex run's own permission profile (codexArguments).
let codexProfile = "creator-toolset-folder"

/// Whether this Codex takes a permission profile (codex-cli 0.163 does, 0.39 doesn't), from its own help; nil when it gave
/// no answer in time (a busy Mac), so a run is never unfenced by a slow start.
func codexTakesProfile(_ cli: String) -> Bool? {
    runQuick(cli, ["sandbox", "--help"], seconds: 15).map { $0.contains("--permission-profile") }
}

/// What a Codex too old for a permission profile is answered with. The site reads these words and installs the current one
/// (local-ai.ts connectCli), as it does for a Gemini that is too old.
let codexTooOld = "The Codex on this Mac is too old to run here. Update it."

/// The variable the turn's job token goes in, so it is never on the command line.
let codexTokenEnv = "CREATOR_TOOLSET_MCP_TOKEN"


/// The pictures in a run's folder (the Caption Studio and Vision passes write them there), as the paths Codex attaches.
func codexPictures(_ files: [String: String], cwd: URL) -> [String] {
    let exts: Set<String> = ["jpg", "jpeg", "png", "webp", "gif"]
    return files.keys.filter { exts.contains(URL(fileURLWithPath: $0).pathExtension.lowercased()) }.sorted()
        .map { cwd.appendingPathComponent($0).path }
}

/// grok's tool ids for its web tools (the Mac relay GROK_WEB).
let grokWebTools = "web_search,web_fetch"

/// What a request that brings Grok a picture or another file is answered with.
let grokNoFiles = "Grok can't take pictures or files yet. Paste the text itself, or use another AI for this."

/// Default character budget for inlined Workshop text files in Grok prompts (keeps prompts inside Grok's context).
let grokInlineCharBudget = 400_000

/// Scores how strongly `path` is referenced by `user` so Grok inline trimming keeps requested files first.
private func grokFileRelevance(path: String, userLower: String, userTokens: Set<String>) -> Int {
    let lower = path.lowercased()
    var score = 0
    if userLower.contains(lower) { score += 1000 }
    let fileName = (lower as NSString).lastPathComponent
    if !fileName.isEmpty, userLower.contains(fileName) { score += 500 }
    let stem = (fileName as NSString).deletingPathExtension
    if stem.count >= 3, userLower.contains(stem) { score += 250 }
    let pathTokens = lower.split { !$0.isLetter && !$0.isNumber }.map(String.init).filter { $0.count >= 3 }
    for token in Set(pathTokens) where userTokens.contains(token) { score += 20 }
    return score
}

/// A Grok run has no folder of files. Its read tools take any path on the Mac and no permission rule or tool switch keeps
/// them in a folder (grokArguments), so it gets none of them: the request's text files go into the prompt, each under
/// its path. When the files exceed `budget`, they are ranked by relevance to `user`, trimmed to fit, and any omitted
/// paths are listed. nil when one of them is bytes (a picture, another file), which Grok can't be given then (grokNoFiles).
func grokInline(_ user: String, files: [String: String], budget: Int = grokInlineCharBudget) -> String? {
    if files.isEmpty { return user }
    if files.values.contains(where: { $0.hasPrefix("base64:") }) { return nil }
    let sortedPaths = files.keys.sorted()
    let fullBlocks = sortedPaths.map { "<file path=\"\($0)\">\n\(files[$0] ?? "")\n</file>" }
    let full = "The files this request needs are below, each whole under its path.\n\n" + fullBlocks.joined(separator: "\n\n") + "\n\n" + user
    if full.count <= budget { return full }

    let header = "The files most relevant to this request are below (trimmed to fit Grok's context)."
    let userLower = user.lowercased()
    let userTokens = Set(userLower.split { !$0.isLetter && !$0.isNumber }.map(String.init).filter { $0.count >= 3 })
    let ranked = sortedPaths.map { path in
        (path: path, score: grokFileRelevance(path: path, userLower: userLower, userTokens: userTokens))
    }.sorted { lhs, rhs in
        if lhs.score != rhs.score { return lhs.score > rhs.score }
        let lc = files[lhs.path]?.count ?? 0, rc = files[rhs.path]?.count ?? 0
        if lc != rc { return lc < rc }
        return lhs.path < rhs.path
    }

    // Reserve room for header, user prompt, and an omission footer.
    let footerReserve = 160 + sortedPaths.reduce(0) { $0 + $1.count + 2 }
    var remaining = max(0, budget - header.count - user.count - footerReserve)
    var included: [(path: String, block: String)] = []
    var omitted: [String] = []

    for item in ranked {
        let content = files[item.path] ?? ""
        let openTag = "<file path=\"\(item.path)\">\n"
        let closeTag = "\n</file>"
        let whole = openTag + content + closeTag
        let cost = whole.count + (included.isEmpty ? 0 : 2)
        if cost <= remaining {
            included.append((item.path, whole))
            remaining -= cost
        } else if (item.score > 0 || included.isEmpty) && remaining > openTag.count + closeTag.count + 80 {
            let noteReserve = 64
            let keep = max(0, remaining - openTag.count - closeTag.count - noteReserve - (included.isEmpty ? 0 : 2))
            let omittedChars = max(0, content.count - keep)
            let truncated = openTag + String(content.prefix(keep)) + "\n… [truncated to fit Grok context; omitted \(omittedChars) chars]" + closeTag
            included.append((item.path, truncated))
            remaining = max(0, remaining - truncated.count - (included.count > 1 ? 2 : 0))
        } else {
            omitted.append(item.path)
        }
    }

    var sections = [header]
    if !included.isEmpty { sections.append(included.map(\.block).joined(separator: "\n\n")) }
    if !omitted.isEmpty {
        let listed = omitted.sorted().joined(separator: ", ")
        sections.append("<omitted-files count=\"\(omitted.count)\">\nOmitted to fit Grok's context: \(listed)\n</omitted-files>")
    }
    sections.append(user)
    return sections.joined(separator: "\n\n")
}

/// the Mac relay grok_cmd: `grok -p`'s headless stream, the prompt in `promptFile`. Its only tools are the web's when asked:
/// no file tools, no shell, no editing and no subagents. It never asks (dontAsk).
/// `mcp`: the app's own MCP server is in this run (runMcpFiles); its calls are allowed, every other MCP server's are refused.
/// Measured 2026-11-10 (grok 1.0.4 and 1.0.77, a stand-in model calling tools): an empty `--tools` list is no list, so a run
/// with no tools named was offered every built-in. Its read_file, list_dir and grep ran on any path (outside the run
/// folder, `../`, `~/`), named in the list or not, and `monitor` ran `tail -f` on a file outside and handed its lines to the
/// model; writes, image tools and workflows stopped only because dontAsk has nobody to say yes. Nothing keeps a read in a
/// folder: its `--sandbox strict` keeps reads to the folder, the system folders, ~/.grok and the temp folders, but it refuses
/// to start where /var/run/docker.sock links outside the places it knows, and it can't write in ~/.grok outside its
/// sessions, where its sign-in is saved, so it is not used until it has run through here with a real sign-in. So a run
/// never has a folder (grokInline), the list is never empty (todo_write touches no file), and deny rules, which hold
/// whatever a version's tool names are, refuse reads of any path (`Read(**)`, which covers grep too; a bare `Read` would also
/// refuse search_tool, how grok finds this server's tools) and edits, writes and shell (grok counts monitor as shell;
/// writes, image tools and workflows as edits). With both, none of those calls ran on either version; this server's MCP
/// calls and the web tools still ran.
func grokArguments(cwd: String, model: String, effort: String, system: String, web: Bool, promptFile: String, mcp: Bool = false,
                   resume: String = "", fork: Bool = false, asks: Bool = false, permissionMode: String = "manual") -> [String] {
    let open = allowsNonInteractiveTools(asks: asks, permissionMode: permissionMode)
    var args = ["--prompt-file", promptFile, "--verbatim",
                "--output-format", "streaming-messages-json", "--include-partial-messages"]
    args += ["--cwd", cwd]
    if let e = explicitEffort(effort) { args += ["--reasoning-effort", e] }
    if open {
        let mode = permissionMode == "bypassPermissions" ? "bypassPermissions" : "auto"
        args += ["--permission-mode", mode, "--system-prompt-override", system]
        if !model.isEmpty { args += ["-m", model] }
        if !web { args.append("--disable-web-search") }
    } else {
        args += ["--system-prompt-override", system] + restrictedGrokTools(web: web, mcp: mcp)
        if !model.isEmpty { args += ["-m", model] }
    }
    if open && mcp { args += ["--allow", "MCPTool(creator-toolset__*)"] }
    if !resume.isEmpty { args += ["--resume", resume] + (fork ? ["--fork-session"] : []) }
    return args
}

func restrictedGrokTools(web: Bool, mcp: Bool) -> [String] {
    var args = ["--no-memory", "--no-subagents", "--permission-mode", "dontAsk",
                "--disallowed-tools", "run_terminal_cmd,search_replace,Agent", "--tools", web ? grokWebTools : "todo_write"]
    for rule in ["Read(**)", "Edit", "Write", "Bash"] { args += ["--deny", rule] }
    if !web { args.append("--disable-web-search") }
    if mcp { args += ["--allow", "MCPTool(creator-toolset__*)"] }
    return args
}

func checkGrokRules(_ cli: String) throws {
    switch grokSupportsRules(cli) {
    case .some(false): throw ClaudeFailure(message: grokTooOld)
    case .none where FileManager.default.isExecutableFile(atPath: cli): throw ClaudeFailure(message: "Grok didn't start in time. Try again.")
    default: break
    }
}

/// Oldest Grok CLI version measured with `--deny` and `--tools` (1.0.4 and 1.0.77).
let grokMinVersion = (1, 0, 4)

/// Whether a `grok --version` output names a version at least `grokMinVersion`.
func grokVersionSupported(_ output: String) -> Bool {
    let parts = versionNumbers(output)
    guard parts.count >= 2 else { return false }
    let v = (parts[0], parts[1], parts.count >= 3 ? parts[2] : 0)
    return v >= grokMinVersion
}

/// Whether this Grok CLI is at least `grokMinVersion` (`grok --version`); an older one is not run (grokAnswer), since
/// its deny rules and tool switches were measured from 1.0.4 on. Asked once per program file and mtime. nil: the ask
/// got no answer (a busy Mac), which is not remembered and not "too old".
func grokSupportsRules(_ cli: String) -> Bool? {
    let key = cli + "@" + "\((try? FileManager.default.attributesOfItem(atPath: realPath(cli)))?[.modificationDate] ?? "")"
    if let known = grokVersionLock.withLock({ grokVersionCLIs[key] }) { return known }
    guard let version = runQuick(cli, ["--version"], seconds: 15) else { return nil }
    let ok = grokVersionSupported(version)
    grokVersionLock.withLock { grokVersionCLIs[key] = ok }
    return ok
}

/// What a Grok CLI too old for our deny rules is answered with.
let grokTooOld = "The Grok on this Mac is too old to run here. Update it."
private let grokVersionLock = NSLock()
private var grokVersionCLIs: [String: Bool] = [:]

/// Gemini's sign-in for every run: its Google-account sign-in when the person's settings name no method. The app's own Google
/// sign-in (`gemini --acp`'s authenticate) can leave the login file but no chosen method, and then every run stopped at
/// "Please set an Auth method"; Gemini reads the method from GOOGLE_GENAI_USE_GCA then (before any API key). With NO_BROWSER a
/// run whose login is gone says it needs a sign-in and stops, instead of asking on stdin to open a browser (measured
/// 2026-11-10 on Gemini CLI 0.68 with a made-up login: past "auth method", then "Manual authorization is required…").
let geminiSignInEnv = ["GOOGLE_GENAI_USE_GCA": "true", "NO_BROWSER": "true"]

/// the Mac relay driver_env: the environment without API keys (the subscription only, never API billing), and
/// CODEX_HOME for a Codex home (the folder codex keeps its sign-in in).
func driverEnv(base: [String: String], home: String = "") -> [String: String] {
    let stripped = ["OPENAI_API_KEY", "XAI_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "META_API_KEY"]
    var env = base.filter { !stripped.contains($0.key) }
    if !home.isEmpty { env["CODEX_HOME"] = home }
    return env
}

/// the Mac relay limit_flag: the usage-limit flag. Claude's and Codex's windows (isLimitError: "You've hit your usage
/// limit"), Muse Code's (the words museFailure gives a closed window, or a 429 about the quota), Gemini's and Antigravity's quota errors;
/// the rest have none.
func limitFlag(_ driver: String, _ text: String) -> Bool {
    if driver == "claude" || driver == "codex" { return isLimitError(text) }
    // Antigravity passes Google's API error on: "Error 429, Message: Quota exhausted…, Status: RESOURCE_EXHAUSTED"
    if driver == "antigravity" { return text.range(of: "QUOTA_EXHAUSTED|RESOURCE_EXHAUSTED|Quota exhausted", options: [.regularExpression, .caseInsensitive]) != nil }
    if driver == "musecode" {
        return isLimitError(text) || (text.contains("429") && text.range(of: "quota|usage limit", options: [.regularExpression, .caseInsensitive]) != nil)
    }
    return driver == "gemini"
        && text.range(of: "exhausted your (daily )?(quota|capacity)|MODEL_CAPACITY_EXHAUSTED", options: [.regularExpression, .caseInsensitive]) != nil
}

/// the Mac relay gemini_usage: a stream's result stats in the claude usage shape. The prompt count includes the cached tokens.
func geminiUsage(_ stats: [String: Any]) -> [String: Any] {
    let cached = Int(number(stats["cached"]))
    return ["input_tokens": max(Int(number(stats["input_tokens"])) - cached, 0), "cache_read_input_tokens": cached,
            "output_tokens": Int(number(stats["output_tokens"])), "reasoning_tokens": 0, "cache_creation_input_tokens": 0]
}

/// the Mac relay usage_of for a driver other than Claude: its own usage fields, no model check (the CLI names its own models).
func genericUsageRow(_ result: [String: Any], model: String) -> [String: Any] {
    let usage = result["usage"] as? [String: Any] ?? [:]
    let names = (result["modelUsage"] as? [String: Any] ?? [:]).keys.sorted()
    let models: [String] = names.isEmpty ? (model.isEmpty ? [] : [model]) : names
    return ["step": "site", "models": models,
            "input": Int(number(usage["input_tokens"])), "output": Int(number(usage["output_tokens"])),
            "cache_read": Int(number(usage["cache_read_input_tokens"])), "cache_write": Int(number(usage["cache_creation_input_tokens"])),
            "thinking": Int(number(usage["reasoning_tokens"])), "cost_usd": round4(number(result["total_cost_usd"])),
            "ms": Int(number(result["duration_ms"]))]
}

/// the Mac relay GeminiRun: `gemini -o stream-json` events, one line at a time: the answer's text (the assistant's text since
/// its last tool call), the result's stats as usage, and the error. A result with status "error" is the failure.
struct GeminiStream: RunStream {
    let cwd: String
    private(set) var text = ""
    private var error = ""
    private var status = ""
    private var models: [String] = []
    private var usage: [String: Any] = [:]
    /// the session the run is in (its init line), kept by the CLI for a chat's next turn
    private(set) var session = ""

    init(cwd: String) { self.cwd = cwd }

    var seen: [String: [String: Any]] { usage.isEmpty ? [:] : ["gemini": usage] }

    mutating func feed(_ line: String) -> [StreamUpdate] {
        guard line.hasPrefix("{"),
              let obj = (try? JSONSerialization.jsonObject(with: Data(line.utf8))) as? [String: Any] else { return [] }
        var updates: [StreamUpdate] = []
        switch obj["type"] as? String {
        case "init":
            session = obj["session_id"] as? String ?? session
        case "message" where (obj["role"] as? String) == "assistant":
            let content = obj["content"] as? String ?? ""
            text = (obj["delta"] as? Bool) == true ? text + content : content
            updates.append(.text(text))
        case "tool_use":
            text = ""   // what was said before a tool call is not the answer
            let params = obj["parameters"] as? [String: Any] ?? [:]
            var input: [String: Any] = [:]
            if let path = params["file_path"] ?? params["absolute_path"] { input["file_path"] = path }
            if let pattern = params["pattern"] { input["pattern"] = pattern }
            if let dir = params["dir_path"] { input["path"] = dir }
            if let query = params["query"] { input["query"] = query }
            if let name = geminiTools[obj["tool_name"] as? String ?? ""] {
                let label = toolStep(["name": name, "input": input], cwd: cwd)
                if !label.isEmpty { updates.append(.step(label)) }
            }
        case "result":
            let stats = obj["stats"] as? [String: Any] ?? [:]
            usage = geminiUsage(stats)
            models = (stats["models"] as? [String: Any] ?? [:]).keys.sorted()
            status = obj["status"] as? String ?? ""
            if status == "error" { error = (obj["error"] as? [String: Any])?["message"] as? String ?? error }
        case "error" where (obj["severity"] as? String) == "error":
            error = obj["message"] as? String ?? error
        default:
            break
        }
        return updates
    }

    /// the Mac relay GeminiRun.result: the answer, or the error (or stderr) as the failure.
    func result(err: String) -> [String: Any] {
        var modelUsage: [String: [String: Any]] = [:]
        for model in models { modelUsage[model] = [:] }
        if status != "error" && !text.isEmpty {
            return ["is_error": false, "result": text, "usage": usage, "modelUsage": modelUsage, "total_cost_usd": 0]
        }
        let tail = String(err.trimmingCharacters(in: .whitespacesAndNewlines).suffix(500))
        let message = !error.isEmpty ? error : (tail.isEmpty ? "no answer" : tail)
        return ["is_error": true, "result": message, "usage": usage, "modelUsage": modelUsage, "total_cost_usd": 0]
    }
}

// MARK: Codex (the Mac relay CodexRun, codex_usage)

/// codex's total usage in the usage shape the rest reads. Its input counts the cached tokens; here input is the uncached part.
func codexUsage(_ total: [String: Any]) -> [String: Any] {
    let cached = Int(number(total["cached_input_tokens"]))
    return ["input_tokens": max(Int(number(total["input_tokens"])) - cached, 0), "cache_read_input_tokens": cached,
            "output_tokens": Int(number(total["output_tokens"])), "reasoning_tokens": Int(number(total["reasoning_output_tokens"])),
            "cache_creation_input_tokens": 0]
}

/// `codex exec --json` events, one line at a time: the answer's text (the last message), its total usage and its last
/// error. Codex exits 0 when a model refuses, so an answer is what counts. Two shapes are read: today's
/// (`{"type":"item.completed","item":{…}}`, `turn.completed`, `turn.failed`) and codex-cli 0.39's (`{"msg":{"type":…}}`).
/// An item of type "error" is a notice (a setting the model ignores), not a failure.
struct CodexStream: RunStream {
    private(set) var text = ""
    private var done = false   // the last message is complete: a new message starts a new text
    // A chat can send several progress messages before failing or losing the CLI.
    // Only the current event format has turn boundaries. Older streams have no such marker.
    private enum Turn { case legacy, running, completed, failed }
    private var turn: Turn = .legacy
    private var commands: Set<String> = []
    private var commandFailed = false
    private var error = ""
    private var total: [String: Any] = [:]
    /// the thread the run is in (thread.started), kept by Codex for a chat's next turn
    private(set) var session = ""

    var seen: [String: [String: Any]] { total.isEmpty ? [:] : ["codex": codexUsage(total)] }

    mutating func feed(_ line: String) -> [StreamUpdate] {
        guard line.hasPrefix("{"),
              let obj = (try? JSONSerialization.jsonObject(with: Data(line.utf8))) as? [String: Any] else { return [] }
        if let type = obj["type"] as? String {
            switch type {
            case "thread.started":
                session = obj["thread_id"] as? String ?? session
            case "turn.started":
                turn = .running
            case "item.started", "item.updated", "item.completed":
                let item = obj["item"] as? [String: Any] ?? [:]
                let kind = item["type"] as? String
                // Send only fixed activity names. Commands, arguments, searches and results stay local.
                if type == "item.started" {
                    switch kind {
                    case "command_execution":
                        if let id = item["id"] as? String { commands.insert(id) }
                        return [.step("Running a command")]
                    case "web_search": return [.step("Searching the web")]
                    case "file_change": return [.step("Editing files")]
                    case "mcp_tool_call" where item["server"] as? String != "creator-toolset": return [.step("Using a tool")]
                    default: break  // the app already reports its own tools
                    }
                }
                if type == "item.completed", kind == "command_execution" {
                    if let id = item["id"] as? String { commands.remove(id) }
                    guard let code = item["exit_code"] as? Int else { return [] }
                    commandFailed = commandFailed || code != 0
                    guard commands.isEmpty else { return [] }
                    defer { commandFailed = false }
                    return [.step(commandFailed ? "Command failed" : "Command finished")]
                }
                guard kind == "agent_message", let said = nonEmpty(item["text"] as? String) else { return [] }
                text = said
                done = true
                return [.text(text)]
            case "turn.completed":
                turn = .completed
                total = obj["usage"] as? [String: Any] ?? total
            case "error":
                error = nonEmpty(obj["message"] as? String) ?? error
            case "turn.failed":
                turn = .failed
                error = nonEmpty((obj["error"] as? [String: Any])?["message"] as? String) ?? error
            default:
                break
            }
            return []
        }
        let msg = obj["msg"] as? [String: Any] ?? [:]
        switch msg["type"] as? String {
        case "agent_message_delta":
            if done { text = "" }
            done = false
            text += msg["delta"] as? String ?? ""
            return [.text(text)]
        case "agent_message":
            text = nonEmpty(msg["message"] as? String) ?? text
            done = true
            return [.text(text)]
        case "task_complete":
            text = nonEmpty(msg["last_agent_message"] as? String) ?? text
            done = true
            return [.text(text)]
        case "token_count":
            total = ((msg["info"] as? [String: Any])?["total_token_usage"] as? [String: Any]) ?? total
        case "error", "stream_error":   // retries come as stream_error; the last one is what failed
            error = nonEmpty(msg["message"] as? String) ?? error
        default:
            break
        }
        return []
    }

    /// The run's result line, as the claude stream's: the answer, or the last error (or stderr) as the failure.
    func result(err: String) -> [String: Any] {
        let usage = codexUsage(total)
        if turn != .failed && turn != .running && !text.isEmpty { return ["is_error": false, "result": text, "usage": usage, "total_cost_usd": 0] }
        let tail = String(err.trimmingCharacters(in: .whitespacesAndNewlines).suffix(500))
        let missing = turn == .running ? "the run ended before the answer was complete" : "no answer"
        let message = !error.isEmpty ? error : (tail.isEmpty ? missing : tail)
        return ["is_error": true, "result": message, "usage": usage, "total_cost_usd": 0]
    }

    private func nonEmpty(_ value: String?) -> String? {
        guard let value, !value.isEmpty else { return nil }
        return value
    }
}

// MARK: Muse Code (`muse serve`, Meta's session protocol)

/// `muse serve`'s flags for one answer (Muse Code 1.4.15): Meta's models on the person's own sign-in, no session log kept, no
/// questions back. With no folder and no web it starts with no built-in tools (the empty preset); otherwise with its shell and
/// its file writes off. Those two are fixed for the host's life, whatever an approval says, so it can read and search but
/// never change a file or run a command. Not seen (no signed-in run here): what Meta's automated reviewer, the default for
/// signed-in sessions, would let through of what is left, the web and any MCP servers the person listed in
/// ~/.config/muse/settings.json (Muse loads those itself, even with the empty preset). A host with no session log can't
/// pick another profile (measured: "an ephemeral host fixes its permission surface"); a question only a person can answer
/// ends the run (MuseStream).
func museArguments(tools: Bool) -> [String] {
    ["serve", "--provider", "meta", "--no-session-log", "--disable-request-user-input"]
        + (tools ? ["--disable-shell", "--disable-write"] : ["--preset", "empty"])
}

/// A UUIDv7 (the time, then random bits): Muse Code refuses any other kind of command or session id.
func uuidV7(_ now: Date = Date()) -> String {
    let ms = UInt64(now.timeIntervalSince1970 * 1000)
    var bytes = (0..<6).map { UInt8(truncatingIfNeeded: ms >> (40 - 8 * UInt64($0))) } + (0..<10).map { _ in UInt8.random(in: 0...255) }
    bytes[6] = bytes[6] & 0x0F | 0x70
    bytes[8] = bytes[8] & 0x3F | 0x80
    var id = ""
    for (i, byte) in bytes.enumerated() {
        if [4, 6, 8, 10].contains(i) { id += "-" }
        id += String(format: "%02x", byte)
    }
    return id
}

/// Muse Code's token counters in the usage shape the rest reads. Its cache counts are part of its input count.
func museUsage(_ t: [String: Int]) -> [String: Any] {
    let read = t["cacheReadTokens"] ?? t["cachedTokens"] ?? 0
    let write = t["cacheWriteTokens"] ?? 0
    return ["input_tokens": max((t["inputTokens"] ?? 0) - read - write, 0), "cache_read_input_tokens": read, "cache_creation_input_tokens": write,
            "output_tokens": t["outputTokens"] ?? 0, "reasoning_tokens": t["reasoningTokens"] ?? 0]
}

/// One `muse serve` run, one line at a time both ways (JSON-RPC 2.0). `opening` is the first line (initialize); each answer
/// brings the next (initialized and session/start, then turn/start), and turn/completed is the result. The answer is the
/// session's last agent message; usage comes from turn/completed, else the session/tokenUsage events added up. A request
/// from Muse to this client (an approval only a person can give, a question) is refused and ends the run: nobody is there
/// to answer it, and the turn would wait for one.
struct MuseStream: RunStream {
    let prompt: String
    let model: String
    let effort: String
    let cwd: String
    let session = uuidV7()
    private(set) var text = ""
    private var message = ""   // the agent message being written
    private var tokens: [String: Int] = [:]
    private var models: [String] = []
    private var nextRpcId = 4
    private(set) var nativeTurn: String?
    private var pendingPage: (rpcId: Int, itemId: String, buffer: String, pages: Int)?
    private var resultDeferred = false
    /// how the turn ended ("completed", "failed", "cancelled"; "" = it never did), Muse's own words, and a closed plan window
    private(set) var terminal = ""
    private(set) var error = ""
    private(set) var kind = ""
    private(set) var resetsAt: Date?
    /// what Muse asked a person for (the tool, command, path or address), when it did
    private(set) var asked = ""

    init(prompt: String, model: String, effort: String, cwd: String) {
        self.prompt = prompt
        self.model = model
        self.effort = effort
        self.cwd = cwd
    }

    var opening: String {
        String(decoding: rpc(1, "initialize", ["clientInfo": ["name": "creator_toolset", "title": "Creator Toolset", "version": appVersion]]), as: UTF8.self)
    }

    var seen: [String: [String: Any]] { tokens.isEmpty ? [:] : ["musecode": museUsage(tokens)] }

    mutating func feed(_ line: String) -> [StreamUpdate] {
        guard line.hasPrefix("{"),
              let obj = (try? JSONSerialization.jsonObject(with: Data(line.utf8))) as? [String: Any] else { return [] }
        let method = obj["method"] as? String
        if let id = obj["id"], let method {
            let params = obj["params"] as? [String: Any] ?? [:]
            let subject = params["subject"] as? [String: Any] ?? [:]
            asked = [params["toolName"], subject["command"], subject["path"], subject["host"]].lazy.compactMap { $0 as? String }.first { !$0.isEmpty } ?? method
            return [.write(jsonLine(["jsonrpc": "2.0", "id": id, "error": ["code": -32601, "message": "this client does not take \(method)"]])), .result]
        }
        if let id = obj["id"] as? Int {
            if let page = pendingPage, page.rpcId == id {
                return handlePageResponse(obj, page: page)
            }
            if id >= 4 {
                return []   // late or superseded item/read response
            }
            if let err = obj["error"] as? [String: Any] {
                error = err["message"] as? String ?? "error \(id)"
                return [.result]
            }
            switch id {
            case 3:
                nativeTurn = (obj["result"] as? [String: Any])?["turnId"] as? String
                return []
            case 1:
                var start: [String: Any] = ["commandId": uuidV7(), "sessionId": session, "workspaceRoot": cwd, "approvalMode": "denyUnmatched"]
                if !model.isEmpty { start["modelId"] = model }
                return [.write(jsonLine(["jsonrpc": "2.0", "method": "initialized"]) + rpc(2, "session/start", start))]
            case 2:
                var turn: [String: Any] = ["commandId": uuidV7(), "sessionId": session, "input": [["type": "text", "text": prompt]]]
                if let e = explicitEffort(effort) { turn["reasoningEffort"] = e }
                return [.write(rpc(3, "turn/start", turn))]
            default:
                return []
            }
        }
        let params = obj["params"] as? [String: Any] ?? [:]
        guard params["sessionId"] as? String == session else { return [] }   // a subagent's or a reminder's own session
        switch method {
        case "turn/started":
            nativeTurn = params["turnId"] as? String ?? nativeTurn
        case "item/started", "item/updated", "item/completed":
            let item = params["item"] as? [String: Any] ?? [:]
            guard item["kind"] as? String == "agentMessage", let id = item["itemId"] as? String else { return [] }
            if id != message {   // a new message: what was said before it is not the answer
                message = id
                text = ""
                pendingPage = nil
            }
            let truncated = item["truncated"] as? Bool == true
            let said = item["text"] as? String ?? ""
            if !truncated {
                if said.count >= text.count { text = said }
                return [.text(text)]
            }
            // Keep accumulated deltas intact; if the server gave a longer prefix, take it, and paginate on completion.
            if said.count > text.count, text.isEmpty || said.hasPrefix(text) { text = said }
            var updates: [StreamUpdate] = [.text(text)]
            if method == "item/completed", pendingPage?.itemId != id {
                let cursor = (item["nextCursor"] as? String).flatMap { $0.isEmpty ? nil : $0 }
                let offset = (item["nextOffset"] as? Int) ?? (item["nextOffset"] as? NSNumber)?.intValue ?? said.utf8.count
                updates.append(.write(requestItemPage(itemId: id, buffer: said, cursor: cursor, offset: offset, pages: 1)))
            }
            return updates
        case "item/delta":
            guard params["itemId"] as? String == message, (params["field"] as? String ?? "text") == "text" else { return [] }
            text += params["delta"] as? String ?? ""
            return [.text(text)]
        case "session/tokenUsage":
            for (key, value) in params["usage"] as? [String: Any] ?? [:] { tokens[key, default: 0] += Int(number(value)) }
            if let id = params["modelId"] as? String, !models.contains(id) { models.append(id) }
        case "turn/completed":
            nativeTurn = nil
            terminal = params["terminal"] as? String ?? "failed"
            let err = params["error"] as? [String: Any]
            error = err?["message"] as? String ?? params["reason"] as? String ?? ""
            kind = err?["kind"] as? String ?? ""
            if let quota = err?["quota"] as? [String: Any] { resetsAt = Date(timeIntervalSince1970: number(quota["resetsAtMs"]) / 1000) }
            if let usage = params["usage"] as? [String: Any] { tokens = usage.mapValues { Int(number($0)) } }   // the turn's own total
            if terminal == "completed", pendingPage != nil {
                resultDeferred = true
                return []
            }
            pendingPage = nil
            resultDeferred = false
            return [.result]
        default:
            break
        }
        return []
    }

    private mutating func requestItemPage(itemId: String, buffer: String, cursor: String?, offset: Int, pages: Int) -> Data {
        let rpcId = nextRpcId
        nextRpcId += 1
        pendingPage = (rpcId: rpcId, itemId: itemId, buffer: buffer, pages: pages)
        var params: [String: Any] = ["sessionId": session, "itemId": itemId, "field": "text"]
        if let cursor {
            params["cursor"] = cursor
        } else {
            params["offset"] = offset
        }
        return rpc(rpcId, "item/read", params)
    }

    private mutating func handlePageResponse(_ obj: [String: Any], page: (rpcId: Int, itemId: String, buffer: String, pages: Int)) -> [StreamUpdate] {
        // If the server doesn't support item/read or errors, keep accumulated deltas and finish cleanly.
        if obj["error"] != nil {
            pendingPage = nil
            if resultDeferred {
                resultDeferred = false
                return [.result]
            }
            return []
        }
        let result = obj["result"] as? [String: Any] ?? [:]
        let itemObj = result["item"] as? [String: Any]
        let chunk = result["text"] as? String ?? itemObj?["text"] as? String ?? ""
        var buffer = page.buffer
        if !chunk.isEmpty {
            if !buffer.isEmpty, chunk.hasPrefix(buffer) {
                buffer = chunk
            } else {
                buffer += chunk
            }
        }
        let nextCursor = (result["nextCursor"] as? String ?? itemObj?["nextCursor"] as? String).flatMap { $0.isEmpty ? nil : $0 }
        let nextOffset = (result["nextOffset"] as? Int) ?? (result["nextOffset"] as? NSNumber)?.intValue
        let hasMoreFlag = (result["hasMore"] as? Bool) ?? (result["truncated"] as? Bool) ?? (itemObj?["truncated"] as? Bool)
        let more = (hasMoreFlag ?? (nextCursor != nil)) && page.pages < 64 && (!chunk.isEmpty || nextCursor != nil || nextOffset != nil)

        var updates: [StreamUpdate] = []
        if page.itemId == message, buffer.count > text.count, text.isEmpty || buffer.hasPrefix(text) {
            text = buffer
            updates.append(.text(text))
        }
        if more {
            let next = requestItemPage(itemId: page.itemId, buffer: buffer, cursor: nextCursor, offset: nextOffset ?? buffer.utf8.count, pages: page.pages + 1)
            updates.append(.write(next))
            return updates
        }
        pendingPage = nil
        if page.itemId == message, buffer.count >= text.count, buffer != text, text.isEmpty || buffer.hasPrefix(text) {
            text = buffer
            updates.append(.text(text))
        }
        if resultDeferred {
            resultDeferred = false
            updates.append(.result)
        }
        return updates
    }

    /// The run's result line, as the claude stream's: the answer, or what went wrong in plain words, Muse's own words after.
    func result(err: String) -> [String: Any] {
        var modelUsage: [String: [String: Any]] = [:]
        for model in models { modelUsage[model] = [:] }
        let ok = terminal == "completed" && !text.isEmpty
        return ["is_error": !ok, "result": ok ? text : failure(err: err), "usage": museUsage(tokens), "modelUsage": modelUsage, "total_cost_usd": 0]
    }

    /// What went wrong, plain words first (the site keeps 300 characters). A closed window ends with "It resets …", where the
    /// site reads the time from, and says "usage limit", which limitFlag reads.
    func failure(err: String) -> String {
        let tail = String(err.trimmingCharacters(in: .whitespacesAndNewlines).suffix(500))
        let said = error.isEmpty ? tail : error
        let saidLine = said.isEmpty ? "" : " Muse Code said: \(said)"
        if let resetsAt {   // Muse's words cut short, so the reset time stays inside the site's 300 characters
            let short = said.count > 150 ? String(said.prefix(150)) + "…" : said
            let words = short.isEmpty ? "" : " Muse Code said: \(short)\(short.hasSuffix(".") ? "" : ".")"
            return "Your Muse Code plan's usage limit is reached.\(words) It resets \(resetsAt.formatted(date: .abbreviated, time: .shortened))."
        }
        if !asked.isEmpty { return "Muse Code stopped: it asked for a yes that nobody here can give (\(String(asked.prefix(200))))." }
        if kind == "authRequired" || error.localizedCaseInsensitiveContains("not logged in") {
            return "Muse Code isn't signed in on this Mac. Sign in to Muse Code, then try again.\(saidLine)"
        }
        switch terminal {
        case "completed": return "Muse Code gave an empty answer."
        case "cancelled": return "Muse Code stopped the answer.\(saidLine)"
        case "": return "Muse Code stopped before it answered.\(saidLine)"
        default: return "Muse Code couldn't answer.\(saidLine)"
        }
    }

    private func rpc(_ id: Int, _ method: String, _ params: [String: Any]) -> Data {
        jsonLine(["jsonrpc": "2.0", "id": id, "method": method, "params": params])
    }
}

// MARK: the Workshop folder and sessions

/// The runner's own folder: `workshop/` (a Workshop session's folder while its Claude session is kept) and `blobs/`
/// (big files, a book in Knowledge, kept by their hash). Under the data folder for the server on this Mac, so it moves
/// with it; under Application Support per site for a remote one.
func relayFolder(for site: URL, localData: URL?) -> URL {
    if let localData { return localData.appendingPathComponent("relay") }
    let name = (site.host ?? "site") + (site.port.map { "-\($0)" } ?? "")
    return appSupport.appendingPathComponent("relay").appendingPathComponent(name)
}

func sha256Hex(_ text: String) -> String {
    SHA256.hash(data: Data(text.utf8)).map { String(format: "%02x", $0) }.joined()
}

/// the Mac relay resolve_blobs: a "sha256:<hex>" file is read from `cache`, or fetched once with `fetch` (checked against
/// its hash) and kept there. Copies unused for 30 days go.
func resolveBlobs(_ files: [String: String], cache: URL, fetch: (String) throws -> String?) throws -> [String: String] {
    let fm = FileManager.default
    var out = files
    for (rel, text) in files where text.hasPrefix("sha256:") {
        let sha = String(text.dropFirst("sha256:".count))
        guard sha.count == 64, sha.allSatisfy({ "0123456789abcdef".contains($0) }) else { throw RelayError(message: "bad file hash for \(rel)") }
        let kept = cache.appendingPathComponent(sha)
        if let have = try? String(contentsOf: kept, encoding: .utf8) {
            try? fm.setAttributes([.modificationDate: Date()], ofItemAtPath: kept.path)
            out[rel] = have
            continue
        }
        guard let got = try fetch(sha), sha256Hex(got) == sha else { throw RelayError(message: "\(rel) could not be fetched from the site") }
        try fm.createDirectory(at: cache, withIntermediateDirectories: true)
        try got.write(to: kept, atomically: true, encoding: .utf8)
        out[rel] = got
    }
    if let names = try? fm.contentsOfDirectory(at: cache, includingPropertiesForKeys: [.contentModificationDateKey]) {
        for f in names where ((try? f.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate ?? Date()) < Date().addingTimeInterval(-30 * 86400) {
            try? fm.removeItem(at: f)
        }
    }
    return out
}

/// the Mac relay sync_folder: make `root` hold the site's folder (path -> text). A changed file is rewritten, one no
/// longer there is deleted (unless `prune` is off: the assistant's own folder keeps what's in it), the rest is left
/// alone. "base64:…" is a file's bytes. A path that would leave `root` is skipped, and no link stays in it: the app never
/// makes one, and one would lead a read outside the folder (measured: an AI's read tool followed a link left in the
/// folder to a file outside) or this sync's own writes there.
func syncFolder(_ root: URL, _ files: [String: String], prune: Bool = true) throws {
    let fm = FileManager.default
    if let walk = fm.enumerator(at: root, includingPropertiesForKeys: [.isSymbolicLinkKey]) {
        for case let item as URL in walk where (try? item.resourceValues(forKeys: [.isSymbolicLinkKey]))?.isSymbolicLink == true {
            try? fm.removeItem(at: item)
        }
    }
    var want: [String: Data] = [:]
    for (rel, text) in files where isSafeRelative(rel) {
        if text.hasPrefix("base64:") {
            if let data = Data(base64Encoded: String(text.dropFirst("base64:".count))) { want[rel] = data }
        } else {
            want[rel] = Data(text.utf8)
        }
    }
    let base = realPath(root.path) + "/"   // /var and /private/var are the same folder: compare resolved paths
    if prune, let walk = fm.enumerator(at: root, includingPropertiesForKeys: [.isRegularFileKey]) {
        for case let file as URL in walk {
            let real = realPath(file.path)
            guard real.hasPrefix(base), (try? file.resourceValues(forKeys: [.isRegularFileKey]))?.isRegularFile == true else { continue }
            if want[String(real.dropFirst(base.count))] == nil { try? fm.removeItem(at: file) }
        }
    }
    for (rel, data) in want {
        let dest = root.appendingPathComponent(rel)
        if (try? Data(contentsOf: dest)) == data { continue }
        try fm.createDirectory(at: dest.deletingLastPathComponent(), withIntermediateDirectories: true)
        try data.write(to: dest)
    }
}

/// A relative path that stays inside the folder: no leading slash, no "..".
func isSafeRelative(_ rel: String) -> Bool {
    !rel.isEmpty && !rel.hasPrefix("/") && !rel.split(separator: "/").contains("..")
}

/// the Mac relay session_dir: a Workshop session's folder, the same path every turn so its Claude session finds its transcript.
func sessionFolder(_ key: String, root: URL) -> URL {
    root.appendingPathComponent(safeName(key)).appendingPathComponent("folder")
}

/// A folder name from any text: letters, digits, _ and - kept, the rest "_", at most 100.
func safeName(_ key: String) -> String {
    String(key.unicodeScalars.map { scalar -> Character in
        let ok = (scalar.value >= 48 && scalar.value <= 57) || (scalar.value >= 65 && scalar.value <= 90)
            || (scalar.value >= 97 && scalar.value <= 122) || scalar == "_" || scalar == "-"
        return ok ? Character(scalar) : "_"
    }.prefix(100))
}

/// the Mac relay prune_sessions: session folders no turn has used for `days` go; the next turn writes them again.
func pruneSessions(root: URL, days: Double = 14, now: Date = Date()) {
    let fm = FileManager.default
    let cut = now.addingTimeInterval(-days * 86400)
    for dir in (try? fm.contentsOfDirectory(at: root, includingPropertiesForKeys: [.contentModificationDateKey])) ?? [] {
        let modified = (try? dir.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate
        if let modified, modified < cut { try? fm.removeItem(at: dir) }
    }
}

