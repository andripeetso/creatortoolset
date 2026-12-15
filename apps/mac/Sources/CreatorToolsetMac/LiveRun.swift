import Foundation

/// Work a chat's AI left running when its reply ended (a background command, a helper agent), as the server is told of it
/// with the reply's last post: the id of its card in the chat, and what the tasks are.
struct BackgroundWork: Equatable {
    let id: String
    let taskIds: [String]
    let tasks: [String]
    let revision: Int

    init(id: String, running: [String: String], revision: Int = 0) {
        self.id = id
        taskIds = running.keys.sorted()
        tasks = taskIds.map { running[$0] ?? "Background work" }
        self.revision = revision
    }

    var body: [String: Any] { ["id": id, "tasks": tasks, "taskIds": taskIds, "revision": revision] }
}

/// A CLI run kept alive past its reply, because its AI left work running in the background. The thread that started
/// the run stays in its read loop (runStream) for as long as the CLI lives; each reply of the chat ("turn") is delivered
/// to the relay job that holds it at the time. Between replies the run is parked: nothing is delivered, the server
/// shows the work as a card, and the run waits for the CLI to start a turn of its own (its work ended) or for the
/// chat's next message, which is written to the same CLI. Ending the reply never ends the work.
final class LiveRun {
    /// One reply's delivery: where its text, steps and permission questions go.
    struct Turn {
        let id = UUID()
        let send: (String) -> Bool
        let step: (String) -> Void
        let ask: AskSite?
        var input: LiveInput? = nil
    }

    /// How a kept run's work ended, as the server is told: it is over (the chat goes on by itself); over, and a reply
    /// has read its result already (the chat is not started for it); it did not finish (the chat is started to pick it
    /// up); or the person stopped it (nothing is started).
    enum Ended: Codable, Equatable {
        case done
        case quiet
        case failed(String)
        case stopped
    }

    /// The server's side of a kept run. `alive`: asked every half minute while the work's card is open, false once the
    /// server no longer wants the work (its card was stopped, the chat is gone). `ended`: the work is over.
    struct Site {
        let alive: (_ work: BackgroundWork) -> Bool
        let ended: (_ id: String, _ how: Ended) -> Void
    }

    typealias End = Result<ClaudeAnswer, Error>

    /// What a reply says when its AI left work running and ended its turn without a word: a reply with no text is a failure to the server.
    static let silentStart = "Working in the background."

    private let cond = NSCondition()
    private let runs: LiveRuns
    private let site: Site
    private var turn: Turn?
    /// how the reply being written is told its end (the first reply: the job that started the run)
    private var waiter: ((End) -> Void)?
    /// the card the server shows for the work, while there is one
    private var episode: BackgroundWork?
    private var registering = false
    /// the CLI is in a turn it started by itself (its work ended)
    private var selfTurn = false
    /// One helper finished. Its automatic turn may run, but the card still belongs to the others.
    private var intermediate = false
    /// A user prompt waiting behind an automatic turn. The CLI must finish that turn first.
    private var queued = 0
    /// the server said the work is not wanted while a reply was being written: the run ends with that reply
    private var unwanted = false
    private var closed = false
    private var session = ""
    /// what a turn nobody heard used: it goes with the next reply's
    private var owed: [String: Any] = [:]
    /// a line to the CLI's stdin, and a note that a reply has just taken the run: set by the run once its process is up
    var write: (Data) -> Void = { _ in }
    var steer: (Data) -> Bool = { _ in false }
    var taken: () -> Void = {}

    init(runs: LiveRuns, site: Site, first: Turn, report: @escaping (End) -> Void) {
        self.runs = runs
        self.site = site
        turn = first
        waiter = report
    }

    private func locked<T>(_ body: () -> T) -> T {
        cond.lock()
        defer { cond.unlock() }
        return body()
    }

    /// The reply being written; nil while the run is parked.
    var current: Turn? { locked { turn } }
    /// No reply is being written, and the run is still up.
    var parked: Bool { locked { turn == nil && !closed && !selfTurn } }
    /// Parked with nothing for the server to show and no turn of the CLI's own under way: nobody would be told when it ends.
    var unheld: Bool { locked { turn == nil && !closed && episode == nil && !selfTurn } }

