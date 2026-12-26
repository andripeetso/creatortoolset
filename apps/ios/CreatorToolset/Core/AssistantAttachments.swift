import CoreTransferable
import ImageIO
import PhotosUI
import SwiftUI
import UIKit
import UniformTypeIdentifiers

/// A picture as the assistant takes it. The server reads PNG, JPEG, WebP and GIF up to 8 MB and
/// never HEIC, which is what an iPhone's camera makes: every picked picture becomes a JPEG.
enum AssistantPicture {
    static let maxSide = 2000
    static let maxBytes = 8 * 1024 * 1024

    /// A JPEG at most 2000 px on its long side and under 8 MB, turned the way it was taken;
    /// nil when the data is no picture. The picture is shrunk as it is read, so a 48 MP photo
    /// never sits whole in memory.
    static func jpeg(from data: Data, maxSide: Int = maxSide) -> Data? {
        guard let small = shrunk(data, to: maxSide) else { return nil }
        let image = UIImage(cgImage: small)
        for quality in [0.85, 0.6, 0.35] {
            if let jpeg = image.jpegData(compressionQuality: quality), jpeg.count < maxBytes { return jpeg }
        }
        return nil
    }

    private static func shrunk(_ data: Data, to maxSide: Int) -> CGImage? {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: maxSide,
        ]
        return CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary)
    }

    private static let smalls = NSCache<NSString, UIImage>()

    /// A picture small enough for its chip in the message box, made once.
    static func small(_ picture: QueuedMessage.Picture) -> UIImage? {
        if let hit = smalls.object(forKey: picture.id as NSString) { return hit }
        guard let image = shrunk(picture.jpeg, to: 224).map(UIImage.init(cgImage:)) else { return nil }
        smalls.setObject(image, forKey: picture.id as NSString)
        return image
    }
}

/// A video sent with a message goes up in parts (the server's `api/lib/uploads.ts`), while the message
/// waits on the phone: `POST /api/assistant/files` says the part size, each part is posted by its number,
/// `complete` joins them. An upload begun before carries on from the parts the server has. The parts go
/// through a session iOS runs (`AssistantTransfers`): one at a time while the app is in front, and all
/// that is left at once when it leaves, so they arrive with the phone locked or the app closed.
enum AssistantUpload {
    static func partCount(total: Int, partSize: Int) -> Int {
        guard total > 0, partSize > 0 else { return 0 }
        return (total + partSize - 1) / partSize
    }

    /// How many bytes part `n` (from 1) holds: every part is full but the last.
    static func partLength(_ n: Int, total: Int, partSize: Int) -> Int {
        max(0, min(partSize, total - (n - 1) * partSize))
    }

    /// The phone's copy of the video is gone or empty: trying again fails the same way.
    struct Unreadable: LocalizedError {
        var name: String
        var errorDescription: String? { "\(name) can no longer be read: take it back and add it again" }
    }

    /// The connection dropped, the server is restarting, or a part's answer came too late (408: the server
    /// takes the last part and joins the file, which can outlast the request): the upload carries on by
    /// itself later, from the parts the server has. Anything else (the copy is gone, a refusal) would fail
    /// again: the message is marked Not sent.
    static func waits(_ error: Error) -> Bool {
        guard let failure = error as? ToolsetAPI.Failure else { return false }
        return failure.status == 0 || failure.status == 408 || failure.status >= 500
    }

    struct Started: Decodable, Equatable {
        let id: String
        let partSize: Int
    }

    struct Parts: Decodable, Equatable {
        let partSize: Int
        let parts: [Int]
    }

    /// A message's videos, stamped with its chat's server and workspace (`api`) as it is sent. The road they take is
    /// not known here (the server may not have said yet): one with no upload has none until its upload begins
    /// (`AssistantModel.road`), and one whose upload began keeps its own.
    static func stamped(_ videos: [QueuedMessage.Video]?, api: ToolsetAPI?) -> [QueuedMessage.Video]? {
        videos?.map { video in
            var video = video
            video.server = api?.key ?? api?.server.absoluteString
            video.workspace = api?.workspace
            if video.file == nil { video.add = nil }
            return video
        }
    }

