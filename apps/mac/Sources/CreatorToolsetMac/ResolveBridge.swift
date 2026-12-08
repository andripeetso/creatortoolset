// The Resolve bridge: opens an edit's OTIO draft in DaVinci Resolve as a new timeline, through Resolve's own script
// runner (fuscript, Lua: no Python). Open in Resolve on a draft (Editors.swift) starts a closed Resolve and waits for it
// (untilOpen). The device step is off until Resolve is installed (Logic.swift resolveScriptRunner), and the
// server hands it the resolve step only while the account has a Resolve pack (api/devices.ts). Protocol: the request
// goes to the script as environment variables; the script prints one line on stdout, "ok<TAB>timeline" or
// "error<TAB>why". A run that does not answer in time is stopped (Resolve hangs when no project is open).
import Foundation

struct ResolveRequest: Equatable {
    /// The draft to open: an .otio file on this Mac.
    let otioPath: String
    /// The timeline's name. A name Resolve already has gets " (2)", " (3)"…, so no timeline is replaced.
    let name: String
    /// The edit's own Resolve project, by name: loaded, or made when it doesn't exist. The project open before is saved
    /// first (its contents are not changed); the edit's project is then the open one.
    let project: String
    /// Where the draft's media is, for clips Resolve can't find in its pool (the folder the .otio's files sit in).
    var mediaFolder: String? = nil
    /// The draft's frame rate and frame size. A project made here takes them (Resolve fixes a project's size when it is
    /// made); nil leaves Resolve's own settings.
    var frameRate: String? = nil
    var width: Int? = nil
    var height: Int? = nil

    var environment: [String: String] {
        ["CT_RESOLVE_OTIO": otioPath, "CT_RESOLVE_NAME": name, "CT_RESOLVE_PROJECT": project,
         "CT_RESOLVE_MEDIA": mediaFolder ?? "", "CT_RESOLVE_FPS": frameRate ?? "",
         "CT_RESOLVE_WIDTH": width.map(String.init) ?? "", "CT_RESOLVE_HEIGHT": height.map(String.init) ?? ""]
    }
}

/// The draft's timeline taken back from Resolve after the person changed it there: the one Open in Resolve made (by its
/// name, or "name (2)"… when Resolve numbered it), written as OTIO for the server's next round (api/editor/sent-back.ts).
struct ResolveTakeBack: Equatable {
    let name: String
    let project: String
    let outPath: String

    var environment: [String: String] { ["CT_RESOLVE_NAME": name, "CT_RESOLVE_PROJECT": project, "CT_RESOLVE_OUT": outPath] }
}

enum ResolveReply: Equatable {
    case opened(timeline: String)
    case failed(String)

    /// How the script's answer starts when Resolve has not loaded (or takes no scripts).
    static let notOpen = "Resolve isn't open"

    /// The script's last answer line; nil when it printed none (Resolve crashed or never answered).
    static func parse(_ output: String) -> ResolveReply? {
        for line in output.split(whereSeparator: \.isNewline).reversed() {
            if line.hasPrefix("ok\t") { return .opened(timeline: String(line.dropFirst(3))) }
            if line.hasPrefix("error\t") { return .failed(String(line.dropFirst(6))) }
        }
        return nil
    }
}

enum ResolveBridgeError: Error, Equatable {
    case notInstalled
    case timedOut
    case noReply(status: Int32)
}

enum ResolveBridge {
    /// Long enough for a big draft to import; a run past it is stopped.
    static let defaultTimeout: TimeInterval = 120

    /// Resolve's script runner on this Mac, or nil when Resolve isn't installed (the helper stays off).
    static var runner: URL? {
        resolveScriptRunner(exists: { FileManager.default.isExecutableFile(atPath: $0) }).map { URL(fileURLWithPath: $0) }
    }

    /// Opens the draft in the installed Resolve.
    static func open(_ request: ResolveRequest, timeout: TimeInterval = defaultTimeout) async throws -> ResolveReply {
        guard let runner else { throw ResolveBridgeError.notInstalled }
        return try await run(request, runner: runner, timeout: timeout)
    }

    /// The first answer that is not "Resolve isn't open", trying again every `pause` seconds for up to `waiting` seconds:
    /// a Resolve just started takes scripts only once it has loaded. Its last answer when the time is up.
    static func untilOpen(waiting: TimeInterval, pause: TimeInterval = 3,
                          _ attempt: () async throws -> ResolveReply) async throws -> ResolveReply {
        let deadline = Date().addingTimeInterval(waiting)
        while true {
            let reply = try await attempt()
            guard case .failed(let why) = reply, why.hasPrefix(ResolveReply.notOpen), Date() < deadline else { return reply }
            try await Task.sleep(nanoseconds: UInt64(pause * 1_000_000_000))
        }
    }

