// This Mac as one of the person's computers that run speech models (Settings → AI → Voice, "Models on your
// computers"). Its claim (Relay.swift, TranscribeJob.swift) says which dictation models it has and is downloading, and
// the server answers with the ones its owner wants here. There is one Download and one Remove (Dictation `fetch` and
// `remove`): pressed in Settings' Dictation row they run here at once and the next claim tells the server
// (`asked`, or the model is gone); pressed on the Voice page they reach this Mac as the server's wish (`want`).
// The earlier dictation app's folder is only ever read: a model there that is removed is set aside, never deleted.
// Every server this Mac takes work from says what it wants; a model goes only when no server signed in here wants it.
import Darwin
import Foundation
import WhisperKit

@MainActor
final class SpeechModels {
    static let shared = SpeechModels()

    /// After a model came, went or started downloading: the relay claims, so the server knows at once. Set by the Shell.
    var onChange: (() -> Void)?
    /// The server's wishes waiting for a download (one runs at a time), and the ones whose download failed, with when.
    private var queue: [String] = []
    private var failed: [String: Date] = [:]
    /// A failed download is tried again this long after, when it is still wanted.
    nonisolated static let retry: TimeInterval = 300

    private static let askedKey = "dictation.asked"
    /// Each server's last wishes, by host. Kept across launches: a server that has not answered yet since the app opened
    /// still keeps its models (the first server to answer would otherwise remove the others').
    private static let wantsKey = "dictation.wants"
    /// Whether a server still counts: this Mac is signed in to it. Tests set it.
    var signedIn: (String) -> Bool = { DeviceVault.hasToken(forHostKey: $0) }
    nonisolated private static let asideKey = "dictation.setAside"

    func changed() { onChange?() }

    /// The person got `id` on this Mac (Settings, a first dictation): the next claim asks the server to keep it.
    func asked(_ id: String) {
        let d = UserDefaults.standard
        d.set(Array(Set((d.stringArray(forKey: Self.askedKey) ?? []) + [id])).sorted(), forKey: Self.askedKey)
    }

    /// The setup page's download, not asked yet (it asks at Get Started): not removed while the page is open.
    var pageHolds: String?

    /// A download stopped on purpose (the setup page left, dictation switched off): not tried again, no retry.
    func stopped(_ id: String) {
        failed[id] = nil
        changed()
        startNext()
    }

    func finished(_ id: String, ok: Bool) {
        failed[id] = ok ? nil : Date()
        // reported as getting meanwhile, so the server does not ask again on every poll; then a claim asks it again
        if !ok { DispatchQueue.main.asyncAfter(deadline: .now() + Self.retry + 1) { SpeechModels.shared.changed() } }
        changed()
        startNext()
    }

    /// The models here, by catalog id (ModelRegistry ids are contracts/voice.ts STT_MODELS ids).
    static func held() -> [String] {
        ModelRegistry.shared.filter(\.onDisk).map(\.id)
    }

    /// The model dictation has loaded now, as last seen (`claim` looks again each time and claims once more on a change).
    private var ready: [String] = []

    /// The claim's fields: what it has, what it is getting (downloading, waiting, or failed a little while ago, so the
    /// server does not ask again on every poll), what its person got here since the last claim, and what it has loaded
    /// (`ready`: a mic recording, which it hears at once or refuses, is sent only to a Mac that has its model loaded).
    func claim() -> [String: Any] {
        let held = Self.held()
        let getting = ([Dictation.shared.download?.id].compactMap { $0 } + queue + failed.keys.sorted()).filter { !held.contains($0) }
        Task { @MainActor in
            let now = await Dictation.shared.loadedModels()
            guard now != self.ready else { return }
            self.ready = now
            self.changed()
        }
        return ["models": held, "getting": Array(NSOrderedSet(array: getting)) as? [String] ?? getting,
                "asked": UserDefaults.standard.stringArray(forKey: Self.askedKey) ?? [], "ready": ready]
    }

    /// The server took the claim that carried `sent`: its asked ones are the server's now.
    func claimed(_ sent: [String: Any]) {
        let told = Set(sent["asked"] as? [String] ?? [])
        guard !told.isEmpty else { return }
        let d = UserDefaults.standard
        d.set((d.stringArray(forKey: Self.askedKey) ?? []).filter { !told.contains($0) }, forKey: Self.askedKey)
    }