    /// Where a video's requests go: the server and workspace it was stamped with (one an older app saved: the phone's
    /// current ones). That server gone from this phone: it waits, as with no connection.
    static func api(for video: QueuedMessage.Video) throws -> ToolsetAPI {
        let notSignedIn = ToolsetAPI.Failure(status: 0, message: "Not signed in")
        guard let server = video.server else {
            guard let api = ToolsetAPI.current else { throw notSignedIn }
            return api
        }
        guard var api = ServerRegistry.read().servers.first(where: { $0.key == server }).map(API.connected) else { throw notSignedIn }
        api.workspace = video.workspace
        return api
    }

    /// A waiting message's video gets its id on its chat's server: the message can name it from then on.
    static func begin(_ video: QueuedMessage.Video) async throws -> String {
        try await begin(video.url, name: video.name, api: api(for: video)).id
    }

    /// A waiting message's video, to its chat's server and workspace.
    static func send(_ video: QueuedMessage.Video, begun: @escaping @MainActor (String) -> Void,
                     progress: @escaping @Sendable (Double) -> Void) async throws -> String {
        try await send(video.url, name: video.name, resuming: video.file, api: api(for: video), begun: begun, progress: progress)
    }

    private static func size(_ file: URL) throws -> Int {
        guard let size = (try? FileManager.default.attributesOfItem(atPath: file.path))?[.size] as? NSNumber,
              size.intValue > 0 else { throw Unreadable(name: file.lastPathComponent) }
        return size.intValue
    }

    private static func begin(_ file: URL, name: String, api: ToolsetAPI) async throws -> Started {
        let mime = UTType(filenameExtension: file.pathExtension)?.preferredMIMEType ?? "video/mp4"
        let started = try JSONDecoder().decode(Started.self, from: try await api.send(
            "/api/assistant/files", json: ["name": name, "mime": mime, "size": try size(file)]))
        await AssistantTransfers.shared.note(started.id, partSize: started.partSize, parts: [])
        return started
    }

    /// Maximum number of parts uploaded in parallel while the app is in the foreground.
    static let maxConcurrentParts = 3

    /// Uploads the file and answers its id. With `resuming` (the id of an upload begun before) only the
    /// parts the server lacks go. `begun` hears the id as soon as the server gives it; `progress` 0…1 as the bytes go.
    static func send(_ file: URL, name: String, resuming known: String?, api: ToolsetAPI,
                     begun: @escaping @MainActor (String) -> Void,
                     progress: @escaping @Sendable (Double) -> Void) async throws -> String {
        let total = try size(file)
        do {
            let check = try FileHandle(forReadingFrom: file)
            try? check.close()
        } catch {
            throw Unreadable(name: file.lastPathComponent)
        }
        return try await deliver(
            total: total,
            resuming: known,
            parts: { id in
                guard let asked = try await parts(of: id, api: api) else { return nil }
                await AssistantTransfers.shared.note(id, partSize: asked.partSize, parts: asked.parts)
                return asked
            },
            begin: { try await begin(file, name: name, api: api) },
            rebind: { old, new in _ = try await api.send("/api/assistant/rebind", json: ["from": old, "to": new]) },
            uploadPart: { id, partSize, n, sent in
                // a debug build can go slowly, to watch a message wait for its video: -AssistantSlowParts <seconds>
                if let pause = debugArg("AssistantSlowParts").flatMap(Double.init) { try await Task.sleep(for: .seconds(pause)) }
                try await sendPart(.init(upload: id, number: n), of: file, total: total, partSize: partSize, api: api, sent: sent)
            },
            complete: { id in
                _ = try await api.data(api.request("/api/assistant/files/\(id)/complete", method: "POST"), session: ToolsetAPI.slow)
            },
            cancelTransfers: { id in
                await AssistantTransfers.shared.cancel(id)
            },
            begun: begun,
            progress: progress
        )
    }

