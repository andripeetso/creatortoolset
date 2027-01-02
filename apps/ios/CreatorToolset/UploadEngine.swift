import Foundation
import OSLog
import Photos
import UIKit

/// Moves every upload into the server's Media Library through its resumable upload
/// (`apps/captions/api/library/routes.ts`): start it, hand iOS the file (or the parts for the library's bucket),
/// then finish. After an interruption the upload resumes from the server's own byte count.
///
/// A clip of the camera roll is first copied out of Photos (`preparing`). On a server whose Media Library is a
/// plug-in's, the Upload tab's clips go there instead (`Studio/CatalogUpload.swift`); a New edit's clips always go to
/// the server's own library, which starts the edit from their upload ids.
@MainActor
final class UploadEngine: ObservableObject {
    static let shared: UploadEngine = {
        let engine = UploadEngine()
        engine.display = UploadProgress(engine: engine)
        return engine
    }()
    private var display: UploadProgress?

    let store: UploadStore
    let transfers: Transfers
    /// Camera-roll clips holding a copy on the phone at once (exported, or on their way): the rest wait in Photos as
    /// references, so a pick of 40 clips never fills the phone.
    static let copiesAtOnce = 3
    /// The clip being copied out of Photos right now.
    private var exporting: Set<UUID> = []
    /// A camera-roll clip (`PHAsset.localIdentifier`) copied into the file; nil when Photos no longer has it. A test
    /// gives its own.
    var copyOut: (String, URL) async throws -> (size: Int64, filename: String)? = { assetId, file in
        guard let asset = PHAsset.fetchAssets(withLocalIdentifiers: [assetId], options: nil).firstObject else { return nil }
        return try await Exporter.export(asset, to: file)
    }
    private var reconciling: Task<Void, Never>?
    private var reconcileAgain = false
    private var handoff: UIBackgroundTaskIdentifier = .invalid
    private var wakes: [UUID: () -> Void] = [:]
    private var timer: Timer?
    private var foreground = false
    private var processing = false
    var checkInterval: TimeInterval = 15
    /// A smaller request when the proxy or available storage limits the upload.
    private let maxChunk: Int64 = 32 << 20
    var availableBytes: () -> Int64? = {
        try? AppFiles.uploads.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey]).volumeAvailableCapacityForImportantUsage
    }
    private var reserved: [UUID: Int64] = [:]
    /// The session of the requests the app makes itself (start, where the server's copy ends); a test gives its own.
    var session = API.session
    /// Where each workspace's uploads go, as its server said this run (`route`), per server and workspace.
    private var targets: [String: UploadItem.Route] = [:]
    /// In-flight file preparation and ticket requests, keyed by clip to avoid overlapping writes.
    private var signing: [UUID: Task<Void, Never>] = [:]
    private var signingTokens: [UUID: UInt64] = [:]
    private var nextSigningToken: UInt64 = 0

    /// High rolling cap on the sidecar removed-uploads file so history never grows unboundedly while retaining far
    /// beyond any multi-message batch.
    static let maxRemoved = 10_000
    private static let legacyRemovedKey = "uploads.removed"

    private let removedFile: URL
    private var removedSet: Set<String> = []

    /// (a test gives its own transfers and queue, so nothing leaves the phone)
    init(transfers: Transfers = .shared, store: UploadStore? = nil, defaults: UserDefaults = .standard) {
        self.transfers = transfers
        let resolvedStore = store ?? UploadStore()
        self.store = resolvedStore
        self.removedFile = resolvedStore.file.deletingLastPathComponent().appendingPathComponent("uploads-removed.json")
        self.removed = Self.loadRemoved(from: self.removedFile, migrating: defaults)
        self.removedSet = Set(self.removed)
        transfers.engine = self
        clearDone()
        // a piece saved into Photos from a server is never offered back as footage
        SaveToPhotos.added = { ids in LibraryIndex.shared.markInLibrary(ids, server: Servers.shared.currentId) }
    }

    // MARK: What the screens call

    /// A file picked on the phone, already moved to `AppFiles.upload(id)`. Nothing is sent until Upload.
    func add(id: UUID, filename: String, size: Int64, server: Server, edit: UUID? = nil, blur: Bool? = nil) {
        var item = UploadItem(id: id, filename: filename, size: size, server: server.id)
        item.edit = edit
        item.blur = blur
        item.workspace = workspace(on: server.id)
        store.add(item)
    }

    /// Keep successful copies together so Upload never starts half a Files selection.
    func importFiles(_ urls: [URL], server: Server, progress: (Int) -> Void) async -> String? {
        let destination = workspace(on: server.id)
        var copies: [UploadItem] = []
        var problem: String?
        defer {
            for copy in copies { try? FileManager.default.removeItem(at: AppFiles.upload(copy.id)) }
        }
        for (offset, url) in urls.enumerated() {
            guard !Task.isCancelled else { return nil }
            progress(offset + 1)
            let id = UUID()
            do {
                let size = try await Task.detached(priority: .userInitiated) {
                    try AppFiles.copySelection(url, id: id)
                }.value
                var item = UploadItem(id: id, filename: url.lastPathComponent, size: size, server: server.id)
                item.workspace = destination
                copies.append(item)
            } catch {
                problem = "Couldn’t copy \(url.lastPathComponent). \(error.localizedDescription)"
            }
            guard !Task.isCancelled else { return nil }
            guard let current = Servers.shared.current, current.id == server.id, current.username == server.username,
                  workspace(on: server.id) == destination else {
                return "The upload destination changed. Choose the files again."
            }
        }
        store.add(copies)
        copies.removeAll()
        return problem
    }

    /// Camera-roll clips, waiting for Upload. A clip already waiting or on its way to that server is not added twice.
    func add(_ assets: [PHAsset], server: String) {
        let workspace = workspace(on: server)
        store.add(assets.filter { store.byAsset[UploadStore.key(asset: $0.localIdentifier, server: server)].map(\.isFinished) ?? true }
            .map {
                var item = UploadItem(asset: $0.localIdentifier, filename: Exporter.name(for: $0), isVideo: $0.mediaType == .video,
                                      capturedAt: $0.creationDate, server: server)
                item.workspace = workspace
                return item
            })
    }

    /// The workspace picked on that server now (`WorkspacePick`): stamped on a clip as it is queued.
    func workspace(on server: String) -> String? {
        guard let saved = Servers.shared.list.first(where: { $0.id == server }) else { return nil }
        return WorkspacePick.get(server: server, username: saved.username)
    }

    /// Upload everything picked, and everything that failed before (a New edit's clips go with their edit). `blur`
    /// (false: Blur faces turned off) applies only to picks in the workspace whose switch was on screen.
    func uploadAll(blur: Bool? = nil, server: String? = nil) {
        if store.prepareUploads(blur: blur, server: server, workspace: server.flatMap(workspace(on:))) { beginUploads() }
    }

    /// One clip again from the start of its way: the copy on the phone, then the server's own count.
    func retry(_ id: UUID) {
        if store.move(id, to: .preparing, UploadStore.resetRetry) { beginUploads() }
    }

    /// The uploads taken off before they were in (Activity's Remove, Stop and remove), by id, persisted in a dedicated
    /// sidecar file beside `uploads.json`. A chat message that names one must not take it for one that landed and was
    /// cleared (`AssistantAdd.send`).
    private(set) var removed: [String] = []

    func remove(_ id: UUID) {
        cancelSigning(id)
        if store.item(id)?.isFinished == false { recordRemoved(id.uuidString) }
        Task {
            await transfers.cancel(itemId: id)
            store.remove(id)
            AppFiles.removeSlices(of: id)
        }
    }

    private func recordRemoved(_ id: String) {
        guard removedSet.insert(id).inserted else { return }
        removed.append(id)
        if removed.count > Self.maxRemoved {
            let overflow = removed.count - Self.maxRemoved
            for dropped in removed.prefix(overflow) { removedSet.remove(dropped) }
            removed.removeFirst(overflow)
        }
        Self.writeRemoved(removed, to: removedFile)
    }

    private static func loadRemoved(from file: URL, migrating defaults: UserDefaults) -> [String] {
        var entries = (try? Data(contentsOf: file))
            .flatMap { try? JSONDecoder().decode([String].self, from: $0) } ?? []
        if let legacy = defaults.stringArray(forKey: legacyRemovedKey), !legacy.isEmpty {
            var seen = Set<String>()
            var merged: [String] = []
            for id in legacy + entries where seen.insert(id).inserted { merged.append(id) }
            if merged.count > maxRemoved { merged = Array(merged.suffix(maxRemoved)) }
            entries = merged
            if writeRemoved(entries, to: file) {
                defaults.removeObject(forKey: legacyRemovedKey)
            }
        }
        return entries
    }

    @discardableResult
    private static func writeRemoved(_ entries: [String], to file: URL) -> Bool {
        guard let data = try? JSONEncoder().encode(entries) else { return false }
        do {
            try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
            try data.write(to: file, options: .atomic)
            return true
        } catch {
            return false
        }
    }

    /// Finished clips leave the saved queue: per server the 30 newest of the last day stay, for Activity's Recently
    /// uploaded (the camera roll's green check is `LibraryIndex`'s). On launch, and once nothing is on its way, so a
    /// batch's "Uploading 5 · 2 left" still counts the ones that landed.
    func clearDone(now: Date = Date()) {
        let active = Set(store.items.filter(\.isWorking).compactMap(\.batchId))
        let done = store.items.filter { $0.state == .done && $0.edit == nil && $0.batchId.map(active.contains) != true }
            .sorted { ($0.finishedAt ?? .distantPast) > ($1.finishedAt ?? .distantPast) }
        var kept: [String: Int] = [:]
        var gone: Set<UUID> = []
        for item in done {
            kept[item.server, default: 0] += 1
            if kept[item.server]! > 30 || (item.finishedAt ?? .distantPast) < now.addingTimeInterval(-86_400) { gone.insert(item.id) }
        }
        store.remove(gone)
    }

    /// A New edit's clips: each one's upload made on the server, its bytes not sent yet. The upload ids in the order
    /// given; a clip that has one already keeps it.
    func prepare(_ ids: [UUID]) async throws -> [String] {
        for id in ids where store.item(id)?.uploadId == nil {
            guard let item = store.item(id), let api = api(for: item) else { throw APIError.server(404, "Its server was removed") }
            try await makeUpload(id, api)
        }
        return ids.compactMap { store.item($0)?.uploadId }
    }

    /// Then their bytes, through the background session.
    func send(_ ids: [UUID]) {
        for id in ids {
            store.move(id, to: .sending) {
                $0.attempts = 0
                $0.nextAttemptAt = nil
                $0.note = nil
            }
        }
        beginUploads()
    }

    private func beginUploads() {
        display?.begin(userInitiated: true)
        kick()
    }

    /// Clips sent again from their copies on the phone, as new uploads (a New edit's Try again).
    func restart(_ ids: [UUID]) async {
        for id in ids {
            cancelSigning(id)
            await transfers.cancel(itemId: id)
            store.move(id, to: .picked) {
                $0.uploadId = nil
                $0.direct = nil
                $0.sent = 0
                $0.duplicate = false
                $0.attempts = 0
                $0.nextAttemptAt = nil
                $0.note = nil
            }
        }
    }

    /// Photos, upload creation and ticket requests run in the app. Ask for time before it can be suspended,
    /// then give it back as soon as the background session owns the transfers.
    private func beginHandoff() {
        guard handoff == .invalid else { return }
        handoff = UIApplication.shared.beginBackgroundTask(withName: "Prepare uploads") { [weak self] in
            self?.expireHandoff()
        }
    }

    func expireHandoff() {
        let pending = wakes
        wakes.removeAll()
        store.flush()
        for done in pending.values { done() }
        endHandoff()
    }

    /// Only wait for work triggered by these answers. An unrelated iCloud export can take minutes.
    func finishEvents(for ids: Set<UUID>, completion: @escaping () -> Void) {
        let token = UUID()
        wakes[token] = completion
        beginHandoff()
        guard handoff != .invalid else { return expireHandoff() }
        let pending = ids.compactMap { signing[$0] }
        kick()
        Task {
            for task in pending { await task.value }
            await store.persist()
            await display?.flush()
            wakes.removeValue(forKey: token)?()
            endHandoffIfIdle()
        }
    }

    private func endHandoff() {
        guard handoff != .invalid else { return }
        store.flush()
        if UIApplication.shared.applicationState == .background, self === Self.shared {
            if store.items.contains(where: { $0.isWorking && $0.nextAttemptAt != nil && transfers.onTheWay[$0.id] == nil }) {
                BackgroundRefresh.schedule()
            } else {
                BackgroundRefresh.schedulePreparation()
            }
        }
        UIApplication.shared.endBackgroundTask(handoff)
        handoff = .invalid
    }

    private func endHandoffIfIdle() {
        if reconciling == nil && signing.isEmpty && wakes.isEmpty { endHandoff() }
    }

    func kick() {
        if reconciling != nil {
            reconcileAgain = true
            return
        }
        if store.items.contains(where: \.isWorking) { beginHandoff() }
        reconciling = Task {
            await runQueue()
            reconciling = nil
            if Task.isCancelled && reconcileAgain { kick() }
            endHandoffIfIdle()
        }
    }

    func setActive(_ active: Bool) {
        foreground = active
        updateTimer()
        guard active else { return }
        display?.begin(userInitiated: false)
        kick()
    }

    func setProcessing(_ active: Bool) {
        processing = active
        updateTimer()
        if active { kick() }
    }

    /// Ticket requests and library confirmations still need the app while iOS grants runtime.
    private func updateTimer() {
        timer?.invalidate()
        timer = nil
        guard foreground || processing else { return }
        timer = Timer.scheduledTimer(withTimeInterval: checkInterval, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.kick() }
        }
    }

    func pauseProcessing() async {
        setProcessing(false)
        let ids = store.items.filter(\.isWorking).map(\.id)
        reconciling?.cancel()
        store.pauseUploads()
        for id in ids { cancelSigning(id) }
        await transfers.cancelPaused(ids, store: store)
        await store.persist()
    }

    func nextPreparation(now: Date = Date()) -> Date? {
        let pending = store.items.filter {
            $0.isWorking && $0.state != .confirming && transfers.onTheWay[$0.id] == nil
        }
        let slotsFull = pending.contains { $0.waitingForSlot == true } && copiesHeld(besides: nil) >= Self.copiesAtOnce
        return pending.compactMap { item -> Date? in
            if slotsFull && item.waitingForSlot == true { return nil }
            return max(now, item.nextAttemptAt ?? now)
        }.min()
    }

    /// Pull to refresh and periodic app refresh join the current queue pass.
    func reconcile() async {
        kick()
        while let work = reconciling ?? signing.values.first { await work.value }
    }

    private func runQueue() async {
        await transfers.recall()
        repeat {
            reconcileAgain = false
            for listed in store.items where listed.isWorking {
                if Task.isCancelled { return }
                // asked fresh for each clip: the one before may have taken a while (a copy out of Photos), and a
                // clip that started sending meanwhile must not be started twice
                guard let item = store.item(listed.id), item.isWorking else { continue }
                if let at = item.nextAttemptAt, at > Date() { continue }
                if transfers.onTheWay[item.id] != nil || signing[item.id] != nil { continue }
                switch item.state {
                case .preparing: await prepare(item.id)
                case .confirming: break
                default: item.route == .catalog ? await catalogResume(item.id) : await resume(item.id)
                }
            }
            if Task.isCancelled { return }
            await catalogConfirm()
        } while reconcileAgain
    }

    // MARK: Steps

    /// The client of the clip's own server, in the workspace it was queued in: a switch after Upload moves nothing.
    func api(for item: UploadItem) -> API? {
        guard var api = Servers.shared.list.first(where: { $0.id == item.server }).flatMap(API.connected) else { return nil }
        if let workspace = item.workspace { api.workspace = workspace }
        return api
    }

    /// The copy on the phone (out of Photos for a camera-roll clip), then where it goes, then on its way.
    func prepare(_ id: UUID) async {
        guard var item = store.item(id) else { return }
        guard let api = api(for: item) else { return fail(id, "Its server was removed") }
        do {
            let file = AppFiles.upload(id)
            // The export can have landed just before termination, ahead of the queue write.
            if item.assetId != nil, FileManager.default.fileExists(atPath: file.path) {
                let bytes = try FileManager.default.attributesOfItem(atPath: file.path)[.size] as? NSNumber
                if item.size <= 0 || bytes?.int64Value != item.size {
                    try FileManager.default.removeItem(at: file)
                }
            }
            if !FileManager.default.fileExists(atPath: file.path) {
                // a file from Files or a New edit clip has nothing to copy it again from
                guard let assetId = item.assetId else { return fail(id, "The copy on the phone is gone: pick the file again") }
                // its turn comes when a clip holding a copy lands or fails (both kick the queue)
                guard copiesHeld(besides: id) < Self.copiesAtOnce else {
                    let waiting = "Waiting for the clips before it"
                    if item.waitingForSlot != true {
                        store.update(id) { $0.waitingForSlot = true; $0.note = waiting }
                    }
                    return
                }
                store.update(id) { $0.waitingForSlot = nil; $0.note = "Getting it from Photos…" }
                exporting.insert(id)
                defer { exporting.remove(id) }
                // An interrupted iCloud download must never look like an upload-ready original on relaunch.
                let partial = AppFiles.slices.appendingPathComponent("\(id.uuidString)-photos")
                defer { try? FileManager.default.removeItem(at: partial) }
                guard let exported = try await copyOut(assetId, partial) else {
                    return fail(id, "This clip is no longer in Photos")
                }
                guard store.item(id)?.state == .preparing else { return }
                try AppFiles.allowBackgroundRead(partial)
                try FileManager.default.moveItem(at: partial, to: AppFiles.upload(id))
                store.update(id) {
                    $0.size = exported.size
                    $0.filename = exported.filename
                    $0.sha256 = nil
                    $0.made = nil
                    $0.uploadId = nil
                    $0.direct = nil
                    $0.sent = 0
                }
            }
            if item.route == nil {
                let route = try await route(for: item, api: api)
                store.update(id) { $0.route = route }
            }
            guard !Task.isCancelled else { return }
            guard let fresh = store.item(id) else {
                try? FileManager.default.removeItem(at: AppFiles.upload(id))
                return
            }
            item = fresh
            if item.route == .catalog {
                if item.catalog?.ingestId != nil {
                    guard store.move(id, to: .sending) else { return }
                    return await catalogResume(id)
                }
                return await catalogPrepare(id, api)
            }
            guard store.move(id, to: .sending, { $0.note = nil }) else { return }
            await resume(id)
        } catch APIError.signedOut {
            perform(.signedOut, id)
        } catch APIError.refused(let line) {
            fail(id, line)
        } catch let error as ExportError {
            fail(id, error.localizedDescription)
        } catch {
            // offline, or Photos couldn't hand it over yet (an iCloud download, low space): later
            perform(.retryLater(error.localizedDescription), id)
        }
    }

    /// Clips on their way with a copy on the phone, or being copied out of Photos now.
    func copiesHeld(besides id: UUID?) -> Int {
        store.items.filter { item in
            item.id != id && (exporting.contains(item.id)
                || item.isWorking && FileManager.default.fileExists(atPath: AppFiles.upload(item.id).path))
        }.count
    }

    /// A New edit's clips go to the server's own library; the Upload tab's where the clip's server says its workspace's
    /// uploads go (`GET /api/upload-target` in the clip's workspace): a plug-in's library or the workspace's own. A
    /// refusal fails the clip with the server's line. Asked once per server and workspace in a run, not per clip.
    func route(for item: UploadItem, api: API) async throws -> UploadItem.Route {
        if item.edit != nil { return .library }
        return try await route(server: item.server, api: api)
    }

    private func route(server: String, api: API) async throws -> UploadItem.Route {
        // a debug build can send there on a scratch server whose library lists no source: -UploadRoute catalog
        if debugArg("UploadRoute") == "catalog" { return .catalog }
        let key = "\(server) \(api.workspace ?? "")"
        if let known = targets[key] { return known }
        let route: UploadItem.Route
        do {
            let data = try await api.data(api.request("/api/upload-target"), session: session)
            switch (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["target"] as? String {
            case "catalog": route = .catalog
            case "library": route = .library
            default: throw APIError.refused("This server keeps this workspace's uploads somewhere this app can't send to yet")
            }
        } catch APIError.server(404, _) {
            route = .library   // a server from before upload-target: its own library
        } catch APIError.server(403, let line) {
            throw APIError.refused(line)
        }
        targets[key] = route
        return route
    }

    /// Whether the uploads of the workspace `api` works in go to its own Media Library: a chat's files take this road
    /// only then. false is the server's answer too: a plug-in's library, or a refusal of this account there. It throws
    /// while the server can't be asked (no connection, signed out): the question is then still open.
    func goesToOwnLibrary(_ api: API) async throws -> Bool {
        guard let server = api.key else { return false }
        do { return try await route(server: server, api: api) == .library } catch APIError.refused { return false }
    }

    /// What the Blur faces switch needs to know of the workspace picked on `server` now.
    struct BlurSwitch: Equatable {
        /// Its uploads are blurred unless the switch is off: they go to a plug-in's library (the studio's), or to a
        /// library with Blur faces on. A New edit's go to the own library.
        var blurs = false
        /// The server's `mayKeepAsFilmed` for this account (the workspace's owner and admins); nil from an older server.
        var mayKeepAsFilmed: Bool?

        /// Shown where the uploads are blurred and the server lets this account turn it off. An older server doesn't
        /// say: then to an admin or an account not known yet (it ignores anyone else's off).
        func shows(me: ToolsetAccess.Me?) -> Bool {
            blurs && (mayKeepAsFilmed ?? me.map { $0.role == "admin" } ?? true)
        }
    }

    /// Nothing blurred when the server can't say: no switch, and the server's default holds.
    func blurSwitch(server: String, edit: Bool = false) async -> BlurSwitch {
        guard let api = Servers.shared.list.first(where: { $0.id == server }).flatMap(API.connected) else { return BlurSwitch() }
        let catalog = edit ? false : (try? await route(server: server, api: api)) == .catalog
        let library = try? JSONDecoder().decode(Libraries.self, from: try await api.data(api.request("/api/library"), session: session))
            .libraries.first
        return BlurSwitch(blurs: catalog || library?.settings?.blurFaces == true, mayKeepAsFilmed: library?.mayKeepAsFilmed)
    }

    func note(_ id: UUID, _ text: String?) {
        store.update(id) { $0.note = text }
    }

    private func resume(_ id: UUID) async {
        guard let item = store.item(id) else { return }
        guard FileManager.default.fileExists(atPath: AppFiles.upload(id).path) else {
            return fail(id, "The copy on the phone is gone: pick the file again")
        }
        guard let api = api(for: item) else { return fail(id, "Its server was removed") }
        do {
            guard let uploadId = item.uploadId else { return try await create(id, api) }
            if item.state == .finishing { return startFinish(id) }
            if let direct = item.direct {
                if let n = direct.nextPart { startPart(id, n) } else { startFinish(id) }
                return
            }
            // where the server's copy ends (HEAD answers through GET, empty)
            let (_, response) = try await session.data(for: api.request("/api/library/uploads/\(uploadId)"))
            let http = response as? HTTPURLResponse
            switch http?.statusCode {
            case 200:
                let at = Int64(http?.value(forHTTPHeaderField: "Upload-Offset") ?? "") ?? 0
                at >= item.size ? startFinish(id) : startPatch(id, from: at)
            case 401: perform(.signedOut, id)
            case 404: perform(.startOver("The server dropped the upload: sending it again"), id)
            default: perform(.retryLater("The server answered \(http?.statusCode ?? 0)"), id)
            }
        } catch APIError.signedOut {
            perform(.signedOut, id)
        } catch APIError.server(let status, let message) where [403, 404, 409, 413, 507].contains(status) {
            // 403: this account can't add to the clip's workspace; 409: a plug-in keeps that workspace's uploads
            fail(id, message)
        } catch APIError.refused(let line) {
            fail(id, line)
        } catch {
            perform(.retryLater(error.localizedDescription), id)
        }
    }

    private struct Created: Decodable {
        struct Direct: Decodable {
            let partSize: Int64
            let urls: [URL]
        }
        let id: String
        let offset: Int64
        let chunkSize: Int64
        let direct: Direct?
    }

    struct Libraries: Decodable {
        struct Library: Decodable {
            /// Only `upload` ("none", "proxies", "all"; a server from before it wrote true/false, read as nothing) and
            /// `blurFaces` (absent: off).
            struct Settings: Decodable {
                let upload: String?
                let blurFaces: Bool?
                private enum Key: CodingKey { case upload, blurFaces }
                init(from decoder: Decoder) throws {
                    let container = try? decoder.container(keyedBy: Key.self)
                    upload = try? container?.decode(String.self, forKey: .upload)
                    blurFaces = try? container?.decode(Bool.self, forKey: .blurFaces)
                }
            }
            let id: String
            let settings: Settings?
            /// This account may turn Blur faces off on its uploads (absent on an older server).
            let mayKeepAsFilmed: Bool?
        }
        let libraries: [Library]
        /// What an upload start takes besides the name and size (`PhoneMade`); nil on a server from before it.
        let uploadTakes: Int?
    }

    private func create(_ id: UUID, _ api: API) async throws {
        try await makeUpload(id, api)
        guard let item = store.item(id) else { return }
        if item.direct != nil { startPart(id, 1) } else { startPatch(id, from: item.sent) }
    }

    /// POST /api/library/here/uploads: the server files it in the own library of the clip's workspace (the API's
    /// header, `api(for:)`; upload-target.ts), with what the phone made of a video when the server takes it.
    private func makeUpload(_ id: UUID, _ api: API) async throws {
        let libraries = try JSONDecoder().decode(Libraries.self, from: try await api.data(api.request("/api/library"), session: session))
        // the workspace's first library is the one here/uploads files into (access.ts ensureLibrary, librariesHere): its Upload setting
        let proxies = Self.sendsCopy(to: libraries.libraries.first, blur: store.item(id)?.blur)
        let made = (libraries.uploadTakes ?? 0) >= 1 ? await made(id, proxies: proxies) : [:]
        guard let item = store.item(id) else { return }
        // the copy above can take a while: the server may have been removed (or signed out) meanwhile
        guard let current = self.api(for: item) else { return fail(id, "Its server was removed") }
        var request = current.request("/api/library/here/uploads", method: "POST", json: Self.startBody(item, made: made))
        // the person's own file, sent to their computers: the server takes it under Upload none too (routes.ts x-ct-origin)
        request.setValue("phone", forHTTPHeaderField: "x-ct-origin")
        let data = try await current.data(request, session: session)
        let created = try JSONDecoder().decode(Created.self, from: data)
        store.update(id) {
            $0.uploadId = created.id
            $0.chunkSize = created.chunkSize
            $0.direct = created.direct.map { UploadItem.Direct(partSize: $0.partSize, urls: $0.urls) }
            $0.sent = created.offset
        }
    }

    /// Whether the phone may send its own 720p copy in place of a video: to a library that keeps only proxies.
    static func sendsCopy(to library: Libraries.Library?, blur _: Bool?) -> Bool {
        library?.settings?.upload == "proxies"
    }

    /// The upload start's body: the name and size over what the phone made, and `blur: false` only when Blur faces was
    /// turned off (omitted, the server's default for the phone holds; a non-owner's false is ignored there).
    static func startBody(_ item: UploadItem, made: [String: Any]) -> [String: Any] {
        var body = made.merging(["filename": item.filename, "size": item.size]) { $1 }
        if item.blur == false { body["blur"] = false }
        return body
    }

    /// What the phone makes of a video itself for the upload start (`PhoneMade`, the server's derived.ts `Made`): the
    /// original's quick fingerprint, the card picture, and to a library that keeps only proxies a 720p copy in place of
    /// the bytes when it is lighter, with the original's size and probe. The original stays in Photos or Files.
    /// Nothing (as an older server gets) when it is not a video or the phone can't read it.
    func made(_ id: UUID, proxies: Bool) async -> [String: Any] {
        guard let item = store.item(id) else { return [:] }
        let origFilename = item.filename
        let file = AppFiles.upload(id)
        let copy = AppFiles.slices.appendingPathComponent("\(id.uuidString)-720p.mp4")
        var original = item.made
        if original == nil {
            guard let named = named(id), let probe = await PhoneMade.probe(named), let quick = PhoneMade.quickPrint(file) else { return [:] }
            defer { try? FileManager.default.removeItem(at: named) }
            var read = PhoneMade.Original(quick: quick, size: item.size, probe: probe, proxy: false)
            var sending = (filename: item.filename, size: item.size)
            if proxies, min(probe.width, probe.height) > 720 {
                note(id, "Making a 720p copy…")
                if (try? await PhoneMade.proxy(named, to: copy)) != nil,
                   let size = (try? FileManager.default.attributesOfItem(atPath: copy.path))?[.size] as? Int64, size > 0, size < item.size {
                    read.proxy = true
                    sending = ((item.filename as NSString).deletingPathExtension + ".mp4", size)
                } else {
                    try? FileManager.default.removeItem(at: copy)
                }
                note(id, nil)
            }
            store.update(id) {
                $0.made = read
                $0.filename = sending.filename
                $0.size = sending.size
            }
            original = read
        }
        guard var original else { return [:] }
        // the copy takes the original's place only after the upload says so: a stop in between finds it here again
        if original.proxy, FileManager.default.fileExists(atPath: copy.path) {
            do {
                _ = try FileManager.default.replaceItemAt(file, withItemAt: copy)
            } catch {
                try? FileManager.default.removeItem(at: copy)
                let diskSize = (try? FileManager.default.attributesOfItem(atPath: file.path))?[.size] as? Int64 ?? original.size
                original.proxy = false
                store.update(id) {
                    $0.made = original
                    $0.filename = origFilename
                    $0.size = diskSize
                }
            }
        }
        var json: [String: Any] = ["quick": original.quick]
        if let named = named(id) {
            if let picture = await PhoneMade.cardPicture(named, duration: original.probe.duration) { json["thumb"] = picture.base64EncodedString() }
            try? FileManager.default.removeItem(at: named)
        }
        if original.proxy {
            var proof: [String: Any] = ["size": original.size, "probe": original.probe.json]
            // the bytes this upload sends (the copy, in the file's place now): the server checks what it receives against it
            proof["sha256"] = try? await Exporter.sha256(of: file)
            json["proxy"] = proof
        }
        return json
    }

    /// The copy on the phone under its file's name's extension, which AVFoundation knows a file by (the copy has none):
    /// a hard link, no bytes copied. The caller removes it.
    private func named(_ id: UUID) -> URL? {
        let ext = store.item(id).map { ($0.filename as NSString).pathExtension } ?? ""
        let link = AppFiles.slices.appendingPathComponent("\(id.uuidString)-named.\(ext.isEmpty ? "mov" : ext)")
        try? FileManager.default.removeItem(at: link)
        return (try? FileManager.default.linkItem(at: AppFiles.upload(id), to: link)) == nil ? nil : link
    }

    /// The step a `start…` begins with, asked before anything else: nil, and logged, for a clip that has a transfer
    /// on its way. Its body file is written only after, as the file of a step can be the one being sent (a patch's
    /// has one name at every offset): a refused start writes nothing and changes nothing.
    func newStep(_ id: UUID, _ kind: TransferStep.Kind, offset: Int64 = 0, part: Int = 0) -> TransferStep? {
        guard !Task.isCancelled, signing[id] == nil, store.item(id)?.isWorking == true else { return nil }
        let step = TransferStep(itemId: id, kind: kind, offset: offset, part: part)
        return transfers.refuses(step) ? nil : step
    }

    func startPatch(_ id: UUID, from offset: Int64) {
        guard let step = newStep(id, .patch, offset: offset) else { return }
        guard let item = store.item(id), let uploadId = item.uploadId, let api = api(for: item) else { return }
        var request = api.request("/api/library/uploads/\(uploadId)", method: "PATCH")
        request.setValue("application/offset+octet-stream", forHTTPHeaderField: "Content-Type")
        request.setValue(String(offset), forHTTPHeaderField: "Upload-Offset")
        request.allowsCellularAccess = !UserDefaults.standard.bool(forKey: "wifiOnly")
        sendBytes(request, item: item, step: step, api: api, uploadId: uploadId)
    }

    /// iOS stages its own copy. A suffix also needs a file here. Switch to chunks near the same
    /// free-space threshold as chat uploads, accounting for other clips still being staged.
    func sendBytes(_ request: URLRequest, item: UploadItem, step: TransferStep, api: API? = nil, uploadId: String? = nil) {
        let id = item.id
        let offset = step.offset
        guard offset >= 0, offset < item.size else { return fail(id, "Invalid upload position") }
        let remaining = item.size - offset
        let chunk = step.catalog ? CatalogRules.maxPiece : min(item.chunkSize ?? maxChunk, maxChunk)
        let free = availableBytes().map { max(0, $0 - reserved.values.reduce(0, +)) }
        let fits = free.map { remaining <= max(0, $0 - 500_000_000) / (offset == 0 ? 1 : 2) } ?? true
        let limited = !fits || (!step.catalog && item.chunked == true)
        let length = limited ? min(remaining, chunk, (free ?? Int64.max) / 2) : remaining
        guard length > 0 else {
            let reason = "Free up space on the phone to continue uploading"
            return step.catalog ? catalogRetryLater(id, reason) : perform(.retryLater(reason), id)
        }
        let slice = offset > 0 || length < item.size
        reserved[id] = slice ? min(length, Int64.max / 2) * 2 : length
        let file = slice ? AppFiles.slice(step) : AppFiles.upload(id)
        signed(request, api, uploadId: uploadId, step: step, slice: slice ? length : nil) {
            self.start($0, file: file, step: step, as: .sending) { $0.sent = offset }
        }
    }

    /// A part straight to the bucket's signed URL: no cookie and no other header goes with it.
    func startPart(_ id: UUID, _ n: Int) {
        guard let step = newStep(id, .part, part: n) else { return }
        guard let item = store.item(id), let direct = item.direct, n >= 1, n <= direct.urls.count else { return }
        let offset = Int64(n - 1) * direct.partSize
        let body = AppFiles.slice(step)
        do {
            try AppFiles.copy(AppFiles.upload(id), from: offset, length: min(direct.partSize, item.size - offset), to: body)
        } catch {
            return perform(.retryLater("Couldn't read the copy on the phone"), id)
        }
        var request = URLRequest(url: direct.urls[n - 1])
        request.httpMethod = "PUT"
        request.allowsCellularAccess = !UserDefaults.standard.bool(forKey: "wifiOnly")
        start(request, file: body, step: step, as: .sending) { $0.sent = offset }
    }

    func startFinish(_ id: UUID) {
        guard let step = newStep(id, .finish) else { return }
        guard let item = store.item(id), let uploadId = item.uploadId, let api = api(for: item) else { return }
        let body = AppFiles.slice(step)
        let parts = (item.direct?.etags ?? [:]).sorted { $0.key < $1.key }.map { ["number": $0.key, "etag": $0.value] as [String: Any] }
        let json = item.direct == nil ? Data() : (try? JSONSerialization.data(withJSONObject: ["parts": parts])) ?? Data()
        FileManager.default.createFile(atPath: body.path, contents: json)
        var request = api.request("/api/library/uploads/\(uploadId)/finish", method: "POST")
        if !json.isEmpty { request.setValue("application/json", forHTTPHeaderField: "Content-Type") }
        signed(request, api, uploadId: uploadId, step: step) {
            self.start($0, file: body, step: step, as: .finishing) {
                $0.sent = $0.size
                $0.note = "Finishing…"
            }
        }
    }

    private func cancelSigning(_ id: UUID) {
        reserved[id] = nil
        signingTokens.removeValue(forKey: id)
        signing.removeValue(forKey: id)?.cancel()
        endHandoffIfIdle()
    }

    /// Create large suffix files off the main thread, then obtain a fresh upload ticket just before
    /// dispatch. A cancelled copy never writes into a replacement transfer's file.
    private func signed(_ request: URLRequest, _ api: API?, uploadId: String?, step: TransferStep,
                        slice: Int64? = nil, then: @escaping (URLRequest) -> Void) {
        let id = step.itemId
        guard slice != nil || api?.needsTicket == true else {
            then(request)
            return
        }
        beginHandoff()
        nextSigningToken &+= 1
        let token = nextSigningToken
        signingTokens[id] = token
        signing[id] = Task { @MainActor in
            defer {
                if signingTokens[id] == token {
                    signingTokens[id] = nil
                    signing[id] = nil
                    if transfers.onTheWay[id] == nil { reserved[id] = nil }
                    endHandoffIfIdle()
                }
            }
            if let slice {
                let temp = AppFiles.slices.appendingPathComponent("\(id.uuidString)-\(UUID().uuidString)")
                defer { try? FileManager.default.removeItem(at: temp) }
                do {
                    let copy = Task.detached(priority: .utility) {
                        try AppFiles.copy(AppFiles.upload(id), from: step.offset, length: slice, to: temp)
                    }
                    try await withTaskCancellationHandler { try await copy.value } onCancel: { copy.cancel() }
                    guard !Task.isCancelled, signingTokens[id] == token else { return }
                    try? FileManager.default.removeItem(at: AppFiles.slice(step))
                    try FileManager.default.moveItem(at: temp, to: AppFiles.slice(step))
                } catch {
                    guard !Task.isCancelled, signingTokens[id] == token else { return }
                    let reason = "Couldn't prepare the copy on the phone"
                    return step.catalog ? catalogRetryLater(id, reason) : perform(.retryLater(reason), id)
                }
            }
            do {
                var ready = request
                if let api, api.needsTicket, let uploadId {
                    let renewed = await Connections.shared.renewedIfEnding(api)
                    ready = try await renewed.background(request, prefix: "/api/library/uploads/\(uploadId)", session: session)
                }
                guard !Task.isCancelled, signingTokens[id] == token, store.item(id)?.isWorking == true else { return }
                then(ready)
            } catch {
                guard !Task.isCancelled, signingTokens[id] == token else { return }
                try? FileManager.default.removeItem(at: AppFiles.slice(step))
                perform(.retryLater("No connection to the server"), id)
            }
        }
    }

    /// A request on its way: its upload moves to `state`, then the background session sends it. Nothing is sent for
    /// an upload that stopped meanwhile (it is in the library, failed, or was sent again from the start). `step` is
    /// from `newStep`, so its upload has no request on its way.
    func start(_ request: URLRequest, file: URL, step: TransferStep, as state: UploadItem.State,
               _ change: (inout UploadItem) -> Void) {
        guard store.move(step.itemId, to: state, change) else {
            try? FileManager.default.removeItem(at: AppFiles.slice(step))
            return
        }
        transfers.start(request, file: file, step: step, after: store.item(step.itemId)?.nextAttemptAt)
    }

    // MARK: Answers

    func progress(_ step: TransferStep, sent: Int64) {
        reserved[step.itemId] = nil
        guard let item = store.item(step.itemId) else { return }
        switch step.kind {
        case .patch: store.liveBytes[step.itemId] = step.offset + sent
        case .part: store.liveBytes[step.itemId] = Int64(step.part - 1) * (item.direct?.partSize ?? 0) + sent
        case .relayPatch, .catalogPatch: store.liveBytes[step.itemId] = step.offset + sent
        case .finish, .relayComplete, .catalogComplete: break
        }
    }

    /// Queue the retry with iOS while the app still has time. A dropped PATCH may have partly landed,
    /// so ask for the offset first. The original upload ticket covers this read even while offline.
    func scheduleRetry(_ step: TransferStep, request: URLRequest?) {
        guard var request, let item = store.item(step.itemId), item.isWorking,
              let date = item.nextAttemptAt, request.value(forHTTPHeaderField: "DPoP") == nil else { return }
        let check = [.patch, .relayPatch, .catalogPatch].contains(step.kind)
        if check {
            request.httpBody = nil
            request.httpMethod = step.catalog ? "HEAD" : "GET"
            request.cachePolicy = .reloadIgnoringLocalCacheData
            for header in ["Upload-Offset", "Content-Length", "Content-Type"] { request.setValue(nil, forHTTPHeaderField: header) }
            try? FileManager.default.removeItem(at: AppFiles.slice(step))
        }
        transfers.start(request, file: check ? nil : AppFiles.slice(step), step: step, after: date)
    }

    func transferFinished(_ step: TransferStep, response: HTTPURLResponse?, body: Data, error: Error?, request: URLRequest? = nil) {
        reserved[step.itemId] = nil
        if step.catalog { return catalogFinished(step, response: response, body: body, error: error, request: request) }
        store.liveBytes[step.itemId] = nil
        guard let item = store.item(step.itemId), item.isWorking else { return }
        if let error = error as NSError?, error.code == NSURLErrorCancelled { return }
        // Some reverse proxies cap the request body. Retry once at the advertised chunk size. A second
        // refusal still goes through the usual error handling.
        if step.kind == .patch, item.chunked != true, step.offset >= 0,
           item.size - step.offset > min(item.chunkSize ?? maxChunk, maxChunk), response?.statusCode == 413 {
            try? FileManager.default.removeItem(at: AppFiles.slice(step))
            store.update(item.id) { $0.chunked = true }
            return startPatch(item.id, from: step.offset)
        }
        // A delayed request can outlive its ticket. Renew once immediately, then respect backoff.
        if response?.statusCode == 401, step.kind != .part, let api = api(for: item), api.needsTicket,
           let uploadId = item.uploadId {
            try? FileManager.default.removeItem(at: AppFiles.slice(step))
            perform(.retryLater("Signing in again"), item.id)
            if item.attempts == 0 { store.update(item.id) { $0.nextAttemptAt = nil } }
            if step.kind == .finish { return startFinish(item.id) }
            if request?.httpMethod != "GET" { return startPatch(item.id, from: step.offset) }
            var read = api.request("/api/library/uploads/\(uploadId)")
            read.cachePolicy = .reloadIgnoringLocalCacheData
            read.allowsCellularAccess = !UserDefaults.standard.bool(forKey: "wifiOnly")
            return signed(read, api, uploadId: uploadId, step: step) {
                self.transfers.start($0, file: nil, step: step, after: self.store.item(item.id)?.nextAttemptAt)
            }
        }
        // a file the server holds for its blur: Activity reads how far it is from the library's intake
        if step.kind == .finish, let held = Intake.Held(finish: body) { store.update(step.itemId) { $0.intake = held } }
        let action = Rules.after(step, status: response?.statusCode ?? 0,
                                 uploadOffset: response?.value(forHTTPHeaderField: "Upload-Offset").flatMap { Int64($0) },
                                 etag: response?.value(forHTTPHeaderField: "ETag"),
                                 size: item.size, body: body, networkError: error != nil || response == nil)
        if case .retryLater = action {
            perform(action, step.itemId)
            return scheduleRetry(step, request: request)
        }
        try? FileManager.default.removeItem(at: AppFiles.slice(step))
        perform(action, step.itemId)
    }

    func perform(_ action: NextAction, _ id: UUID) {
        switch action {
        case .send(let from):
            store.update(id) {
                // An offset check can succeed even while every PATCH is failing.
                if from != $0.sent { $0.attempts = 0 }
                $0.nextAttemptAt = nil
                $0.note = nil
            }
            startPatch(id, from: from)
        case .partDone(let n, let etag):
            store.update(id) {
                $0.direct?.etags[n] = etag
                $0.attempts = 0
                $0.note = nil
            }
            if let next = store.item(id)?.direct?.nextPart { startPart(id, next) } else { startFinish(id) }
        case .finish:
            startFinish(id)
        case .done(let duplicate):
            landed(id, duplicate: duplicate)
        case .startOver(let why):
            // a new upload id is one the edit never hears of: its row says so and offers Try again
            if store.item(id)?.edit != nil { return fail(id, why) }
            let attempts = (store.item(id)?.attempts ?? 0) + 1
            if attempts > 5 { return fail(id, why) }
            store.move(id, to: .sending) {
                $0.uploadId = nil
                $0.direct = nil
                $0.sent = 0
                $0.attempts = attempts
                $0.note = why
            }
            kick()
        case .retryLater(let why):
            // (asked by a step that began before the upload stopped: a failed clip keeps the note that says why)
            guard store.item(id)?.isWorking == true else { return }
            // a lost connection never gives up: the upload waits, at most 10 minutes between tries
            store.update(id) {
                $0.attempts += 1
                $0.nextAttemptAt = Date().addingTimeInterval(Rules.backoff($0.attempts))
                $0.note = why
            }
        case .signedOut:
            // the server in use is marked signed out by the read that was refused (`API.data`), only if it still is
            fail(id, "Signed out: sign in again in Tools → Computers, then Upload")
        case .failed(let why):
            fail(id, why)
        }
    }

    /// In the library. A New edit's copy stays until its edit has started (Try again sends it once more); any other
    /// copy is deleted, and its camera-roll clip carries the green check from now on.
    func landed(_ id: UUID, duplicate: Bool) {
        let moved = store.move(id, to: .done) {
            $0.duplicate = duplicate
            $0.sent = $0.size
            $0.note = nil
            $0.nextAttemptAt = nil
            $0.finishedAt = Date()
            $0.catalog = nil
        }
        // (an upload that failed or waits to be sent again keeps its copy on the phone)
        guard moved, let item = store.item(id), item.edit == nil else { return }
        try? FileManager.default.removeItem(at: AppFiles.upload(id))
        AppFiles.removeSlices(of: id)
        if let asset = item.assetId { LibraryIndex.shared.markInLibrary([asset], server: item.server) }
        if store.items.contains(where: \.isWorking) { kick() } else { clearDone() }
    }

    func fail(_ id: UUID, _ why: String) {
        guard !Task.isCancelled, store.item(id)?.isWorking == true, store.move(id, to: .failed, { $0.note = why }) else { return }
        // a camera-roll clip's copy goes with it: Try again copies it out of Photos again (`prepare`)
        if let item = store.item(id), item.assetId != nil, item.edit == nil {
            try? FileManager.default.removeItem(at: AppFiles.upload(id))
            AppFiles.removeSlices(of: id)
        }
        kick() // a clip waiting for its turn gets one
    }
}

