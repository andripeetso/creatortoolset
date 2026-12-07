import CryptoKit
import Foundation

// On-demand local cache for Review videos on this Mac: streams a Review version's /play response directly into the
// signed-in account's proxy cache (`<ProxyCache.folder(server, account)>/.reviews/dl-<sha256>.mp4.part` -> `.mp4`)
// using the window's cookies, so Review plays and scrubs off local disk via `ctlocal://media/...` even for videos
// rendered on the server, uploaded directly, or created before local preview caching existed. Streaming directly to
// the target volume avoids writing multi-GB temp files onto the internal SSD when Download Location is external.

final class ReviewCache: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    static let shared = ReviewCache()

    /// Minimum free space kept on disk after caching a Review video (5 GB, matching api/work/cache.ts REVIEW_FLOOR_DEFAULT).
    static let floorBytes: Int64 = 5_000_000_000
    /// Soft cap for `.reviews/` before evicting least-recently-used cached Review videos (15 GB).
    static let capBytes: Int64 = 15_000_000_000
    /// Age after which an orphaned `.part` file from a crashed/interrupted download is swept by `makeRoom`.
    static let stalePartAge: TimeInterval = 600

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
        let dest: URL
        let part: URL
        let task: URLSessionDataTask
        var handle: FileHandle?
        var received: Int64 = 0
        var total: Int64
        var serverExpectedBytes: Int64 = -1
        var failedMessage: String?

        init(dest: URL, task: URLSessionDataTask, total: Int64) {
            self.dest = dest
            self.part = dest.appendingPathExtension("\(UUID().uuidString.prefix(8)).part")
            self.task = task
            self.total = total
        }
    }

    private let lock = NSLock()
    private var activeTaskId: Int?
    private var inFlight: [Int: Active] = [:]
    private var recentErrors: [String: (at: Date, message: String)] = [:]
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

    /// Cache destination inside `<accountFolder>/.reviews/dl-<sha256(target)>.mp4`.
    static func file(in accountFolder: URL, target: String) -> URL {
        let hash = SHA256.hash(data: Data(target.utf8)).map { String(format: "%02x", $0) }.joined()
        return accountFolder
            .appendingPathComponent(".reviews", isDirectory: true)
            .appendingPathComponent("dl-\(hash).mp4")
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
        activePart: URL? = nil,
        activeParts: Set<URL> = [],
        free: (URL) -> Int64? = ProxyCacheMove.freeSpace,
        now: Date = Date()
    ) -> Bool {
        let fm = FileManager.default
        guard (try? fm.createDirectory(at: dir, withIntermediateDirectories: true)) != nil else { return false }
        var liveParts = Set(activeParts.map(\.standardizedFileURL))
        if let activePart { liveParts.insert(activePart.standardizedFileURL) }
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

    /// Returns `.ready(path)` if `target` is cached locally, `.downloading(received, total)` if a download is running or
    /// just started, `.idle` if `checkOnly` and not cached, `.noSpace` if disk space is below the floor, or `.error`.
    func ensure(
        accountFolder: URL,
        origin: URL,
        target: String,
        expectedBytes: Int64,
        cookies: [HTTPCookie],
        checkOnly: Bool = false
    ) -> Status {
        guard Self.accepts(target), let url = URL(string: target, relativeTo: origin)?.absoluteURL else {
            return .error("invalid target")
        }
        let dest = Self.file(in: accountFolder, target: target)
        let fm = FileManager.default
        if let attrs = try? fm.attributesOfItem(atPath: dest.path),
           let size = (attrs[.size] as? NSNumber)?.int64Value, size > 0 {
            try? fm.setAttributes([.modificationDate: Date()], ofItemAtPath: dest.path)
            return .ready(path: dest.path)
        }

        let (state, activeParts): (Status?, Set<URL>) = lock.withLock {
            let parts = Set(inFlight.values.map(\.part))
            if let id = activeTaskId, let cur = inFlight[id], cur.dest == dest {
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

        let estimate = expectedBytes > 0 ? expectedBytes : 250_000_000
        guard Self.makeRoom(in: dest.deletingLastPathComponent(), needed: estimate, activeParts: activeParts) else {
            return .noSpace
        }

        var request = URLRequest(url: url)
        request.httpShouldHandleCookies = false
        request.allHTTPHeaderFields = HTTPCookie.requestHeaderFields(with: cookies)

        return lock.withLock {
            if let id = activeTaskId, let cur = inFlight[id], cur.dest == dest {
                return .downloading(received: cur.received, total: cur.total)
            }
            // Cancel any previous download for a different video so switching versions doesn't saturate bandwidth.
            // Keep the cancelled entry in `inFlight` so `didCompleteWithError` closes its handle and removes its `.part`.
            if let prevId = activeTaskId, let prev = inFlight[prevId] {
                prev.task.cancel()
            }
            let task = session.dataTask(with: request)
            // Keep priority below <video>'s own Range streaming so active playback stays responsive while caching.
            task.priority = URLSessionTask.lowPriority
            let entry = Active(dest: dest, task: task, total: max(0, expectedBytes))
            inFlight[task.taskIdentifier] = entry
            activeTaskId = task.taskIdentifier
            task.resume()
            return .downloading(received: 0, total: max(0, expectedBytes))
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

        guard let http = response as? HTTPURLResponse, http.statusCode == 200 else {
            let code = (response as? HTTPURLResponse)?.statusCode ?? 0
            cur.failedMessage = "HTTP \(code)"
            return completionHandler(.cancel)
        }
        guard Self.acceptsContentType(http.value(forHTTPHeaderField: "Content-Type")) else {
            cur.failedMessage = "unsupported content type"
            return completionHandler(.cancel)
        }

        let fm = FileManager.default
        do {
            try fm.createDirectory(at: cur.dest.deletingLastPathComponent(), withIntermediateDirectories: true)
            if fm.fileExists(atPath: cur.part.path) { try? fm.removeItem(at: cur.part) }
            guard fm.createFile(atPath: cur.part.path, contents: nil) else {
                cur.failedMessage = "could not create cache file"
                return completionHandler(.cancel)
            }
            cur.handle = try FileHandle(forWritingTo: cur.part)
            cur.serverExpectedBytes = response.expectedContentLength
            if response.expectedContentLength > 0 {
                lock.withLock { cur.total = response.expectedContentLength }
            }
            completionHandler(.allow)
        } catch {
            try? fm.removeItem(at: cur.part)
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
            cur.failedMessage = error.localizedDescription
            try? handle.close()
            cur.handle = nil
            dataTask.cancel()
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        let (cur, wasCurrent, remainingParts): (Active?, Bool, Set<URL>) = lock.withLock {
            let entry = inFlight.removeValue(forKey: task.taskIdentifier)
            let isCurrent = activeTaskId == task.taskIdentifier
            if isCurrent { activeTaskId = nil }
            return (entry, isCurrent, Set(inFlight.values.map(\.part)))
        }
        guard let cur else { return }
        try? cur.handle?.close()
        cur.handle = nil
        let fm = FileManager.default

        if error != nil || !wasCurrent {
            try? fm.removeItem(at: cur.part)
            guard wasCurrent else { return }
            let nsErr = error as NSError?
            let explicit = cur.failedMessage
            lock.withLock {
                if let explicit {
                    recentErrors[cur.dest.path] = (Date(), explicit)
                } else if let error, !(nsErr?.domain == NSURLErrorDomain && nsErr?.code == NSURLErrorCancelled) {
                    recentErrors[cur.dest.path] = (Date(), error.localizedDescription)
                }
            }
            return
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

    private func recordError(_ message: String, for dest: URL) {
        lock.withLock {
            recentErrors[dest.path] = (Date(), message)
        }
    }
}
