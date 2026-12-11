// A Media Library transcript made on this Mac with a speech model it has (contracts/devices.ts TRANSCRIBE_KIND,
// api/lib/computer-transcribe.ts). The step reaches this Mac the way a cut-out does (Relay.swift); its claim also says
// which models this Mac has and is downloading, and its answer which ones its owner wants on it (Dictation/SpeechModels.swift).
// Then, with the device token:
//   GET  /api/devices/relay/transcribe/:id        the audio: WAV, 16 kHz mono 16-bit
//   or, for a Media Library file (the job's options: version, path + bytes where it is on this Mac, proxy: the server's
//   proxy's bytes), the sound is cut here from this Mac's own copy, so the server decodes none (api/library/transcribe.ts
//   ownSound): the file itself, else its proxy in the worker's proxy cache, else the server's proxy downloaded there:
//   GET  /api/devices/relay/transcribe/:id/proxy  the proxy (never the original)
//   POST /api/devices/relay/transcribe/:id        { words: [{ text, start, end }], language } (seconds; ISO 639-1 or null)
//   or   /api/devices/relay/transcribe/:id/fail   { error } with a reason a person can read
// While it runs, a dedicated heartbeat thread keeps this Mac online and the step's lease alive (mirroring CardJob),
// even when all relay long-poll slots are occupied.
import Foundation

/// The step kind this Mac lists for a transcript (contracts/devices.ts TRANSCRIBE_KIND).
let transcribeKind = "transcribe"

/// This Mac's speech models as the relay sees them (Dictation/SpeechModels.swift `link`); tests give their own.
struct SpeechLink {
    /// The claim's model fields: `models` (it has), `getting` (downloading), `asked` (got on this Mac itself).
    var claim: () -> [String: Any]
    /// The server answered a claim that carried `sent` with the models its owner wants here. True when this Mac changed
    /// something at once (then it claims again, so the server sees it).
    var answered: (_ sent: [String: Any], _ wanted: [String]) -> Bool
    /// The words in 16 kHz mono samples, heard by `model` (a model this Mac has) among `languages` (none: any). `soon`:
    /// someone waits on it (the mic), so only a model already loaded hears it. `halt` turns true when the job stops.
    var transcribe: (_ model: String, _ languages: [String], _ samples: [Float], _ soon: Bool, _ halt: @escaping @Sendable () -> Bool) throws -> (words: [HeardWord], language: String?)

    init(
        claim: @escaping () -> [String: Any],
        answered: @escaping (_ sent: [String: Any], _ wanted: [String]) -> Bool,
        transcribe: @escaping (_ model: String, _ languages: [String], _ samples: [Float], _ soon: Bool, _ halt: @escaping @Sendable () -> Bool) throws -> (words: [HeardWord], language: String?)
    ) {
        self.claim = claim
        self.answered = answered
        self.transcribe = transcribe
    }

    init(
        claim: @escaping () -> [String: Any],
        answered: @escaping (_ sent: [String: Any], _ wanted: [String]) -> Bool,
        transcribe: @escaping (_ model: String, _ languages: [String], _ samples: [Float], _ soon: Bool) throws -> (words: [HeardWord], language: String?)
    ) {
        self.init(claim: claim, answered: answered) { model, languages, samples, soon, _ in
            try transcribe(model, languages, samples, soon)
        }
    }
}

/// Why a transcript can't be made, in words for the person.
struct TranscribeRefused: Error, Equatable {
    let why: String
}

/// The job is no longer this Mac's: nothing more to say.
private struct TranscribeGone: Error {}

/// One transcript step, from fetching the audio to sending the words or why not. Runs on the caller's thread.
struct TranscribeJob {
    let api: DeviceAPI
    let step: EditorJob
    let speech: SpeechLink
    /// the worker's proxy cache for this server (Worker.swift's data folder, api/work/cache.ts): read, and filled
    var proxies: URL? = nil
    var ffmpeg: URL? = HelperCheckJob.ffmpeg
    /// the folders the person gave this app (MediaFiles.swift): a file outside them is never read
    var granted: [String] = []
    /// seconds between heartbeat calls while this transcript runs (override in tests)
    var beatEvery: TimeInterval = 15
    /// returns true when the runner is stopping and this job should abort cleanly
    var stopped: @Sendable () -> Bool = { false }
    /// fingerprint function for local moved-file lookup (override in tests)
    var quickPrint: @Sendable (String) -> String? = { Imports.quickPrint($0) }