/// The background URLSession. iOS runs these uploads itself and relaunches the app in the background when one ends,
/// so the next chunk can be queued. It keeps no cookies: the server's requests carry the sign-in header themselves.
final class Transfers: NSObject, URLSessionDataDelegate, URLSessionDownloadDelegate {
    static let identifier = (Bundle.main.bundleIdentifier ?? "com.creatortoolset.ios") + ".transfers"
    static let shared = Transfers()

    private(set) var session: URLSession!
    /// From the app delegate when iOS relaunched the app for finished transfers; called once they are handled.
    @MainActor var backgroundCompletion: (() -> Void)?
    @MainActor private var completedClips: Set<UUID> = []
    weak var engine: UploadEngine?
    private var bodies: [Int: Data] = [:]
    /// The clips with a transfer on its way, each with the task that carries it. The app's own record, changed in
    /// the same instant a transfer is made, cancelled or ended: iOS answers only after a wait, and a transfer made
    /// during the wait went unseen, so one clip had two.
    @MainActor private(set) var onTheWay: [UUID: URLSessionTask] = [:]
    /// The transfers that outlived the app's last run, which only iOS knows of: read once.
    @MainActor private lazy var survivors = Task { @MainActor in
        for task in await self.session.allTasks where task.state == .running || task.state == .suspended {
            guard let clip = TransferStep(encoded: task.taskDescription)?.itemId else { continue }
            if self.endedEarly?.contains(task.taskIdentifier) == true || self.onTheWay[clip] != nil { continue }
            self.onTheWay[clip] = task
        }
        self.endedEarly = nil
    }
    /// The tasks that ended before that read came back (its list can still name them); nil once it has.
    @MainActor private var endedEarly: Set<Int>? = []