    /// What two turns used, together (the counts and the cost; the rest as the first has it).
    private static func together(_ a: [String: Any], _ b: [String: Any]) -> [String: Any] {
        guard !a.isEmpty else { return b }
        var sum = a
        for key in ["input", "output", "cache_read", "cache_write"] { sum[key] = Int(number(a[key]) + number(b[key])) }
        sum["cost_usd"] = round4(number(a["cost_usd"]) + number(b["cost_usd"]))
        return sum
    }

    /// A turn ended, with `background` = what the CLI still has running. Its reply is told. A run whose work has a card
    /// in the chat stays up (true): the work is still running, or a reply has just read its result (the caller then
    /// ends the card quietly). False: nothing keeps the run. It is closed here, so no later reply takes it while its
    /// CLI is on its way out.
    func turnEnded(_ end: End, session: String, background: [String: String]) -> Bool {
        cond.lock()
        if !session.isEmpty { self.session = session }
        selfTurn = false
        intermediate = false
        cond.broadcast()
        updateTasksLocked(background)
        var told = end
        if case .success(var answer) = end {
            if waiter == nil {
                owed = Self.together(owed, answer.usage)   // nobody heard this turn: the next reply carries what it used
            } else {
                if !owed.isEmpty {
                    answer.usage = Self.together(answer.usage, owed)
                    owed = [:]
                }
                if !background.isEmpty, episode == nil, !unwanted {
                    episode = BackgroundWork(id: UUID().uuidString.lowercased(), running: background)
                    registering = true
                    answer.background = episode
                    if answer.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { answer.text = Self.silentStart }
                }
                told = .success(answer)
            }
        }
        // a turn that failed (a usage limit) keeps the run too while its work has a card: the work is not lost with the reply
        let stays = (episode != nil || queued > 0) && !unwanted
        let tell = waiter
        let registeringNow = registering
        waiter = nil
        turn = nil
        if !stays { closed = true }
        let key = self.session
        cond.unlock()
        if stays, !key.isEmpty { runs.add(self, session: key) }
        if !stays { runs.remove(self) }
        tell?(told)
        if registeringNow { locked { registering = false } }
        return stays
    }

    private func updateTasksLocked(_ running: [String: String]) {
        guard let old = episode else { return }
        let next = BackgroundWork(id: old.id, running: running, revision: old.revision + 1)
        if old.tasks != next.tasks || old.taskIds != next.taskIds { episode = next }
    }

    func tasksChanged(_ running: [String: String]) {
        locked { updateTasksLocked(running) }
    }

    /// The CLI started a turn of its own: its background work ended. The server is told, ends the card and starts the
    /// chat's next reply, and that reply's job takes the turn. False: nobody took it within `timeout`.
    func woke(timeout: TimeInterval) -> Bool {
        cond.lock()
        guard turn == nil, !closed else { cond.unlock(); return true }
        selfTurn = true
        if let work = episode, !work.taskIds.isEmpty {
            // The CLI already starts its own continuation. Do not close the card, wait for a second
            // request, or make the remaining helpers depend on the delivery of this notification.
            intermediate = true
            cond.unlock()
            return true
        }
        let ended = episode?.id
        episode = nil
        cond.unlock()
        if let ended { site.ended(ended, .done) }
        cond.lock()
        defer { cond.unlock() }
        let deadline = Date().addingTimeInterval(timeout)
        while turn == nil, queued == 0, !closed {
            if !cond.wait(until: deadline) { break }
        }
        return turn != nil
    }