    /// Fallback heartbeat path when a server does not expose `/transcribe/:id/beat`: calls `deviceCaller` to refresh
    /// the Mac's online timestamp without touching any editor job (`id = 0` is never held).
    static let fallbackBeatPath = "/api/devices/relay/editor/job/0/beat"

    func run() -> (end: CardJob.End, more: Bool) {
        let base = "/api/devices/relay/transcribe/\(step.id)"
        let lease = Lease()
        Thread { [api, base, beatEvery, stopped] in Self.keep(lease, api: api, base: base, every: beatEvery, stopped: stopped) }.start()
        defer { lease.end() }
        let halt: @Sendable () -> Bool = { [stopped] in lease.isLost || stopped() || Task.isCancelled }
        let why: String
        do {
            if halt() { return (.gone, false) }
            let samples: [Float]
            if let ffmpeg, FileManager.default.isExecutableFile(atPath: ffmpeg.path), let src = try ownCopy(base, halt: halt) {
                if halt() { return (.gone, false) }
                samples = try Self.cut(ffmpeg: ffmpeg, src)
            } else {
                if halt() { return (.gone, false) }
                let audio = try api.get(base, tries: 2, timeout: 600)
                if audio.status == 401 { return (.gone, false) }
                guard audio.status == 200 else {
                    // here and not allowed: the server has no file to hand over either, so say what stands in the way. Only
                    // for a file of the size the server names, as the place check answers: a path alone is told nothing
                    if let path = step.options["path"], let bytes = Int64(step.options["bytes"] ?? ""), Self.size(path) == bytes,
                       case .status(403) = MediaFiles.gate(path, granted: granted) {
                        throw TranscribeRefused(why: "\(path) is not in a folder Creator Toolset was given on this Mac (dropped on its window or chosen).")
                    }
                    throw TranscribeRefused(why: "The recording could not be read from the server (HTTP \(audio.status)).")
                }
                samples = try WAVReader.samples(audio.data)
            }
            if halt() { return (.gone, false) }
            let heard = try speech.transcribe(step.model ?? "", step.languages, samples, step.soon, halt)
            if halt() { return (.gone, false) }
            let reply = try api.call("POST", base, Self.body(heard.words, language: heard.language), tries: 3, timeout: 300)
            if reply.status == 200 { return (.done, RelayRunner.editorWaits(reply.data)) }
            // no longer this Mac's (it took too long, or the Mac was removed): nothing more to say
            if reply.status == 404 || reply.status == 401 { return (.gone, false) }
            throw TranscribeRefused(why: "The server refused the words (HTTP \(reply.status)).")
        } catch is TranscribeGone {
            return (.gone, false)
        } catch is CancellationError where halt() {
            return (.gone, false)
        } catch let refused as TranscribeRefused {
            why = refused.why
        } catch {
            if halt() { return (.gone, false) }
            why = "This Mac could not transcribe it: \(error.localizedDescription)."
        }
        if halt() { return (.gone, false) }
        let reply = try? api.call("POST", "\(base)/fail", ["error": String(why.prefix(500))], tries: 4)
        return (.failed(why), reply.map { $0.status == 200 && RelayRunner.editorWaits($0.data) } ?? false)
    }

    /// Keeps this Mac online and the step's lease alive every `beatEvery` seconds (mirroring `CardJob.keep`).
    /// Tries `<base>/beat` first; on HTTP 404 falls back to `fallbackBeatPath` for the rest of the job.
    /// A network blip is not a lost step; only 401 or `<base>/beat` answering `{"ok": false}` loses the lease.
    static func keep(
        _ lease: Lease,
        api: DeviceAPI,
        base: String,
        every beatEvery: TimeInterval = 15,
        stopped: @Sendable () -> Bool = { false }
    ) {
        let step = min(0.2, max(0.01, beatEvery / 4))
        var since = 0.0
        var useFallback = false
        while !lease.isOver && !stopped() {
            Thread.sleep(forTimeInterval: step)
            since += step
            guard !lease.isOver, !stopped() else { break }
            guard since >= beatEvery else { continue }
            since = 0
            let path = useFallback ? fallbackBeatPath : "\(base)/beat"
            guard let reply = try? api.call("POST", path, tries: 1, timeout: 10) else { continue }
            guard !lease.isOver, !stopped() else { break }
            if !useFallback && reply.status == 404 {
                useFallback = true
                guard !lease.isOver, !stopped(), let fallback = try? api.call("POST", fallbackBeatPath, tries: 1, timeout: 10) else { continue }
                if fallback.status == 401 { lease.lose() }
                continue
            }
            if reply.status == 401 {
                lease.lose()
                continue
            }
            if !useFallback {
                let held = ((try? JSONSerialization.jsonObject(with: reply.data)) as? [String: Any])?["ok"] as? Bool
                if reply.status == 200 && held == false { lease.lose() }
            }
        }
    }