    /// Runs the open script with `runner` (Resolve's fuscript, or a fake in the tests) and reads its answer.
    static func run(_ request: ResolveRequest, runner: URL, timeout: TimeInterval) async throws -> ResolveReply {
        try await run(script: openDraftScript, environment: request.environment, runner: runner, timeout: timeout)
    }

    /// Runs the take-back script: the draft's timeline as Resolve has it now, written as OTIO to `request.outPath`.
    static func run(_ request: ResolveTakeBack, runner: URL, timeout: TimeInterval) async throws -> ResolveReply {
        try await run(script: takeBackScript, environment: request.environment, runner: runner, timeout: timeout)
    }

    private static func run(script text: String, environment: [String: String], runner: URL, timeout: TimeInterval) async throws -> ResolveReply {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("resolve-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let script = dir.appendingPathComponent("resolve.lua")
        try text.write(to: script, atomically: true, encoding: .utf8)

        let env = ProcessInfo.processInfo.environment.merging(environment) { _, new in new }
        let (pid, readFD) = try spawnInOwnGroup(executable: runner.path, arguments: ["-l", "lua", script.path], environment: env)
        let (output, status) = try await collectOutput(pid: pid, readFD: readFD, timeout: timeout)
        guard let reply = ResolveReply.parse(String(decoding: output, as: UTF8.self)) else {
            throw ResolveBridgeError.noReply(status: status)
        }
        return reply
    }

    /// Spawns `executable` in its own process group (`pgid == pid`) with stdout connected to a non-blocking pipe
    /// and stdin/stderr redirected to `/dev/null`, so a timeout can terminate both the child and any descendants.
    private static func spawnInOwnGroup(executable: String, arguments: [String], environment: [String: String]) throws -> (pid_t, Int32) {
        var fds: [Int32] = [-1, -1]
        guard pipe(&fds) == 0 else { throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno)) }
        let readFD = fds[0]
        let writeFD = fds[1]
        _ = fcntl(readFD, F_SETFD, FD_CLOEXEC)
        _ = fcntl(writeFD, F_SETFD, FD_CLOEXEC)
        _ = fcntl(readFD, F_SETFL, O_NONBLOCK)

        var actions: posix_spawn_file_actions_t?
        posix_spawn_file_actions_init(&actions)
        defer { posix_spawn_file_actions_destroy(&actions) }
        posix_spawn_file_actions_addopen(&actions, STDIN_FILENO, "/dev/null", O_RDONLY, 0)
        posix_spawn_file_actions_adddup2(&actions, writeFD, STDOUT_FILENO)
        posix_spawn_file_actions_addopen(&actions, STDERR_FILENO, "/dev/null", O_WRONLY, 0)

        var attr: posix_spawnattr_t?
        posix_spawnattr_init(&attr)
        defer { posix_spawnattr_destroy(&attr) }
        posix_spawnattr_setflags(&attr, Int16(POSIX_SPAWN_SETPGROUP | POSIX_SPAWN_CLOEXEC_DEFAULT))
        posix_spawnattr_setpgroup(&attr, 0)

        var argv: [UnsafeMutablePointer<CChar>?] = ([executable] + arguments).map { strdup($0) } + [nil]
        defer { for ptr in argv where ptr != nil { free(ptr) } }
        var envp: [UnsafeMutablePointer<CChar>?] = environment.map { strdup("\($0.key)=\($0.value)") } + [nil]
        defer { for ptr in envp where ptr != nil { free(ptr) } }