    /// The background session; a test gives its own, so nothing leaves the phone.
    init(configuration: URLSessionConfiguration = Transfers.background) {
        super.init()
        session = URLSession(configuration: configuration, delegate: self, delegateQueue: .main)
    }

    static var background: URLSessionConfiguration {
        let config = URLSessionConfiguration.background(withIdentifier: identifier)
        config.isDiscretionary = false
        config.sessionSendsLaunchEvents = true
        config.httpShouldSetCookies = false
        config.httpCookieStorage = nil
        config.timeoutIntervalForRequest = 120
        return config
    }

    /// Over once the record holds the transfers from before this run: nothing is started or cancelled before.
    @MainActor func recall() async { await survivors.value }

    /// One clip, one transfer: true, and logged, for a step of a clip that has one on its way.
    @MainActor func refuses(_ step: TransferStep) -> Bool {
        guard let task = onTheWay[step.itemId] else { return false }
        Self.log.error("transfer refused: \(step.kind.rawValue, privacy: .public) for a clip with \(TransferStep(encoded: task.taskDescription)?.kind.rawValue ?? "one", privacy: .public) on its way")
        return true
    }

    private static let log = Logger(subsystem: Bundle.main.bundleIdentifier ?? "CreatorToolset", category: "uploads")

    /// The one place a transfer is made, and the record with it. False, with nothing made, for a clip that has one.
    @MainActor @discardableResult
    func start(_ request: URLRequest, file: URL?, step: TransferStep, after date: Date? = nil) -> Bool {
        if refuses(step) { return false }
        let task: URLSessionTask
        if let file { task = session.uploadTask(with: request, fromFile: file) }
        else { task = session.downloadTask(with: request) }
        if let date, date > Date() { task.earliestBeginDate = date }
        task.taskDescription = step.encoded
        onTheWay[step.itemId] = task
        task.resume()
        return true
    }

