import Foundation
import OSLog

/// One file on its way to the server's Media Library. The file is copied into the app (`AppFiles.uploads`), so an
/// upload carries on after the app is closed: a pick from Files at once, a clip of the camera roll when Upload is pressed.
struct UploadItem: Codable, Identifiable, Hashable {
    /// picked: waits for Upload. preparing: copied out of Photos and fingerprinted. confirming: the library is fetching
    /// it from where it was sent (a studio's fast route).
    enum State: String, Codable {
        case picked, preparing, sending, finishing, confirming, done, failed

        /// Every move an upload makes, and who makes it (UploadEngine.swift; "catalog": Studio/CatalogUpload.swift).
        /// The queue changes a state in one place, `UploadStore.move`, and only along these. Nothing but the person
        /// takes an upload out of picked, done or failed: a step or a transfer's answer that began before the upload
        /// stopped there finds no move, and is dropped.
        static let moves: [State: Set<State>] = [
            .picked: [
                .preparing,   // Upload (prepareUploads)
                .sending,     // a New edit's Start (send)
                .picked,      // a New edit's Try again before anything was sent (restart)
            ],
            .preparing: [
                .sending,     // the copy is on the phone (prepare; catalog: catalogPrepare)
                .done,        // catalog: the library has these bytes already (catalogPrepare → landed)
                .failed,      // fail
            ],
            .sending: [
                .sending,     // the next chunk or part (startPatch, startPart), or a new upload in place of one the
                              // server dropped (perform .startOver; catalog: catalogBegin, startRelayPatch,
                              // startCatalogPatch, catalogRestart, sendDirectly)
                .finishing,   // every byte is there (startFinish; catalog: startRelayComplete, startCatalogComplete)
                .confirming,  // catalog: the fast route no longer has it, the library is fetching it (catalogResume)
                .preparing,   // catalog: the copy, its fingerprint or the send's record is gone (catalogResume,
                              // catalogStartOver)
                .done,        // catalog: the library has it (catalogResume → acceptServerCopy → landed)
                .failed,      // fail
                .picked,      // a New edit's Try again (restart)
            ],
            .finishing: [
                .finishing,   // finish asked again (resume → startFinish; catalog: startRelayComplete,
                              // startCatalogComplete)
                .sending,     // the server has fewer bytes than were sent, or dropped the upload (perform .send,
                              // .startOver; catalog: as from sending)
                .confirming,  // catalog: the fast route has all of it (catalogFinished .confirm, catalogResume)
                .preparing,   // catalog: as from sending
                .done,        // the server has the file (perform .done → landed; catalog: acceptServerCopy → landed)
                .failed,      // fail
                .picked,      // a New edit's Try again (restart)
            ],
            .confirming: [
                .done,        // catalog: the library fetched it (catalogConfirm → acceptServerCopy → landed)
                .sending,     // catalog: it could not, or its copy is not the phone's: sent again (sendDirectly,
                              // catalogRestart)
                .preparing,   // catalog: the send's record is gone (sendDirectly → catalogStartOver)
                .failed,      // fail
            ],
            .done: [
                .picked,      // a New edit's Try again sends its clips once more (restart)
            ],
            .failed: [
                .preparing,   // Try again, Upload (retry)
                .picked,      // a New edit's Try again (restart)
            ],
        ]

        func canMove(to next: State) -> Bool { Self.moves[self]?.contains(next) ?? false }
    }
    /// Where it goes: the server's own Media Library, or a plug-in's library behind it (`Studio/CatalogUpload.swift`).
    enum Route: String, Codable { case library, catalog }