    /// What the owner wants here, as `host` says it: each model here that no signed-in server wants goes (Remove), each
    /// wanted one that is missing is downloaded, one at a time. Ids this Mac doesn't run are left alone. True when
    /// something changed at once.
    func want(_ wanted: [String], from host: String, now: Date = Date()) -> Bool {
        let d = UserDefaults.standard
        var wants = d.dictionary(forKey: Self.wantsKey) as? [String: [String]] ?? [:]
        wants[host] = wanted
        d.set(wants, forKey: Self.wantsKey)
        let wanted = Self.union(wants, signedIn: signedIn)
        // never removed: what the person got here and the server has not heard yet, and the setup page's download
        let keep = (UserDefaults.standard.stringArray(forKey: Self.askedKey) ?? []) + [pageHolds].compactMap { $0 }
        let plan = Self.plan(wanted: wanted, held: Self.held(), downloading: Dictation.shared.download?.id, queue: queue, failed: failed,
                             now: now, keep: keep)
        plan.remove.forEach { Dictation.shared.remove($0) }
        let changed = !plan.remove.isEmpty || plan.cancel != nil || plan.queue != queue || plan.failed != failed
        queue = plan.queue
        failed = plan.failed
        if let cancel = plan.cancel {
            Dictation.shared.cancelDownload(cancel, why: "no longer wanted by the server")
        }
        startNext()
        return changed
    }

    /// Every signed-in server's wishes in one list, in a stable order. Pure, so it is tested.
    nonisolated static func union(_ wants: [String: [String]], signedIn: (String) -> Bool) -> [String] {
        Array(Set(wants.filter { signedIn($0.key) }.values.joined())).sorted()
    }

    /// What `want` does, as data. Pure, so it is tested: a model here that is not wanted goes (not one downloading, nor
    /// one in `keep`: asked here and not yet told, or the setup page's); a download in progress whose wish was withdrawn
    /// (and not in `keep`) is cancelled immediately; a wish no longer wanted leaves the queue and the failed list; a
    /// wanted one that is missing is queued, unless its download failed under `retry` ago. Ids this Mac doesn't run are
    /// left alone.
    nonisolated static func plan(wanted: [String], held: [String], downloading: String?, queue: [String], failed: [String: Date], now: Date,
                                 keep: [String] = [])
        -> (remove: [String], cancel: String?, queue: [String], failed: [String: Date]) {
        let remove = held.filter { !wanted.contains($0) && $0 != downloading && !keep.contains($0) }
        let cancel = downloading.flatMap { !wanted.contains($0) && !keep.contains($0) ? $0 : nil }
        var queue = queue.filter { wanted.contains($0) }
        var failed = failed.filter { wanted.contains($0.key) }
        for id in wanted where ModelRegistry.find(id) != nil && !held.contains(id) && !queue.contains(id) && id != downloading {
            if let at = failed[id], now.timeIntervalSince(at) < retry { continue }
            failed[id] = nil
            queue.append(id)
        }
        return (remove, cancel, queue, failed)
    }

    private func startNext() {
        while Dictation.shared.download == nil, !queue.isEmpty {
            let id = queue.removeFirst()
            if let m = ModelRegistry.find(id) { Dictation.shared.fetch(m, asked: false) }
        }
    }

    // MARK: the earlier app's folder: read, never changed

    nonisolated static func isSetAside(_ variant: String) -> Bool {
        UserDefaults.standard.stringArray(forKey: asideKey)?.contains(variant) == true
    }

    /// Stops using the earlier app's copy of `variant` (Remove), leaving its files where they are.
    nonisolated static func setAside(_ variant: String, earlier: URL = DictationPaths.earlier) {
        guard ModelFiles.isComplete(ModelFiles.folder(variant, in: earlier)), !isSetAside(variant) else { return }
        let d = UserDefaults.standard
        d.set((d.stringArray(forKey: asideKey) ?? []) + [variant], forKey: asideKey)
    }

    /// Download of a model set aside: the earlier app's copy is used again, with nothing fetched. True when it was.
    nonisolated static func restore(_ variant: String, earlier: URL = DictationPaths.earlier) -> Bool {
        guard isSetAside(variant) else { return false }
        let d = UserDefaults.standard
        d.set((d.stringArray(forKey: asideKey) ?? []).filter { $0 != variant }, forKey: asideKey)
        return ModelFiles.isComplete(ModelFiles.folder(variant, in: earlier))
    }

    // MARK: the relay's side (its own threads)