    /// Drives the resume / complete / rebind-restart lifecycle for one file upload. If an active upload is swept
    /// while parts are going up (`POST .../parts/:n` -> 409 "No upload in progress", followed by `POST .../complete`
    /// -> 409 or 404 because no assembled file exists), cancels stale background tasks and restarts + rebinds once.
    static func deliver(
        total: Int,
        resuming known: String?,
        parts: (String) async throws -> Parts?,
        begin: () async throws -> Started,
        rebind: (String, String) async throws -> Void,
        uploadPart: @escaping @Sendable (String, Int, Int, @escaping @Sendable (Int64) -> Void) async throws -> Void,
        complete: (String) async throws -> Void,
        cancelTransfers: (String) async -> Void = { _ in },
        begun: @escaping @MainActor (String) -> Void,
        progress: @escaping @Sendable (Double) -> Void
    ) async throws -> String {
        var have: Set<Int> = []
        var started: Started
        if let known, let existing = try await parts(known) {
            started = Started(id: known, partSize: existing.partSize)
            have = Set(existing.parts)
        } else if let known, (try? await complete(known)) != nil {
            // it was up whole: only the answer was lost on the way
            progress(1)
            return known
        } else {
            started = try await restartAndRebind(from: known, begin: begin, rebind: rebind, begun: begun)
        }
        var retried = false
        while true {
            let active = started
            let alreadyDone = have.reduce(0) { $0 + partLength($1, total: total, partSize: active.partSize) }
            let missing = (1...max(1, partCount(total: total, partSize: active.partSize))).filter { !have.contains($0) }
            do {
                try await uploadParts(
                    missing,
                    total: total,
                    partSize: active.partSize,
                    alreadyDone: alreadyDone,
                    concurrency: maxConcurrentParts,
                    progress: progress
                ) { n, sent in
                    try await uploadPart(active.id, active.partSize, n, sent)
                }
                try await complete(active.id)
                progress(1)
                return active.id
            } catch let failure as ToolsetAPI.Failure where (failure.status == 404 || failure.status == 409) && !retried {
                retried = true
                await cancelTransfers(active.id)
                started = try await restartAndRebind(from: active.id, begin: begin, rebind: rebind, begun: begun)
                have = []
            }
        }
    }

    /// Starts a fresh upload and, if replacing an upload id the server lost (`known`), rebinds any held
    /// server turn from `known` to the new id before notifying `begun`. Older servers without `/rebind`
    /// (HTTP 404/405) are ignored; transient errors throw before `begun` so the old id is preserved for retry.
    static func restartAndRebind(
        from known: String?,
        begin: () async throws -> Started,
        rebind: (String, String) async throws -> Void,
        begun: @escaping @MainActor (String) -> Void
    ) async throws -> Started {
        let started = try await begin()
        if let known, known != started.id {
            do {
                try await rebind(known, started.id)
            } catch let failure as ToolsetAPI.Failure where failure.status == 404 || failure.status == 405 {
                // Older server without /api/assistant/rebind: fall back cleanly.
            }
        }
        await begun(started.id)
        return started
    }