    let id: UUID
    var filename: String
    var size: Int64
    /// The server it goes to (`Server.id`), fixed when it is picked.
    let server: String
    /// Changed by `UploadStore.move` only.
    fileprivate(set) var state: State = .picked
    var batchId: UUID?
    var waitingForSlot: Bool?
    var paused: Bool?
    var sent: Int64 = 0
    /// The server's upload (POST /api/library/here/uploads).
    var uploadId: String?
    var chunkSize: Int64?
    /// The server or its proxy refused a whole file. Keep using chunks after a relaunch too.
    var chunked: Bool?
    /// A library on a storage bucket: the parts go straight to the bucket's signed URLs, and their ETags to `finish`.
    var direct: Direct?
    var duplicate = false
    var note: String?
    var attempts = 0
    var nextAttemptAt: Date?
    /// The phone's New edit it is a clip of (`PhoneEdit.id`): it waits for that Start, not for Upload.
    var edit: UUID?
    // Added later: optional, so a queue saved by an older build still reads.
    /// The camera-roll clip it is (`PHAsset.localIdentifier`); nil for a file picked in Files or for New edit.
    var assetId: String?
    var isVideo: Bool?
    var capturedAt: Date?
    /// Decided once, before the first byte; nil (an older upload) is the server's own library.
    var route: Route?
    /// The phone's fingerprint of the file (the plug-in's library checks it).
    var sha256: String?
    var catalog: CatalogSend?
    var finishedAt: Date?
    /// What the phone read of the original before sending (`PhoneMade`): sent with every start of its upload.
    var made: PhoneMade.Original?
    /// The workspace it was queued in (`X-CT-Workspace`), fixed when it is picked: every step of its upload names it,
    /// whatever is picked later. nil (queued by an older build): the pick at the time of each step.
    var workspace: String?
    /// false: the person turned Blur faces off for it (sent as `blur: false`); nil: the server's default.
    var blur: Bool?
    /// The server holds it for its blur (the finish's answer): the clip its intake is asked by (`IntakeWatch`).
    var intake: Intake.Held?

    struct Direct: Codable, Hashable {
        let partSize: Int64
        let urls: [URL]
        var etags: [Int: String] = [:]
        var nextPart: Int? { guard !urls.isEmpty else { return nil }; return (1...urls.count).first { etags[$0] == nil } }
    }

    var isWorking: Bool { state == .preparing || state == .sending || state == .finishing || state == .confirming }
    var isFinished: Bool { state == .done }

    /// A clip of the camera roll, waiting for Upload.
    init(asset: String, filename: String, isVideo: Bool, capturedAt: Date?, server: String, id: UUID = UUID(),
         state: State = .picked) {
        self.init(id: id, filename: filename, size: 0, server: server, state: state)
        assetId = asset
        self.isVideo = isVideo
        self.capturedAt = capturedAt
    }

    init(id: UUID, filename: String, size: Int64, server: String, state: State = .picked) {
        self.id = id
        self.filename = filename
        self.size = size
        self.server = server
        self.state = state
    }
}

/// The uploads, saved as JSON next to their files. A change of how far a clip got is written at most once a
/// `throttle`, any other change at once; the file is written off the main actor, in order.
@MainActor
final class UploadStore: ObservableObject {
    @Published private(set) var items: [UploadItem] = [] {
        didSet {
            byAsset = Self.byAsset(items)
            notifyObservers()
        }
    }
    /// Bytes of the chunk in flight, for the progress bar only (not saved).
    @Published var liveBytes: [UUID: Int64] = [:] {
        didSet { notifyObservers() }
    }
    /// The newest upload of each camera-roll clip, per server (`key(asset:server:)`).
    private(set) var byAsset: [String: UploadItem] = [:]
    private var observers: [UUID: AsyncStream<Void>.Continuation] = [:]

    /// Yields whenever `items` or `liveBytes` changes; buffered to the latest signal so observers wake immediately without polling.
    func changes() -> AsyncStream<Void> {
        let token = UUID()
        return AsyncStream(bufferingPolicy: .bufferingNewest(1)) { continuation in
            observers[token] = continuation
            continuation.onTermination = { [weak self] _ in
                Task { @MainActor [weak self] in
                    self?.observers[token] = nil
                }
            }
        }
    }

    private func notifyObservers() {
        for continuation in observers.values {
            continuation.yield(())
        }
    }

    let file: URL
    var throttle: TimeInterval = 1
    private var due: Task<Void, Never>?
    /// Writes handed to `disk` so far (the tests count them).
    private(set) var writes = 0
    static let disk = DispatchQueue(label: "uploads.json", qos: .utility)

    init(file: URL = AppFiles.root.appendingPathComponent("uploads.json")) {
        self.file = file
        if let data = try? Data(contentsOf: file), let saved = try? JSONDecoder().decode([UploadItem].self, from: data) {
            items = saved
        }
    }

    func item(_ id: UUID) -> UploadItem? { items.first { $0.id == id } }

    nonisolated static func key(asset: String, server: String) -> String { server + "|" + asset }