        var pid: pid_t = 0
        let rc = posix_spawn(&pid, executable, &actions, &attr, &argv, &envp)
        close(writeFD)
        guard rc == 0 else {
            close(readFD)
            throw NSError(domain: NSPOSIXErrorDomain, code: Int(rc))
        }
        return (pid, readFD)
    }

    /// Reads stdout from `readFD` until EOF and `pid` exits, or aborts immediately on `timeout` by closing the
    /// read pipe and terminating the child's entire process group (`-pid`).
    private static func collectOutput(pid: pid_t, readFD: Int32, timeout: TimeInterval) async throws -> (Data, Int32) {
        try await withCheckedThrowingContinuation { continuation in
            let q = DispatchQueue(label: "com.creatortoolset.resolve.run")
            var output = Data()
            var eof = false
            var exitStatus: Int32?
            var done = false
            let reaped = Flag()

            let readSource = DispatchSource.makeReadSource(fileDescriptor: readFD, queue: q)
            var timer: DispatchWorkItem?

            func finish(_ result: Result<(Data, Int32), Error>) {
                guard !done else { return }
                done = true
                timer?.cancel()
                timer = nil
                if !readSource.isCancelled { readSource.cancel() }
                continuation.resume(with: result)
            }

            readSource.setCancelHandler {
                close(readFD)
            }

            readSource.setEventHandler {
                var buf = [UInt8](repeating: 0, count: 4096)
                while true {
                    let n = read(readFD, &buf, buf.count)
                    if n > 0 {
                        output.append(buf, count: n)
                    } else if n == 0 {
                        eof = true
                        if !readSource.isCancelled { readSource.cancel() }
                        if let status = exitStatus { finish(.success((output, status))) }
                        return
                    } else if errno == EINTR {
                        continue
                    } else if errno == EAGAIN || errno == EWOULDBLOCK {
                        return
                    } else {
                        eof = true
                        if !readSource.isCancelled { readSource.cancel() }
                        if let status = exitStatus { finish(.success((output, status))) }
                        return
                    }
                }
            }

            let work = DispatchWorkItem {
                guard !done else { return }
                _ = kill(-pid, SIGTERM)
                DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + 0.2) {
                    if !reaped.value || kill(-pid, 0) == 0 {
                        _ = kill(-pid, SIGKILL)
                    }
                }
                finish(.failure(ResolveBridgeError.timedOut))
            }
            timer = work
            q.asyncAfter(deadline: .now() + timeout, execute: work)
            readSource.resume()

            DispatchQueue.global(qos: .utility).async {
                var raw: Int32 = 0
                while waitpid(pid, &raw, 0) == -1 && errno == EINTR {}
                reaped.set()
                let status: Int32 = (raw & 0x7f) == 0 ? ((raw >> 8) & 0xff) : (raw & 0x7f)
                q.async {
                    exitStatus = status
                    if eof { finish(.success((output, status))) }
                }
            }
        }
    }
}

/// A flag set from the timer's thread and read after the run.
private final class Flag: @unchecked Sendable {
    private let lock = NSLock()
    private var on = false
    func set() { lock.lock(); on = true; lock.unlock() }
    var value: Bool { lock.lock(); defer { lock.unlock() }; return on }
}

/// The script Resolve runs (Resolve's own Lua API, as its bundled examples use it). It only ever adds a timeline to the
/// edit's project: a name taken is numbered, and no other timeline is changed. Clips missing from the pool are looked
/// for in the media folder. The project keeps its bins tidy: the timeline in Timelines, the draft's earlier imports moved
/// to Timelines/Earlier cuts, the footage the import added in Footage (ResolveBridgeTests runs it against a fake Resolve).
let openDraftScript = """
-- Opens one OTIO draft in DaVinci Resolve as a new timeline of the edit's project. Inputs: the environment variables
-- CT_RESOLVE_OTIO (the .otio file), CT_RESOLVE_NAME (the timeline's name), CT_RESOLVE_PROJECT (the project's name) and
-- CT_RESOLVE_MEDIA (optional: the folder the draft's media is in). Prints one answer line.
resolve = Resolve()
if not resolve then print("error\\tResolve isn't open, or external scripting is off: Preferences -> System -> General -> External scripting: Local") return end
local otio = os.getenv("CT_RESOLVE_OTIO")
local name = os.getenv("CT_RESOLVE_NAME") or "Draft"
local wanted = os.getenv("CT_RESOLVE_PROJECT") or ""
local media = os.getenv("CT_RESOLVE_MEDIA") or ""
if not otio or otio == "" then print("error\\tno draft file given") return end
local pm = resolve:GetProjectManager()
-- the edit's project is loaded, or made; whatever project was open is saved first, then the edit's project is open
local project = nil
local current = pm:GetCurrentProject()
if wanted == "" then
  project = current
elseif current and current:GetName() == wanted then
  project = current
else
  if current then pm:SaveProject() end
  project = pm:LoadProject(wanted)
  if not project then
    project = pm:CreateProject(wanted)
    local fps, w, h = os.getenv("CT_RESOLVE_FPS") or "", os.getenv("CT_RESOLVE_WIDTH") or "", os.getenv("CT_RESOLVE_HEIGHT") or ""
    if project and fps ~= "" then
      project:SetSetting("timelineFrameRate", fps)
      project:SetSetting("timelinePlaybackFrameRate", fps)
    end
    if project and w ~= "" and h ~= "" then
      project:SetSetting("timelineResolutionWidth", w)
      project:SetSetting("timelineResolutionHeight", h)
    end
  end
end
if not project then print("error\\tResolve wouldn't open or make the project " .. wanted) return end
local taken = {}
for i = 1, project:GetTimelineCount() do taken[project:GetTimelineByIndex(i):GetName()] = true end
local title, k = name, 1
while taken[title] do k = k + 1; title = name .. " (" .. k .. ")" end
local pool = project:GetMediaPool()
-- the project's bins: Timelines (this import, the draft's earlier imports in Timelines/Earlier cuts) and Footage
local function bin(parent, wanted)
  for _, f in pairs(parent:GetSubFolderList() or {}) do if f:GetName() == wanted then return f end end
  return pool:AddSubFolder(parent, wanted)
end
local was = pool:GetCurrentFolder()
local root = pool:GetRootFolder()
local timelines = root and bin(root, "Timelines")
-- the clips the bin holds before the import, by id: only what the import adds is moved (the person's own stay put)
local function uid(c) local ok, id = pcall(function() return c:GetUniqueId() end); return ok and id or nil end
local before = {}
if timelines then
  pool:SetCurrentFolder(timelines)
  for _, c in pairs(timelines:GetClipList() or {}) do local id = uid(c); if id then before[id] = true end end
end
local options = { timelineName = title, importSourceClips = true }
if media ~= "" then options.sourceClipsPath = media end
local timeline = pool:ImportTimelineFromFile(otio, options)
if not timeline then
  if was then pool:SetCurrentFolder(was) end
  print("error\\tResolve refused " .. otio) return
end
project:SetCurrentTimeline(timeline)
if timelines then
  -- the clips the import added land beside the timeline: footage goes to Footage; the draft's earlier imports (its
  -- name, or its name numbered) go to Earlier cuts. A clip whose id can't be read stays where it is. Nothing is deleted.
  local older, footage = {}, {}
  for _, c in pairs(timelines:GetClipList() or {}) do
    local id, n = uid(c), c:GetName()
    if id and not before[id] then
      if n ~= title then footage[#footage + 1] = c end
    elseif id then
      local kind = c:GetClipProperty("Type")
      if type(kind) == "table" then kind = kind.Type end
      if kind == "Timeline" and n ~= title and (n == name or n:sub(1, #name + 2) == name .. " (" and n:sub(#name + 3):match("^%d+%)$")) then older[#older + 1] = c end
    end
  end
  if #older > 0 then local earlier = bin(timelines, "Earlier cuts"); if earlier then pool:MoveClips(older, earlier) end end
  if #footage > 0 then local f = bin(root, "Footage"); if f then pool:MoveClips(footage, f) end end
end
if was then pool:SetCurrentFolder(was) end
pm:SaveProject()
print("ok\\t" .. title)
"""

