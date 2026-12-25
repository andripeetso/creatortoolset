// This Mac as a device (contracts/providers.ts): it pairs with the signed-in account once, keeps its
// device token in the Keychain, long-polls the site for jobs whose provider runs here, runs each
// with the CLI for its driver (ClaudeRun.swift) and posts the answer back. The same bodies as the Mac relay, on
// /api/devices/relay/* with `Authorization: Bearer <device token>`.
import CreatorToolsetShared
import Foundation
import Security

/// One HTTP answer: the status and its body.
struct DeviceReply {
    let status: Int
    let data: Data
}

enum DeviceError: LocalizedError {
    case network(String)
    case revoked

    var errorDescription: String? {
        switch self {
        case .network(let why): return "the site can't be reached (\(why))"
        case .revoked: return "this Mac was removed from the account"
        }
    }
}

/// The site's device routes with the device token. A 401 means the token was revoked: `onRevoked` runs once.
final class DeviceAPI {
    let base: URL
    let token: String
    var onRevoked: (() -> Void)?
    private let lock = NSLock()
    private var revokedOnce = false

    init(base: URL, token: String) {
        self.base = base
        self.token = token
    }

    /// A POST with the token. `tries` retries network blips and 5xx answers with a backoff (the Mac relay Site.call).
    func call(_ method: String = "POST", _ path: String, _ body: [String: Any]? = nil, tries: Int = 1, timeout: TimeInterval = 60) throws -> DeviceReply {
        try send(method, path, type: "application/json", body: try JSONSerialization.data(withJSONObject: body ?? [:]), tries: tries, timeout: timeout)
    }

    /// A GET with the token and no body (the cards of an editor step).
    func get(_ path: String, tries: Int = 1, timeout: TimeInterval = 60) throws -> DeviceReply {
        try send("GET", path, type: nil, body: nil, tries: tries, timeout: timeout)
    }

    /// A multipart POST with the token (a card's clip and stills).
    func upload(_ path: String, _ parts: [FormPart], tries: Int = 1, timeout: TimeInterval = 120) throws -> DeviceReply {
        let boundary = "ct-\(UUID().uuidString)"
        return try send("POST", path, type: "multipart/form-data; boundary=\(boundary)", body: multipartBody(parts, boundary: boundary), tries: tries, timeout: timeout)
    }

    /// A GET with the token whose body goes to `file` (a video too big to hold in memory). The status, or a network error.
    func download(_ path: String, to file: URL, timeout: TimeInterval = 600) throws -> Int {
        var request = URLRequest(url: URL(string: path, relativeTo: base) ?? base)
        request.timeoutInterval = timeout
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue("CreatorToolsetMac/\(appVersion)", forHTTPHeaderField: "User-Agent")
        let done = DispatchSemaphore(value: 0)
        let box = Box<(Int?, Error?)>()
        URLSession.shared.downloadTask(with: request) { temp, response, error in
            let status = (response as? HTTPURLResponse)?.statusCode
            if let temp, status == 200 {
                try? FileManager.default.removeItem(at: file)
                do { try FileManager.default.moveItem(at: temp, to: file) } catch { box.value = (nil, error); done.signal(); return }
            }
            box.value = (status, error)
            done.signal()
        }.resume()
        done.wait()
        if let error = box.value?.1 { throw DeviceError.network(error.localizedDescription) }
        let status = box.value?.0 ?? 0
        if status == 401 { revoke() }
        return status
    }

    /// A POST with the token whose body is `file`, streamed from disk (a covered video).
    func uploadFile(_ path: String, file: URL, type: String, timeout: TimeInterval = 1800) throws -> DeviceReply {
        var request = URLRequest(url: URL(string: path, relativeTo: base) ?? base)
        request.httpMethod = "POST"
        request.timeoutInterval = timeout
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue(type, forHTTPHeaderField: "Content-Type")
        request.setValue("CreatorToolsetMac/\(appVersion)", forHTTPHeaderField: "User-Agent")
        let done = DispatchSemaphore(value: 0)
        let box = Box<(Data?, Int?, Error?)>()
        URLSession.shared.uploadTask(with: request, fromFile: file) { data, response, error in
            box.value = (data, (response as? HTTPURLResponse)?.statusCode, error)
            done.signal()
        }.resume()
        done.wait()
        if let error = box.value?.2 { throw DeviceError.network(error.localizedDescription) }
        let status = box.value?.1 ?? 0
        if status == 401 { revoke() }
        return DeviceReply(status: status, data: box.value?.0 ?? Data())
    }

    private func send(_ method: String, _ path: String, type: String?, body: Data?, tries: Int, timeout: TimeInterval) throws -> DeviceReply {
        var last = "no answer"
        for attempt in 0..<max(tries, 1) {
            var request = URLRequest(url: URL(string: path, relativeTo: base) ?? base)
            request.httpMethod = method
            request.timeoutInterval = timeout
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
            if let type { request.setValue(type, forHTTPHeaderField: "Content-Type") }
            request.setValue("CreatorToolsetMac/\(appVersion)", forHTTPHeaderField: "User-Agent")
            request.httpBody = body
            let answer = synchronousData(request)
            if let error = answer.error {
                last = error.localizedDescription
            } else if let code = answer.status {
                if code == 401 {
                    revoke()
                    return DeviceReply(status: code, data: answer.data)
                }
                if code < 500 || attempt == tries - 1 { return DeviceReply(status: code, data: answer.data) }
                last = "HTTP \(code)"
            }
            if attempt < tries - 1 { Thread.sleep(forTimeInterval: min(60, pow(2, Double(attempt)) * 3)) }
        }
        throw DeviceError.network(last)
    }

    private func revoke() {
        lock.lock()
        let first = !revokedOnce
        revokedOnce = true
        lock.unlock()
        if first { onRevoked?() }
    }