    /// Parses an HTTP `Content-Range: bytes <start>-<end>/<total|*>` response header.
    static func parseContentRange(_ header: String?) -> (start: Int64, end: Int64, total: Int64?)? {
        guard let raw = header?.trimmingCharacters(in: .whitespacesAndNewlines),
              raw.lowercased().hasPrefix("bytes ") else { return nil }
        let rest = raw.dropFirst(6).trimmingCharacters(in: .whitespaces)
        let slashParts = rest.split(separator: "/", omittingEmptySubsequences: false)
        guard slashParts.count == 2 else { return nil }
        let rangeParts = slashParts[0].split(separator: "-", omittingEmptySubsequences: false)
        guard rangeParts.count == 2,
              let start = Int64(rangeParts[0]),
              let end = Int64(rangeParts[1]),
              start >= 0, end >= start else { return nil }
        let totalSpec = String(slashParts[1])
        if totalSpec == "*" {
            return (start, end, nil)
        }
        guard let total = Int64(totalSpec), total > end else { return nil }
        return (start, end, total)
    }

    /// The Media Library file to cut the sound from, in the order the worker reads files (api/work/files.ts): the file
    /// itself where the server says it is on this Mac (same size, in a folder the person gave this app), a moved local
    /// copy matching its size and quick fingerprint inside granted folders, its proxy in the cache, else the server's
    /// proxy downloaded into the cache with HTTP Range resume and cancellation support. Nil when the job names no file
    /// or the server has no proxy of one that is not here: the server's audio then. Never the original from the server.
    func ownCopy(_ base: String, halt: @escaping @Sendable () -> Bool = { false }) throws -> URL? {
        let o = step.options
        guard let version = o["version"], version.range(of: "^[A-Za-z0-9_-]{1,100}$", options: .regularExpression) != nil else { return nil }
        if halt() { throw TranscribeGone() }
        if let path = o["path"], let bytes = Int64(o["bytes"] ?? ""), case .file(let real, _) = MediaFiles.gate(path, granted: granted), Self.size(real) == bytes {
            return URL(fileURLWithPath: real)
        }
        if let quick = o["quick"], !quick.isEmpty, let bytes = Int64(o["bytes"] ?? ""), bytes > 0,
           let matched = Self.findLocalByFingerprint(quick: quick, bytes: bytes, hintPath: o["path"], granted: granted, quickPrint: quickPrint, halt: halt) {
            return matched
        }
        if halt() { throw TranscribeGone() }
        guard let proxies, let want = Int64(o["proxy"] ?? ""), want >= 0 else { return nil }
        // a proxy with no size from the server is kept under its own name: a `version.mp4` cached before sizes were
        // checked (a0d67aa81) may be truncated, so it is not trusted here, and LookAwayJob reads that name in this folder
        let cached = proxies.appendingPathComponent(want == 0 ? "\(version).unsized.mp4" : "\(version).mp4")
        if let have = Self.size(cached.path) {
            if have > 0 && (want == 0 || have == want) { return cached }
            try? FileManager.default.removeItem(at: cached)
        }
        try FileManager.default.createDirectory(at: proxies, withIntermediateDirectories: true)
        let part = proxies.appendingPathComponent("\(version).mp4.part")
        let downloaded = try downloadProxy("\(base)/proxy", to: part, expectedBytes: want, halt: halt)
        if downloaded.status == 401 || downloaded.status == 404 {
            try? FileManager.default.removeItem(at: part)
            throw TranscribeGone()
        }
        let gotBytes = Self.size(part.path) ?? 0
        let expectedTotal = want > 0 ? want : downloaded.totalBytes
        guard (downloaded.status == 200 || downloaded.status == 206),
              gotBytes > 0,
              expectedTotal == nil || gotBytes == expectedTotal else {
            try? FileManager.default.removeItem(at: part)
            throw TranscribeRefused(why: "The proxy could not be downloaded from the server (HTTP \(downloaded.status)).")
        }
        // one trusted file per version: the verified download replaces the other name's copy (a size-unknown one leaves
        // the untrusted `version.mp4` gone; a size-known one leaves no `.unsized.mp4` behind)
        try? FileManager.default.removeItem(at: cached)
        try? FileManager.default.removeItem(at: proxies.appendingPathComponent(want == 0 ? "\(version).mp4" : "\(version).unsized.mp4"))
        try FileManager.default.moveItem(at: part, to: cached)
        return cached
    }

