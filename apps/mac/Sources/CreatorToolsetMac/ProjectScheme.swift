import Foundation
import WebKit

// Serves a local recording's files to the web page as `ctlocal://<projectId>/<file>`, so the editor can play, seek and
// read the screen video without an upload. Only the listed files of one project folder are reachable: the id goes
// through ProjectStore, and the file name must be an exact key of `types`. Files are read on a background queue in
// 4 MB pieces; a stop from WebKit ends the read, and nothing is sent to WebKit after it.
//
// `ctlocal://media/<base64url of an absolute path>` serves an edit's original video and sound files the same way, only
// from the folders the user granted in this app's own open panel (MediaFiles.swift decides).
//
// Every answer to WebKit is made on the main thread, with nothing held while waiting for it. WebKit starts and stops
// tasks on the main thread, and an answer made from another thread waits for the main thread inside WebKit. Until
// 0.13.1 the answers were made from the reading thread under a lock that start and stop also took: one request
// answering while the next one started left each waiting for the other, and the app stood still for good (the page
// plays a recording and reads its pointer log at once, so the editor froze the app within a second).

final class ProjectScheme: NSObject, WKURLSchemeHandler {
    static let scheme = "ctlocal"
    static let types: [String: String] = [
        "project.json": "application/json",
        "screen-events.json": "application/json",
        "screen-keys.json": "application/json",
        "screen-words.json": "application/json",
        "screen-covers.json": "application/json",
        "screen-look.json": "application/json",
        "screen.mp4": "video/mp4",
        "camera.mp4": "video/mp4",
        "camera-faces.json": "application/json",
        "thumb.jpg": "image/jpeg",
    ]
    /// The cursors a recording saw (Recorder.swift CursorLog): cursor-<n>.png.
    static func cursorType(_ name: String) -> String? {
        guard name.hasPrefix("cursor-"), name.hasSuffix(".png") else { return nil }
        let n = name.dropFirst(7).dropLast(4)
        return !n.isEmpty && n.count <= 3 && n.allSatisfy(\.isNumber) ? "image/png" : nil
    }

    /// An open-ended range (`bytes=n-`) is cut to this many bytes, so a seek does not read the rest of the file.
    static let openRangeCap: Int64 = 8 << 20
    /// Initial bytes delivered immediately for non-range reads before pacing.
    static let burstBytes: Int64 = 16 << 20
    /// Initial bytes delivered immediately for `Range` reads before pacing so rapid seeks cancel after one 4 MB chunk.
    static let rangeBurstBytes: Int64 = 4 << 20
    // 4 MB a piece: each piece is one hop to the main thread, and a 4K camera file plays at 5-10 MB a second
    private static let chunk: Int64 = 4 << 20
    /// Delay between 4 MB pieces after `burstBytes` (~200 MB/s sustained, yielding ioQueue + main runloop so `stop` cancels seeks fast).
    private var _paceDelay: TimeInterval = 0.02
    private let paceLock = NSLock()
    var paceDelay: TimeInterval {
        get { paceLock.withLock { _paceDelay } }
        set { paceLock.withLock { _paceDelay = newValue } }
    }