    private final class Box<T> {
        var value: T?
    }

    // A long poll for every busy worker must not use up the connections that
    // deliver their answers and heartbeats on servers using HTTP/1.1.
    private static let inputPolls = URLSession(configuration: .ephemeral)

    private func synchronousData(_ request: URLRequest) -> (data: Data, status: Int?, error: Error?) {
        let done = DispatchSemaphore(value: 0)
        let box = Box<(Data?, HTTPURLResponse?, Error?)>()
        let session = request.url?.lastPathComponent == "steer" ? Self.inputPolls : URLSession.shared
        session.dataTask(with: request) { data, response, error in
            box.value = (data, response as? HTTPURLResponse, error)
            done.signal()
        }.resume()
        done.wait()
        let (data, response, error) = box.value ?? (nil, nil, nil)
        return (data ?? Data(), response?.statusCode, error)
    }
}

/// The app's version (CFBundleShortVersionString), sent with the pairing and the User-Agent.
let appVersion = (Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String) ?? "dev"

/// POST /api/devices's answer: the device and its token (shown once by the site; kept here).
struct PairReply: Decodable {
    struct Device: Decodable { let id: String }
    let device: Device
    let token: String
}

/// The device token in the Keychain (service com.creatortoolset.mac.device, account = the site's host)
/// and the device id in UserDefaults, per host. Nothing else is stored.
enum DeviceVault {
    static let service = AppIdentity.keychain("device")

    /// `service`: the device tokens by default; Server.swift keeps the local server's APP_SECRET under its own.
    static func token(for host: String, service: String = DeviceVault.service) -> String? {
        KeychainItem.read(service: service, account: host).map { String(decoding: $0, as: UTF8.self) }
    }

    @discardableResult
    static func save(_ token: String, for host: String, service: String = DeviceVault.service) -> Bool {
        KeychainItem.write(Data(token.utf8), service: service, account: host, accessible: kSecAttrAccessibleAfterFirstUnlock) == errSecSuccess
    }

    static func remove(for host: String, service: String = DeviceVault.service) {
        KeychainItem.delete(service: service, account: host)
    }
}

/// What the menu shows about the runner.
struct AIStatus: Equatable {
    var running = 0
    var lastError: String?
    var lastDone: String?
    /// an edit's cards are being drawn here (CardJobs.swift); not an AI request, and never an AI error
    var drawing = false
}

/// The device's relay (the Mac relay serve / run / report): up to 4 jobs at once, a report at start and hourly.
/// It runs on its own threads and reports its state through `onStatus` (from those threads).
final class RelayRunner {
    /// the Mac relay SLOTS: each job is a Claude Code process, the Mac also renders.
    static let slotCount = 4
    private let api: DeviceAPI
    private let home: URL
    /// relayFolder(for:localData:): Workshop session folders and the blob cache
    private let work: URL
    private let completions: BackgroundCompletions
    private let replies: PendingReplies
    private var stoppedReplies: [String] = [] // owned by the poll loop
    private let slots = DispatchSemaphore(value: RelayRunner.slotCount)
    private let lock = NSLock()
    private var stopped = false
    private var status = AIStatus()
    /// After a hint that led to no step (another Mac took it, or the site was wrong) this Mac lists no editor kind on
    /// its long poll for a poll's own length, so a wrong site gets one claim in 25 s at most; an hour after a claim the
    /// site refused (any 4xx).
    static let quietAfterNothing: TimeInterval = 25
    static let quietAfterRefusal: TimeInterval = 3600
    /// under `lock`: the uptime before which no editor kind is listed, whether a step is running (one at a time, a card
    /// step or a cut-out), and whether this Mac found it can't shut a card's script in (it then lists only the cut-out, for good)
    private var quietUntil: TimeInterval = 0
    private var drawing = false
    private var cannotDraw = false
    private let onStatus: (AIStatus) -> Void
    private let onRevoked: () -> Void
    /// A computer step waits for this Mac (`{"work": true}`): the app starts its worker (Worker.swift) unless one runs.
    /// Whether one was started now.
    private let onWork: () -> Bool
    /// What this server may make this Mac do past the app's defaults (Consent.swift).
    private let consent: Consent
    /// This Mac's speech models (TranscribeJob.swift); nil: it takes no transcript.
    private let speech: SpeechLink?
    /// Layered animation engine availability on this Mac (AnimatorJob.swift); defaults to none in tests.
    private let animator: () -> EffectCraftInstallation
    /// under `lock`: the server is to hear of this Mac's models with a claim of its own (at start, after a change here)
    private var announce = false
    /// one claim at a time: one the server hinted at, and one that says what changed here
    private let claiming = NSLock()

    init(base: URL, token: String, work: URL, home: URL = FileManager.default.homeDirectoryForCurrentUser,
         isLocalServer: Bool = false,
         prompt: @escaping ConsentPrompt = { _, _, _, _ in false }, speech: SpeechLink? = nil,
         animator: @escaping () -> EffectCraftInstallation = { EffectCraftInstallation(appURL: nil, cliURL: nil, appIsBundle: false) },
         onStatus: @escaping (AIStatus) -> Void, onRevoked: @escaping () -> Void, onWork: @escaping () -> Bool = { false }) {
        api = DeviceAPI(base: base, token: token)
        self.speech = speech
        self.animator = animator
        announce = speech != nil
        consent = Consent(host: [base.host, base.port.map(String.init)].compactMap { $0 }.joined(separator: ":"), isLocalServer: isLocalServer, prompt: prompt)
        self.home = home
        self.work = work
        replies = PendingReplies(work: work, base: base, token: token)
        completions = BackgroundCompletions(work: work, base: base, token: token)
        self.onStatus = onStatus
        self.onRevoked = onRevoked
        self.onWork = onWork
        api.onRevoked = { [weak self] in
            self?.stop()
            self?.onRevoked()
        }
    }