    /// Searches granted folders (starting near `hintPath`) for a regular media file of `bytes` whose `quickPrint`
    /// matches `quick`, always enforcing `MediaFiles.gate` so ungranted files are never read.
    static func findLocalByFingerprint(
        quick: String,
        bytes: Int64,
        hintPath: String?,
        granted: [String],
        quickPrint: @Sendable (String) -> String? = { Imports.quickPrint($0) },
        halt: @Sendable () -> Bool = { false },
        budget: Int = 20_000
    ) -> URL? {
        guard !quick.isEmpty, bytes > 0, !granted.isEmpty else { return nil }
        var roots: [String] = []
        var seenRoots = Set<String>()
        func addRoot(_ dir: String) {
            let clean = Imports.resolved(dir)
            guard !clean.isEmpty, Imports.inside(clean, granted) != nil, seenRoots.insert(clean).inserted else { return }
            roots.append(clean)
        }
        if let hintPath, !hintPath.isEmpty {
            var cur = (hintPath as NSString).deletingLastPathComponent
            for _ in 0..<3 {
                addRoot(cur)
                let parent = (cur as NSString).deletingLastPathComponent
                if parent == cur || parent.isEmpty { break }
                cur = parent
            }
        }
        for folder in granted { addRoot(folder) }

        let keys: [URLResourceKey] = [.isRegularFileKey, .fileSizeKey, .isDirectoryKey]
        var seenFiles = Set<String>()
        var looked = 0
        for root in roots {
            if halt() || looked >= budget { return nil }
            let url = URL(fileURLWithPath: root)
            guard let walk = FileManager.default.enumerator(
                at: url,
                includingPropertiesForKeys: keys,
                options: [.skipsHiddenFiles, .skipsPackageDescendants]
            ) else { continue }
            for case let entry as URL in walk {
                looked += 1
                if looked % 256 == 0, halt() { return nil }
                if looked > budget { return nil }
                let path = entry.path
                guard MediaFiles.isPlainMedia(path) else { continue }
                guard let vals = try? entry.resourceValues(forKeys: Set(keys)),
                      vals.isRegularFile == true,
                      vals.fileSize.map(Int64.init) == bytes else { continue }
                guard case .file(let real, _) = MediaFiles.gate(path, granted: granted),
                      seenFiles.insert(real).inserted else { continue }
                if quickPrint(real) == quick { return URL(fileURLWithPath: real) }
            }
        }
        return nil
    }

    /// Downloads `path` into `part` using HTTP Range resume when a partial file already exists on disk.
    /// Preserves `part` on cancellation or transient transport errors so the next attempt can resume.
    private func downloadProxy(
        _ path: String,
        to part: URL,
        expectedBytes want: Int64,
        halt: @escaping @Sendable () -> Bool
    ) throws -> (status: Int, totalBytes: Int64?) {
        guard let url = LibraryCopyJob.serverURL(path, base: api.base) else {
            throw TranscribeRefused(why: "The server sent a proxy URL this Mac won't download from.")
        }
        var existing = Self.size(part.path) ?? 0
        if want > 0 && existing == want { return (200, want) }
        if want > 0 && existing > want {
            try? FileManager.default.removeItem(at: part)
            existing = 0
        }
        var attempts = 0
        while true {
            if halt() { throw TranscribeGone() }
            if !FileManager.default.fileExists(atPath: part.path) {
                try Data().write(to: part)
                existing = 0
            }
            let handle = try FileHandle(forUpdating: part)
            var closed = false
            func closeHandle() {
                guard !closed else { return }
                closed = true
                try? handle.close()
            }
            defer { closeHandle() }
            if existing > 0 { try handle.seekToEnd() } else { try handle.truncate(atOffset: 0) }

            var request = URLRequest(url: url)
            request.timeoutInterval = 120
            request.setValue("Bearer \(api.token)", forHTTPHeaderField: "Authorization")
            request.setValue("CreatorToolsetMac/\(appVersion)", forHTTPHeaderField: "User-Agent")
            if existing > 0 { request.setValue("bytes=\(existing)-", forHTTPHeaderField: "Range") }

            let stream = ProxyDownloadStream(handle: handle, offset: existing, halt: halt, base: api.base)
            let session = URLSession(configuration: .ephemeral, delegate: stream, delegateQueue: nil)
            let task = session.dataTask(with: request)
            task.resume()
            var haltedWait = false
            while stream.done.wait(timeout: .now() + 0.05) == .timedOut {
                if halt() {
                    haltedWait = true
                    stream.markCancelled()
                    task.cancel()
                    _ = stream.done.wait(timeout: .now() + 2)
                    break
                }
            }
            if haltedWait || stream.isCancelled {
                session.invalidateAndCancel()
            } else {
                session.finishTasksAndInvalidate()
            }

            if haltedWait || stream.isCancelled || halt() { throw TranscribeGone() }
            if (stream.status == 416 || stream.badRange) && existing > 0 && attempts == 0 {
                attempts += 1
                closeHandle()
                try? FileManager.default.removeItem(at: part)
                existing = 0
                continue
            }
            if stream.badRange {
                closeHandle()
                try? FileManager.default.removeItem(at: part)
                throw TranscribeRefused(why: "The server sent an invalid byte range for the proxy.")
            }
            if let error = stream.error { throw error }
            try? handle.synchronize()
            return (stream.status, stream.expectedTotalBytes)
        }
    }