/// The take-back script: the edit's project (loaded when another is open, which is saved first), then the timeline open
/// now when it is the draft's, else the newest of the draft's (its name, or its name numbered), exported as OTIO. Nothing in
/// Resolve is changed.
private let takeBackScript = """
-- Writes the draft's timeline as Resolve has it now to CT_RESOLVE_OUT (OTIO). Inputs: CT_RESOLVE_NAME (the name Open in
-- Resolve gave it), CT_RESOLVE_PROJECT (the edit's project). Prints one answer line.
resolve = Resolve()
if not resolve then print("error\\tResolve isn't open, or external scripting is off: Preferences -> System -> General -> External scripting: Local") return end
local name = os.getenv("CT_RESOLVE_NAME") or "Draft"
local wanted = os.getenv("CT_RESOLVE_PROJECT") or ""
local out = os.getenv("CT_RESOLVE_OUT") or ""
if out == "" then print("error\\tno file to write") return end
local pm = resolve:GetProjectManager()
local project = pm:GetCurrentProject()
if wanted ~= "" and not (project and project:GetName() == wanted) then
  if project then pm:SaveProject() end
  project = pm:LoadProject(wanted)
end
if not project then print("error\\tResolve has no project " .. wanted .. ": open the draft in Resolve first") return end
-- 1 for the name itself, k for "name (k)", nil for any other timeline
local function number(t)
  local n = t:GetName()
  if n == name then return 1 end
  if n:sub(1, #name + 2) == name .. " (" then return tonumber(n:sub(#name + 3):match("^(%d+)%)$")) end
  return nil
end
local timeline = project:GetCurrentTimeline()
if not (timeline and number(timeline)) then
  timeline = nil
  local best = 0
  for i = 1, project:GetTimelineCount() do
    local t = project:GetTimelineByIndex(i)
    local k = number(t)
    if k and k >= best then best, timeline = k, t end
  end
end
if not timeline then print("error\\tResolve's project " .. project:GetName() .. " has no timeline " .. name .. ": open the draft in Resolve first") return end
if not resolve.EXPORT_OTIO or not timeline:Export(out, resolve.EXPORT_OTIO) then print("error\\tResolve wouldn't write " .. timeline:GetName() .. " as OTIO (it needs Resolve 18.5 or newer)") return end
print("ok\\t" .. timeline:GetName())
"""