    /// Uploads `missing` parts with up to `concurrency` parts in flight at once, keeping progress monotonic
    /// and stopping cleanly if the server answers 409 (already joined or gone).
    static func uploadParts(
        _ missing: [Int],
        total: Int,
        partSize: Int,
        alreadyDone: Int,
        concurrency: Int = maxConcurrentParts,
        progress: @escaping @Sendable (Double) -> Void,
        upload: @escaping @Sendable (Int, @escaping @Sendable (Int64) -> Void) async throws -> Void
    ) async throws {
        guard !missing.isEmpty else { return }
        let limit = max(1, min(concurrency, missing.count))
        let tracker = PartProgress(total: total, completed: alreadyDone, report: progress)
        tracker.emitInitial()

        try await withThrowingTaskGroup(of: Bool.self) { group in
            var next = missing.makeIterator()
            var stopped = false

            func enqueue(_ n: Int) {
                let length = partLength(n, total: total, partSize: partSize)
                group.addTask {
                    try Task.checkCancellation()
                    do {
                        try await upload(n) { sent in
                            tracker.update(part: n, sent: Int(sent))
                        }
                        tracker.finish(part: n, length: length)
                        return false
                    } catch let failure as ToolsetAPI.Failure where failure.status == 409 {
                        return true   // the server holds no such upload any more: joined already (complete says so), or gone
                    }
                }
            }

            for _ in 0..<limit {
                if let n = next.next() { enqueue(n) }
            }

            while true {
                let hit409: Bool
                do {
                    guard let result = try await group.next() else { break }
                    hit409 = result
                } catch is CancellationError where stopped {
                    continue
                }
                if hit409 {
                    stopped = true
                    group.cancelAll()
                } else if !stopped, let n = next.next() {
                    enqueue(n)
                }
            }
        }
    }

    /// Thread-safe progress aggregator across concurrent in-flight parts.
    /// Emits updates while holding `lock` so observers receive strictly monotonic progress in order.
    private final class PartProgress: @unchecked Sendable {
        private let lock = NSLock()
        private let total: Int
        private let report: @Sendable (Double) -> Void
        private var completed: Int
        private var inFlight: [Int: Int] = [:]
        private var peak: Double

        init(total: Int, completed: Int, report: @escaping @Sendable (Double) -> Void) {
            self.total = max(1, total)
            self.completed = completed
            self.report = report
            self.peak = min(1, max(0, Double(completed) / Double(max(1, total))))
        }

        func emitInitial() {
            lock.lock()
            let value = peak
            report(value)
            lock.unlock()
        }

        func update(part: Int, sent: Int) {
            lock.lock()
            inFlight[part] = max(inFlight[part] ?? 0, max(0, sent))
            emitLocked()
            lock.unlock()
        }

        func finish(part: Int, length: Int) {
            lock.lock()
            inFlight.removeValue(forKey: part)
            completed += length
            emitLocked()
            lock.unlock()
        }

        private func emitLocked() {
            let bytes = completed + inFlight.values.reduce(0, +)
            let value = min(1, Double(bytes) / Double(total))
            if value > peak { peak = value }
            report(peak)
        }
    }

    /// The parts the server has of an upload begun before; nil when it holds no such upload (finished, or gone).
    private static func parts(of id: String, api: ToolsetAPI) async throws -> Parts? {
        do {
            return try JSONDecoder().decode(Parts.self, from: try await api.data(api.request("/api/assistant/files/\(id)/parts")))
        } catch let failure as ToolsetAPI.Failure where failure.status == 404 {
            return nil
        }
    }

    /// The app leaves the front: every part these videos still lack is handed to iOS now, in order, so
    /// they go on up by themselves. What the phone has no room for goes when the app is open again.
    static func handOver(_ videos: [QueuedMessage.Video]) async {
        for video in videos {
            guard let api = try? api(for: video), let id = video.file, let total = try? size(video.url) else { continue }
            // what the server has is known from when the upload began or carried on: only one from before the app started is asked about
            var known = await AssistantTransfers.shared.known(id)
            if known == nil, let asked = try? await parts(of: id, api: api) { known = (asked.partSize, Set(asked.parts)) }
            guard let known, let handle = try? FileHandle(forReadingFrom: video.url) else { continue }
            defer { try? handle.close() }
            for n in 1...max(1, partCount(total: total, partSize: known.partSize)) where !known.parts.contains(n) {
                let part = AssistantTransfers.Part(upload: id, number: n)
                guard await AssistantTransfers.shared.needs(part) else { continue }
                guard room(for: partLength(n, total: total, partSize: known.partSize)),
                      let body = try? partBody(handle, n, total: total, partSize: known.partSize) else { return }
                try? await AssistantTransfers.shared.handOver(part, request(part, total: total, partSize: known.partSize, api: api), body: body)
            }
        }
    }