    /// The sound of `src` as 16 kHz mono samples, cut with the server's own arguments (api/library/transcribe.ts
    /// soundArgs: ffmpeg's own pick of the sound tracks, as from the proxy or the original), so the words are the same.
    static func cut(ffmpeg: URL, _ src: URL) throws -> [Float] {
        let base = ["-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", "-f", "s16le", "pipe:1"]
        do {
            return WAVReader.pcm16(try LookSheets.run(ffmpeg, ["-i", src.path] + base))
        } catch let failed as LibraryLookRefused {
            if failed.why.range(of: "(?:no decoder found|decoder.*not found)", options: [.regularExpression, .caseInsensitive]) != nil {
                do {
                    return WAVReader.pcm16(try LookSheets.run(ffmpeg, ["-i", src.path, "-map", "0:a:0"] + base))
                } catch let retry as LibraryLookRefused {
                    throw TranscribeRefused(why: retry.why.replacingOccurrences(of: "ffmpeg could not make the sheet", with: "This Mac could not read the sound of \(src.lastPathComponent)"))
                }
            }
            throw TranscribeRefused(why: failed.why.replacingOccurrences(of: "ffmpeg could not make the sheet", with: "This Mac could not read the sound of \(src.lastPathComponent)"))
        }
    }

    static func size(_ path: String) -> Int64? {
        ((try? FileManager.default.attributesOfItem(atPath: path))?[.size] as? NSNumber)?.int64Value
    }

    /// What the server takes (contracts/devices.ts parseTranscribeResult): Whisper's sound marks ([MUSIC]) and empty
    /// words left out, times finite, never negative and never ending before they start.
    static func body(_ words: [HeardWord], language: String?) -> [String: Any] {
        let kept: [[String: Any]] = words.compactMap { w in
            let text = WhisperKitTranscriber.sanitize(w.text)
            guard !text.isEmpty, w.start.isFinite, w.end.isFinite else { return nil }
            let start = max(0, w.start)
            return ["text": String(text.prefix(100)), "start": start, "end": max(start, w.end)]
        }
        let code = language.flatMap { $0.range(of: "^[a-z]{2,3}$", options: .regularExpression) != nil ? $0 : nil }
        return ["words": kept, "language": code ?? NSNull()]
    }
}