    var isStopped: Bool { lock.lock(); defer { lock.unlock() }; return stopped }

    /// Starts the report and the long poll. Turning it off is `stop`: the poll ends after its current 25 s hold.
    func start() {
        signal(SIGPIPE, SIG_IGN)
        Thread { [self] in reportLoop() }.start()
        Thread { [self] in limitsForever(api: api, home: home, stopped: { isStopped }) }.start()
        Thread { [self] in serve() }.start()
    }

    func stop() {
        lock.lock()
        stopped = true
        lock.unlock()
    }

    /// under `lock`: coalesces overlapping `reportNow()` triggers so app-focus bursts don't stack parallel reports.
    private var reportInFlight = false
    private var reportAgain = false
    private var reportWaiters: [@Sendable () -> Void] = []

    /// A report now (the app came to the front, or after an install/sign-in): coalesced so bursts never overlap.
    func reportNow() { reportNow(done: nil) }

    func reportNow(done: (@Sendable () -> Void)?) {
        lock.lock()
        if stopped {
            lock.unlock()
            done?()
            return
        }
        if let done { reportWaiters.append(done) }
        if reportInFlight {
            reportAgain = true
            lock.unlock()
            return
        }
        reportInFlight = true
        lock.unlock()
        DispatchQueue.global(qos: .utility).async { [self] in
            while true {
                lock.lock()
                let isDone = stopped
                let batch = reportWaiters
                reportWaiters = []
                reportAgain = false
                if isDone { reportInFlight = false }
                lock.unlock()
                if isDone {
                    for cb in batch { cb() }
                    return
                }
                _ = try? api.call("POST", "/api/devices/relay/report", macReport(home: home), tries: 1)
                for cb in batch { cb() }
                lock.lock()
                let more = !stopped && (reportAgain || !reportWaiters.isEmpty)
                if !more {
                    let trailing = reportWaiters
                    reportWaiters = []
                    reportInFlight = false
                    lock.unlock()
                    for cb in trailing { cb() }
                    return
                }
                lock.unlock()
            }
        }
    }

    private func publish(_ change: (inout AIStatus) -> Void) {
        lock.lock()
        change(&status)
        let snapshot = status
        lock.unlock()
        onStatus(snapshot)
    }

    /// the Mac relay serve(): one long poll at a time, and none while every slot runs (the site's request waits or goes elsewhere).
    /// The poll is also how an editor step reaches this Mac, with no request of its own: the poll lists the kinds this
    /// Mac would take now (`editor`), and a site with such a step queued answers `{"editor": true}`; only then is the
    /// step claimed. A site that never says so is never asked.
    func serve() {
        if let folder = try? lookDownloads() { LibraryLookJob.removeAbandonedDownloads(in: folder) }
        // First settle answers left by the previous launch. The first poll also tells
        // the server which requests we still have, so it can recover the others.
        replies.restore { id, route, body in
            guard !isStopped, Self.retryReply(postReply(id, route, body)) else { return }
            // One unavailable request must not prevent other answers or work from
            // getting through. It stays in activeReplies until acknowledged.
            DispatchQueue.global(qos: .utility).async { [self] in
                sleepUnlessStopped(1)
                _ = sendReply(id, route, body)
            }
        }
        var pollFailed = false   // a poll's error clears once a poll goes through again (the menu bar's problem dot)
        while !isStopped {
            deliverCompletions()
            slots.wait()
            if takeAnnounce(), let step = claimStep(hinted: false) {
                DispatchQueue.global(qos: .utility).async { [self] in runSteps(step) }   // runSteps() releases the slot
                continue
            }
            let listed = editorKinds()
            let reply: DeviceReply
            do {
                reply = try api.call("POST", "/api/devices/relay/wait", waitBody(listing: listed), tries: 1, timeout: 60)
            } catch {
                slots.signal()
                publish { $0.lastError = "\(error.localizedDescription)" }
                pollFailed = true
                sleepUnlessStopped(15)
                continue
            }
            if pollFailed {
                pollFailed = false
                publish { $0.lastError = nil }
            }
            if reply.status == 401 {   // revoked: the callback has run
                slots.signal()
                return
            }
            if (200..<300).contains(reply.status) { stoppedReplies.removeAll() }
            if reply.status == 200,
               let data = try? JSONSerialization.jsonObject(with: reply.data) as? [String: Any],
               let stops = data["stopJobs"] as? [[String: String]] {
                for item in stops {
                    guard let id = item["id"], let key = item["jobKey"] else { continue }
                    do {
                        try AssistantJobs(work: work, base: api.base, token: api.token, key: key, request: id).stop()
                        stoppedReplies.append(id)
                    } catch {
                        publish { $0.lastError = "Could not stop the command. Retrying." }
                    }
                }
                slots.signal()
                if stoppedReplies.count != stops.count { sleepUnlessStopped(2) }
                continue
            }
            if reply.status == 200, let req = RelayRequest(json: reply.data) {
                if req.timeoutMs == 0 { replies.start(req.id) }
                DispatchQueue.global(qos: .utility).async { [self] in job(req) }   // job() releases the slot
                continue
            }
            // a request this Mac can't read is already claimed on the site: fail it now, or the site waits 60 s for silence
            if reply.status == 200, (try? JSONSerialization.jsonObject(with: reply.data)) == nil {
                AppLog.write("relay \(api.base.host ?? ""): could not read a request (\(reply.data.count) bytes)")
                if let id = RelayRequest.id(unreadable: reply.data) {
                    _ = try? api.call("POST", "/api/devices/relay/\(id)/fail", ["error": "This Mac could not read the request"], tries: 2)
                }
            }
            if reply.status == 200, Self.refreshReportWanted(reply.data) {
                slots.signal()
                DispatchQueue.global(qos: .utility).async { [api, home] in
                    var report = macReport(home: home, probeModels: true, fresh: true)
                    let hint = (try? JSONSerialization.jsonObject(with: reply.data)) as? [String: Any]
                    report["refreshId"] = hint?["refreshId"] as? String
                    _ = try? api.call("POST", "/api/devices/relay/report", report, tries: 2)
                }
                continue
            }
            // a computer step waits: the worker claims it itself. Already running (or held for an update), the hint
            // is not news, and a server that repeats it at once is asked again a little later, never in a loop
            if reply.status == 200, Self.workWaits(reply.data), !onWork(), !Self.editorWaits(reply.data) {
                slots.signal()
                sleepUnlessStopped(5)
                continue
            }
            if reply.status == 200, Self.editorWaits(reply.data) {
                if listed?.isEmpty == false, let step = claimStep() {
                    DispatchQueue.global(qos: .utility).async { [self] in runSteps(step) }   // runSteps() releases the slot
                    continue
                }
                slots.signal()
                // a hint this poll did not ask for (it listed no kind): the site is wrong, and is never asked in a loop
                if listed?.isEmpty != false { sleepUnlessStopped(Int(Self.quietAfterNothing)) }
                continue
            }
            slots.signal()
            if reply.status == 404 {
                sleepUnlessStopped(300)   // a site without the relay yet
            } else if reply.status >= 400 {
                sleepUnlessStopped(30)
            }
            // 204: nothing waited; ask again
        }
    }

