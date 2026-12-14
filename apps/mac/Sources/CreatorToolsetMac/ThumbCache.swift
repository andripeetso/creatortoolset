import CryptoKit
import Foundation

// The Media Library's thumbnails and sprites and Review's thumbnails, kept on this Mac: `ctlocal://thumb/<base64url of the server path with its
// query>` (the page's localThumb, src/lib/local-thumbs.ts). ProjectScheme answers it: from Caches/Thumbs when the cache
// holds the file, else from the page's own server with the window's cookies, and a 200 is kept. A file is keyed by the
// server's origin, the account's proxy folder there (ProxyCache.allowed: one per server and account) and the path with
// its query, so a remade thumb (its `v=` changes) is a new file and another account never reads one.

enum ThumbCache {
    static let host = "thumb"
    /// The least recently used files go first once the folder is over this many bytes.
    static let limit: Int64 = 1 << 30

    static var dir: URL {
        FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appendingPathComponent("Thumbs", isDirectory: true)
    }

    /// The address of a server path (with its query) in the thumb scheme.
    static func url(target: String) -> URL {
        let b64 = Data(target.utf8).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
        return URL(string: "\(ProjectScheme.scheme)://\(host)/\(b64)")!
    }

    /// The server path and query a thumb address names, when `accepts` takes it; nil for anything else.
    static func target(from url: URL) -> String? {
        guard url.host == host else { return nil }
        var b64 = String(url.path.dropFirst())
        guard !b64.isEmpty, b64.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "_") }) else { return nil }
        b64 = b64.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        b64 += String(repeating: "=", count: (4 - b64.count % 4) % 4)
        guard let data = Data(base64Encoded: b64), let target = String(data: data, encoding: .utf8), accepts(target) else { return nil }
        return target
    }

    /// Only a Media Library thumb or sprite of one version, /api/library/media/<id>/(thumb|sprite), or a Review version's
    /// thumb or sprite, /api/review/assets/<id>/v/<n>/(thumb|sprite), and after a `?` only plain query characters. Nothing else reaches the
    /// server through this scheme.
    static func accepts(_ target: String) -> Bool {
        let parts = target.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false)
        guard parts.count == 1 || parts[1].allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || "_=&.-".contains($0)) }) else { return false }
        let s = parts[0].split(separator: "/", omittingEmptySubsequences: false)
        let id = { (x: Substring) in !x.isEmpty && x.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "_") }) }
        guard s.count >= 6, s[0].isEmpty, s[1] == "api" else { return false }
        if s.count == 6 { return s[2] == "library" && s[3] == "media" && id(s[4]) && (s[5] == "thumb" || s[5] == "sprite") }
        return s.count == 8 && s[2] == "review" && s[3] == "assets" && id(s[4]) && s[5] == "v"
            && !s[6].isEmpty && s[6].allSatisfy({ $0.isASCII && $0.isNumber }) && (s[7] == "thumb" || s[7] == "sprite")
    }

    /// The page's server as an origin (scheme, host, port): the base the target is asked of.
    static func origin(_ page: URL) -> URL? {
        var parts = URLComponents(url: page, resolvingAgainstBaseURL: false)
        parts?.path = ""
        parts?.query = nil
        parts?.fragment = nil
        return parts?.url
    }

    /// The cache file of a thumb: one per server, account (its proxy folder, ProxyCache.allowed) and target.
    static func file(in dir: URL, origin: URL, account: String, target: String) -> URL {
        let key = Data("\(origin.absoluteString)\n\(account)\n\(target)".utf8)
        return dir.appendingPathComponent(SHA256.hash(data: key).map { String(format: "%02x", $0) }.joined() + ".jpg")
    }

    /// Background queue for thumbnail disk writes, pruning, and deferred LRU mtime updates.
    static let ioQueue = DispatchQueue(label: "com.creatortoolset.thumb-io", qos: .utility)

    /// The kept bytes of a file, its use time renewed at most once an hour (the least recently used goes first in `prune`); nil when not kept.
    static func read(_ file: URL) -> Data? {
        guard let data = try? Data(contentsOf: file) else { return nil }
        touchIfStale(file)
        return data
    }

    /// Reads cached bytes without blocking on `stat`/`utimes` metadata writes; renews stale (>1h) mtime off the hot path.
    static func readFast(_ file: URL) -> Data? {
        guard let data = try? Data(contentsOf: file) else { return nil }
        ioQueue.async { touchIfStale(file) }
        return data
    }

    private static func touchIfStale(_ file: URL) {
        let mtime = (try? FileManager.default.attributesOfItem(atPath: file.path))?[.modificationDate] as? Date
        if mtime == nil || Date().timeIntervalSince(mtime!) > 3600 {
            try? FileManager.default.setAttributes([.modificationDate: Date()], ofItemAtPath: file.path)
        }
    }

    static func write(_ data: Data, to file: URL) throws {
        try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        try data.write(to: file, options: .atomic)
    }

    private static let lock = NSLock()
    private static var lastPrune = Date.distantPast

    /// `prune` at most every ten minutes, after a write.
    static func pruneIfDue(_ dir: URL) {
        let due = lock.withLock { () -> Bool in
            guard Date().timeIntervalSince(lastPrune) > 600 else { return false }
            lastPrune = Date()
            return true
        }
        if due { prune(dir, cap: limit) }
    }

    /// Deletes the least recently used files until the folder is at most `cap` bytes.
    static func prune(_ dir: URL, cap: Int64) {
        let keys: Set<URLResourceKey> = [.contentModificationDateKey, .fileSizeKey]
        let files = ((try? FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: Array(keys))) ?? []).map { file -> (URL, Date, Int64) in
            let values = try? file.resourceValues(forKeys: keys)
            return (file, values?.contentModificationDate ?? .distantPast, Int64(values?.fileSize ?? 0))
        }
        var total = files.reduce(Int64(0)) { $0 + $1.2 }
        for (file, _, size) in files.sorted(by: { $0.1 < $1.1 }) where total > cap {
            try? FileManager.default.removeItem(at: file)
            total -= size
        }
    }

    /// Bounds concurrent server thumbnail fetches and serves waiters newest-first (LIFO) so fast scrolling never
    /// floods the server or starves visible tiles behind scrolled-past rows. Cancelled tasks exit without waiting.
    actor FetchGate {
        private let limit: Int
        private var active = 0
        private var waiters: [(id: UUID, continuation: CheckedContinuation<Bool, Never>)] = []

        init(limit: Int) { self.limit = max(1, limit) }

        func acquire() async -> Bool {
            if Task.isCancelled { return false }
            if active < limit {
                active += 1
                return true
            }
            let id = UUID()
            return await withTaskCancellationHandler {
                await withCheckedContinuation { (c: CheckedContinuation<Bool, Never>) in
                    if Task.isCancelled {
                        c.resume(returning: false)
                    } else {
                        waiters.append((id, c))
                    }
                }
            } onCancel: {
                Task { await self.cancelWaiter(id) }
            }
        }

        private func cancelWaiter(_ id: UUID) {
            if let idx = waiters.firstIndex(where: { $0.id == id }) {
                let waiter = waiters.remove(at: idx)
                waiter.continuation.resume(returning: false)
            }
        }

        func release() {
            if let next = waiters.popLast() {
                next.continuation.resume(returning: true)
                return
            }
            active = max(0, active - 1)
        }
    }

    static let fetchGate = FetchGate(limit: 12)

    /// No URL cache under it: the kept file is the only copy on this Mac.
    static let session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.httpMaximumConnectionsPerHost = 12
        config.timeoutIntervalForRequest = 20
        return URLSession(configuration: config, delegate: Redirects(), delegateQueue: nil)
    }()

    /// A redirect off the server (a bucket's signed link) is followed without the window's cookies: URLSession keeps a
    /// request's own headers on the next one, and the sign-in must never reach another host.
    static func followed(_ next: URLRequest, from original: URL?) -> URLRequest {
        guard let to = next.url, let from = original,
              to.scheme != from.scheme || to.host != from.host || to.port != from.port else { return next }
        var stripped = next
        stripped.setValue(nil, forHTTPHeaderField: "Cookie")
        return stripped
    }

    final class Redirects: NSObject, URLSessionTaskDelegate {
        func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                        newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
            completionHandler(ThumbCache.followed(request, from: task.originalRequest?.url))
        }
    }

    /// The server's answer to a target: its status, bytes and Cache-Control, asked of `origin` with the window's cookies.
    static func fetch(origin: URL, target: String, cookies: [HTTPCookie]) async throws -> (status: Int, data: Data, cacheControl: String?) {
        try await fetch(origin: origin, target: target, cookies: { cookies })
    }

    /// Gated newest-first fetch: resolves cookies only once a concurrency slot is acquired so cancelled scrolled-past
    /// thumbnails never touch WebKit's cookie store or the network.
    static func fetch(origin: URL, target: String, cookies: @escaping @Sendable () async -> [HTTPCookie]) async throws -> (status: Int, data: Data, cacheControl: String?) {
        guard await fetchGate.acquire() else { throw CancellationError() }
        do {
            try Task.checkCancellation()
            let jar = await cookies()
            try Task.checkCancellation()
            var request = URLRequest(url: URL(string: target, relativeTo: origin) ?? origin)
            request.httpShouldHandleCookies = false
            request.allHTTPHeaderFields = HTTPCookie.requestHeaderFields(with: jar)
            let (data, response) = try await session.data(for: request)
            let http = response as? HTTPURLResponse
            await fetchGate.release()
            return (http?.statusCode ?? 0, data, http?.value(forHTTPHeaderField: "Cache-Control"))
        } catch {
            await fetchGate.release()
            throw error
        }
    }

    /// Whether an answer is kept: a 200, and for a Review thumb only one the server says never changes (its managers'; a
    /// teammate's may be hidden later by Blur faces, api/review.ts).
    static func keeps(target: String, status: Int, cacheControl: String?) -> Bool {
        status == 200 && (!target.hasPrefix("/api/review/") || cacheControl?.contains("immutable") == true)
    }

    /// Whether WebKit may hold this `ctlocal://thumb/` response in its immutable memory cache: only for a known account,
    /// never for Review (whose path does not encode account/role), and only when versioned with `v=` (matching api/library/routes.ts).
    static func isWebCacheImmutable(target: String, account: String?) -> Bool {
        account != nil && !target.hasPrefix("/api/review/") && (target.contains("?v=") || target.contains("&v="))
    }
}
