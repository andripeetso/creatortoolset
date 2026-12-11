import Darwin
import Foundation
import Security

// Loopback HTTP/1.1 byte-range media server (`http://127.0.0.1:<port>/<token>/media/<base64url-path>`) for `<video>`
// playback on this Mac. `ctlocal://` (`WKURLSchemeHandler`) hands every chunk and every cancelled seek through the app's
// main thread; here WebKit's network process reads `127.0.0.1` directly and a seek just closes the socket.
//
// Security matches `ProjectScheme`: bound to `127.0.0.1` only, and each window registers its own 256-bit token, injected
// only into that window's main frame, so a request is judged by `MediaFiles.gate` against the folders, workspace, and
// account proxy cache of the window that holds the token (one server's page never reads another server's folders).

final class LocalMediaServer: @unchecked Sendable {
    typealias ContextReader = @MainActor (_ workspace: String?) -> (page: URL?, granted: [String], cache: String?, ask: (@Sendable () async -> String?)?)

    static let shared = LocalMediaServer()

    private(set) var port: UInt16 = 0
    private var listenFD: Int32 = -1
    private let stateLock = NSLock()
    private var started = false
    private var readers: [String: ContextReader] = [:]

    private struct Passed {
        let real: String
        let type: String
        let dev: dev_t
        let ino: ino_t
        let at: CFAbsoluteTime
        let gen: UInt64
    }
    private let passedLock = NSLock()
    private var passed: [String: Passed] = [:]
    var gateKept: CFTimeInterval = 2.0

    private static let ioChunk = 256 << 10
    private static let maxHeaderBytes = 16 << 10

    deinit {
        stop()
    }