    /// The clip's transfer is cancelled and off the record at once, so a new one can be started straight after.
    @MainActor func cancel(itemId: UUID) async {
        await recall()
        onTheWay.removeValue(forKey: itemId)?.cancel()
    }

    @MainActor func cancelPaused(_ ids: [UUID], store: UploadStore) async {
        await recall()
        for id in ids where store.item(id)?.paused == true {
            onTheWay.removeValue(forKey: id)?.cancel()
        }
    }

    /// A task has ended: only its own entry goes. A cancelled task ends after its clip may have a new one.
    @MainActor private func ended(_ task: URLSessionTask, of clip: UUID) {
        endedEarly?.insert(task.taskIdentifier)
        if onTheWay[clip]?.taskIdentifier == task.taskIdentifier { onTheWay[clip] = nil }
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        bodies[dataTask.taskIdentifier, default: Data()].append(data)
    }

    // Offset reads need only the headers, delivered in didCompleteWithError.
    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didFinishDownloadingTo location: URL) {}

    func urlSession(_ session: URLSession, task: URLSessionTask, didSendBodyData bytesSent: Int64,
                    totalBytesSent: Int64, totalBytesExpectedToSend: Int64) {
        guard let step = TransferStep(encoded: task.taskDescription) else { return }
        MainActor.assumeIsolated { engine?.progress(step, sent: totalBytesSent) }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        let body = bodies.removeValue(forKey: task.taskIdentifier) ?? Data()
        guard let step = TransferStep(encoded: task.taskDescription) else { return }
        let response = task.response as? HTTPURLResponse
        MainActor.assumeIsolated {
            // off the record before its answer is read: the answer starts the clip's next request
            ended(task, of: step.itemId)
            guard onTheWay[step.itemId] == nil, (error as? URLError)?.code != .cancelled else { return }
            if backgroundCompletion != nil { completedClips.insert(step.itemId) }
            engine?.transferFinished(step, response: response, body: body, error: error, request: task.originalRequest)
        }
    }

    func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) {
        MainActor.assumeIsolated {
            guard let completion = backgroundCompletion else { return }
            backgroundCompletion = nil
            defer { completedClips.removeAll() }
            guard let engine else { return completion() }
            engine.finishEvents(for: completedClips, completion: completion)
        }
    }
}