    nonisolated static func byAsset(_ items: [UploadItem]) -> [String: UploadItem] {
        var out: [String: UploadItem] = [:]
        for item in items { if let asset = item.assetId { out[key(asset: asset, server: item.server)] = item } }
        return out
    }

    /// Sent so far: the running transfer's bytes when there is one.
    func sentBytes(_ item: UploadItem) -> Int64 { max(item.sent, liveBytes[item.id] ?? 0) }

    func add(_ item: UploadItem) { add([item]) }

    func add(_ fresh: [UploadItem]) {
        guard !fresh.isEmpty else { return }
        items.append(contentsOf: fresh)
        save()
    }

    func update(_ id: UUID, _ change: (inout UploadItem) -> Void) {
        guard !Task.isCancelled, let i = items.firstIndex(where: { $0.id == id }) else { return }
        let before = items[i]
        change(&items[i])
        save(soon: Self.onlyProgress(before, items[i]))
    }

    /// The one way an upload changes state, and only along `UploadItem.State.moves`; `change` sets what goes with the
    /// move. False, with nothing changed, when the upload was removed meanwhile or the move is not one of them: the
    /// caller then starts nothing more for it. A refused move is logged; a debug build stops on one refused to an
    /// upload on its way, which would mean a move is missing from the list.
    @discardableResult
    func move(_ id: UUID, to next: UploadItem.State, _ change: (inout UploadItem) -> Void = { _ in }) -> Bool {
        guard !Task.isCancelled, let i = items.firstIndex(where: { $0.id == id }) else { return false }
        let before = items[i]
        var item = before
        guard Self.move(&item, to: next, change) else { return false }
        if !before.isWorking && item.isWorking { item.batchId = activeBatch ?? UUID() }
        items[i] = item
        save(soon: Self.onlyProgress(before, item))
        return true
    }

    private static func move(_ item: inout UploadItem, to next: UploadItem.State, _ change: (inout UploadItem) -> Void) -> Bool {
        let from = item.state
        guard from.canMove(to: next) else {
            Self.log.error("upload move refused: \(from.rawValue, privacy: .public) to \(next.rawValue, privacy: .public)")
            assert(!item.isWorking, "an upload on its way has no move from \(item.state) to \(next)")
            return false
        }
        item.state = next
        change(&item)
        return true
    }

    private var activeBatch: UUID? {
        items.first { $0.isWorking && $0.batchId != nil }?.batchId
    }

    /// Expiration and Cancel share a callback. Preserve originals and upload IDs for Try again.
    func pauseUploads() {
        var batch = items
        for i in batch.indices where batch[i].isWorking {
            _ = Self.move(&batch[i], to: .failed) {
                $0.note = "Upload paused. Try again to resume."
                $0.paused = true
                $0.nextAttemptAt = nil
                $0.waitingForSlot = nil
            }
        }
        items = batch
        liveBytes = [:]
        save()
    }

    static func resetRetry(_ item: inout UploadItem) {
        item.waitingForSlot = nil
        item.attempts = 0
        item.nextAttemptAt = nil
        item.note = nil
        if item.paused != true { item.catalog = nil }
        item.paused = nil
    }

    /// Publish, reindex and save once for the whole selection, including any failed clips.
    func prepareUploads(blur: Bool?, server: String?, workspace: String?) -> Bool {
        var batch = items
        var changed = false
        let batchId = activeBatch ?? UUID()
        for i in batch.indices where batch[i].edit == nil && (batch[i].state == .picked || batch[i].state == .failed) {
            let applyBlur = batch[i].state == .picked && batch[i].server == server && batch[i].workspace == workspace
            if Self.move(&batch[i], to: .preparing, { item in
                item.batchId = batchId
                if applyBlur { item.blur = blur }
                Self.resetRetry(&item)
            }) { changed = true }
        }
        guard changed else { return false }
        items = batch
        save()
        return true
    }

    private static let log = Logger(subsystem: Bundle.main.bundleIdentifier ?? "CreatorToolset", category: "uploads")

    func remove(_ id: UUID) { remove([id]) }

    func remove(_ ids: Set<UUID>) {
        guard !ids.isEmpty else { return }
        items.removeAll { ids.contains($0.id) }
        for id in ids {
            liveBytes[id] = nil
            try? FileManager.default.removeItem(at: AppFiles.upload(id))
        }
        save()
    }