    /// The chat's next reply for this run, from its own job's thread: it becomes the turn being written and this waits
    /// for the turn's end. Its words go to the CLI, except for the reply the server started because the work ended
    /// (`wake`) while the CLI is already in the turn it started for that: nothing is written, the reply carries that
    /// turn. Nil: the run can't take it (it has ended, or a reply is being written), so the caller starts a run of its own.
    func take(_ next: Turn, prompt: Data, wake: Bool = false) -> End? {
        let done = DispatchSemaphore(value: 0)
        var end: End?
        cond.lock()
        // A follow-up is never the recipient of an automatic turn. It can race the wake job,
        // or even be the only one the server sends when the chat is already answering the user.
        if selfTurn && (!wake || intermediate) {
            queued += 1
            cond.broadcast()
            while selfTurn, !closed {
                if !cond.wait(until: Date().addingTimeInterval(aliveEverySeconds)) {
                    cond.unlock()
                    let wanted = next.send("")
                    cond.lock()
                    if !wanted {
                        queued -= 1
                        cond.unlock()
                        return .failure(ClaudeFailure(message: "the site stopped waiting", stopped: true))
                    }
                }
            }
            queued -= 1
        }
        guard !closed, turn == nil else {
            cond.unlock()
            return nil
        }
        taken()   // the quiet of the wait is not this reply's silence
        turn = next
        waiter = {
            end = $0
            done.signal()
        }
        let answering = wake && selfTurn
        cond.broadcast()
        cond.unlock()
        if !answering { write(prompt) }
        next.input?.start { [weak self] id, text in
            guard let self, self.current?.id == next.id else { return false }
            return next.input?.request(id) { self.steer(claudeSteer(id, text)) } ?? false
        }
        done.wait()
        return end
    }

    /// Whether the server still wants the work (true with no card to ask about). Asked while the card is open, with a
    /// reply being written or not: a card nobody speaks for is taken for dead. Not wanted while a reply is being
    /// written: that reply is let finish, and the run ends with it.
    func stillWanted() -> Bool {
        guard let work = locked({ registering ? nil : episode }) else { return true }
        if site.alive(work) { return true }
        return locked {
            // An old poll can return after its card has ended and the next one has opened.
            guard episode?.id == work.id, !closed else { return true }
            unwanted = true
            guard turn != nil else { return false }
            episode = nil
            return true
        }
    }

    /// The work is over without the CLI starting a turn: the card ends. See `Ended`.
    func endWork(_ how: Ended) {
        guard let id = locked({ () -> String? in
            let id = episode?.id
            episode = nil
            return id
        }) else { return }
        site.ended(id, how)
    }

    /// The run is over (its process ended): a reply still being written gets `end`, and no later reply finds the run.
    /// A card still open ends with it: stopped when the person stopped the reply, else failed (the chat is started to pick the work up).
    func close(_ end: End) {
        cond.lock()
        closed = true
        let tell = waiter
        waiter = nil
        turn = nil
        let id = episode?.id
        episode = nil
        cond.broadcast()
        cond.unlock()
        runs.remove(self)
        tell?(end)
        guard let id else { return }
        var stopped = false
        if case .failure(let error) = end, (error as? ClaudeFailure)?.stopped == true { stopped = true }
        site.ended(id, stopped ? .stopped : .failed("The run on this Mac ended"))
    }
}

/// One file per unsent assistant answer. The account token scopes the directory and
/// is never written to it. Only the fixed terminal routes may be replayed.
final class PendingReplies {
    private let directory: URL
    private let lock = NSLock()
    private var ids: Set<String> = []
    private var failures: [String: Int] = [:]

    init(work: URL, base: URL, token: String) {
        directory = work.appendingPathComponent("replies").appendingPathComponent(sha256Hex(base.absoluteString + "\n" + token))
    }

    var active: [String] {
        lock.lock()
        defer { lock.unlock() }
        return Array(ids)
    }

    var refused: [String: Int] {
        lock.lock()
        defer { lock.unlock() }
        return failures
    }

    func start(_ id: String) {
        lock.lock()
        ids.insert(id)
        lock.unlock()
    }

    func record(_ id: String, _ route: String, _ body: [String: Any]) {
        guard UUID(uuidString: id) != nil else { return }
        let fm = FileManager.default
        do {
            let data = try JSONSerialization.data(withJSONObject: ["route": route, "body": body])
            try fm.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
            let tmp = directory.appendingPathComponent(".\(id).writing")
            defer { try? fm.removeItem(at: tmp) }
            guard fm.createFile(atPath: tmp.path, contents: data, attributes: [.posixPermissions: 0o600]) else {
                throw CocoaError(.fileWriteUnknown)
            }
            try fm.moveItem(at: tmp, to: directory.appendingPathComponent(id))
        } catch {
            AppLog.write("relay: could not save an outgoing answer for relaunch, retrying while the app runs")
        }
    }