    /// What `host`'s relay is given (RelayRunner `speech`): the claim's fields and the server's wishes, on the main actor,
    /// and transcripts, on the relay's own thread.
    nonisolated static func link(host: String) -> SpeechLink {
        SpeechLink(
            claim: { DispatchQueue.main.sync { MainActor.assumeIsolated { SpeechModels.shared.claim() } } },
            answered: { sent, wanted in
                DispatchQueue.main.sync {
                    MainActor.assumeIsolated {
                        SpeechModels.shared.claimed(sent)
                        return SpeechModels.shared.want(wanted, from: host)
                    }
                }
            },
            transcribe: { model, languages, samples, soon, halt in
                try transcript(model: model, languages: languages, samples: samples, soon: soon, halt: halt)
            }
        )
    }

    /// A transcript with a model on this Mac (never downloaded for it: the server sends only models this Mac said it has).
    /// While running, `TranscribeJob` maintains its own heartbeat so the Mac stays online even when all long-poll slots
    /// are busy. When memory is constrained or under system memory pressure and dictation already has this model loaded,
    /// the loaded pipeline is shared cooperatively in bounded chunks so memory does not double and dictation stays
    /// responsive; otherwise a dedicated copy is loaded (unloaded promptly on memory pressure or completion).
    /// `soon` (the mic: the server waits 15 s): heard by dictation's model when it is this one and loaded, at once; else
    /// refused at once, so the server goes on another way now. Loading a model for it takes longer than the wait.
    nonisolated static func transcript(
        model id: String,
        languages: [String],
        samples: [Float],
        soon: Bool = false,
        halt: @escaping @Sendable () -> Bool = { false }
    ) throws -> (words: [HeardWord], language: String?) {
        guard let m = ModelRegistry.find(id), m.onDisk else {
            throw TranscribeRefused(why: "This Mac does not have \(ModelRegistry.find(id)?.displayName ?? id).")
        }
        guard !samples.isEmpty else { return ([], nil) }
        return try runCancellableTranscript(halt: halt) {
            try await runTranscript(
                model: m,
                languages: languages,
                samples: samples,
                soon: soon,
                loadedTranscriber: { await Dictation.shared.loadedTranscriber(m.id) },
                makeDedicated: {
                    if m.parakeet != nil { return ParakeetTranscriber(model: m) }
                    return WhisperKitTranscriber(model: m, tuning: .words)
                }
            )
        }
    }

    /// Bridges an async transcription onto the caller's synchronous relay thread while propagating `halt()` into
    /// Swift concurrency `Task` cancellation (`task.cancel()`) so stopping a runner aborts active inference promptly.
    nonisolated static func runCancellableTranscript(
        halt: @escaping @Sendable () -> Bool,
        work: @escaping @Sendable () async throws -> (words: [HeardWord], language: String?)
    ) throws -> (words: [HeardWord], language: String?) {
        if halt() { throw CancellationError() }
        let done = DispatchSemaphore(value: 0)
        let answer = Heard()
        let task = Task.detached {
            do {
                let result = try await work()
                answer.set(.success(result))
            } catch {
                answer.set(.failure(error))
            }
            done.signal()
        }
        while done.wait(timeout: .now() + 0.05) == .timedOut {
            if halt() {
                task.cancel()
                if done.wait(timeout: .now() + 2.0) == .timedOut {
                    throw CancellationError()
                }
                break
            }
        }
        if halt() { throw CancellationError() }
        return try answer.get()
    }

    /// Target chunk size (60 s at 16 kHz) when sharing dictation's loaded pipeline for a long server transcript.
    nonisolated static let sharedChunkSamples = 60 * 16_000
    private nonisolated static let splitSearchSamples = 3 * 16_000
    private nonisolated static let splitWindowSamples = 1_600   // 100 ms at 16 kHz

    /// Whether server transcription should share dictation's loaded copy of a model rather than loading a second copy.
    /// Pure, so it is tested. Shares under active memory pressure, on 8 GB Macs, for large (>= 500 MB) models on 16 GB
    /// Macs, or whenever available memory is below `max(2 GB, 4 * modelSizeMB)`.
    nonisolated static func shouldSharePipeline(
        modelSizeMB: Int,
        physicalMemoryBytes: UInt64 = ProcessInfo.processInfo.physicalMemory,
        availableMemoryBytes: UInt64 = MemoryPressureMonitor.availableMemoryBytes(),
        underMemoryPressure: Bool = MemoryPressureMonitor.shared.underPressure
    ) -> Bool {
        if underMemoryPressure { return true }
        let gib: UInt64 = 1_073_741_824
        if physicalMemoryBytes <= 8 * gib { return true }
        if physicalMemoryBytes <= 16 * gib && modelSizeMB >= 500 { return true }
        let headroomNeeded = max(2 * gib, UInt64(max(0, modelSizeMB)) * 4 * 1_048_576)
        return availableMemoryBytes < headroomNeeded
    }