    /// The editor step kinds this Mac would take a step of right now, for the long poll's `editor` field. Nil leaves
    /// the field out: the site then keeps what it knows of this Mac and sends no hint. That is so while cards are being
    /// drawn or a picture cut out (one step at a time) and for a while after a hint that led to no step. A Mac that
    /// can't shut a card's script in lists only the cut-out, so the site stops counting on it for cards.
    func editorKinds(now: TimeInterval = ProcessInfo.processInfo.systemUptime) -> [String]? {
        lock.lock()
        defer { lock.unlock() }
        return drawing || now < quietUntil ? nil : takes
    }

    /// Injectable check for bundled ffmpeg (tests); defaults to `HelperCheckJob.ffmpeg != nil`.
    var ffmpegAvailable: () -> Bool = { HelperCheckJob.ffmpeg != nil }

    /// The kinds this Mac takes, under `lock`: a cut-out and a split on any Mac, cards on one that can shut a card's
    /// script in, a transcript with a speech model when it has the link to them.
    /// Transparent WebM VP9+alpha cards and shot descriptions need the app's ffmpeg (a build with its server).
    private var takes: [String] {
        let hasFFmpeg = ffmpegAvailable()
        let anim = animator()
        return (cannotDraw ? [] : [cardsKind] + (hasFFmpeg ? [cardsAlphaKind] : []))
            + [cutoutKind, splitKind, faceBlurAutoKind, folderListKind, folderImportKind, folderBrowseKind, helperCheckKind, libraryCopyKind, lookAwayKind]
            + (speech == nil ? [] : [transcribeKind])
            + (hasFFmpeg ? [libraryLookKind, "library-look-download"] : [])
            + (anim.hasCLI ? [animatorCliKind] : [])
            + (anim.hasApp ? [animatorAppKind] : [])
    }