    static func randomToken() -> String {
        var bytes = [UInt8](repeating: 0, count: 32)
        _ = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
        return Data(bytes).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    /// Starts the listener if needed and registers one window's gate; the answer is that window's base URL, or nil when
    /// no loopback port could be opened (the page then keeps `ctlocal://`).
    func register(token: String = LocalMediaServer.randomToken(), _ reader: @escaping ContextReader) -> String? {
        let p = start()
        guard p > 0 else { return nil }
        stateLock.withLock { readers[token] = reader }
        return "http://127.0.0.1:\(p)/\(token)"
    }

    func unregister(token: String) {
        stateLock.withLock { readers[token] = nil }
        passedLock.withLock { passed = passed.filter { !$0.key.hasPrefix("\(token)|") } }
    }

    func invalidateCache() {
        passedLock.withLock { passed.removeAll() }
    }

    @discardableResult
    func start() -> UInt16 {
        stateLock.lock()
        if started {
            let p = port
            stateLock.unlock()
            return p
        }
        let fd = socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else {
            stateLock.unlock()
            return 0
        }
        var yes: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &yes, socklen_t(MemoryLayout<Int32>.size))

        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = 0
        addr.sin_addr = in_addr(s_addr: inet_addr("127.0.0.1"))

        let bound = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        guard bound == 0, listen(fd, 64) == 0 else {
            close(fd)
            stateLock.unlock()
            return 0
        }

        var actual = sockaddr_in()
        var len = socklen_t(MemoryLayout<sockaddr_in>.size)
        let named = withUnsafeMutablePointer(to: &actual) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                getsockname(fd, $0, &len)
            }
        }
        guard named == 0 else {
            close(fd)
            stateLock.unlock()
            return 0
        }

        listenFD = fd
        port = UInt16(bigEndian: actual.sin_port)
        started = true
        let assignedPort = port
        stateLock.unlock()

        DispatchQueue.global(qos: .userInteractive).async { [weak self] in
            self?.acceptLoop(fd: fd)
        }
        return assignedPort
    }

    func stop() {
        let fd: Int32 = stateLock.withLock {
            started = false
            port = 0
            let cur = listenFD
            listenFD = -1
            return cur
        }
        if fd >= 0 {
            Darwin.shutdown(fd, SHUT_RDWR)
            close(fd)
        }
        passedLock.withLock { passed.removeAll() }
    }

    private func acceptLoop(fd: Int32) {
        while true {
            var clientAddr = sockaddr_in()
            var len = socklen_t(MemoryLayout<sockaddr_in>.size)
            let client = withUnsafeMutablePointer(to: &clientAddr) {
                $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                    accept(fd, $0, &len)
                }
            }
            if client < 0 {
                // a client that hung up before it was taken, or no file slot free for a moment: keep serving.
                // The listener itself closed (stop()) ends the loop.
                let err = errno
                if err == EMFILE || err == ENFILE { usleep(50_000) }
                if err == EINTR || err == ECONNABORTED || err == EMFILE || err == ENFILE { continue }
                break
            }
            var yes: Int32 = 1
            setsockopt(client, SOL_SOCKET, SO_NOSIGPIPE, &yes, socklen_t(MemoryLayout<Int32>.size))
            DispatchQueue.global(qos: .userInitiated).async { [weak self] in
                guard let self else {
                    close(client)
                    return
                }
                self.handleConnection(client)
            }
        }
    }

    private func handleConnection(_ fd: Int32) {
        defer { close(fd) }
        var tv = timeval(tv_sec: 10, tv_usec: 0)
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))

        guard let head = readRequestHead(fd: fd) else { return }
        let lines = head.components(separatedBy: "\r\n")
        guard let first = lines.first else { return }
        let reqParts = first.split(separator: " ")
        guard reqParts.count >= 2 else {
            sendStatus(fd, 400)
            return
        }
        let method = String(reqParts[0])
        let target = String(reqParts[1])

        if method == "OPTIONS" {
            sendStatus(fd, 204)
            return
        }
        guard method == "GET" || method == "HEAD" else {
            sendStatus(fd, 405, extra: ["Allow": "GET, HEAD, OPTIONS"])
            return
        }
        let headOnly = method == "HEAD"

        var rangeHeader: String?
        for line in lines.dropFirst() {
            if line.isEmpty { break }
            if let colon = line.firstIndex(of: ":") {
                let name = line[..<colon].trimmingCharacters(in: .whitespaces)
                if name.caseInsensitiveCompare("Range") == .orderedSame {
                    rangeHeader = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
                }
            }
        }

        guard let comps = URLComponents(string: "http://127.0.0.1\(target)") else {
            sendStatus(fd, 403)
            return
        }
        let segs = comps.path.split(separator: "/", maxSplits: 2, omittingEmptySubsequences: false)
        guard segs.count == 3, segs[0].isEmpty, segs[2].hasPrefix("media/"),
              let reader = stateLock.withLock({ readers[String(segs[1])] }) else {
            sendStatus(fd, 403)
            return
        }
        let token = String(segs[1])
        let encoded = String(segs[2].dropFirst("media/".count))
        guard !encoded.isEmpty,
              let schemeURL = URL(string: "\(ProjectScheme.scheme)://\(MediaFiles.host)/\(encoded)"),
              let filePath = MediaFiles.path(from: schemeURL) else {
            sendStatus(fd, 404)
            return
        }
        let workspace = comps.queryItems?.first(where: { $0.name == "ws" })?.value
        serveMedia(fd: fd, reader: reader, filePath: filePath, key: "\(token)|\(workspace ?? "")|\(encoded)", workspace: workspace, rangeHeader: rangeHeader, headOnly: headOnly)
    }

    private func readRequestHead(fd: Int32) -> String? {
        var buf = Data()
        var scratch = [UInt8](repeating: 0, count: 4096)
        let marker = Data("\r\n\r\n".utf8)
        while buf.count < Self.maxHeaderBytes {
            let n = scratch.withUnsafeMutableBytes { recv(fd, $0.baseAddress!, $0.count, 0) }
            if n <= 0 { return nil }
            buf.append(contentsOf: scratch[0..<n])
            if let range = buf.range(of: marker) {
                return String(data: buf[..<range.lowerBound], encoding: .utf8)
            }
        }
        return nil
    }

    private func serveMedia(fd: Int32, reader: @escaping ContextReader, filePath: String, key cacheKey: String, workspace: String?, rangeHeader: String?, headOnly: Bool) {
        let gen = ProjectScheme.currentGateGeneration
        if !headOnly,
           let hit = passedLock.withLock({ passed[cacheKey] }),
           hit.gen == gen,
           CFAbsoluteTimeGetCurrent() - hit.at < gateKept {
            if streamFile(fd: fd, file: URL(fileURLWithPath: hit.real), type: hit.type, rangeHeader: rangeHeader, headOnly: false, only: hit) {
                return
            }
            passedLock.withLock { if passed[cacheKey]?.at == hit.at { passed[cacheKey] = nil } }
        }

        let snap: (page: URL?, granted: [String], cache: String?, ask: (@Sendable () async -> String?)?, gen: UInt64) = DispatchQueue.main.sync {
            MainActor.assumeIsolated {
                let c = reader(workspace)
                return (c.page, c.granted, c.cache, c.ask, ProjectScheme.currentGateGeneration)
            }
        }

        var decision = MediaFiles.gate(filePath, granted: snap.granted, cache: snap.cache, firstRead: true)
        if case .status(let code) = decision, (code == 403 || code == 415), let ask = snap.ask,
           let page = snap.page, ProxyCache.holds(filePath, page: page) {
            let sem = DispatchSemaphore(value: 0)
            let box = AskBox()
            Task {
                box.cache = await ask()
                sem.signal()
            }
            _ = sem.wait(timeout: .now() + 5)
            let refreshed: (granted: [String], cache: String?, gen: UInt64)? = DispatchQueue.main.sync {
                MainActor.assumeIsolated {
                    let cur = reader(workspace)
                    guard MediaFiles.serverKey(cur.page) == MediaFiles.serverKey(page) else { return nil }
                    return (cur.granted, cur.cache ?? box.cache, ProjectScheme.currentGateGeneration)
                }
            }
            if let refreshed {
                decision = MediaFiles.gate(filePath, granted: refreshed.granted, cache: refreshed.cache, firstRead: true)
                handleDecision(decision, fd: fd, cacheKey: cacheKey, gen: refreshed.gen, rangeHeader: rangeHeader, headOnly: headOnly)
                return
            }
        }
        handleDecision(decision, fd: fd, cacheKey: cacheKey, gen: snap.gen, rangeHeader: rangeHeader, headOnly: headOnly)
    }

    private func handleDecision(_ decision: MediaFiles.Gate, fd: Int32, cacheKey: String, gen: UInt64, rangeHeader: String?, headOnly: Bool) {
        switch decision {
        case .status(let status):
            sendStatus(fd, status)
        case .diskAway(let disk):
            let body = (try? JSONSerialization.data(withJSONObject: ["state": "disk_away", "disk": disk])) ?? Data()
            sendStatus(fd, 409, extra: ["Content-Type": "application/json", "Content-Length": "\(body.count)"], body: headOnly ? nil : body)
        case .file(let real, let type):
            let cacheable = ProjectScheme.mayCache(real, disks: Places.shared.diskList())
            _ = streamFile(
                fd: fd,
                file: URL(fileURLWithPath: real),
                type: type,
                rangeHeader: rangeHeader,
                headOnly: headOnly,
                keep: cacheable ? cacheKey : nil,
                gen: gen
            )
        }
    }

    /// Parses an HTTP `Range` header without `ProjectScheme.openRangeCap` truncation: over real loopback HTTP,
    /// `AVURLAsset` expects `bytes=start-` to span to `size - 1` and simply closes the socket when seeking elsewhere.
    static func httpByteRange(header: String?, size: Int64) -> ClosedRange<Int64>? {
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
                end = size - 1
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

    @discardableResult
    private func streamFile(
        fd: Int32,
        file: URL,
        type: String,
        rangeHeader: String?,
        headOnly: Bool,
        only: Passed? = nil,
        keep: String? = nil,
        gen: UInt64 = ProjectScheme.currentGateGeneration
    ) -> Bool {
        var info = stat()
        guard let handle = try? FileHandle(forReadingFrom: file), fstat(handle.fileDescriptor, &info) == 0 else {
            if only == nil { sendStatus(fd, 404) }
            return only == nil
        }
        defer { try? handle.close() }
        if let only, only.dev != info.st_dev || only.ino != info.st_ino { return false }
        if let keep, gateKept > 0 {
            let now = CFAbsoluteTimeGetCurrent()
            let current = ProjectScheme.currentGateGeneration
            passedLock.withLock {
                passed = passed.filter { $0.value.gen == current && now - $0.value.at < gateKept }
                if gen == current {
                    passed[keep] = Passed(real: file.path, type: type, dev: info.st_dev, ino: info.st_ino, at: now, gen: gen)
                }
            }
        }

        let size = Int64(info.st_size)
        var start: Int64 = 0
        var end = size - 1
        var status = 200
        var headers: [String: String] = [
            "Content-Type": type,
            "Accept-Ranges": "bytes",
        ].merging(MediaFiles.served(type)) { $1 }
        if let rangeHeader {
            guard let r = Self.httpByteRange(header: rangeHeader, size: size) else {
                sendStatus(fd, 416, extra: ["Content-Range": "bytes */\(size)"])
                return true
            }
            start = r.lowerBound
            end = r.upperBound
            status = 206
            headers["Content-Range"] = "bytes \(start)-\(end)/\(size)"
        }
        let length = size == 0 ? 0 : (end - start + 1)
        headers["Content-Length"] = "\(length)"

        if headOnly || length == 0 {
            sendStatus(fd, status, extra: headers)
            return true
        }
        guard writeAll(fd: fd, data: Data(responseHead(status, extra: headers).utf8)) else {
            return true
        }

        let fileFD = handle.fileDescriptor
        var offset = off_t(start)
        var left = length
        var buf = [UInt8](repeating: 0, count: Self.ioChunk)
        while left > 0 {
            let want = Int(min(left, Int64(Self.ioChunk)))
            let readCount = buf.withUnsafeMutableBytes { pread(fileFD, $0.baseAddress!, want, offset) }
            if readCount <= 0 { break }
            let wrote = buf.withUnsafeBytes { raw in
                writeRaw(fd: fd, base: raw.baseAddress!, count: readCount)
            }
            if !wrote { break }
            offset += off_t(readCount)
            left -= Int64(readCount)
        }
        return true
    }

    private func responseHead(_ status: Int, extra: [String: String] = [:]) -> String {
        let reason: String
        switch status {
        case 200: reason = "OK"
        case 204: reason = "No Content"
        case 206: reason = "Partial Content"
        case 400: reason = "Bad Request"
        case 403: reason = "Forbidden"
        case 404: reason = "Not Found"
        case 405: reason = "Method Not Allowed"
        case 409: reason = "Conflict"
        case 415: reason = "Unsupported Media Type"
        case 416: reason = "Range Not Satisfiable"
        case 503: reason = "Service Unavailable"
        default: reason = "Error"
        }
        var headers: [String: String] = [
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
            "Access-Control-Allow-Headers": "Range",
            "Access-Control-Allow-Private-Network": "true",
            "Access-Control-Expose-Headers": "Content-Range, Content-Length, Content-Type, Accept-Ranges",
            "Connection": "close",
        ]
        headers.merge(extra) { _, new in new }
        var lines = ["HTTP/1.1 \(status) \(reason)"]
        for (k, v) in headers {
            lines.append("\(k): \(v)")
        }
        lines.append("")
        lines.append("")
        return lines.joined(separator: "\r\n")
    }

    private func sendStatus(_ fd: Int32, _ status: Int, extra: [String: String] = [:], body: Data? = nil) {
        var hdrs = extra
        if hdrs["Content-Length"] == nil {
            hdrs["Content-Length"] = "\(body?.count ?? 0)"
        }
        guard writeAll(fd: fd, data: Data(responseHead(status, extra: hdrs).utf8)) else { return }
        if let body, !body.isEmpty {
            _ = writeAll(fd: fd, data: body)
        }
    }

    private func writeAll(fd: Int32, data: Data) -> Bool {
        data.withUnsafeBytes { raw in
            guard let base = raw.baseAddress else { return true }
            return writeRaw(fd: fd, base: base, count: raw.count)
        }
    }

    private func writeRaw(fd: Int32, base: UnsafeRawPointer, count: Int) -> Bool {
        var sent = 0
        while sent < count {
            let n = Darwin.send(fd, base.advanced(by: sent), count - sent, 0)
            if n < 0 {
                if errno == EINTR { continue }
                return false
            }
            if n == 0 { return false }
            sent += n
        }
        return true
    }
}

private final class AskBox: @unchecked Sendable {
    var cache: String?
}