    /// Finds the quietest `window`-sample boundary within `±search` of `target` so chunked shared transcription avoids
    /// cutting mid-word.
    nonisolated static func splitPoint(
        in samples: [Float],
        near target: Int,
        search: Int = splitSearchSamples,
        window: Int = splitWindowSamples
    ) -> Int {
        let win = min(max(1, window), max(1, samples.count))
        let low = max(0, target - search)
        let high = min(samples.count - win, target + search)
        guard low <= high else { return min(max(0, target), samples.count) }
        var energy: Double = 0
        for i in low..<(low + win) {
            let s = Double(samples[i])
            energy += s * s
        }
        var bestStart = low
        var bestEnergy = energy
        var i = low + 1
        while i <= high {
            let outS = Double(samples[i - 1])
            let inS = Double(samples[i + win - 1])
            energy += inS * inS - outS * outS
            if energy < bestEnergy {
                bestEnergy = energy
                bestStart = i
            }
            i += 1
        }
        return bestStart + win / 2
    }

    /// Runs a server transcript cooperatively in bounded chunks on a shared transcriber, yielding between chunks so an
    /// incoming dictation request can enter the actor without waiting for an hour-long file to finish.
    nonisolated static func transcribeShared(
        samples: [Float],
        languages: [String],
        chunkSamples: Int = sharedChunkSamples,
        run: ([Float], [String]) async throws -> (words: [HeardWord], language: String?)
    ) async throws -> (words: [HeardWord], language: String?) {
        guard chunkSamples > 0, samples.count > chunkSamples else { return try await run(samples, languages) }
        let search = min(splitSearchSamples, chunkSamples / 4)
        let win = min(splitWindowSamples, max(1, chunkSamples / 10))
        var allWords: [HeardWord] = []
        var detectedLanguage: String?
        var offset = 0
        while offset < samples.count {
            try Task.checkCancellation()
            let remaining = samples.count - offset
            let end: Int
            if remaining <= chunkSamples + search {
                end = samples.count
            } else {
                let cut = splitPoint(in: samples, near: offset + chunkSamples, search: search, window: win)
                end = max(offset + 1, min(samples.count, cut))
            }
            let slice = Array(samples[offset..<end])
            let chunkLanguages = detectedLanguage.map { [$0] } ?? languages
            let result = try await run(slice, chunkLanguages)
            if detectedLanguage == nil { detectedLanguage = result.language }
            let timeOffset = Double(offset) / 16_000.0
            allWords.append(contentsOf: result.words.map {
                HeardWord(text: $0.text, start: $0.start + timeOffset, end: $0.end + timeOffset)
            })
            offset = end
            if offset < samples.count { await Task.yield() }
        }
        return (allWords, detectedLanguage)
    }

    /// Async implementation of `transcript`, parameterized for unit tests.
    nonisolated static func runTranscript(
        model: TranscriptionModel,
        languages: [String],
        samples: [Float],
        soon: Bool = false,
        chunkSamples: Int = sharedChunkSamples,
        pressureMonitor: MemoryPressureMonitor = .shared,
        shouldShare: Bool? = nil,
        loadedTranscriber: @Sendable () async -> LoadingTranscriber?,
        makeDedicated: @Sendable () -> LoadingTranscriber
    ) async throws -> (words: [HeardWord], language: String?) {
        if soon {
            guard let warm = await loadedTranscriber() else {
                throw TranscribeRefused(why: "\(model.displayName) isn't loaded on this Mac yet.")
            }
            try Task.checkCancellation()
            return try await heard(by: warm, samples: samples, languages: languages)
        }
        let share = shouldShare ?? shouldSharePipeline(
            modelSizeMB: model.sizeMB,
            underMemoryPressure: pressureMonitor.underPressure
        )
        if share, let warm = await loadedTranscriber() {
            try Task.checkCancellation()
            return try await transcribeShared(samples: samples, languages: languages, chunkSamples: chunkSamples) { chunk, langs in
                try await heard(by: warm, samples: chunk, languages: langs)
            }
        }
        try Task.checkCancellation()
        let engine = makeDedicated()
        let listenerID = pressureMonitor.onPressure {
            Task { await engine.unload() }
        }
        defer { pressureMonitor.removeListener(listenerID) }
        do {
            let result = try await heard(by: engine, samples: samples, languages: languages)
            await engine.unload()
            return result
        } catch {
            await engine.unload()
            throw error
        }
    }
}