    private func takeAnnounce() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        let was = announce
        announce = false
        return was
    }

    /// This Mac's models changed (a download started or ended, one went): a claim says so now, so the Voice page shows
    /// it and the server stops or starts asking. While a step runs, the claim waits for the next poll.
    func modelsChanged() {
        guard speech != nil else { return }
        lock.lock()
        announce = true
        lock.unlock()
        DispatchQueue.global(qos: .utility).async { [self] in
            guard !isStopped, slots.wait(timeout: .now()) == .success else { return }
            guard takeAnnounce(), let step = claimStep(hinted: false) else { slots.signal(); return }
            runSteps(step)
        }
    }

    /// The long poll's body: big files come as hashes, and the editor kinds this Mac would take now, if any are to be said.
    func waitBody(listing kinds: [String]?) -> [String: Any] {
        // `work`: the work package version this app's worker runs (contracts/work.ts WORK_V), so the server tells this Mac
        // when one of its steps waits, before the worker ever claimed (Worker.swift)
        // `sessions`: this app keeps an assistant chat's session for every CLI it runs, not Claude's alone
        // `background`: this app keeps a chat's run past its reply for work the AI left running (LiveRun)
        var body: [String: Any] = ["blobs": true, "work": Worker.packageVersion, "sessions": true, "background": true, "activeReplies": replies.active, "stoppedReplies": stoppedReplies]
        let refused = replies.refused
        if !refused.isEmpty { body["refusedReplies"] = refused }
        if let kinds { body["editor"] = kinds }
        return body
    }

    /// Whether a long poll's answer is the site's hint that an editor step of a listed kind waits: `{"editor": true}`.
    static func editorWaits(_ answer: Data) -> Bool {
        ((try? JSONSerialization.jsonObject(with: answer)) as? [String: Any])?["editor"] as? Bool == true
    }

    /// Whether a long poll's answer asks this Mac to re-probe CLIs/models and post a fresh report: `{"refreshReport": true}`.
    static func refreshReportWanted(_ answer: Data) -> Bool {
        ((try? JSONSerialization.jsonObject(with: answer)) as? [String: Any])?["refreshReport"] as? Bool == true
    }

    /// Whether a long poll's answer says a computer step waits for this Mac: `{"work": true}`.
    static func workWaits(_ answer: Data) -> Bool {
        ((try? JSONSerialization.jsonObject(with: answer)) as? [String: Any])?["work"] as? Bool == true
    }

    /// Takes the editor step a hint spoke of (serve() calls it with a free slot in hand, and only after a hint). When
    /// there is none after all, this Mac lists no kind for a while (`quietAfterNothing`), and nothing shows in the menu
    /// or the log.
    /// `hinted` false: a claim of this Mac's own, to say what speech models it has; with no step it changes nothing, and
    /// while a step runs it is left for later.
    func claimStep(now: TimeInterval = ProcessInfo.processInfo.systemUptime, hinted: Bool = true) -> EditorJob? {
        claiming.lock()
        defer { claiming.unlock() }
        lock.lock()
        let kinds = takes
        let busy = drawing
        if !hinted && busy { announce = true }
        lock.unlock()
        if !hinted && busy { return nil }
        var reply: DeviceReply?
        // the server's wishes for its models: done, then said again (as the helper does), at most three times
        for _ in 0..<3 {
            var body: [String: Any] = ["kinds": kinds]
            let models = kinds.contains(transcribeKind) ? speech?.claim() ?? [:] : [:]
            body.merge(models) { $1 }
            // the shot description sheets this Mac keeps for the server, which answers with the ones to drop
            let looks = LibraryLookJob.kept(in: looksFolder)
            if kinds.contains(libraryLookKind) || !looks.isEmpty { body["looks"] = looks }
            reply = try? api.call("POST", "/api/devices/relay/editor/claim", body, tries: 1, timeout: 10)
            if let reply, reply.status == 200 { LibraryLookJob.drop(reply.data, in: looksFolder) }
            guard let reply, reply.status == 200, let speech, !models.isEmpty,
                  let wanted = ((try? JSONSerialization.jsonObject(with: reply.data)) as? [String: Any])?["models"] as? [String]
            else { break }
            // an older server says nothing of models: nothing here is removed
            if !speech.answered(models, wanted) || EditorJob(claim: reply.data) != nil { break }
        }
        if let reply, reply.status == 200, let step = EditorJob(claim: reply.data) {
            if kinds.contains(step.kind) {
                lock.lock()
                drawing = true
                lock.unlock()
                return step
            }
            // not a kind this Mac listed: back in the site's queue
            _ = try? api.call("POST", "/api/devices/relay/editor/job/\(step.id)/fail", ["error": "This Mac has no \(step.kind) step"], tries: 2)
        }
        guard hinted else { return nil }
        let refused = reply.map { (400..<500).contains($0.status) } ?? false
        lock.lock()
        quietUntil = now + (refused ? Self.quietAfterRefusal : Self.quietAfterNothing)
        lock.unlock()
        return nil
    }

    /// One step, a card step (CardJobs.swift) or a cut-out (Cutout.swift), from reading it to done or fail, and then every
    /// further step the site says waits on its answer to that done or fail (an edit queues one step a version). It holds
    /// a slot as an AI request does, so it never runs beside four of them. A step that fails is the edit's or the
    /// caller's news, told to the site; the menu's last AI error is left alone, and only cards show as Drawing cards.
    func runSteps(_ first: EditorJob) {
        defer { slots.signal() }
        var cannot = false
        var shown = false
        var next: EditorJob? = first
        while let step = next {
            let end: CardJob.End, more: Bool
            if step.kind == cutoutKind {
                (end, more) = CutoutJob(api: api, id: step.id).run()
            } else if step.kind == splitKind {
                (end, more) = SplitJob(api: api, id: step.id).run()
            } else if step.kind == transcribeKind, let speech {
                (end, more) = TranscribeJob(api: api, step: step, speech: speech, proxies: work.appendingPathComponent("work/proxies"), granted: granted, stopped: { [weak self] in self?.isStopped ?? true }).run()
            } else if step.kind == faceBlurAutoKind {
                (end, more) = FaceBlurAutoJob(api: api, step: step, granted: granted).run()
            } else if step.kind == lookAwayKind {
                (end, more) = LookAwayJob(api: api, step: step, proxies: work.appendingPathComponent("work/proxies"), granted: granted, stopped: { [weak self] in self?.isStopped ?? true }).run()
            } else if step.kind == folderListKind {
                (end, more) = FolderListJob(api: api, step: step).run()
            } else if step.kind == folderImportKind {
                startImport(step)
                (end, more) = (.done, false)
            } else if step.kind == folderBrowseKind {
                (end, more) = FolderBrowseJob(api: api, step: step).run()
            } else if step.kind == helperCheckKind {
                (end, more) = HelperCheckJob(api: api, step: step, report: { [api, home] in _ = try? api.call("POST", "/api/devices/relay/report", macReport(home: home), tries: 2) }).run()
            } else if step.kind == libraryLookKind {
                startLook(step)
                (end, more) = (.done, false)
            } else if step.kind == libraryCopyKind {
                startCopy(step)
                (end, more) = (.done, false)
            } else if step.kind == animatorCliKind {
                (end, more) = AnimatorJob(api: api, step: step, work: work, installation: animator()).run()
            } else {
                if !shown { shown = true; publish { $0.drawing = true } }
                (end, more) = CardJob(api: api, id: step.id, folder: work.appendingPathComponent("cards/\(step.id)"),
                                      stopped: { [weak self] in self?.isStopped ?? true }).run()
            }
            if case .failed(let why) = end { AppLog.write("\(step.kind == cutoutKind ? "cut-out" : step.kind == splitKind ? "split" : step.kind == transcribeKind ? "transcript" : step.kind == faceBlurAutoKind ? "face blur" : step.kind == folderListKind ? "folder list" : step.kind == folderImportKind ? "folder import" : step.kind == folderBrowseKind ? "folder browse" : step.kind == helperCheckKind ? "computer check" : step.kind == lookAwayKind ? "look-away" : step.kind == animatorCliKind ? "animator" : "cards"): step \(step.id) failed: \(why)") }
            if case .cannot = end { cannot = true }
            // without that word from the site the next step is seen on a later poll (the one in flight listed no kind)
            next = more && !cannot && !isStopped ? claimStep() : nil
        }
        lock.lock()
        drawing = false   // the next poll lists the kind again
        // this Mac can't shut a card's script in: from now on its polls say it draws none, so another Mac gets the step
        if cannot { cannotDraw = true }
        lock.unlock()
        if shown { publish { $0.drawing = false } }
    }

    /// Where this Mac keeps its shot description sheets for this server: one file a version (LibraryLookJob.swift).
    var looksFolder: URL { work.appendingPathComponent("looks") }

    private func lookDownloads() throws -> URL {
        let location = DownloadLocation.path()
        if DownloadLocation.isMoving || (location == nil && DownloadLocation.chosen() != nil) {
            throw LibraryLookRefused(why: "The Download location isn't available.")
        }
        return ProxyCache.root(server: api.base, location: location).appendingPathComponent(".looks")
    }

    /// Shot descriptions of a file on this Mac (LibraryLookJob.swift) run on a thread of their own: reading a whole video
    /// takes minutes, and the other steps (a folder listing the assistant waits on, a transcript) go on meanwhile. The
    /// server hands this Mac one at a time and wakes its long poll for the next (mac-look.ts).
    private func startLook(_ step: EditorJob) {
        let thread = Thread { [self] in
            let job = LibraryLookJob(api: api, step: step, folder: looksFolder, stopped: { [weak self] in self?.isStopped ?? true }, granted: granted, downloadFolder: lookDownloads)
            if case .failed(let why) = job.run().end { AppLog.write("shot descriptions: step \(step.id) failed: \(why)") }
        }
        thread.qualityOfService = .utility
        thread.start()
    }

    /// What this server's jobs may read on this Mac: the folders it was given, and its assistant's own folder here, which
    /// its page plays from too (ProjectScheme.extraGranted; This Mac's Review folder is left out: no worker runs for it).
    private var granted: [String] {
        let server = MediaFiles.serverKey(api.base)
        return MediaFiles.granted(server: server, workspace: nil) + (assistantFolderPath(server: server).map { [$0] } ?? [])
    }

    /// A file into a copy of the library (LibraryCopyJob.swift) on a thread of its own, as a look: a big file takes a while.
    /// The server hands this Mac one at a time and wakes its long poll for the next (api/library/copies.ts).
    private func startCopy(_ step: EditorJob) {
        let thread = Thread { [self] in
            if case .failed(let why) = LibraryCopyJob(api: api, step: step, stopped: { [weak self] in self?.isStopped ?? true }, granted: granted).run() {
                AppLog.write("library copy: step \(step.id) failed: \(why)")
            }
        }
        thread.qualityOfService = .utility
        thread.start()
    }

    /// Bringing a folder on this Mac into a remote Media Library (FolderImportJob.swift) runs on its own thread so copying
    /// camera clips does not hold up folder listings or other steps.
    private func startImport(_ step: EditorJob) {
        let thread = Thread { [self] in
            if case .failed(let why) = FolderImportJob(api: api, step: step, stopped: { [weak self] in self?.isStopped ?? true }).run().end {
                AppLog.write("folder import: step \(step.id) failed: \(why)")
            }
        }
        thread.qualityOfService = .userInitiated
        thread.start()
    }

    private static func retryReply(_ code: Int?) -> Bool {
        guard let code else { return true }
        return code >= 500 || code == 408 || code == 429
    }

    /// Retry the same result until the server acknowledges it, retires the request, or the relay stops.
    /// A dropped connection after an accepted POST is never a reason to repeat the work itself.
    static func deliverReply(stopped: () -> Bool, pause: (Int) -> Void, post: () -> Int?) -> Bool {
        var delay = 1
        while !stopped() {
            let code = post()
            if !retryReply(code) { return (200..<300).contains(code ?? 0) }
            pause(delay)
            delay = min(delay * 2, 8)
        }
        return false
    }

    private func postReply(_ id: String, _ route: String, _ body: [String: Any]) -> Int? {
        let path = "/api/devices/relay/\(id)/\(route)"
        var status = try? api.call("POST", path, body, timeout: 15).status
        if status == 413, route == "done", let text = body["text"] as? String,
           let file = replies.saveOversizedAnswer(id, text: text) {
            var short = body
            short["text"] = "The full answer was too large to send. I saved it on your computer at \(file.path)"
            status = try? api.call("POST", path, short, timeout: 15).status
        }
        replies.acknowledge(id, status)
        return status
    }

    private func sendReply(_ id: String, _ route: String, _ body: [String: Any]) -> Bool {
        Self.deliverReply(stopped: { isStopped }, pause: sleepUnlessStopped) { postReply(id, route, body) }
    }

    /// the Mac relay run(): one request, answered through the four routes.
    private func job(_ request: RelayRequest) {
        publish { $0.running += 1 }
        limitsOnFirstRun(driver: request.driver)   // connected: Settings → Usage shows how much of the plan is left
        var req = request
        let base = "/api/devices/relay/\(req.id)"
        let input = req.canSteer ? LiveInput { [api] body in
            let response = try api.call("POST", "\(base)/steer", body, tries: body.isEmpty ? 1 : 2, timeout: body.isEmpty ? 25 : 5)
            guard response.status == 200 else { return nil }
            return try JSONSerialization.jsonObject(with: response.data) as? [String: Any]
        } : nil
        req.liveInput = input
        // The reply's end goes to the server once, and frees its slot. A run kept for work its AI left running
        // (LiveRun) tells it when the reply ends, long before the run itself does.
        func deliver(_ route: String, _ body: [String: Any]) -> Bool {
            let path = "\(base)/\(route)"
            if request.timeoutMs == 0 {
                replies.record(request.id, route, body)
                return sendReply(request.id, route, body)
            }
            guard let code = try? api.call("POST", path, body, tries: 4).status else { return false }
            return (200..<300).contains(code)
        }
        let told = NSLock()
        var reported = false
        var options: RelayOptions?
        let report: (LiveRun.End) -> Void = { [self] end in
            told.lock()
            let first = !reported
            reported = true
            told.unlock()
            guard first else { return }
            let acceptedSteers = input?.finish() ?? []
            defer { slots.signal() }
            switch end {
            case .success(let answer):
                var body: [String: Any] = ["text": answer.text, "usage": answer.usage, "session_id": answer.session, "session_state": answer.state]
                if let work = answer.background { body["background"] = work.body }
                if !acceptedSteers.isEmpty { body["acceptedSteers"] = acceptedSteers }
                let accepted = deliver("done", body)
                publish {
                    $0.running -= 1
                    if accepted {
                        $0.lastDone = options.map { self.doneLine($0, answer) } ?? $0.lastDone
                        $0.lastError = nil
                    } else {
                        $0.lastError = "Could not confirm delivery of the reply"
                    }
                }
            case .failure(let error):
                let failure = error as? ClaudeFailure
                let message = failure?.message ?? (error as? RelayError)?.message ?? error.localizedDescription
                var body: [String: Any] = [
                    "error": String(message.prefix(2000)),
                    "limit": limitFlag(req.driver, message),
                    "gone": failure?.gone ?? false,
                ]
                if failure?.timedOut == true { body["timeout"] = true }
                if let usage = failure?.usage { body["usage"] = usage }
                if !acceptedSteers.isEmpty { body["acceptedSteers"] = acceptedSteers }
                _ = deliver("fail", body)
                publish { $0.running -= 1; $0.lastError = message }
            }
        }
        do {
            req.files = try resolveBlobs(req.files, cache: work.appendingPathComponent("blobs")) { [self] sha in
                let reply = try api.call("POST", "/api/devices/relay/blob/\(sha)", tries: 2)
                guard reply.status == 200, let obj = (try? JSONSerialization.jsonObject(with: reply.data)) as? [String: Any] else { return nil }
                return obj["text"] as? String
            }
            let opts = try requestOptions(req, root: home)
            options = opts
            // a program, its arguments or a settings folder the server names: this Mac's own yes, asked once
            try consent.check(launchNeeds(req, opts))
            // the assistant works in a folder of its own on this Mac, one per server; every asking driver gets it
            // (and Claude keeps its chat session there even on scheduled runs where nobody answers questions)
            if req.asks || (chatSession(req) && opts.driver == "claude") {
                let folder = assistantFolder(host: [api.base.host, api.base.port.map(String.init)].compactMap { $0 }.joined(separator: "-"), home: home)
                try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
                req.workdir = URL(fileURLWithPath: realPath(folder.path))
                if req.asks { req.permissionMode = effectivePermissionMode(req) { consent.hasChatConsent } }
            }
            let jobs = AssistantJobs(work: work, base: api.base, token: api.token, key: req.jobKey, request: req.id)
            if req.asks, let script = Bundle.main.url(forResource: "assistant-job", withExtension: "py") {
                req.user = jobs.instructions(script: script) + "\n\n" + req.user
            }
            let cli = binary(opts.driver, home: home) ?? opts.driver
            var turn = LiveRun.Turn(send: { [self] text in
                // a blip is not a stop: the next post carries the whole text anyway
                guard let reply = try? api.call("POST", "\(base)/text", ["text": text]) else { return true }
                if reply.status == 404 { try? jobs.stop(); return false }
                return true
            }, step: { [self] label in
                _ = try? api.call("POST", "\(base)/step", ["label": Self.progressLabel(label)])
            }, ask: { [self] question in
                // answered on this Mac unless this Mac let the server's chat answer them (asked once per server)
                if !consent.chatAnswers() {
                    _ = try? api.call("POST", "\(base)/step", ["label": "Waiting for your answer on the Mac"])
                    return consent.askHere(question.description, question.detail)
                }
                // a permission question, shown in the chat until the user answers; 404 = the site no longer waits
                guard let reply = try? api.call("POST", "\(base)/ask", [
                    "ask_id": question.id, "tool": question.tool, "description": String(question.description.prefix(300)),
                    "reason": String(question.reason.prefix(300)), "detail": question.detail,
                ], timeout: 30) else { return nil }
                if reply.status == 404 { try? jobs.stop(); return "gone" }
                guard reply.status == 200, let obj = (try? JSONSerialization.jsonObject(with: reply.data)) as? [String: Any] else { return nil }
                return obj["status"] as? String
            })
            turn.input = input
            // the chat's run is still up, kept for work its AI left running: this reply goes to that same CLI
            if let kept = liveRuns.run(for: req, opts) {
                _ = try prepareFolder(req, work: work, tmp: FileManager.default.temporaryDirectory)   // this message's files, into the run's folder
                if let end = kept.take(turn, prompt: userMessageLine(requestText(req.user, folder: !req.files.isEmpty || !req.session.isEmpty)), wake: req.wake) {
                    report(end)
                    return
                }
            }
            // only a turn whose stdin stays open (asks) can be kept past its reply
            let live = opts.driver == "claude" && req.asks ? LiveRun(runs: liveRuns, site: LiveRun.Site(alive: { [self] work in
                // a blip is not a no: only the server saying the work is not wanted (404) stops it
                guard !isStopped, let reply = try? api.call("POST", "/api/devices/relay/background/\(work.id)/alive", work.body, tries: 1, timeout: 20) else { return !isStopped }
                return reply.status != 404
            }, ended: { [self] id, how in
                completions.record(id, how)
                deliverCompletions()
            }), first: turn, report: report) : nil
            report(.success(try runAnswer(req, opts, cli: cli, work: work, send: turn.send, step: turn.step, ask: turn.ask, live: live)))
        } catch {
            report(.failure(error))
        }
    }

    /// The chats' runs kept past their replies for work their AI left running, by CLI session (LiveRun).
    private let liveRuns = LiveRuns()

    private func deliverCompletions() {
        DispatchQueue.global(qos: .utility).async { [self] in
            completions.deliver { id, body in
                guard !isStopped else { return nil }
                return try? api.call("POST", "/api/devices/relay/background/\(id)/ended", body, timeout: 20).status
            }
        }
    }

    /// Tool arguments belong to the permission question. Progress is kept in the chat history.
    static func progressLabel(_ label: String) -> String {
        switch label {
        case "Thinking", "Running a command", "Command finished", "Command failed", "Searching the web", "Editing files": return label
        default: break
        }
        if label.hasPrefix("Command:") { return "Running a command" }
        if label.hasPrefix("Read http") { return "Reading a page" }
        if label.hasPrefix("Read ") { return "Reading a file" }
        if label.hasPrefix("Write ") { return "Writing a file" }
        if label.hasPrefix("Edit ") { return "Editing a file" }
        if label.hasPrefix("Searched the web") { return "Searching the web" }
        if label.hasPrefix("Searched ") || label.hasPrefix("Looked for ") { return "Searching files" }
        return "Using a tool"
    }

    private func doneLine(_ opts: RelayOptions, _ answer: ClaudeAnswer) -> String {
        let cost = number(answer.usage["cost_usd"])
        return "\(driverLabel(opts.driver)) for the site: \(Int(number(answer.usage["output"]))) tokens out, $\(String(format: "%.4f", cost)) API-equivalent"
    }

    /// the Mac relay report_forever / report: at start and then hourly. A site without the route answers 404 and the next hour tries again.
    private func reportLoop() {
        while !isStopped {
            _ = try? api.call("POST", "/api/devices/relay/report", macReport(home: home), tries: 2)
            sleepUnlessStopped(3600)
        }
    }

    private func sleepUnlessStopped(_ seconds: Int) {
        for _ in 0..<seconds where !isStopped {
            Thread.sleep(forTimeInterval: 1)
        }
    }
}

