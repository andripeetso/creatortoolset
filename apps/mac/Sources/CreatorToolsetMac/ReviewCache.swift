import CryptoKit
import Foundation

// On-demand and background-prefetched local cache for Review videos on this Mac: streams a Review version's /play response
// directly into the signed-in account's proxy cache (`<ProxyCache.folder(server, account)>/.reviews/dl-<sha256>.mp4.part`
// -> `.mp4`) using the window's cookies. Supports HTTP `206 Partial Content` Range resumption when preempted or switched,
// plus a sequential low-priority background prefetch queue for "Needs review" videos so opening them is instant.

final class ReviewCache: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    static let shared = ReviewCache()

    /// Minimum free space kept on disk after caching a Review video (5 GB, matching api/work/cache.ts REVIEW_FLOOR_DEFAULT).
    static let floorBytes: Int64 = 5_000_000_000
    /// Soft cap for `.reviews/` before evicting least-recently-used cached Review videos (15 GB).
    static let capBytes: Int64 = 15_000_000_000
    /// Age after which an unfinished `.part` file is swept by `makeRoom` instead of resumed. One per video at most, so an
    /// hour lets a background download paused for a long review pick up where it stopped.
    static let stalePartAge: TimeInterval = 3600

    struct PrefetchItem: Equatable, Sendable {
        let target: String
        let expectedBytes: Int64
    }

    enum Status: Equatable {
        case ready(path: String)
        case downloading(received: Int64, total: Int64)
        case idle
        case noSpace
        case diskAway
        case error(String)

        func dictionary() -> [String: Any] {
            switch self {
            case .ready(let path):
                return ["state": "ready", "path": path]
            case .downloading(let received, let total):
                return ["state": "downloading", "received": received, "total": total]
            case .idle:
                return ["state": "idle"]
            case .noSpace:
                return ["state": "no_space"]
            case .diskAway:
                return ["state": "disk_away"]
            case .error(let msg):
                return ["state": "error", "error": msg]
            }
        }
    }

    private final class Active {
        let target: String
        let origin: URL
        let cookies: [HTTPCookie]
        let expectedBytes: Int64
        let dest: URL
        let part: URL
        let task: URLSessionDataTask
        let resumeOffset: Int64
        var players = Set<UUID>()
        var cancelWhenUnused = false
        var isPrefetch: Bool
        var resumable = false
        var handle: FileHandle?
        var received: Int64
        var total: Int64
        var serverExpectedBytes: Int64 = -1
        var chunkExpectedBytes: Int64 = -1
        var failedMessage: String?

        init(target: String, origin: URL, cookies: [HTTPCookie], expectedBytes: Int64, dest: URL, part: URL, task: URLSessionDataTask, resumeOffset: Int64, total: Int64, isPrefetch: Bool) {
            self.target = target
            self.origin = origin
            self.cookies = cookies
            self.expectedBytes = expectedBytes
            self.dest = dest
            self.part = part
            self.task = task
            self.resumeOffset = resumeOffset
            self.resumable = resumeOffset > 0
            self.received = resumeOffset
            self.total = total
            self.isPrefetch = isPrefetch
        }
    }

    private struct PrefetchContext {
        let accountFolder: URL
        let origin: URL
        let cookies: [HTTPCookie]
    }

    private let lock = NSLock()
    private var activeTaskId: Int?
    private var inFlight: [Int: Active] = [:]
    private var recentErrors: [String: (at: Date, message: String)] = [:]
    private var prefetchQueue: [PrefetchItem] = []
    private var prefetchContext: PrefetchContext?
    private let customConfiguration: URLSessionConfiguration?
    private lazy var delegateQueue: OperationQueue = {
        let q = OperationQueue()
        q.name = "com.creatortoolset.review-cache"
        q.maxConcurrentOperationCount = 1
        q.qualityOfService = .utility
        return q
    }()
    private lazy var session: URLSession = {
        let config = customConfiguration ?? {
            let c = URLSessionConfiguration.ephemeral
            c.urlCache = nil
            c.requestCachePolicy = .reloadIgnoringLocalCacheData
            return c
        }()
        return URLSession(configuration: config, delegate: self, delegateQueue: delegateQueue)
    }()

    init(configuration: URLSessionConfiguration? = nil) {
        self.customConfiguration = configuration
        super.init()
    }

    /// Only `/api/review/assets/<id>/v/<n>/play` (with optional safe query string like `?c=<createdAt>`).
    static func accepts(_ target: String) -> Bool {
        let parts = target.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false)
        guard parts.count == 1 || parts[1].allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || "_=&.-".contains($0)) }) else { return false }
        let s = parts[0].split(separator: "/", omittingEmptySubsequences: false)
        let id = { (x: Substring) in !x.isEmpty && x.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "_") }) }
        return s.count == 8
            && s[0].isEmpty && s[1] == "api" && s[2] == "review" && s[3] == "assets" && id(s[4])
            && s[5] == "v" && !s[6].isEmpty && s[6].allSatisfy({ $0.isASCII && $0.isNumber }) && s[7] == "play"
    }

    /// Only cache MP4/MOV/M4V (or generic binary) responses as `.mp4` so WebKit never gets a WebM/HTML/JSON file under `video/mp4`.
    static func acceptsContentType(_ raw: String?) -> Bool {
        let ct = (raw ?? "").split(separator: ";").first?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
        if ct.isEmpty { return true }
        return ct == "video/mp4" || ct == "video/quicktime" || ct == "video/x-m4v" || ct == "application/octet-stream"
    }

    /// Parses `bytes <start>-<end>/<total>` from a 206 `Content-Range` header.
    static func parseContentRange(_ raw: String?) -> (start: Int64, end: Int64, total: Int64?)? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.lowercased().hasPrefix("bytes ") else { return nil }
        let body = trimmed.dropFirst(6)
        let slash = body.split(separator: "/", maxSplits: 1, omittingEmptySubsequences: false)
        guard slash.count == 2 else { return nil }
        let dash = slash[0].split(separator: "-", maxSplits: 1, omittingEmptySubsequences: false)
        guard dash.count == 2, let start = Int64(dash[0]), let end = Int64(dash[1]), start >= 0, end >= start else { return nil }
        let total = slash[1] == "*" ? nil : Int64(slash[1])
        return (start, end, total)
    }

    /// Cache destination inside `<accountFolder>/.reviews/dl-<sha256(target)>.mp4`.
    static func file(in accountFolder: URL, target: String) -> URL {
        let hash = SHA256.hash(data: Data(target.utf8)).map { String(format: "%02x", $0) }.joined()
        return accountFolder
            .appendingPathComponent(".reviews", isDirectory: true)
            .appendingPathComponent("dl-\(hash).mp4")
    }

    /// Deterministic resumable partial file path alongside `dest`.
    static func partFile(for dest: URL) -> URL {
        dest.appendingPathExtension("part")
    }

    /// Ensures `dir` has room for `needed` bytes while keeping `floor` free on disk and `.reviews/` at most `cap` bytes.
    /// Sweeps stale orphaned `.part` files first, then evicts oldest `.mp4` files in `dir` (never `keep`) only if
    /// eviction actually creates enough space.
    static func makeRoom(
        in dir: URL,
        needed: Int64,
        floor: Int64 = floorBytes,
        cap: Int64 = capBytes,
        keep: URL? = nil,
        activeParts: Set<URL> = [],
        free: (URL) -> Int64? = ProxyCacheMove.freeSpace,
        now: Date = Date()
    ) -> Bool {
        let fm = FileManager.default
        guard (try? fm.createDirectory(at: dir, withIntermediateDirectories: true)) != nil else { return false }
        let liveParts = Set(activeParts.map(\.standardizedFileURL))
        let keys: Set<URLResourceKey> = [.isRegularFileKey, .contentModificationDateKey, .fileSizeKey]
        let all = (try? fm.contentsOfDirectory(at: dir, includingPropertiesForKeys: Array(keys))) ?? []
        var existing: [(url: URL, used: Date, size: Int64)] = []
        for u in all {
            let vals = try? u.resourceValues(forKeys: keys)
            guard vals?.isRegularFile == true else { continue }
            let used = vals?.contentModificationDate ?? .distantPast
            if u.pathExtension == "part" {
                if !liveParts.contains(u.standardizedFileURL),
                   now.timeIntervalSince(used) >= stalePartAge {
                    try? fm.removeItem(at: u)
                }
                continue
            }
            guard u.pathExtension == "mp4" else { continue }
            existing.append((u, used, Int64(vals?.fileSize ?? 0)))
        }
        let total = existing.reduce(Int64(0)) { $0 + $1.size }
        let evictable = existing.filter { $0.url.standardizedFileURL != keep?.standardizedFileURL }.sorted { $0.used < $1.used }
        let evictableBytes = evictable.reduce(Int64(0)) { $0 + $1.size }
        let avail = free(dir) ?? Int64.max
        let needFree = avail == Int64.max ? 0 : max(Int64(0), floor + needed - avail)
        let needCap = max(Int64(0), total + needed - cap)
        let target = max(needFree, needCap)
        if target <= 0 { return true }
        guard evictableBytes >= target else { return false }
        var freed: Int64 = 0
        for item in evictable {
            if freed >= target { break }
            if (try? fm.removeItem(at: item.url)) != nil {
                freed += item.size
            }
        }
        return freed >= target
    }

    private static func isCached(_ dest: URL) -> Bool {
        guard let attrs = try? FileManager.default.attributesOfItem(atPath: dest.path),
              let size = (attrs[.size] as? NSNumber)?.int64Value else { return false }
        return size > 0
    }

    private static func makeRequest(url: URL, cookies: [HTTPCookie], resumeFrom: Int64) -> URLRequest {
        var request = URLRequest(url: url)
        request.httpShouldHandleCookies = false
        var headers = HTTPCookie.requestHeaderFields(with: cookies)
        if resumeFrom > 0 {
            headers["Range"] = "bytes=\(resumeFrom)-"
        }
        request.allHTTPHeaderFields = headers
        return request
    }

    private static func existingPartSize(_ part: URL, now: Date = Date()) -> Int64 {
        let fm = FileManager.default
        guard let attrs = try? fm.attributesOfItem(atPath: part.path),
              let size = (attrs[.size] as? NSNumber)?.int64Value,
              size > 0 else { return 0 }
        if let used = attrs[.modificationDate] as? Date, now.timeIntervalSince(used) >= stalePartAge {
            try? fm.removeItem(at: part)
            return 0
        }
        return size
    }

    /// Queues uncached Review versions for low-priority sequential background pre-caching whenever no foreground
    /// download is active. Foreground `ensure` calls preempt prefetch cleanly and prefetch resumes afterward.
    @discardableResult
    func prefetch(
        accountFolder: URL,
        origin: URL,
        items: [PrefetchItem],
        cookies: [HTTPCookie]
    ) -> Int {
        var seen = Set<String>()
        var valid: [PrefetchItem] = []
        for item in items {
            guard Self.accepts(item.target), seen.insert(item.target).inserted else { continue }
            let dest = Self.file(in: accountFolder, target: item.target)
            if Self.isCached(dest) { continue }
            valid.append(item)
        }
        var shouldKick = false
        lock.withLock {
            prefetchContext = PrefetchContext(accountFolder: accountFolder, origin: origin, cookies: cookies)
            // Keep items in caller priority order while deduplicating against any currently running download.
            let activeTarget = activeTaskId.flatMap { inFlight[$0]?.target }
            prefetchQueue = valid.filter { $0.target != activeTarget }
            shouldKick = activeTaskId == nil && !prefetchQueue.isEmpty
        }
        if shouldKick {
            startNextPrefetchIfIdle()
        }
        return valid.count
    }

    private func startNextPrefetchIfIdle() {
        while true {
            let next: (PrefetchItem, PrefetchContext, Set<URL>)? = lock.withLock {
                guard activeTaskId == nil, let ctx = prefetchContext, !prefetchQueue.isEmpty else { return nil }
                let item = prefetchQueue.removeFirst()
                return (item, ctx, Set(inFlight.values.map(\.part)))
            }
            guard let (item, ctx, activeParts) = next else { return }
            let dest = Self.file(in: ctx.accountFolder, target: item.target)
            if Self.isCached(dest) { continue }
            let hasRecentError: Bool = lock.withLock {
                if let err = recentErrors[dest.path], Date().timeIntervalSince(err.at) < 30 {
                    return true
                }
                recentErrors[dest.path] = nil
                return false
            }
            if hasRecentError { continue }
            guard let url = URL(string: item.target, relativeTo: ctx.origin)?.absoluteURL else { continue }
            let part = Self.partFile(for: dest)
            let resumeFrom = Self.existingPartSize(part)
            let estimate = max(Int64(0), (item.expectedBytes > 0 ? item.expectedBytes : 250_000_000) - resumeFrom)
            var keepParts = activeParts
            if resumeFrom > 0 { keepParts.insert(part) }
            // one that doesn't fit is skipped: the smaller ones after it may
            guard Self.makeRoom(in: dest.deletingLastPathComponent(), needed: estimate, activeParts: keepParts) else { continue }

            let request = Self.makeRequest(url: url, cookies: ctx.cookies, resumeFrom: resumeFrom)

            let launched: Bool = lock.withLock {
                guard activeTaskId == nil else {
                    // Foreground download arrived while checking disk space: re-queue at front for later.
                    if prefetchQueue.first?.target != item.target {
                        prefetchQueue.insert(item, at: 0)
                    }
                    return true
                }
                let task = session.dataTask(with: request)
                task.priority = URLSessionTask.lowPriority
                let entry = Active(
                    target: item.target,
                    origin: ctx.origin,
                    cookies: ctx.cookies,
                    expectedBytes: item.expectedBytes,
                    dest: dest,
                    part: part,
                    task: task,
                    resumeOffset: resumeFrom,
                    total: max(resumeFrom, item.expectedBytes),
                    isPrefetch: true
                )
                inFlight[task.taskIdentifier] = entry
                activeTaskId = task.taskIdentifier
                task.resume()
                return true
            }
            if launched { return }
        }
    }

    /// Once a player can decode its own original, the stream's download is redundant.
    /// A second player may still be using it. Ordinary navigation keeps prefetching as before.
    func release(target: String, player: UUID, local: Bool) {
        lock.withLock {
            guard let id = activeTaskId, let cur = inFlight[id], cur.target == target,
                  cur.players.remove(player) != nil else { return }
            if local { cur.cancelWhenUnused = true }
            if cur.cancelWhenUnused && cur.players.isEmpty {
                activeTaskId = nil
                cur.task.cancel()
            }
        }
    }

    /// Returns `.ready(path)` if `target` is cached locally, `.downloading(received, total)` if a download is running or
    /// just started, `.idle` if `checkOnly` and not cached, `.noSpace` if disk space is below the floor, or `.error`.
    func ensure(
        accountFolder: URL,
        origin: URL,
        target: String,
        expectedBytes: Int64,
        cookies: [HTTPCookie],
        checkOnly: Bool = false,
        player: UUID? = nil
    ) -> Status {
        guard Self.accepts(target), let url = URL(string: target, relativeTo: origin)?.absoluteURL else {
            return .error("invalid target")
        }
        let dest = Self.file(in: accountFolder, target: target)
        let fm = FileManager.default
        if Self.isCached(dest) {
            try? fm.setAttributes([.modificationDate: Date()], ofItemAtPath: dest.path)
            return .ready(path: dest.path)
        }

        let (state, activeParts): (Status?, Set<URL>) = lock.withLock {
            let parts = Set(inFlight.values.map(\.part))
            if let id = activeTaskId, let cur = inFlight[id], cur.dest == dest {
                if let player { cur.players.insert(player) }
                if !checkOnly {
                    cur.isPrefetch = false
                    prefetchQueue.removeAll { $0.target == target }
                }
                return (.downloading(received: cur.received, total: cur.total), parts)
            }
            if let err = recentErrors[dest.path] {
                if Date().timeIntervalSince(err.at) < 30 {
                    return (.error(err.message), parts)
                }
                recentErrors[dest.path] = nil
            }
            return (nil, parts)
        }
        if let state { return state }
        if checkOnly { return .idle }

        let part = Self.partFile(for: dest)
        let resumeFrom = Self.existingPartSize(part)
        let estimate = max(Int64(0), (expectedBytes > 0 ? expectedBytes : 250_000_000) - resumeFrom)
        var keepParts = activeParts
        if resumeFrom > 0 { keepParts.insert(part) }
        guard Self.makeRoom(in: dest.deletingLastPathComponent(), needed: estimate, activeParts: keepParts) else {
            return .noSpace
        }

        let request = Self.makeRequest(url: url, cookies: cookies, resumeFrom: resumeFrom)

        return lock.withLock {
            if let id = activeTaskId, let cur = inFlight[id], cur.dest == dest {
                if let player { cur.players.insert(player) }
                cur.isPrefetch = false
                prefetchQueue.removeAll { $0.target == target }
                return .downloading(received: cur.received, total: cur.total)
            }
            prefetchQueue.removeAll { $0.target == target }
            // Preempt any previous download for a different video; if it was a background prefetch, return it to the
            // front of `prefetchQueue` so it resumes automatically once the foreground video finishes.
            if let prevId = activeTaskId, let prev = inFlight[prevId] {
                if prev.isPrefetch, !prefetchQueue.contains(where: { $0.target == prev.target }) {
                    prefetchQueue.insert(PrefetchItem(target: prev.target, expectedBytes: prev.expectedBytes), at: 0)
                }
                prev.task.cancel()
            }
            let task = session.dataTask(with: request)
            // Keep priority below <video>'s own Range streaming so active playback stays responsive while caching.
            task.priority = URLSessionTask.lowPriority
            let total = max(resumeFrom, expectedBytes)
            let entry = Active(
                target: target,
                origin: origin,
                cookies: cookies,
                expectedBytes: expectedBytes,
                dest: dest,
                part: part,
                task: task,
                resumeOffset: resumeFrom,
                total: total,
                isPrefetch: false
            )
            if let player { entry.players.insert(player) }
            inFlight[task.taskIdentifier] = entry
            activeTaskId = task.taskIdentifier
            task.resume()
            return .downloading(received: resumeFrom, total: total)
        }
    }

    // MARK: URLSessionDataDelegate (serialized on delegateQueue)

    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(ThumbCache.followed(request, from: task.originalRequest?.url))
    }

    func urlSession(
        _ session: URLSession,
        dataTask: URLSessionDataTask,
        didReceive response: URLResponse,
        completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
    ) {
        let cur: Active? = lock.withLock {
            guard activeTaskId == dataTask.taskIdentifier else { return nil }
            return inFlight[dataTask.taskIdentifier]
        }
        guard let cur else { return completionHandler(.cancel) }

        guard let http = response as? HTTPURLResponse,
              http.statusCode == 200 || (http.statusCode == 206 && cur.resumeOffset > 0) else {
            let code = (response as? HTTPURLResponse)?.statusCode ?? 0
            // If `.part` was already complete or stale (`416`), remove `.part` so the next call fetches cleanly.
            if code == 416 {
                try? FileManager.default.removeItem(at: cur.part)
            }
            cur.failedMessage = "HTTP \(code)"
            return completionHandler(.cancel)
        }
        guard Self.acceptsContentType(http.value(forHTTPHeaderField: "Content-Type")) else {
            cur.failedMessage = "unsupported content type"
            return completionHandler(.cancel)
        }

        let acceptRanges = http.value(forHTTPHeaderField: "Accept-Ranges")?.lowercased() ?? ""
        cur.resumable = http.statusCode == 206 || acceptRanges.contains("bytes")

        let fm = FileManager.default
        do {
            try fm.createDirectory(at: cur.dest.deletingLastPathComponent(), withIntermediateDirectories: true)
            if http.statusCode == 206 {
                guard let cr = Self.parseContentRange(http.value(forHTTPHeaderField: "Content-Range")),
                      cr.start == cur.resumeOffset,
                      fm.fileExists(atPath: cur.part.path) else {
                    try? fm.removeItem(at: cur.part)
                    cur.resumable = false
                    cur.failedMessage = "invalid content range"
                    return completionHandler(.cancel)
                }
                let handle = try FileHandle(forWritingTo: cur.part)
                _ = try handle.seekToEnd()
                cur.handle = handle
                cur.chunkExpectedBytes = cr.end - cr.start + 1
                let fullTotal = cr.total ?? (response.expectedContentLength > 0 ? cur.resumeOffset + response.expectedContentLength : -1)
                cur.serverExpectedBytes = fullTotal
                if fullTotal > 0 {
                    lock.withLock { cur.total = fullTotal }
                }
                completionHandler(.allow)
            } else {
                // Server answered 200 OK (either fresh download or ignored Range header): start cleanly from byte 0.
                if fm.fileExists(atPath: cur.part.path) { try? fm.removeItem(at: cur.part) }
                guard fm.createFile(atPath: cur.part.path, contents: nil) else {
                    cur.resumable = false
                    cur.failedMessage = "could not create cache file"
                    return completionHandler(.cancel)
                }
                cur.handle = try FileHandle(forWritingTo: cur.part)
                cur.chunkExpectedBytes = -1
                cur.serverExpectedBytes = response.expectedContentLength
                lock.withLock {
                    cur.received = 0
                    if response.expectedContentLength > 0 {
                        cur.total = response.expectedContentLength
                    }
                }
                completionHandler(.allow)
            }
        } catch {
            try? fm.removeItem(at: cur.part)
            cur.resumable = false
            cur.failedMessage = error.localizedDescription
            completionHandler(.cancel)
        }
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        let cur: Active? = lock.withLock {
            guard activeTaskId == dataTask.taskIdentifier else { return nil }
            return inFlight[dataTask.taskIdentifier]
        }
        guard let cur else {
            dataTask.cancel()
            return
        }
        guard let handle = cur.handle else { return }
        do {
            try handle.write(contentsOf: data)
            lock.withLock { cur.received += Int64(data.count) }
        } catch {
            cur.resumable = false
            cur.failedMessage = error.localizedDescription
            try? handle.close()
            cur.handle = nil
            dataTask.cancel()
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        let (cur, wasCurrent): (Active?, Bool) = lock.withLock {
            let isCurrent = activeTaskId == task.taskIdentifier
            if error != nil || !isCurrent {
                let entry = inFlight.removeValue(forKey: task.taskIdentifier)
                if isCurrent { activeTaskId = nil }
                return (entry, isCurrent)
            }
            return (inFlight[task.taskIdentifier], true)
        }
        guard let cur else { return }
        try? cur.handle?.close()
        cur.handle = nil
        let fm = FileManager.default

        if error != nil || !wasCurrent {
            defer {
                startNextPrefetchIfIdle()
            }
            let nsErr = error as NSError?
            let isCancelled = !wasCurrent || (nsErr?.domain == NSURLErrorDomain && nsErr?.code == NSURLErrorCancelled)
            let keepPart = !(cur.cancelWhenUnused && cur.players.isEmpty) && cur.resumable && cur.failedMessage == nil && cur.received > 0
                && !inFlightContainsPart(cur.part)
            if keepPart {
                try? fm.setAttributes([.modificationDate: Date()], ofItemAtPath: cur.part.path)
            } else if !inFlightContainsPart(cur.part) {
                try? fm.removeItem(at: cur.part)
            }
            guard wasCurrent else { return }
            let explicit = cur.failedMessage
            lock.withLock {
                if let explicit {
                    recentErrors[cur.dest.path] = (Date(), explicit)
                } else if let error, !isCancelled {
                    recentErrors[cur.dest.path] = (Date(), error.localizedDescription)
                }
            }
            return
        }

        // sendFile caps open-ended Range responses at 8 MB (RANGE_CAP); chain the next Range chunk instead of failing.
        if cur.chunkExpectedBytes > 0,
           let attrs = try? fm.attributesOfItem(atPath: cur.part.path),
           let size = (attrs[.size] as? NSNumber)?.int64Value,
           size == cur.resumeOffset + cur.chunkExpectedBytes,
           size > cur.resumeOffset,
           cur.serverExpectedBytes > 0,
           size < cur.serverExpectedBytes,
           let url = URL(string: cur.target, relativeTo: cur.origin)?.absoluteURL {
            let request = Self.makeRequest(url: url, cookies: cur.cookies, resumeFrom: size)

            let continued: Bool = lock.withLock {
                _ = inFlight.removeValue(forKey: task.taskIdentifier)
                guard activeTaskId == task.taskIdentifier else { return false }
                let nextTask = session.dataTask(with: request)
                nextTask.priority = URLSessionTask.lowPriority
                let nextEntry = Active(
                    target: cur.target,
                    origin: cur.origin,
                    cookies: cur.cookies,
                    expectedBytes: cur.expectedBytes,
                    dest: cur.dest,
                    part: cur.part,
                    task: nextTask,
                    resumeOffset: size,
                    total: cur.serverExpectedBytes,
                    isPrefetch: cur.isPrefetch
                )
                nextEntry.players = cur.players
                nextEntry.cancelWhenUnused = cur.cancelWhenUnused
                inFlight[nextTask.taskIdentifier] = nextEntry
                activeTaskId = nextTask.taskIdentifier
                nextTask.resume()
                return true
            }
            if continued { return }
            if !inFlightContainsPart(cur.part) {
                try? fm.setAttributes([.modificationDate: Date()], ofItemAtPath: cur.part.path)
            }
            return
        }

        let (stillCurrent, remainingParts): (Bool, Set<URL>) = lock.withLock {
            _ = inFlight.removeValue(forKey: task.taskIdentifier)
            let current = activeTaskId == task.taskIdentifier
            if current { activeTaskId = nil }
            return (current, Set(inFlight.values.map(\.part)))
        }
        guard stillCurrent else {
            if cur.resumable && !inFlightContainsPart(cur.part) {
                try? fm.setAttributes([.modificationDate: Date()], ofItemAtPath: cur.part.path)
            } else if !inFlightContainsPart(cur.part) {
                try? fm.removeItem(at: cur.part)
            }
            return
        }

        defer {
            startNextPrefetchIfIdle()
        }

        do {
            let attrs = try fm.attributesOfItem(atPath: cur.part.path)
            let size = (attrs[.size] as? NSNumber)?.int64Value ?? 0
            guard size > 0 else {
                try? fm.removeItem(at: cur.part)
                recordError("empty download", for: cur.dest)
                return
            }
            if cur.serverExpectedBytes > 0 && size != cur.serverExpectedBytes {
                try? fm.removeItem(at: cur.part)
                recordError("incomplete download", for: cur.dest)
                return
            }
            if fm.fileExists(atPath: cur.dest.path) { try? fm.removeItem(at: cur.dest) }
            // Same-volume atomic rename into final `.mp4` path.
            try fm.moveItem(at: cur.part, to: cur.dest)
            try? fm.setAttributes([.modificationDate: Date()], ofItemAtPath: cur.dest.path)
            _ = Self.makeRoom(in: cur.dest.deletingLastPathComponent(), needed: 0, keep: cur.dest, activeParts: remainingParts)
            lock.withLock {
                recentErrors[cur.dest.path] = nil
            }
        } catch {
            try? fm.removeItem(at: cur.part)
            recordError(error.localizedDescription, for: cur.dest)
        }
    }

    private func inFlightContainsPart(_ part: URL) -> Bool {
        lock.withLock {
            inFlight.values.contains { $0.part == part }
        }
    }

    private func recordError(_ message: String, for dest: URL) {
        lock.withLock {
            recentErrors[dest.path] = (Date(), message)
        }
    }
}