    private let root: @MainActor () -> URL
    /// the folders the page may play from: its server's, for the clip's workspace (`?ws=` on the media URL; none: any)
    private let granted: @MainActor (_ page: URL?, _ workspace: String?) -> [String]
    /// Starting and finishing a screen of thumbnails must not rebuild the set of all outstanding tasks
    /// for each image. Only the main thread changes the table or calls WebKit. Workers check membership.
    final class LiveTasks {
        private let lock = NSLock()
        private var tasks: [ObjectIdentifier: WKURLSchemeTask] = [:]
        private var work: [ObjectIdentifier: Task<Void, Never>] = [:]
        subscript(id: ObjectIdentifier) -> WKURLSchemeTask? {
            get { lock.withLock { tasks[id] } }
            set {
                let cancelled: Task<Void, Never>? = lock.withLock {
                    tasks[id] = newValue
                    if newValue == nil { return work.removeValue(forKey: id) }
                    return nil
                }
                cancelled?.cancel()
            }
        }
        func attach(_ job: Task<Void, Never>, to id: ObjectIdentifier) {
            let live = lock.withLock { () -> Bool in
                guard tasks[id] != nil else { return false }
                work[id] = job
                return true
            }
            if !live { job.cancel() }
        }
        var isEmpty: Bool { lock.withLock { tasks.isEmpty } }
        func contains(_ id: ObjectIdentifier) -> Bool { lock.withLock { tasks[id] != nil } }
    }
    let live = LiveTasks()
    /// Bounded worker queue for local file reads so rapid seeks / speed changes cannot flood GCD's global pool.
    private let ioQueue: OperationQueue = {
        let q = OperationQueue()
        q.name = "com.creatortoolset.ctlocal.io"
        q.qualityOfService = .userInitiated
        q.maxConcurrentOperationCount = 8
        return q
    }()
    /// Dedicated queue for thumbnail disk cache lookups so video streaming never stalls gallery tiles.
    private let thumbQueue: OperationQueue = {
        let q = OperationQueue()
        q.name = "com.creatortoolset.ctlocal.thumb"
        q.qualityOfService = .userInitiated
        q.maxConcurrentOperationCount = 8
        return q
    }()

    private func isLive(_ task: WKURLSchemeTask) -> Bool {
        live.contains(ObjectIdentifier(task))
    }

    /// A file the gate let through, kept for up to `gateKept` seconds (safety TTL) by the page's server, the workspace
    /// and the URL. A playing video asks for the same file about a hundred times a second, and the folder lists and the
    /// gate, read anew for each, were three quarters of every answer (0.6 of 0.8 ms, the lists on the main thread). It is
    /// read again only while the file there is still that one (`dev` and `ino` of the open file) and no folder-grant or
    /// account change invalidated the cache (`invalidateGateCache`). Never a file on a network disk, which the gate reads
    /// under a deadline.
    private struct Passed { let real: String, type: String, dev: dev_t, ino: ino_t, at: CFAbsoluteTime, gen: UInt64 }
    private var passed: [String: Passed] = [:]
    private let passedLock = NSLock()
    private final class CookieObserver: NSObject, WKHTTPCookieStoreObserver {
        func cookiesDidChange(in cookieStore: WKHTTPCookieStore) {
            ProjectScheme.clearCookieCache()
        }
    }
    private struct CachedCookies { let cookies: [HTTPCookie]; let at: CFAbsoluteTime; let gen: UInt64 }
    private static let cookieLock = NSLock()
    private static var cookieCache: [String: CachedCookies] = [:]
    private static var cookieInFlight: [String: Task<[HTTPCookie], Never>] = [:]
    private static var cookieGeneration: UInt64 = 0
    private static let cookieTTL: CFTimeInterval = 5
    private static let cookieObserver = CookieObserver()
    @MainActor private static var observedCookieStores: Set<ObjectIdentifier> = []

    /// Drops cached WebKit cookies immediately (called on cookie store mutations, account changes, and auth failures).
    static func clearCookieCache() {
        cookieLock.withLock {
            cookieGeneration &+= 1
            cookieCache.removeAll()
            cookieInFlight.removeAll()
        }
    }

    static func evictCookieCache(origin originKey: String) {
        cookieLock.withLock {
            cookieGeneration &+= 1
            cookieCache.removeValue(forKey: originKey)
            cookieInFlight.removeValue(forKey: originKey)
        }
    }

    /// Reads cookies for `originKey`, coalescing concurrent misses and caching non-empty results until `cookieTTL`,
    /// a cookie store change, or an auth/gate invalidation.
    static func cachedCookies(for originKey: String, fetch: @escaping @Sendable () async -> [HTTPCookie]) async -> [HTTPCookie] {
        let now = CFAbsoluteTimeGetCurrent()
        let existing: (hit: [HTTPCookie]?, inflight: Task<[HTTPCookie], Never>?) = cookieLock.withLock {
            if let hit = cookieCache[originKey], hit.gen == cookieGeneration, now - hit.at < cookieTTL {
                return (hit.cookies, nil)
            }
            if let running = cookieInFlight[originKey] {
                return (nil, running)
            }
            let gen = cookieGeneration
            let task = Task {
                let fetched = await fetch()
                cookieLock.withLock {
                    if cookieGeneration == gen {
                        if !fetched.isEmpty {
                            cookieCache[originKey] = CachedCookies(cookies: fetched, at: CFAbsoluteTimeGetCurrent(), gen: gen)
                        }
                        cookieInFlight.removeValue(forKey: originKey)
                    }
                }
                return fetched
            }
            cookieInFlight[originKey] = task
            return (nil, task)
        }
        if let hit = existing.hit { return hit }
        return await existing.inflight!.value
    }