// MARK: Sign in (the provider page's Sign in button)

/// The sign-in command of each CLI the page can open in Terminal, and the variable its runs read the login folder from
/// (the same as claudeEnv / driverEnv). Grok keeps its own folder and takes none.
let signInCommands: [String: (args: [String], homeEnv: String?)] = [
    "claude": (["auth", "login"], "CLAUDE_CONFIG_DIR"),
    "codex": (["login"], "CODEX_HOME"),
    "grok": (["login"], nil),
]

/// The shell script Terminal runs for one sign-in: the home variable, then the CLI's login by its full path. The caller
/// has checked `home` (checkedHome) and `binary` (binary()). nil for a driver with no sign-in, or a home it would not take.
func signInScript(driver: String, home: String, binary: String) -> String? {
    guard let command = signInCommands[driver], binary.hasPrefix("/") else { return nil }
    var lines = ["#!/bin/zsh"]
    if !home.isEmpty {
        guard let homeEnv = command.homeEnv else { return nil }
        lines.append("export \(homeEnv)=\(shellQuote(home))")
    }
    lines.append((["exec", shellQuote(binary)] + command.args).joined(separator: " "))
    return lines.joined(separator: "\n") + "\n"
}

/// Meta's sign-in page and its code from `muse login`'s output, or nil until both are there. With no terminal, Muse Code
/// 1.4.15 prints "Open this page to sign in:", the page (the code in its address), "confirm this code matches:" and the code,
/// then waits. It ran neither `open` nor $BROWSER when tried that way (with macOS's own opener blocked, so whether it would
/// open a tab by itself was not seen). Only a page on auth.meta.com is taken.
func museLoginPage(_ output: String) -> (page: URL, code: String)? {
    let lines = output.split(separator: "\n").map { $0.trimmingCharacters(in: .whitespaces) }
    guard let page = lines.lazy.compactMap({ URL(string: $0) }).first(where: { $0.scheme == "https" && $0.host == "auth.meta.com" }),
          let at = lines.firstIndex(where: { $0.lowercased().hasSuffix("this code matches:") || $0.lowercased().hasSuffix("enter this code:") }),
          at + 1 < lines.count, !lines[at + 1].isEmpty else { return nil }
    return (page, lines[at + 1])
}