    /// Each part waits in a file of its own until iOS has sent it: never into the phone's last half gigabyte.
    private static func room(for bytes: Int) -> Bool {
        let free = (try? AssistantTransfers.Part.folder.deletingLastPathComponent()
            .resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey]))?.volumeAvailableCapacityForImportantUsage
        return free.map { $0 > Int64(bytes) + 500_000_000 } ?? true
    }

    private static func request(_ part: AssistantTransfers.Part, total: Int, partSize: Int, api: ToolsetAPI) -> URLRequest {
        var request = api.request("/api/assistant/files/\(part.upload)/parts/\(part.number)", method: "POST")
        request.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
        request.setValue(String(partSize), forHTTPHeaderField: "Upload-Part-Size")
        request.setValue(String(total), forHTTPHeaderField: "Upload-Length")
        return request
    }

    private static func partBody(_ handle: FileHandle, _ n: Int, total: Int, partSize: Int) throws -> Data {
        try handle.seek(toOffset: UInt64((n - 1) * partSize))
        return try handle.read(upToCount: partLength(n, total: total, partSize: partSize)) ?? Data()
    }

    private static func partBody(_ file: URL, _ n: Int, total: Int, partSize: Int) throws -> Data {
        guard let handle = try? FileHandle(forReadingFrom: file) else { throw Unreadable(name: file.lastPathComponent) }
        defer { try? handle.close() }
        return try partBody(handle, n, total: total, partSize: partSize)
    }

    /// One part, tried three times: a refusal (4xx) or no answer stops at once, a busy server is tried
    /// again. A part iOS was handed before is waited for, not sent twice.
    private static func sendPart(_ part: AssistantTransfers.Part, of file: URL, total: Int, partSize: Int, api: ToolsetAPI,
                                 sent: @escaping @Sendable (Int64) -> Void) async throws {
        var attempt = 0
        while true {
            attempt += 1
            do {
                let body = try await AssistantTransfers.shared.needs(part) ? partBody(file, part.number, total: total, partSize: partSize) : nil
                try await AssistantTransfers.shared.send(part, request(part, total: total, partSize: partSize, api: api), body: body, sent: sent)
                return
            } catch let failure as ToolsetAPI.Failure where failure.status >= 500 && attempt < 3 {
                try await Task.sleep(for: .seconds(2 * attempt))
            }
        }
    }
}

/// A picked video, copied out of Photos into the app's temporary folder (a file, so a long
/// video never has to fit in memory). The copy goes when the upload ends or the video is taken off.
struct AssistantPickedVideo: Transferable {
    let url: URL

    /// Under Application Support, which iOS never empties, and out of the phone's backup.
    static let folder: URL = {
        var folder = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("assistant-videos", isDirectory: true)
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? folder.setResourceValues(values)
        return folder
    }()
    /// Where copies were kept before 2026-11-12: a message queued then still finds its video there.
    static let before = FileManager.default.temporaryDirectory.appendingPathComponent("assistant-videos", isDirectory: true)

    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(importedContentType: .movie) { received in
            let own = folder.appendingPathComponent(UUID().uuidString, isDirectory: true)
            try FileManager.default.createDirectory(at: own, withIntermediateDirectories: true)
            let copy = own.appendingPathComponent(received.file.lastPathComponent)
            try FileManager.default.copyItem(at: received.file, to: copy)
            return AssistantPickedVideo(url: copy)
        }
    }

    func discard() {
        try? FileManager.default.removeItem(at: url.deletingLastPathComponent())
    }
}

extension QueuedMessage.Video {
    init(_ picked: AssistantPickedVideo) {
        self.init(name: picked.url.lastPathComponent, copy: picked.url.deletingLastPathComponent().lastPathComponent)
    }