    /// Only how far it got changed (and its note): lost in a crash, the upload asks its server where it stands.
    nonisolated static func onlyProgress(_ a: UploadItem, _ b: UploadItem) -> Bool {
        func bare(_ item: UploadItem) -> UploadItem {
            var item = item
            item.sent = 0
            item.note = nil
            item.attempts = 0
            item.nextAttemptAt = nil
            item.direct?.etags = [:]
            return item
        }
        return bare(a) == bare(b)
    }

    private func save(soon: Bool = false) {
        guard soon else { return write() }
        guard due == nil else { return }
        due = Task { [weak self, throttle] in
            try? await Task.sleep(for: .seconds(throttle))
            if !Task.isCancelled { self?.write() }
        }
    }

    /// The progress held back, written now (the app goes to the background).
    func flush() { if due != nil { write() } }

    /// Wait for the serial writer before returning a background session's completion handler to iOS.
    func persist() async {
        flush()
        await withCheckedContinuation { done in
            Self.disk.async { done.resume() }
        }
    }

    private func write() {
        due?.cancel()
        due = nil
        writes += 1
        let items = items, file = file
        Self.disk.async { try? JSONEncoder().encode(items).write(to: file, options: .atomic) }
    }
}

enum AppFiles {
    static let root: URL = {
        let url = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        return url
    }()

    static let uploads: URL = dir("uploads")
    static let slices: URL = dir("slices")

    static func upload(_ id: UUID) -> URL { uploads.appendingPathComponent(id.uuidString) }

    /// Copies can inherit the original's protection. Keep only our staged copy readable after locking.
    static func allowBackgroundRead(_ file: URL) throws {
        try FileManager.default.setAttributes([.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication],
                                              ofItemAtPath: file.path)
    }

    /// A security-scoped URL from Files is valid only while we make our own copy.
    static func copySelection(_ source: URL, id: UUID) throws -> Int64 {
        let scoped = source.startAccessingSecurityScopedResource()
        defer { if scoped { source.stopAccessingSecurityScopedResource() } }
        let destination = upload(id)
        guard try source.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile == true else {
            throw CocoaError(.fileReadUnsupportedScheme)
        }
        do {
            try FileManager.default.copyItem(at: source, to: destination)
            try allowBackgroundRead(destination)
            let attributes = try FileManager.default.attributesOfItem(atPath: destination.path)
            guard let size = attributes[.size] as? NSNumber, size.int64Value > 0 else {
                throw CocoaError(.fileReadCorruptFile)
            }
            return size.int64Value
        } catch {
            try? FileManager.default.removeItem(at: destination)
            throw error
        }
    }

    static func slice(_ step: TransferStep) -> URL { slices.appendingPathComponent("\(step.itemId.uuidString)-\(step.kind.rawValue)-\(step.part)") }

    static func removeSlices(of id: UUID) {
        let names = (try? FileManager.default.contentsOfDirectory(atPath: slices.path)) ?? []
        for name in names where name.hasPrefix(id.uuidString) { try? FileManager.default.removeItem(at: slices.appendingPathComponent(name)) }
    }

    private static func dir(_ name: String) -> URL {
        let url = root.appendingPathComponent(name, isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true,
                                                 attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication])
        return url
    }

    /// Bytes [offset, offset+length) of `source` into `destination`, 8 MB at a time.
    static func copy(_ source: URL, from offset: Int64, length: Int64, to destination: URL) throws {
        guard offset >= 0, length >= 0 else {
            throw NSError(domain: "AppFiles", code: 1, userInfo: [NSLocalizedDescriptionKey: "Invalid upload slice range"])
        }
        try? FileManager.default.removeItem(at: destination)
        FileManager.default.createFile(atPath: destination.path, contents: nil,
                                       attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication])
        let input = try FileHandle(forReadingFrom: source)
        let output = try FileHandle(forWritingTo: destination)
        defer {
            try? input.close()
            try? output.close()
        }
        try input.seek(toOffset: UInt64(offset))
        var remaining = length
        while remaining > 0 {
            try Task.checkCancellation()
            guard let data = try input.read(upToCount: Int(min(remaining, 8 << 20))), !data.isEmpty else { break }
            try output.write(contentsOf: data)
            remaining -= Int64(data.count)
        }
        if remaining > 0 {
            try? FileManager.default.removeItem(at: destination)
            throw NSError(domain: "AppFiles", code: 2, userInfo: [NSLocalizedDescriptionKey: "The file ended before its slice finished"])
        }
    }
}