/// Muse Code's sign-in with no Terminal: `muse login` runs here with no terminal, `found` gets Meta's page and the code (on
/// the reader's thread), and the login saves the sign-in itself once it is approved on that page. One at a time: a new start
/// stops the last; it is stopped after 30 minutes too (Meta's code expires before that).
final class MuseLogin {
    private var process: Process?

    func start(binary: String, found: @escaping (URL, String) -> Void) {
        if process?.isRunning == true { process?.terminate() }
        let p = Process()
        p.executableURL = URL(fileURLWithPath: binary)
        p.arguments = ["login"]
        p.environment = withBinaryOnPath(driverEnv(base: ProcessInfo.processInfo.environment), binary: binary)
        let out = Pipe()
        p.standardOutput = out
        p.standardError = out
        p.standardInput = FileHandle.nullDevice
        do { try p.run() } catch { return AppLog.write("sign in: muse login did not start (\(error.localizedDescription))") }
        process = p
        Thread {
            var text = ""
            var told = false
            while case let chunk = out.fileHandleForReading.availableData, !chunk.isEmpty {
                text += String(decoding: chunk, as: UTF8.self)
                if !told, let got = museLoginPage(text) {
                    told = true
                    found(got.page, got.code)
                }
            }
            try? out.fileHandleForReading.close()
            if !told { AppLog.write("sign in: muse login ended without a page: \(String(text.suffix(300)))") }
        }.start()
        DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + 30 * 60) { if p.isRunning { p.terminate() } }
    }
}

/// One word for a POSIX shell, in single quotes (an embedded quote is closed, escaped and reopened).
func shellQuote(_ text: String) -> String {
    "'" + text.replacingOccurrences(of: "'", with: "'\\''") + "'"
}