/// The server's audio as samples: a WAV of 16 kHz mono 16-bit PCM, its chunks found wherever they are.
enum WAVReader {
    static func samples(_ data: Data) throws -> [Float] {
        let wrong = TranscribeRefused(why: "The recording from the server is not a 16 kHz mono 16-bit WAV.")
        return try data.withUnsafeBytes { (raw: UnsafeRawBufferPointer) -> [Float] in
            func u32(_ at: Int) -> Int { Int(UInt32(littleEndian: raw.loadUnaligned(fromByteOffset: at, as: UInt32.self))) }
            func u16(_ at: Int) -> Int { Int(UInt16(littleEndian: raw.loadUnaligned(fromByteOffset: at, as: UInt16.self))) }
            func tag(_ at: Int) -> String { String(decoding: raw[at..<at + 4], as: UTF8.self) }
            guard raw.count >= 12, tag(0) == "RIFF", tag(8) == "WAVE" else { throw wrong }
            var at = 12
            var format = false
            while at + 8 <= raw.count {
                let size = u32(at + 4)
                let body = at + 8
                if tag(at) == "fmt " {
                    guard body + 16 <= raw.count, u16(body) == 1, u16(body + 2) == 1, u32(body + 4) == 16000, u16(body + 14) == 16 else { throw wrong }
                    format = true
                } else if tag(at) == "data" {
                    guard format else { throw wrong }
                    // a length past the end (a recording written as it streamed) reads what is there
                    return pcm16(data.subdata(in: data.startIndex + body..<data.startIndex + body + min(size, raw.count - body)))
                }
                at = body + size + (size & 1)
            }
            throw wrong
        }
    }

    /// 16-bit little-endian samples as floats in -1…1.
    static func pcm16(_ data: Data) -> [Float] {
        data.withUnsafeBytes { (raw: UnsafeRawBufferPointer) in
            (0..<raw.count / 2).map { Float(Int16(littleEndian: raw.loadUnaligned(fromByteOffset: $0 * 2, as: Int16.self))) / 32768 }
        }
    }
}

/// Streams a proxy download into an open `FileHandle`, supporting HTTP 206 Range resume, HTTP 200 reset fallback,
/// cross-origin Authorization stripping on redirects, and cooperative cancellation via `halt`.
private final class ProxyDownloadStream: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    let handle: FileHandle
    let offset: Int64
    let halt: @Sendable () -> Bool
    let base: URL
    let done = DispatchSemaphore(value: 0)
    private let stateLock = NSLock()
    private var cancelledFlag = false
    var status = 0
    var badRange = false
    var expectedResponseBytes: Int64?
    var expectedTotalBytes: Int64?
    var receivedBytes: Int64 = 0
    var error: Error?

    init(handle: FileHandle, offset: Int64, halt: @escaping @Sendable () -> Bool, base: URL) {
        self.handle = handle
        self.offset = offset
        self.halt = halt
        self.base = base
    }

    var isCancelled: Bool { stateLock.withLock { cancelledFlag } }
    func markCancelled() { stateLock.withLock { cancelledFlag = true } }

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(LibraryCopyJob.redirected(request, base: base))
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        let http = response as? HTTPURLResponse
        status = http?.statusCode ?? 0
        if halt() || isCancelled {
            markCancelled()
            completionHandler(.cancel)
            return
        }
        let headerLength = http?.value(forHTTPHeaderField: "Content-Length")
            .flatMap { Int64($0.trimmingCharacters(in: .whitespaces)) }
            .flatMap { $0 >= 0 ? $0 : nil }
        let responseLength = headerLength ?? (response.expectedContentLength >= 0 ? response.expectedContentLength : nil)
        if status == 206 {
            guard let range = TranscribeJob.parseContentRange(http?.value(forHTTPHeaderField: "Content-Range")),
                  range.start == offset else {
                badRange = true
                completionHandler(.cancel)
                return
            }
            let sliceBytes = range.end - range.start + 1
            if let responseLength, responseLength != sliceBytes {
                badRange = true
                completionHandler(.cancel)
                return
            }
            expectedResponseBytes = sliceBytes
            expectedTotalBytes = range.total ?? (offset + sliceBytes)
        } else if status == 200 {
            // Server ignored Range and sent the full body: truncate partial to 0 and overwrite cleanly.
            if offset > 0 {
                do {
                    try handle.truncate(atOffset: 0)
                    try handle.seek(toOffset: 0)
                } catch {
                    self.error = error
                }
            }
            expectedResponseBytes = responseLength
            expectedTotalBytes = responseLength
        }
        completionHandler((status == 200 || status == 206) && error == nil ? .allow : .cancel)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        guard error == nil, !badRange, !isCancelled else { return }
        if halt() {
            markCancelled()
            dataTask.cancel()
            return
        }
        do {
            try handle.write(contentsOf: data)
            receivedBytes += Int64(data.count)
        } catch {
            self.error = error
            dataTask.cancel()
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        if !isCancelled, !badRange, self.error == nil {
            if let error, status == 0 || status == 200 || status == 206 {
                self.error = error
            } else if (status == 200 || status == 206), let expected = expectedResponseBytes, receivedBytes != expected {
                self.error = URLError(.networkConnectionLost)
            }
        }
        done.signal()
    }
}