    /// Its copy on the phone, found again by name. A Media Library add's copy is its upload's once that began.
    var url: URL {
        if add == true, let id = UUID(uuidString: id), FileManager.default.fileExists(atPath: AppFiles.upload(id).path) {
            return AppFiles.upload(id)
        }
        let url = AssistantPickedVideo.folder.appendingPathComponent(copy, isDirectory: true).appendingPathComponent(name)
        let old = AssistantPickedVideo.before.appendingPathComponent(copy, isDirectory: true).appendingPathComponent(name)
        return !FileManager.default.fileExists(atPath: url.path) && FileManager.default.fileExists(atPath: old.path) ? old : url
    }

    /// The copy is still there.
    var readable: Bool { FileManager.default.fileExists(atPath: url.path) }

    /// One Photos has yet to hand over: it stands in the box, and in its message, under a name for now.
    static func coming() -> QueuedMessage.Video {
        .init(name: "Video", copy: "coming-" + UUID().uuidString, pending: true)
    }

    /// Photos handed it over: its real name and its copy.
    mutating func take(_ picked: AssistantPickedVideo) {
        name = picked.url.lastPathComponent
        copy = picked.url.deletingLastPathComponent().lastPathComponent
        pending = nil
    }

    /// The video is not wanted any more: its copy goes, and so do its parts still on their way. A Media Library add
    /// that is not in yet is taken off the uploads; one that is in stays in the library.
    func discard() {
        // by its own folder, never by `url`: an add's copy is the upload's
        for folder in [AssistantPickedVideo.folder, AssistantPickedVideo.before] {
            try? FileManager.default.removeItem(at: folder.appendingPathComponent(copy, isDirectory: true))
        }
        if add == true {
            Task { @MainActor in AssistantAdd.cancel(self) }
        } else if let file {
            Task { @MainActor in AssistantTransfers.shared.cancel(file) }
        }
    }
}

/// What is in the message box: the words, pictures ready to go, and picked videos. A video stays on the phone
/// until Send: Send empties the box at once, even while Photos is still handing a video over, and the
/// message's videos go up behind it (`AssistantOutbox` sends them).
@MainActor
final class AssistantDraft: ObservableObject {
    static let maxPictures = 6
    // a shoot's worth of clips: the AI Editor takes up to 50 chat videos in one edit
    static let maxVideos = 50

    @Published var text = "" { didSet { keep() } }
    /// Request changes under a ready cut: the box's question ("What should change in v2?") until the next message goes.
    @Published var ask: String?
    /// Which cut that is, sent with the message (as a quote: the turn's context), since a line can carry several.
    var about: String?
    @Published private(set) var pictures: [QueuedMessage.Picture] = [] { didSet { keep() } }
    /// Picked videos, on their way up; one Photos is still handing over is `pending`.
    @Published private(set) var videos: [QueuedMessage.Video] = [] { didSet { keep() } }
    /// Videos that are up already: picked a while ago, or of a message taken back.
    @Published private(set) var files: [QueuedMessage.File] = [] { didSet { keep() } }
    /// Where the box is kept on disk, so it is there again after the app closed; nil keeps nothing.
    private var file: URL?
    private var saving: Task<Void, Never>?
    private var generation = 0
    /// Told when a video is picked, has come out of Photos or is taken off: its upload starts or stops.
    var changed: (() -> Void)?
    /// A video that left with its message before Photos had handed it over: here it is (nil: it could not be read).
    var handedOver: ((String, AssistantPickedVideo?) -> Void)?
    /// Something picked could not be added: said once, above the box.
    @Published var notice: String?
    /// Photos is still handing over what was picked.
    @Published private(set) var reading = false

    var hasAttachment: Bool { !pictures.isEmpty || !videos.isEmpty || !files.isEmpty }
    var isEmpty: Bool { text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !hasAttachment }
    private var videoCount: Int { videos.count + files.count }