    private static let gateGenLock = NSLock()
    private static var gateGeneration: UInt64 = 0
    /// (not private: the tests set their own)
    var gateKept: CFTimeInterval = 1

    static var currentGateGeneration: UInt64 { gateGenLock.withLock { gateGeneration } }

    /// Invalidates every `ProjectScheme`'s cached gate decisions immediately (called whenever allowed folders change or
    /// the signed-in account switches) and drops WebKit's in-memory thumbnail cache so a switched account cannot read
    /// a prior account's `ctlocal://thumb/` entry.
    static func invalidateGateCache() {
        gateGenLock.withLock { gateGeneration &+= 1 }
        clearCookieCache()
        LocalMediaServer.shared.invalidateCache()
        DispatchQueue.main.async {
            WKWebsiteDataStore.default().removeData(ofTypes: [WKWebsiteDataTypeMemoryCache], modifiedSince: .distantPast) {}
        }
    }

    struct RefreshedGate {
        let root: URL
        let granted: [String]
        let cache: String?
        let gen: UInt64
    }

    /// Clears this scheme's cached gate decisions immediately and invalidates in-flight async gate checks.
    func invalidateGateCache() {
        Self.invalidateGateCache()
        passedLock.withLock { passed.removeAll() }
    }

    /// This Mac's own local server stores Review renders under `<dataDir>/review`: allow reading them only when the
    /// page itself is served by This Mac (its host and port), never for a remote server (a tunnel on 127.0.0.1 too).
    static func localReviewFolder(page: URL?) -> String? {
        guard let page, isLocalServerHostKey(HostSwitches.hostKey(for: page), localURL: LocalServer.currentURL) else { return nil }
        return LocalServer.currentDataDir.appendingPathComponent("review").path
    }

    /// Extra folders this app allows beyond user-granted folders: the server's assistant working folder and (for This
    /// Mac's own local server) its Review folder. Shared by serving (`defaultGranted`) and `placesState` so they stay in sync.
    static func extraGranted(page: URL?, home: URL = FileManager.default.homeDirectoryForCurrentUser) -> [String] {
        let server = MediaFiles.serverKey(page)
        return (assistantFolderPath(server: server, home: home).map { [$0] } ?? [])
            + (localReviewFolder(page: page).map { [$0] } ?? [])
    }

    /// Folders the page of `page` may read media from: its granted folders plus `extraGranted`.
    @MainActor
    static func defaultGranted(page: URL?, workspace: String?, home: URL = FileManager.default.homeDirectoryForCurrentUser) -> [String] {
        let server = MediaFiles.serverKey(page)
        return MediaFiles.granted(server: server, workspace: workspace) + extraGranted(page: page, home: home)
    }

    init(root: @escaping @MainActor () -> URL,
         granted: @escaping @MainActor (URL?, String?) -> [String] = { ProjectScheme.defaultGranted(page: $0, workspace: $1) }) {
        self.root = root
        self.granted = granted
        super.init()
    }

    static func url(projectID: String, file: String) -> URL {
        URL(string: "\(scheme)://\(projectID)/\(file)")!
    }

    /// Whether the gate's answer for `path` may be kept in `passed`: never a network disk, and never an unknown path
    /// under `/Volumes/` (a cold-start or freshly mounted share not yet in the disk list fails closed).
    static func mayCache(_ path: String, disks: [PlaceDisk]) -> Bool {
        Places.disk(of: path, in: disks).map { !$0.network } ?? !path.hasPrefix("/Volumes/")
    }