/// One request of an upload, run by the background session. Encoded in the task's description, so a finished
/// transfer still finds its upload after iOS relaunched the app.
struct TransferStep: Equatable {
    /// patch, part, finish: the server's own library. The catalog's: bytes to the fast route (`relay`), its complete,
    /// a piece straight to the library, its complete (`Studio/CatalogUpload.swift`).
    enum Kind: String { case patch, part, finish, relayPatch, relayComplete, catalogPatch, catalogComplete }

    let itemId: UUID
    let kind: Kind
    /// patch: the offset it starts at. part: unused.
    var offset: Int64 = 0
    /// part: its number, from 1.
    var part: Int = 0

    var encoded: String { "\(itemId.uuidString)|\(kind.rawValue)|\(offset)|\(part)" }
    var catalog: Bool { [.relayPatch, .relayComplete, .catalogPatch, .catalogComplete].contains(kind) }

    init(itemId: UUID, kind: Kind, offset: Int64 = 0, part: Int = 0) {
        self.itemId = itemId
        self.kind = kind
        self.offset = offset
        self.part = part
    }

    init?(encoded: String?) {
        let f = (encoded ?? "").split(separator: "|").map(String.init)
        guard f.count == 4, let id = UUID(uuidString: f[0]), let kind = Kind(rawValue: f[1]),
              let offset = Int64(f[2]), let part = Int(f[3]) else { return nil }
        self.init(itemId: id, kind: kind, offset: offset, part: part)
    }
}

/// What comes after a request's answer. Pure, so the tests check every answer the server gives
/// (`apps/captions/api/library/routes.ts`: uploads, PATCH, finish).
enum NextAction: Equatable {
    case send(from: Int64)
    case partDone(Int, etag: String)
    case finish
    case done(duplicate: Bool)
    /// The server no longer has the upload: start a new one from byte 0.
    case startOver(String)
    case retryLater(String)
    case signedOut
    case failed(String)
}

enum Rules {
    static func after(_ step: TransferStep, status: Int, uploadOffset: Int64?, etag: String?, size: Int64,
                      body: Data, networkError: Bool) -> NextAction {
        if networkError { return .retryLater("Waiting for a connection") }
        if status == 401 { return .signedOut }
        let json = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any]
        let bodyOffset = (json?["offset"] as? NSNumber)?.int64Value
        let message = json?["error"] as? String ?? "The server answered \(status)"
        if let line = APIError.refusal(status, json) { return .failed(line) }
        switch step.kind {
        case .patch:
            if status == 204 || status == 200, let at = uploadOffset, at >= 0 {
                return at >= size ? .finish : .send(from: at)
            }
            if status == 409, let at = bodyOffset, at >= 0 { return at >= size ? .finish : .send(from: at) }
            if status == 404 { return .startOver("The server dropped the upload: sending it again") }
        case .part:
            if (200..<300).contains(status), let etag, !etag.isEmpty { return .partDone(step.part, etag: etag) }
            // a signed part URL expired
            if status == 403 { return .startOver("The upload link expired: sending it again") }
        case .finish:
            if status == 200 || status == 202 {
                if let id = json?["duplicateOf"] as? String, !id.isEmpty { return .done(duplicate: true) }
                if let id = json?["assetId"] as? String, !id.isEmpty { return .done(duplicate: false) }
            }
            if status == 409, let at = bodyOffset, at >= 0 { return at >= size ? .finish : .send(from: at) }
            // "Already finished": the answer to an earlier finish was lost. Sent again, the server answers that it
            // has the file (duplicateOf), so the upload ends either way.
            if status == 409 { return .startOver("Checking that the server has it") }
            // gone, or the bucket refused the parts: the server marked it failed
            if status == 404 || status == 400 || status == 500 { return .startOver(message) }
        case .relayPatch, .relayComplete, .catalogPatch, .catalogComplete:
            break
        }
        if status == 413 || status == 507 { return .failed(message) }
        if status >= 500 || status == 409 || status == 429 { return .retryLater(message) }
        return .failed(message)
    }

    /// Seconds before try number `attempts` (1, 2, …): 10 s doubling, at most 10 minutes.
    static func backoff(_ attempts: Int) -> TimeInterval {
        min(600, 10 * pow(2, Double(max(0, attempts - 1))))
    }
}