    /// When the service cannot accept the full answer, keep a readable copy on
    /// this computer. The short delivery notice can safely be retried.
    func saveOversizedAnswer(_ id: String, text: String) -> URL? {
        guard UUID(uuidString: id) != nil, !text.isEmpty else { return nil }
        let file = directory.appendingPathComponent(id + ".txt")
        do {
            try Data(text.utf8).write(to: file, options: .atomic)
            return file
        } catch { return nil }
    }

    func acknowledge(_ id: String, _ status: Int?) {
        guard let status else { return }
        let retired = (200..<300).contains(status) || status == 404
        let refused = (400..<500).contains(status) && ![401, 408, 429].contains(status)
        guard retired || refused else { return }
        lock.lock()
        ids.remove(id)
        failures[id] = retired ? nil : status
        lock.unlock()
        guard retired else { return }
        if UUID(uuidString: id) != nil { try? FileManager.default.removeItem(at: directory.appendingPathComponent(id)) }
    }

    func restore(_ send: (String, String, [String: Any]) -> Void) {
        for file in (try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)) ?? [] {
            let id = file.lastPathComponent
            guard UUID(uuidString: id) != nil, let data = try? Data(contentsOf: file),
                  let saved = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
                  let route = saved["route"] as? String, route == "done" || route == "fail",
                  let body = saved["body"] as? [String: Any] else { continue }
            start(id)
            send(id, route, body)
        }
    }
}

/// One terminal event per card. Retain it through a network outage or relaunch, scoped to the
/// same server and sign-in. Only an acknowledgement or a removed card retires the event.
final class BackgroundCompletions {
    private let directory: URL
    private let lock = NSLock()
    private var pending: [String: LiveRun.Ended] = [:]
    private var sending: Set<String> = []

    init(work: URL, base: URL, token: String) {
        directory = work.appendingPathComponent("background").appendingPathComponent(sha256Hex(base.absoluteString + "\n" + token))
        for file in (try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)) ?? [] {
            guard UUID(uuidString: file.lastPathComponent) != nil, let data = try? Data(contentsOf: file),
                  let how = try? JSONDecoder().decode(LiveRun.Ended.self, from: data) else { continue }
            pending[file.lastPathComponent] = how
        }
    }

    func record(_ id: String, _ how: LiveRun.Ended) {
        lock.lock()
        defer { lock.unlock() }
        guard pending[id] == nil else { return }
        pending[id] = how
        do {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
            try JSONEncoder().encode(how).write(to: directory.appendingPathComponent(id), options: .atomic)
        } catch {
            AppLog.write("relay: could not save a completion for the next launch, retrying it while the app runs")
        }
    }

    func deliver(_ post: (String, [String: Any]) -> Int?) {
        lock.lock()
        let batch = pending.filter { !sending.contains($0.key) }
        sending.formUnion(batch.keys)
        lock.unlock()
        for (id, how) in batch {
            var body: [String: Any] = ["eventId": id]
            switch how {
            case .done: break
            case .quiet: body["quiet"] = true
            case .failed(let why): body["error"] = why
            case .stopped: body["stopped"] = true
            }
            let code = post(id, body)
            lock.lock()
            sending.remove(id)
            if let code, (200..<300).contains(code) || code == 404 {
                pending.removeValue(forKey: id)
                try? FileManager.default.removeItem(at: directory.appendingPathComponent(id))
            }
            lock.unlock()
        }
    }
}

/// The runs a relay keeps alive, by their CLI session id: the chat's next reply names the session it resumes.
final class LiveRuns {
    private let lock = NSLock()
    private var runs: [String: LiveRun] = [:]

    func add(_ run: LiveRun, session: String) {
        lock.lock()
        runs[session] = run
        lock.unlock()
    }

    func remove(_ run: LiveRun) {
        lock.lock()
        runs = runs.filter { $0.value !== run }
        lock.unlock()
    }

    func find(_ session: String) -> LiveRun? {
        lock.lock()
        defer { lock.unlock() }
        return session.isEmpty ? nil : runs[session]
    }

    /// The kept run a reply goes to: Claude's, by the session the reply resumes. Whether the reply may ask permission
    /// questions does not matter (a reply the app starts by itself may not, and is the one a run waits for); a branched
    /// chat reopens the session as a new one, so it never takes the run.
    func run(for request: RelayRequest, _ options: RelayOptions) -> LiveRun? {
        options.driver == "claude" && !request.fork ? find(options.resume) : nil
    }
}