    /// The bytes a `Range` header asks for, clamped to the file. Nil when the header is not one range this server
    /// answers: malformed, several ranges, or starting past the end. Also nil for an empty file.
    static func byteRange(header: String?, size: Int64) -> ClosedRange<Int64>? {
        guard let header, header.hasPrefix("bytes="), size > 0 else { return nil }
        let spec = header.dropFirst(6)
        guard !spec.contains(",") else { return nil }
        let parts = spec.split(separator: "-", omittingEmptySubsequences: false)
        guard parts.count == 2 else { return nil }
        let start: Int64, end: Int64
        if let first = Int64(parts[0]) {
            guard first >= 0, first < size else { return nil }
            start = first
            if parts[1].isEmpty {
                end = first + min(size - 1 - first, openRangeCap - 1)
            } else if let last = Int64(parts[1]) {
                end = min(last, size - 1)
            } else {
                return nil
            }
        } else if parts[0].isEmpty, let suffix = Int64(parts[1]), suffix > 0 {
            start = max(0, size - suffix)
            end = size - 1
        } else {
            return nil
        }
        guard start <= end else { return nil }
        return start...end
    }

    func webView(_ webView: WKWebView, start urlSchemeTask: WKURLSchemeTask) {
        let request = urlSchemeTask.request
        guard let url = request.url else { return urlSchemeTask.didFailWithError(CocoaError(.fileReadUnknown)) }
        nonisolated(unsafe) let task = urlSchemeTask
        live[ObjectIdentifier(task)] = task
        if request.httpMethod == "OPTIONS" {
            return DispatchQueue.global(qos: .userInitiated).async { self.reply(task, url, 204) }
        }
        if url.host == ThumbCache.host { return serveThumb(url, page: webView.url, store: webView.configuration.websiteDataStore.httpCookieStore, task: task) }
        // with the proxy cache of the account signed in on the page's own server (ProxyCache.swift)
        let workspace = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "ws" }?.value
        let key = url.host == MediaFiles.host && request.httpMethod == "GET" ? "\(MediaFiles.serverKey(webView.url))|\(workspace ?? "")|\(url.path)" : nil
        let gen = Self.currentGateGeneration
        if let key, let hit = passedLock.withLock({ passed[key] }), hit.gen == gen, CFAbsoluteTimeGetCurrent() - hit.at < gateKept {
            let range = request.value(forHTTPHeaderField: "Range")
            ioQueue.addOperation {
                if self.stream(URL(fileURLWithPath: hit.real), type: hit.type, url, range: range, task: task, only: hit) { return }
                // not that file any more: forgotten, and the request starts again at the gate (if WebKit still wants it)
                self.passedLock.withLock { if self.passed[key]?.at == hit.at { self.passed[key] = nil } }
                DispatchQueue.main.async { if self.live[ObjectIdentifier(task)] != nil { self.webView(webView, start: task) } }
            }
            return
        }
        let pageAtStart = webView.url
        let (root, granted, cache) = MainActor.assumeIsolated { (self.root(), self.granted(pageAtStart, workspace), ProxyCache.allowed(page: pageAtStart)) }
        // the account may be unknown (no places check ran yet) or another one (signed in again in this window): a refused
        // file in its server's proxy cache asks the page's server for its account once, then is judged again
        let store = webView.configuration.websiteDataStore.httpCookieStore
        let ask = pageAtStart.flatMap { page -> (() async -> String?)? in
            guard let path = MediaFiles.path(from: url), ProxyCache.holds(path, page: page) else { return nil }
            return {
                await ProxyCache.allowed(page: page) { @MainActor in
                    let all = await withCheckedContinuation { c in store.getAllCookies { c.resume(returning: $0) } }
                    return Site(base: page, cookies: cookies(for: page, in: all))
                }
            }
        }
        var refreshAfterAsk: (@MainActor () -> RefreshedGate?)?
        if ask != nil {
            let startServerKey = MediaFiles.serverKey(pageAtStart)
            let weakView = WeakWebView(value: webView)
            refreshAfterAsk = { [weak self] in
                guard let self, let currentView = weakView.value else { return nil }
                let currentPage = currentView.url
                guard MediaFiles.serverKey(currentPage) == startServerKey else { return nil }
                return RefreshedGate(
                    root: self.root(),
                    granted: self.granted(currentPage, workspace),
                    cache: ProxyCache.allowed(page: currentPage),
                    gen: Self.currentGateGeneration
                )
            }
        }
        let method = request.httpMethod
        let range = request.value(forHTTPHeaderField: "Range")
        ioQueue.addOperation {
            self.serve(url, method: method, range: range,
                       root: root, granted: granted, cache: cache, ask: ask, refreshAfterAsk: refreshAfterAsk, key: key, gen: gen, task: task)
        }
    }

    func webView(_ webView: WKWebView, stop urlSchemeTask: WKURLSchemeTask) {
        live[ObjectIdentifier(urlSchemeTask)] = nil
    }

    /// A Media Library thumb (ThumbCache.swift). Runs on the main thread, so every answer is made from a background queue:
    /// `deliverAsync` hops to the main thread without blocking workers. Only the page's own server; the account is asked
    /// once per server, as ProxyCache does, and origin cookies are cached briefly so bursts don't hammer MainActor IPC.
    private func serveThumb(_ url: URL, page: URL?, store: WKHTTPCookieStore, task: WKURLSchemeTask) {
        nonisolated(unsafe) let task = task   // only answered through reply, deliver or answer, off the main thread
        guard let target = ThumbCache.target(from: url), let page, page.scheme == "http" || page.scheme == "https",
              let origin = ThumbCache.origin(page) else {
            return DispatchQueue.global(qos: .userInitiated).async { self.reply(task, url, 404) }
        }
        let originKey = origin.absoluteString
        let jar: @Sendable () async -> [HTTPCookie] = {
            await Self.cachedCookies(for: originKey) {
                await Task { @MainActor in
                    let storeId = ObjectIdentifier(store)
                    if Self.observedCookieStores.insert(storeId).inserted {
                        store.add(Self.cookieObserver)
                    }
                    let all = await withCheckedContinuation { c in store.getAllCookies { c.resume(returning: $0) } }
                    return cookies(for: origin, in: all)
                }.value
            }
        }
        let read: @Sendable (String?) -> Void = { account in
            self.thumbQueue.addOperation {
                guard self.isLive(task) else { return }
                self.thumb(url, target: target, origin: origin, cookies: jar, account: account, task: task)
            }
        }
        if let account = ProxyCache.thumbnailAccount(page: page) { return read(account) }
        let taskId = ObjectIdentifier(task)
        let job = Task { @MainActor in
            guard !Task.isCancelled, self.live.contains(taskId) else { return }
            await ProxyCache.checkAccount(page: page) { Site(base: origin, cookies: await jar()) }
            guard !Task.isCancelled, self.live.contains(taskId) else { return }
            read(ProxyCache.thumbnailAccount(page: page))
        }
        live.attach(job, to: taskId)
    }

    /// The kept file when the window's account has it, else the server's answer, kept when ThumbCache.keeps says so. With no
    /// account known (signed out, or the server did not say), the server answers and nothing is kept.
    func thumb(_ url: URL, target: String, origin: URL, cookies: @escaping @Sendable () async -> [HTTPCookie], account: String?, task: WKURLSchemeTask) {
        nonisolated(unsafe) let task = task
        let taskId = ObjectIdentifier(task)
        guard live.contains(taskId) else { return }
        let immutable = ThumbCache.isWebCacheImmutable(target: target, account: account)
        let file = account.map { ThumbCache.file(in: ThumbCache.dir, origin: origin, account: $0, target: target) }
        if let file, let data = ThumbCache.read(file) { return answer(url, 200, data, immutable: immutable, task) }
        let job = Task {
            guard !Task.isCancelled, self.live.contains(taskId) else { return }
            do {
                let (status, data, cacheControl) = try await ThumbCache.fetch(origin: origin, target: target, cookies: cookies)
                if status == 401 || status == 403 { Self.evictCookieCache(origin: origin.absoluteString) }
                guard !Task.isCancelled, self.live.contains(taskId) else { return }
                let keep = ThumbCache.keeps(target: target, status: status, cacheControl: cacheControl)
                self.answer(url, status, data, immutable: keep && immutable, task)
                if keep, let file {
                    ThumbCache.ioQueue.async {
                        try? ThumbCache.write(data, to: file)
                        ThumbCache.pruneIfDue(ThumbCache.dir)
                    }
                }
            } catch is CancellationError {
                return
            } catch let urlError as URLError where urlError.code == .cancelled {
                return
            } catch {
                guard !Task.isCancelled, self.live.contains(taskId) else { return }
                self.deliverAsync(task) { $0.didFailWithError(error) }
            }
        }
        live.attach(job, to: taskId)
    }

    private func answer(_ url: URL, _ status: Int, _ data: Data, immutable: Bool, _ task: WKURLSchemeTask) {
        guard status == 200 else {
            deliverAsync(task) { t in
                t.didReceive(Self.response(url, status, [:]))
                t.didFinish()
            }
            return
        }
        var headers = ["Content-Type": "image/jpeg", "Content-Length": "\(data.count)"]
        if immutable { headers["Cache-Control"] = "private, max-age=31536000, immutable" }
        deliverAsync(task) { t in
            t.didReceive(Self.response(url, 200, headers))
            t.didReceive(data)
            t.didFinish()
        }
    }

    func serve(_ url: URL, method: String?, range: String?, root: URL, granted: [String], cache: String?,
               ask: (() async -> String?)? = nil,
               refreshAfterAsk: (@MainActor () -> RefreshedGate?)? = nil,
               key: String? = nil, gen: UInt64 = ProjectScheme.currentGateGeneration, task: WKURLSchemeTask) {
        guard isLive(task) else { return }
        if method == "OPTIONS" { return reply(task, url, 204) }
        guard method == "GET" || method == "HEAD" else { return reply(task, url, 405, ["Allow": "GET, HEAD, OPTIONS"]) }
        let headOnly = method == "HEAD"
        if url.host == MediaFiles.host {
            guard let path = MediaFiles.path(from: url) else { return reply(task, url, 404) }
            switch MediaFiles.gate(path, granted: granted, cache: cache, firstRead: true) {
            case .status(403) where ask != nil, .status(415) where ask != nil:
                // the page marks a refused file bad for good, so the account is asked before answering (off this thread);
                // the second try has no `ask`, so a file still refused is answered with its real status (403 or 415)
                nonisolated(unsafe) let task = task   // only answered through deliver, on the main thread
                nonisolated(unsafe) let askFn = ask!
                nonisolated(unsafe) let refreshFn = refreshAfterAsk
                Task {
                    let askedCache = await askFn()
                    let refreshed: RefreshedGate? = await MainActor.run {
                        if let refreshFn {
                            return refreshFn()
                        }
                        let currentGen = Self.currentGateGeneration
                        guard currentGen == gen else { return nil }
                        return RefreshedGate(root: root, granted: granted, cache: askedCache, gen: currentGen)
                    }
                    guard let refreshed else {
                        self.ioQueue.addOperation { self.reply(task, url, 403) }
                        return
                    }
                    self.ioQueue.addOperation {
                        self.serve(url, method: method, range: range,
                                   root: refreshed.root, granted: refreshed.granted, cache: refreshed.cache,
                                   key: key, gen: refreshed.gen, task: task)
                    }
                }
                return
            case .status(let status): return reply(task, url, status)
            case .diskAway(let disk):
                let body = (try? JSONSerialization.data(withJSONObject: ["state": "disk_away", "disk": disk])) ?? Data()
                if headOnly { return reply(task, url, 409, ["Content-Type": "application/json", "Content-Length": "\(body.count)"]) }
                deliver(task, last: true) { t in
                    t.didReceive(Self.response(url, 409, ["Content-Type": "application/json", "Content-Length": "\(body.count)"]))
                    t.didReceive(body)
                    t.didFinish()
                }
                return
            case .file(let real, let type):
                let cacheable = Self.mayCache(real, disks: Places.shared.diskList())
                stream(URL(fileURLWithPath: real), type: type, url, range: range, task: task, keep: cacheable ? key : nil, gen: gen, headOnly: headOnly)
                return
            }
        }
        let name = String(url.path.dropFirst())
        guard let type = Self.types[name] ?? Self.cursorType(name), let project = ProjectStore.project(id: url.host ?? "", root: root) else {
            return reply(task, url, 404)
        }
        stream(project.folder.appendingPathComponent(name), type: type, url, range: range, task: task, headOnly: headOnly)
    }

    /// One file as the answer to `url`: all of it, or the one range asked for, in 4 MB pieces. The response goes with
    /// the first piece and the end with the last, each in one hop to the main thread: a playing video asks for its
    /// bytes in pieces of 64 KB and less, about a hundred a second, and every hop waits for the main thread.
    /// `only`: the file the gate let through, read again: false, with nothing sent, when the file there is no longer
    /// that one. `keep`: the key the gate's answer is kept under (`passed`).
    @discardableResult
    private func stream(_ file: URL, type: String, _ url: URL, range: String?, task: WKURLSchemeTask,
                        only: Passed? = nil, keep: String? = nil, gen: UInt64 = ProjectScheme.currentGateGeneration, headOnly: Bool = false) -> Bool {
        guard isLive(task) else { return true }
        var info = stat()
        let handle: FileHandle
        do {
            handle = try FileHandle(forReadingFrom: file)
            guard fstat(handle.fileDescriptor, &info) == 0 else { throw CocoaError(.fileReadUnknown) }
        } catch {
            // Only a missing look means the editor can use the original keyboard display settings.
            let code = (error as? CocoaError)?.code
            let missing = code == .fileNoSuchFile || code == .fileReadNoSuchFile
            if only == nil { reply(task, url, file.lastPathComponent == "screen-look.json" && !missing ? 500 : 404) }
            return only == nil
        }
        var handedOff = false
        defer { if !handedOff { try? handle.close() } }
        if let only, only.dev != info.st_dev || only.ino != info.st_ino { return false }
        if let keep, gateKept > 0 {
            let now = CFAbsoluteTimeGetCurrent()
            let current = Self.currentGateGeneration
            passedLock.withLock {
                passed = passed.filter { $0.value.gen == current && now - $0.value.at < gateKept }
                if gen == current {
                    passed[keep] = Passed(real: file.path, type: type, dev: info.st_dev, ino: info.st_ino, at: now, gen: gen)
                }
            }
        }
        let size = Int64(info.st_size)

        var start: Int64 = 0, end = size - 1, status = 200
        var headers = ["Content-Type": type, "Accept-Ranges": "bytes"].merging(MediaFiles.served(type)) { $1 }
        if type == "application/json" { headers["Cache-Control"] = "no-store" }
        if let range {
            guard let r = Self.byteRange(header: range, size: size) else {
                reply(task, url, 416, ["Content-Range": "bytes */\(size)"])
                return true
            }
            (start, end, status) = (r.lowerBound, r.upperBound, 206)
            headers["Content-Range"] = "bytes \(start)-\(end)/\(size)"
        }
        headers["Content-Length"] = "\(end - start + 1)"
        if headOnly {
            reply(task, url, status, headers)
            return true
        }
        guard (try? handle.seek(toOffset: UInt64(start))) != nil else {
            reply(task, url, 500)
            return true
        }

        var left = end - start + 1
        var sent: Int64 = 0
        var head: HTTPURLResponse? = Self.response(url, status, headers)
        var more = true
        let burst = range != nil ? Self.rangeBurstBytes : Self.burstBytes
        while more && (head != nil || sent < burst) {
            // each piece is let go before the next is read: held to the end, a 3 GB read took 3 GB of memory
            more = autoreleasepool {
                guard isLive(task) else { return false }
                // an empty file has a response and no piece
                let data = left > 0 ? (try? handle.read(upToCount: Int(min(left, Self.chunk)))) : Data()
                guard let data, left == 0 || !data.isEmpty else {
                    deliver(task, last: true) { $0.didFailWithError(CocoaError(.fileReadUnknown)) }
                    return false
                }
                guard isLive(task) else { return false }
                left -= Int64(data.count)
                sent += Int64(data.count)
                let (first, done) = (head, left == 0)
                head = nil
                return deliver(task, last: done) { t in
                    if let first { t.didReceive(first) }
                    if !data.isEmpty { t.didReceive(data) }
                    if done { t.didFinish() }
                } && !done
            }
        }
        if more && left > 0 {
            handedOff = true
            continueStream(handle, left: left, task: task)
        }
        return true
    }

    /// Paces chunks past `burstBytes` off `ioQueue` so a closed-range video read (`bytes=offset-(size-1)`) feeds ~200 MB/s
    /// without tying up `ioQueue` or starving the main runloop before WebKit can deliver `stop` on a seek.
    private func continueStream(_ handle: FileHandle, left: Int64, task: WKURLSchemeTask) {
        guard isLive(task) else {
            try? handle.close()
            return
        }
        let delay = paceDelay
        let step: @Sendable () -> Void = { [weak self] in
            guard let self, self.isLive(task) else {
                try? handle.close()
                return
            }
            self.ioQueue.addOperation { [weak self] in
                guard let self, self.isLive(task) else {
                    try? handle.close()
                    return
                }
                var nextLeft = left
                let keepGoing: Bool = autoreleasepool {
                    guard let data = try? handle.read(upToCount: Int(min(nextLeft, Self.chunk))), !data.isEmpty else {
                        self.deliver(task, last: true) { $0.didFailWithError(CocoaError(.fileReadUnknown)) }
                        return false
                    }
                    guard self.isLive(task) else { return false }
                    nextLeft -= Int64(data.count)
                    let done = nextLeft == 0
                    return self.deliver(task, last: done) { t in
                        t.didReceive(data)
                        if done { t.didFinish() }
                    } && !done
                }
                if keepGoing && nextLeft > 0 {
                    self.continueStream(handle, left: nextLeft, task: task)
                } else {
                    try? handle.close()
                }
            }
        }
        if delay > 0 {
            DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + delay, execute: step)
        } else {
            step()
        }
    }

    /// A response with no body, then the end of the task.
    private func reply(_ task: WKURLSchemeTask, _ url: URL, _ status: Int, _ headers: [String: String] = [:]) {
        deliver(task, last: true) { t in
            t.didReceive(Self.response(url, status, headers))
            t.didFinish()
        }
    }

    /// Runs `body` on the main thread, and only while the task is still live there, so WebKit never gets a call after
    /// it stopped the task. The reading thread waits for it holding nothing, so the main thread is never kept from
    /// starting or stopping another task. `last` ends the task. Returns false when the task was stopped. Called on the
    /// main thread (a Task in this class runs there) it runs `body` at once: main.sync from the main thread traps.
    @discardableResult
    private func deliver(_ task: WKURLSchemeTask, last: Bool = false, _ body: (WKURLSchemeTask) -> Void) -> Bool {
        func run() -> Bool {
            let key = ObjectIdentifier(task)
            guard self.live[key] != nil else { return false }
            body(task)
            if last { self.live[key] = nil }
            return true
        }
        return Thread.isMainThread ? run() : DispatchQueue.main.sync(execute: run)
    }

    /// Async variant of `deliver` for single-shot responses (thumbnails): frees the worker thread immediately
    /// instead of blocking the `ioQueue` pool on the main thread during fast scrolling.
    private func deliverAsync(_ task: WKURLSchemeTask, _ body: @escaping @Sendable (WKURLSchemeTask) -> Void) {
        nonisolated(unsafe) let task = task
        DispatchQueue.main.async {
            let key = ObjectIdentifier(task)
            guard self.live[key] != nil else { return }
            body(task)
            self.live[key] = nil
        }
    }

    private static func response(_ url: URL, _ status: Int, _ headers: [String: String]) -> HTTPURLResponse {
        var all = [
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
            "Access-Control-Allow-Headers": "Range",
            "Access-Control-Expose-Headers": "Content-Range, Content-Length, Content-Type, Accept-Ranges",
        ]
        all.merge(headers) { _, new in new }
        return HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: all)!
    }
}

private struct WeakWebView: @unchecked Sendable {
    weak var value: WKWebView?
}
