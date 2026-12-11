import Foundation

/// Work a chat's AI left running when its reply ended (a background command, a helper agent), as the server is told of it
/// with the reply's last post: the id of its card in the chat, and what the tasks are.
struct BackgroundWork: Equatable {
    let id: String
    let tasks: [String]
}

/// A CLI run kept alive past its reply, because its AI left work running in the background. The thread that started
/// the run stays in its read loop (runStream) for as long as the CLI lives; each reply of the chat ("turn") is delivered
/// to the relay job that holds it at the time. Between replies the run is parked: nothing is delivered, the server
/// shows the work as a card, and the run waits for the CLI to start a turn of its own (its work ended) or for the
/// chat's next message, which is written to the same CLI. Ending the reply never ends the work.
final class LiveRun {
    /// One reply's delivery: where its text, steps and permission questions go.
    struct Turn {
        let send: (String) -> Bool
        let step: (String) -> Void
        let ask: AskSite?
    }

    /// What the server says of a parked run's work: it is still wanted; it gave the work up (this Mac was silent too
    /// long, asleep: the card has failed and the chat is being started to pick the work up, in this same run); or the
    /// work is not wanted any more (its card was stopped, the chat is gone).
    enum Wanted { case yes, lost, no }

    /// The server's side of a parked run. `alive`: asked every half minute. `ended`: the work is over; `failed` says
    /// why it did not finish, `quiet` that a reply has already read its result, so the chat is not started again for it.
    struct Site {
        let alive: (_ id: String) -> Wanted
        let ended: (_ id: String, _ failed: String?, _ quiet: Bool) -> Void
    }

    typealias End = Result<ClaudeAnswer, Error>

    private let cond = NSCondition()
    private let runs: LiveRuns
    private let site: Site
    private var turn: Turn?
    /// how the reply being written is told its end (the first reply: the job that started the run)
    private var waiter: ((End) -> Void)?
    /// the card the server shows for the work, while there is one
    private var episode: String?
    /// the CLI has started a turn of its own and waits for the reply that carries it
    private var wantsTaker = false
    private var closed = false
    private var session = ""
    /// a line to the CLI's stdin: set by the run once its process is up
    var write: (Data) -> Void = { _ in }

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
    var parked: Bool { locked { turn == nil && !closed } }
    /// Parked with nothing for the server to show: no card, so nobody would be told when it ends.
    var unheld: Bool { locked { turn == nil && !closed && episode == nil && !wantsTaker } }

    /// A turn ended, with `background` = what the CLI still has running. Its reply is told; a run with work still
    /// running, or whose card is still open, stays up (true). False: nothing keeps it, the caller closes it.
    func turnEnded(_ end: End, session: String, background: [String]) -> Bool {
        cond.lock()
        if !session.isEmpty { self.session = session }
        var told = end
        var stays = false
        if case .success(var answer) = end {
            if !background.isEmpty, episode == nil {
                let id = UUID().uuidString.lowercased()
                episode = id
                answer.background = BackgroundWork(id: id, tasks: background)
                told = .success(answer)
            }
            stays = episode != nil
        }
        let tell = waiter
        waiter = nil
        turn = nil
        let key = self.session
        cond.unlock()
        if stays, !key.isEmpty { runs.add(self, session: key) }
        tell?(told)
        return stays
    }

    /// The CLI started a turn of its own: its background work ended. The server is told, ends the card and starts the
    /// chat's next reply, and that reply's job takes the turn. False: nobody took it within `timeout`.
    func woke(timeout: TimeInterval) -> Bool {
        cond.lock()
        let ended = episode
        episode = nil
        wantsTaker = true
        cond.unlock()
        if let ended { site.ended(ended, nil, false) }
        cond.lock()
        defer { cond.unlock() }
        let deadline = Date().addingTimeInterval(ended == nil ? 0 : timeout)
        while turn == nil, !closed {
            if !cond.wait(until: deadline) { break }
        }
        wantsTaker = false
        return turn != nil
    }

    /// The chat's next reply for this run, from its own job's thread: it becomes the turn being written, its words go
    /// to the CLI (unless the CLI already started the turn by itself), and this waits for the turn's end. Nil: the run
    /// can't take it (it has ended, or a reply is being written), so the caller starts a run of its own.
    func take(_ next: Turn, prompt: Data) -> End? {
        let done = DispatchSemaphore(value: 0)
        var end: End?
        cond.lock()
        guard !closed, turn == nil else {
            cond.unlock()
            return nil
        }
        turn = next
        waiter = {
            end = $0
            done.signal()
        }
        let answering = wantsTaker
        cond.broadcast()
        cond.unlock()
        if !answering { write(prompt) }
        done.wait()
        return end
    }

    /// While parked: whether the server still wants the work (true with no card to ask about). A card the server gave
    /// up is forgotten: the run stays for the reply that picks the work up, which gets a card of its own.
    func stillWanted() -> Bool {
        guard let id = locked({ turn == nil ? episode : nil }) else { return true }
        switch site.alive(id) {
        case .yes: return true
        case .no: return false
        case .lost:
            locked { if episode == id { episode = nil } }
            return true
        }
    }

    /// The work is over without the CLI starting a turn: the card ends. See `Site.ended`.
    func endWork(failed: String? = nil, quiet: Bool = false) {
        guard let id = locked({ () -> String? in
            let id = episode
            episode = nil
            return id
        }) else { return }
        site.ended(id, failed, quiet)
    }

    /// The run is over (its process ended): a reply still being written gets `end`, the card fails, and no later reply finds the run.
    func close(_ end: End) {
        cond.lock()
        closed = true
        let tell = waiter
        waiter = nil
        turn = nil
        let id = episode
        episode = nil
        cond.broadcast()
        cond.unlock()
        runs.remove(self)
        tell?(end)
        if let id { site.ended(id, "The run on this Mac ended", false) }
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
}