    /// What was picked in Photos: pictures become JPEGs, videos are copied out. Each video stands in the
    /// box at once and Photos hands it over meanwhile, however long that takes: Send does not wait for it.
    func add(_ picked: [PhotosPickerItem]) async {
        notice = nil
        let owner = generation
        var dropped = false
        var coming: [(String, PhotosPickerItem)] = []
        for item in picked where !item.supportedContentTypes.contains(where: { $0.conforms(to: .image) }) {
            guard videoCount < Self.maxVideos else { dropped = true; continue }
            coming.append((expect(), item))
        }
        if !coming.isEmpty {
            Task {
                for (id, item) in coming {
                    let picked = try? await item.loadTransferable(type: AssistantPickedVideo.self)
                    guard owner == generation else { picked?.discard(); return }
                    handed(id, picked)
                }
            }
        }
        reading = true
        defer { if owner == generation { reading = false } }
        for item in picked {
            if item.supportedContentTypes.contains(where: { $0.conforms(to: .image) }) {
                guard pictures.count < Self.maxPictures else { dropped = true; continue }
                guard let data = try? await item.loadTransferable(type: Data.self),
                      let jpeg = await Task.detached(operation: { AssistantPicture.jpeg(from: data) }).value else {
                    guard owner == generation else { return }
                    notice = "A picture could not be read"
                    continue
                }
                guard owner == generation else { return }
                // a second pick may have filled the box while this one was read
                guard pictures.count < Self.maxPictures else { dropped = true; continue }
                let ext = item.supportedContentTypes.first?.preferredFilenameExtension ?? "jpg"
                pictures.append(.init(name: "Photo \(pictures.count + 1).jpg", jpeg: jpeg, copy: Self.keep(data, ext: ext, n: pictures.count + 1)))
            }
        }
        if dropped { notice = "Up to \(Self.maxPictures) pictures and \(Self.maxVideos) videos per message" }
    }

    /// A picked photo as it is (not the JPEG the reply reads), in a folder of its own until Send, when it goes into the
    /// Media Library: the folder's name; nil when it could not be written.
    static func keep(_ data: Data, ext: String, n: Int, now: Date = Date()) -> String? {
        let own = UUID().uuidString
        let folder = AssistantPickedVideo.folder.appendingPathComponent(own, isDirectory: true)
        let stamp = DateFormatter()
        stamp.locale = Locale(identifier: "en_US_POSIX")
        stamp.dateFormat = "yyyy-MM-dd HH.mm.ss"
        do {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            try data.write(to: folder.appendingPathComponent("Photo \(stamp.string(from: now)) \(n).\(ext)"))
            return own
        } catch {
            try? FileManager.default.removeItem(at: folder)
            return nil
        }
    }

    /// A video was picked: it stands in the box until Photos hands it over. Answers its id.
    func expect() -> String {
        let video = QueuedMessage.Video.coming()
        videos.append(video)
        return video.id
    }

    /// Photos handed a picked video over (nil: it could not be read): from now on it goes up. One that left
    /// with its message meanwhile is passed on to it; one taken off meanwhile is thrown away.
    func handed(_ id: String, _ picked: AssistantPickedVideo?) {
        guard let index = videos.firstIndex(where: { $0.id == id }) else {
            if let handedOver { handedOver(id, picked) } else { picked?.discard() }
            return
        }
        if let picked {
            videos[index].take(picked)
            changed?()
        } else {
            videos.remove(at: index)
            notice = "A video could not be read"
        }
    }

    /// Keeps the box at `file` from now on, and puts back what was kept there. A video Photos was still
    /// handing over when the app closed never came: it is left out.
    func keep(at file: URL?, migrating old: [URL] = []) {
        guard file != self.file else { return }
        if let previous = self.file, saving != nil {
            saving?.cancel()
            saving = nil
            save(previous)
        }
        generation += 1
        self.file = nil
        text = ""
        pictures = []
        files = []
        videos = []
        ask = nil
        about = nil
        notice = nil
        reading = false
        guard let file else { return }
        let fm = FileManager.default
        for source in old where source != file && fm.fileExists(atPath: source.path) {
            guard let data = try? Data(contentsOf: source),
                  let draft = try? JSONDecoder().decode(QueuedMessage.self, from: data) else {
                notice = "An earlier draft couldn’t be read. It’s still saved."
                continue
            }
            if fm.fileExists(atPath: file.path) {
                if let current = try? JSONDecoder().decode(QueuedMessage.self, from: Data(contentsOf: file)), current == draft {
                    try? fm.removeItem(at: source)
                } else {
                    notice = "Another draft is saved separately. Reopen the app with an empty message box to restore it."
                }
                continue
            }
            do {
                try fm.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
                try fm.moveItem(at: source, to: file)
            } catch {
                notice = "An earlier draft couldn’t be restored. It’s still saved."
            }
        }
        if let data = try? Data(contentsOf: file), var kept = try? JSONDecoder().decode(QueuedMessage.self, from: data) {
            kept.videos = kept.videos?.filter { $0.pending != true }
            putBack(kept)
        }
        self.file = file
    }