/// Tracks macOS memory pressure events and notifies registered listeners so secondary transcription pipelines release
/// memory promptly under pressure.
final class MemoryPressureMonitor: @unchecked Sendable {
    static let shared = MemoryPressureMonitor()

    private let lock = NSLock()
    private var _underPressure = false
    private var listeners: [UUID: @Sendable () -> Void] = [:]
    private let source: DispatchSourceMemoryPressure?

    var underPressure: Bool {
        lock.lock()
        defer { lock.unlock() }
        return _underPressure
    }

    init(startSystemSource: Bool = true) {
        if startSystemSource {
            let src = DispatchSource.makeMemoryPressureSource(
                eventMask: [.normal, .warning, .critical],
                queue: .global(qos: .utility)
            )
            self.source = src
            src.setEventHandler { [weak self] in
                guard let self else { return }
                let event = src.data
                self.handle(underPressure: event.contains(.warning) || event.contains(.critical))
            }
            src.resume()
        } else {
            self.source = nil
        }
    }

    deinit {
        source?.cancel()
    }

    func handle(underPressure: Bool) {
        let callbacks: [@Sendable () -> Void]
        lock.lock()
        _underPressure = underPressure
        callbacks = underPressure ? Array(listeners.values) : []
        lock.unlock()
        for cb in callbacks { cb() }
    }

    @discardableResult
    func onPressure(_ callback: @escaping @Sendable () -> Void) -> UUID {
        let id = UUID()
        lock.lock()
        listeners[id] = callback
        let immediate = _underPressure
        lock.unlock()
        if immediate { callback() }
        return id
    }

    func removeListener(_ id: UUID) {
        lock.lock()
        listeners.removeValue(forKey: id)
        lock.unlock()
    }

    /// Reclaimable + free memory from Mach VM statistics, falling back to half of physical memory on error.
    static func availableMemoryBytes() -> UInt64 {
        var stats = vm_statistics64()
        var count = mach_msg_type_number_t(MemoryLayout<vm_statistics64>.size / MemoryLayout<integer_t>.size)
        let kr = withUnsafeMutablePointer(to: &stats) {
            $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) {
                host_statistics64(mach_host_self(), HOST_VM_INFO64, $0, &count)
            }
        }
        guard kr == KERN_SUCCESS else { return ProcessInfo.processInfo.physicalMemory / 2 }
        var pageSize: vm_size_t = 0
        host_page_size(mach_host_self(), &pageSize)
        let pages = UInt64(stats.free_count) + UInt64(stats.inactive_count) + UInt64(stats.purgeable_count)
        return min(ProcessInfo.processInfo.physicalMemory, pages * UInt64(pageSize))
    }
}

/// A loaded transcriber that can return per-word timestamps (WhisperKit, Parakeet, or a test double).
protocol WordTranscriber: LoadingTranscriber {
    func words(_ audio: [Float], languages: [String]) async throws -> (words: [HeardWord], language: String?)
}

extension WhisperKitTranscriber: WordTranscriber {}

extension ParakeetTranscriber: WordTranscriber {
    func words(_ audio: [Float], languages: [String]) async throws -> (words: [HeardWord], language: String?) {
        try await words(audio)
    }
}

/// The words, by a transcriber that supports word timestamps (Whisper, Parakeet, or test double).
private func heard(by t: LoadingTranscriber, samples: [Float], languages: [String]) async throws -> (words: [HeardWord], language: String?) {
    if let w = t as? WordTranscriber { return try await w.words(samples, languages: languages) }
    throw TranscribeRefused(why: "This Mac's model can't give the words' times.")
}

private final class Heard: @unchecked Sendable {
    private let lock = NSLock()
    private var result: Result<(words: [HeardWord], language: String?), Error>?

    func set(_ value: Result<(words: [HeardWord], language: String?), Error>) {
        lock.withLock { result = value }
    }

    func get() throws -> (words: [HeardWord], language: String?) {
        guard let value = lock.withLock({ result }) else { throw CancellationError() }
        return try value.get()
    }
}