    /// Saved a moment after the last change (not on every key), or removed once the box is empty.
    private func keep() {
        guard let file else { return }
        saving?.cancel()
        saving = Task {
            try? await Task.sleep(for: .milliseconds(300))
            guard !Task.isCancelled else { return }
            save(file)
            saving = nil
        }
    }

    @discardableResult private func save(_ file: URL) -> Bool {
        if isEmpty {
            try? FileManager.default.removeItem(at: file)
            return true
        }
        let box = QueuedMessage(text: text, images: pictures, files: files, videos: videos.isEmpty ? nil : videos)
        do {
            try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
            try JSONEncoder().encode(box).write(to: file, options: .atomic)
            return true
        } catch { return false }
    }

    func remove(picture id: String) {
        if let copy = pictures.first(where: { $0.id == id })?.copy {
            try? FileManager.default.removeItem(at: AssistantPickedVideo.folder.appendingPathComponent(copy, isDirectory: true))
        }
        pictures.removeAll { $0.id == id }
    }

    /// Taken off before sending: its upload stops and what went up of it is left to the server to drop.
    func remove(video id: String) {
        videos.first { $0.id == id }?.discard()
        videos.removeAll { $0.id == id }
        changed?()
    }

    func remove(file id: String) {
        files.removeAll { $0.id == id }
    }

    /// The message as it goes, and an empty box; nil while there is nothing to send or a picture is still being read.
    /// Its videos keep going up; one Photos is still handing over goes with it as it is.
    func take() -> QueuedMessage? {
        guard !isEmpty, !reading else { return nil }
        let message = QueuedMessage(
            text: text.trimmingCharacters(in: .whitespacesAndNewlines), images: pictures, files: files,
            videos: videos.isEmpty ? nil : videos, quote: about)
        text = ""
        pictures = []
        videos = []
        files = []
        notice = nil
        ask = nil
        about = nil
        return message
    }

    /// A message taken back from the queue: its words (after what is already in the box) and what it carried.
    /// A video half way up carries on from there when it goes again; one whose copy is gone is left out.
    func putBack(_ message: QueuedMessage) {
        let written = text.trimmingCharacters(in: .whitespacesAndNewlines)
        text = written.isEmpty ? message.text : message.text.isEmpty ? text : "\(text)\n\n\(message.text)"
        pictures = Array((pictures + message.images).prefix(Self.maxPictures))
        files += message.files
        let waiting = message.videos ?? []
        let kept = waiting.filter { $0.pending == true || $0.readable }
        videos += kept
        if kept.count < waiting.count { notice = "A video could not be read" }
        changed?()
    }

    #if DEBUG
    /// A screenshot's box: pictures and videos, without Photos.
    func pretend(pictures: [QueuedMessage.Picture], videos: [QueuedMessage.Video]) {
        self.pictures = pictures
        self.videos = videos
        changed?()
    }

    /// A file as if it had been picked in Photos, handed over after `seconds`: it goes up for real from then.
    func pretendPicked(_ file: URL, after seconds: Double = 0) {
        let id = expect()
        guard seconds > 0 else { return handed(id, AssistantPickedVideo(url: file)) }
        Task {
            try? await Task.sleep(for: .seconds(seconds))
            self.handed(id, AssistantPickedVideo(url: file))
        }
    }
    #endif
}
