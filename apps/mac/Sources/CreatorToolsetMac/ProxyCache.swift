import Foundation

// The proxy cache this Mac's worker keeps for a server elsewhere (api/work/cache.ts): <the server's relay folder>/work/
// proxies/<account>/<version>.mp4, one folder per account signed in to that server; kept until emptied. The page plays
// from it (Available offline: it plays without internet) through ctlocal://media, without a grant, as it is this app's
// own data. Only from the folder of the account the window is signed in to on that server, as that server said
// (GET /api/auth/check with the window's cookies, never anything from the page), and only for a page of that server.
// Remembered per server while the app runs, so it still plays when the server doesn't answer.

/// The Download location (UNIFIED-PRD M15): the folder workers keep their download cache in, one folder in it per server
/// (ProxyCache.root), passed as CT_PROXY_DIR (api/work/cache.ts). None picked: each server's default folder under its
/// data. One picked whose disk is not connected is not "none picked": the worker is still told it (`chosen`) and keeps
/// and makes nothing until the disk is back, so nothing goes to the internal disk because another disk is missing.
enum DownloadLocation {
    static let key = "downloadLocation"
    static let defaultName = "Creator Toolset Downloads"

    /// The folder the person picked, also while its disk is not connected; nil when none was picked.
    static func chosen(_ defaults: UserDefaults = .standard) -> String? {
        guard let p = defaults.string(forKey: key), !p.isEmpty else { return nil }
        return p
    }

    /// The picked folder while this Mac can read it: nil when none was picked, and while its disk is not connected.
    static func path(_ defaults: UserDefaults = .standard, mounted: [String]? = nil) -> String? {
        guard let p = chosen(defaults) else { return nil }
        guard p.hasPrefix("/Volumes/") else { return p }
        return CacheFolder.connected(p, mounted ?? mountPaths()) ? p : nil
    }

    // A disconnected disk cannot take part in a move. Keep its path until the owner picks it again.
    private static let previousKey = "previousDownloadLocations"

    static func previous(_ defaults: UserDefaults = .standard) -> [String] {
        defaults.stringArray(forKey: previousKey) ?? []
    }

    static func didChoose(_ folder: String, movedFrom: String?, defaults: UserDefaults = .standard) {
        var prior = previous(defaults).filter { $0 != folder }
        if movedFrom == nil, let old = chosen(defaults), old != folder, !prior.contains(old) {
            prior.insert(old, at: 0)
        }
        defaults.set(prior, forKey: previousKey)
        defaults.set(folder, forKey: key)
    }

    private static let lock = NSLock()
    private static var settling = false
    /// While caches move into the Download location, no worker starts (Worker.start) and no other folder is taken
    /// (chooseDownloadFolder): nothing writes into a folder being moved.
    static var isMoving: Bool { lock.withLock { settling } }

    /// Brings the caches to the Download location: with none picked yet, it becomes "Creator Toolset Downloads" on the
    /// Cache folder's default disk once every server's cache fits there; then, while it is connected, each server's cache
    /// in its default folder (every relay folder's work/proxies: all of them before, or kept there by an older app
    /// while its disk was away) moves to its folder there. A move that fails is tried again the next time (a launch, a disk coming back), so
    /// a cache is never left where nothing reads it. Whether anything changed.
    @discardableResult
    static func settle(defaults: UserDefaults = .standard, volumes: () -> [CacheFolder.Volume] = CacheFolder.volumes,
                       used: [String] = MediaFiles.usedFolders, mounted: [String]? = nil, relays: [URL] = ProxyCache.relays(),
                       free: (URL) -> Int64? = ProxyCacheMove.freeSpace) -> Bool {
        let fm = FileManager.default
        let moves = { (location: URL) in
            relays.map { ($0.appendingPathComponent("work/proxies", isDirectory: true), location.appendingPathComponent($0.lastPathComponent, isDirectory: true)) }
                .filter { fm.fileExists(atPath: $0.0.path) }
        }
        var changed = false
        if (defaults.string(forKey: key) ?? "").isEmpty {
            guard let disk = CacheFolder.largest(volumes(), used: used) else { return false }
            let to = URL(fileURLWithPath: disk.path).appendingPathComponent(defaultName, isDirectory: true)
            let needed = moves(to).reduce(Int64(0)) { $0 + ProxyCacheMove.size($1.0) }
            // check space before creating the folder so a disk without room is never left with an empty folder
            guard needed == 0 || (free(URL(fileURLWithPath: disk.path)) ?? 0) >= needed else { return false }
            guard (try? fm.createDirectory(at: to, withIntermediateDirectories: true)) != nil else { return false }
            defaults.set(to.path, forKey: key)
            changed = true
        }
        guard let location = path(defaults, mounted: mounted) else { return changed }
        // a download still being written stays (a busy worker writes it there) and comes along the next time
        let fresh = { (f: URL) in
            f.pathExtension == "part" && ((try? f.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate).map { -$0.timeIntervalSinceNow < 600 } ?? false)
        }
        for (from, to) in moves(URL(fileURLWithPath: location)) where ProxyCacheMove.size(from) > 0 {
            if (try? ProxyCacheMove.move(from: from, to: to, free: free, busy: fresh)) != nil { changed = true }
        }
        return changed
    }

    /// settle off the main thread, workers held meanwhile; `done` on the main thread when anything changed.
    static func settleInBackground(done: @escaping @MainActor () -> Void) {
        let started = lock.withLock { () -> Bool in
            guard !settling else { return false }
            settling = true
            return true
        }
        guard started else { return }
        DispatchQueue.global(qos: .utility).async {
            let changed = settle()
            lock.withLock { settling = false }
            if changed { DispatchQueue.main.async { MainActor.assumeIsolated { done() } } }
        }
    }
}

/// The Cache folder (Settings → Storage › This computer): where this Mac keeps disposable working files every workspace
/// shares, reported to the server (contracts/providers.ts Machine.cacheFolder) for the AI Editor worker's work folder.
/// The person's pick, else a folder on the largest external disk that holds a folder this app already reads (so macOS
/// asks nobody about a new disk), else nil: the internal disk's own defaults. `path()` (what this Mac uses) falls back the
/// same way for a pick whose disk is not connected; `reported()` (the device report and the Settings row) keeps the pick,
/// so the editor worker waits for its disk instead of moving elsewhere. Changing it moves nothing.
enum CacheFolder {
    static let key = "cacheFolder"
    static let folderName = "Creator Toolset Cache"

    struct Volume: Equatable {
        var path: String
        var bytes: Int64
        /// a disk of its own attached to this Mac: not a share, a cloud drive or another program's mount, nor a volume or
        /// partition of the internal disk
        var external = true
    }

    static func chosen(_ defaults: UserDefaults = .standard) -> String? {
        guard let p = defaults.string(forKey: key), !p.isEmpty else { return nil }
        return p
    }

    static func path(_ defaults: UserDefaults = .standard, volumes: () -> [Volume] = volumes, used: [String] = MediaFiles.usedFolders,
                     mounted: [String]? = nil) -> String? {
        if let p = chosen(defaults), connected(p, mounted ?? mountPaths()) { return p }
        return largest(volumes(), used: used).map { ($0.path as NSString).appendingPathComponent(folderName) }
    }

    /// What the device report says (Machine.cacheFolder): the pick even while its disk is away (a missing disk is not "no
    /// choice": the editor worker waits for it rather than moving onto another disk), else the default, else "" (none).
    static func reported(_ defaults: UserDefaults = .standard, volumes: () -> [Volume] = volumes, used: [String] = MediaFiles.usedFolders) -> String {
        chosen(defaults) ?? path(defaults, volumes: volumes, used: used, mounted: []) ?? ""
    }

    /// The device report's fields: the folder (reported) and whether the person picked it in Settings. The editor worker
    /// follows only a pick: the automatic default moves by itself as disks come and go.
    static func reportFields(_ defaults: UserDefaults = .standard, volumes: () -> [Volume] = volumes, used: [String] = MediaFiles.usedFolders) -> [String: Any] {
        ["cacheFolder": reported(defaults, volumes: volumes, used: used), "cacheFolderPicked": chosen(defaults) != nil]
    }

    /// Top-level folder layouts of camera media cards (SD / CFexpress): never picked as an automatic cache or download disk.
    static let cameraCardLayouts = ["DCIM", "MP_ROOT", "XDROOT", "PRIVATE/AVCHD", "PRIVATE/M4ROOT", "PRIVATE/CLIP"]

    /// Whether `path` on `volume` lies under a camera card layout (e.g. `<volume>/DCIM/...`), case-insensitive.
    static func isCameraCardPath(_ path: String, on volume: String) -> Bool {
        let base = volume.hasSuffix("/") ? volume : volume + "/"
        guard path.hasPrefix(base) else { return false }
        let rel = path.dropFirst(base.count).uppercased()
        return cameraCardLayouts.contains { rel == $0 || rel.hasPrefix($0 + "/") }
    }

    /// Whether `path` on `volume` is a parent of a nested camera card layout (e.g. `<volume>/PRIVATE` on Sony cards).
    static func isCameraCardParent(_ path: String, on volume: String) -> Bool {
        let base = volume.hasSuffix("/") ? volume : volume + "/"
        guard path.hasPrefix(base) else { return false }
        let rel = path.dropFirst(base.count).trimmingCharacters(in: CharacterSet(charactersIn: "/")).uppercased()
        return !rel.isEmpty && cameraCardLayouts.contains { $0.hasPrefix(rel + "/") }
    }

    /// Whether an already-read volume root holds a camera card layout on disk.
    static func isCameraCardVolume(at volumePath: String) -> Bool {
        let fm = FileManager.default
        return cameraCardLayouts.contains { fm.fileExists(atPath: (volumePath as NSString).appendingPathComponent($0)) }
    }

    /// The largest external disk holding one of `used` (folders this app already reads), never a camera card.
    static func largest(_ volumes: [Volume], used: [String]) -> Volume? {
        volumes.filter { v in
            guard v.external else { return false }
            let nonCard = used.filter { ($0 == v.path || $0.hasPrefix(v.path + "/")) && !isCameraCardPath($0, on: v.path) }
            guard !nonCard.isEmpty else { return false }
            let hasSubfolder = nonCard.contains { $0.hasPrefix(v.path + "/") && !isCameraCardParent($0, on: v.path) }
            return hasSubfolder || !isCameraCardVolume(at: v.path)
        }.max { $0.bytes < $1.bytes }
    }

    /// The internal disk always is; a folder under /Volumes only while its volume is mounted (`mounted`: the mount points).
    static func connected(_ p: String, _ mounted: [String]) -> Bool {
        !p.hasPrefix("/Volumes/") || mounted.contains { $0.hasPrefix("/Volumes/") && (p == $0 || p.hasPrefix($0 + "/")) }
    }

    /// The mounted volumes under /Volumes that files are kept on (diskReport's rules), never waiting on a share; whether
    /// a local one is external and fixed (not removable media like an SD card) comes from Disk Arbitration, never from
    /// the volume (asking it counts as reading it).
    static func volumes() -> [Volume] {
        mountedFileSystems().compactMap { st in
            let block = Int64(st.f_bsize)
            let facts = VolumeFacts(path: cField(st.f_mntonname), freeBytes: Int64(st.f_bavail) * block, totalBytes: Int64(st.f_blocks) * block,
                                    fstype: cField(st.f_fstypename), source: cField(st.f_mntfromname),
                                    readOnly: st.f_flags & UInt32(MNT_RDONLY) != 0, browsable: st.f_flags & UInt32(MNT_DONTBROWSE) == 0)
            guard facts.path.hasPrefix("/Volumes/"), let report = diskReport(facts) else { return nil }
            let local = st.f_flags & UInt32(MNT_LOCAL) != 0 && report["network"] as? Bool != true
            return Volume(path: facts.path, bytes: facts.totalBytes, external: local && volumeIsFixedExternal(at: facts.path))
        }
    }
}

enum ProxyCacheMoveError: Error, Equatable {
    case noSpace(needed: Int64, free: Int64)
    /// the new folder is inside the one it moves from: it would sink a level deeper on every move
    case inside
    case conflict(String)
}

/// A Download location change (UNIFIED-PRD M15): the cache's files move to the new folder, kept ones too (a kept proxy
/// may be the only copy). Nothing is moved unless the new disk has room for all of them.
enum ProxyCacheMove {
    static func freeSpace(_ folder: URL) -> Int64? {
        (try? folder.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey]))?.volumeAvailableCapacityForImportantUsage
    }

    /// Only the worker's account files, even if the chosen location also holds personal footage.
    private static func files(_ root: URL) -> [URL] {
        let keys: [URLResourceKey] = [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey]
        guard let entries = FileManager.default.enumerator(at: root, includingPropertiesForKeys: keys) else { return [] }
        return entries.compactMap { item -> URL? in
            guard let file = item as? URL, let info = try? file.resourceValues(forKeys: Set(keys)),
                  info.isRegularFile == true, info.isSymbolicLink != true else { return nil }
            let parts = file.pathComponents.dropFirst(root.pathComponents.count)
            let name = file.lastPathComponent
            if parts.count == 2, lists.contains(name) { return file }
            let ext = file.pathExtension == "part" ? file.deletingPathExtension().pathExtension : file.pathExtension
            if parts.count == 2, ext == "mp4" || ext == "original" { return file }
            if parts.count == 3, [".segments", ".reviews"].contains(file.deletingLastPathComponent().lastPathComponent),
               ext == "mov" || ext == "mp4" { return file }
            return nil
        }
    }

    /// The bytes of every file in a folder.
    static func size(_ folder: URL) -> Int64 {
        files(folder.resolvingSymlinksInPath()).reduce(Int64(0)) { $0 + Int64((try? $1.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0) }
    }

    /// The worker's lists beside its files (api/work/cache.ts): two folders' lists are merged, never one dropped, or a proxy
    /// made here (kept.json: the only copy) would lose its protection from the size limit.
    static let lists = ["kept.json", "offline.json", "made.json"]

    /// A chosen folder belongs to the user. Only the known servers' subfolders are cache roots.
    static func changeLocation(from: URL, to: URL, servers: Set<String>, free: (URL) -> Int64? = freeSpace) throws {
        let source = from.resolvingSymlinksInPath(), destination = to.resolvingSymlinksInPath()
        guard source.path != destination.path else { return }
        guard !destination.path.hasPrefix(source.path + "/") else { throw ProxyCacheMoveError.inside }
        let roots = servers.map { (source.appendingPathComponent($0), destination.appendingPathComponent($0)) }
        try move(roots: roots, free: free)
    }

    /// `busy`: a file left where it is this time (a download still being written).
    static func move(from: URL, to: URL, free: (URL) -> Int64? = freeSpace, busy: (URL) -> Bool = { _ in false }) throws {
        try move(roots: [(from, to)], free: free, busy: busy)
    }

    /// Check every server before moving the first file. All destinations share one download location.
    static func move(roots: [(URL, URL)], free: (URL) -> Int64? = freeSpace, busy: (URL) -> Bool = { _ in false }) throws {
        let fm = FileManager.default
        var moves: [(URL, URL)] = [], duplicates: [(URL, URL)] = []
        var needed: Int64 = 0
        var spaceAt: URL?
        var seen = Set<String>()
        for (from, to) in roots {
            let root = from.resolvingSymlinksInPath(), dest = to.resolvingSymlinksInPath()
            guard root.path != dest.path, seen.insert(root.path).inserted else { continue }
            if let id = try? root.resourceValues(forKeys: [.fileResourceIdentifierKey]).fileResourceIdentifier,
               let other = try? dest.resourceValues(forKeys: [.fileResourceIdentifierKey]).fileResourceIdentifier,
               id.isEqual(other) { continue }
            guard !dest.path.hasPrefix(root.path + "/") else { throw ProxyCacheMoveError.inside }
            guard (try? from.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink) != true,
                  (try? to.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink) != true else {
                throw ProxyCacheMoveError.conflict(from.lastPathComponent)
            }
            for file in files(root) where !busy(file) {
                let rel = String(file.path.dropFirst(root.path.count + 1))
                let target = dest.appendingPathComponent(rel)
                guard target.resolvingSymlinksInPath().path == target.path else { throw ProxyCacheMoveError.conflict(rel) }
                if !fm.fileExists(atPath: target.path) {
                    needed += Int64(try file.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0)
                    spaceAt = dest
                    moves.append((file, target))
                } else {
                    if lists.contains(file.lastPathComponent) {
                        _ = try mergedList(file, target)
                    } else if !fm.contentsEqual(atPath: file.path, andPath: target.path) {
                        throw ProxyCacheMoveError.conflict(rel)
                    }
                    duplicates.append((file, target))
                }
            }
        }
        if let to = spaceAt, needed > 0 {
            try fm.createDirectory(at: to, withIntermediateDirectories: true)
            let have = free(to) ?? 0
            guard have >= needed else { throw ProxyCacheMoveError.noSpace(needed: needed, free: have) }
        }
        for (file, target) in moves {
            try fm.createDirectory(at: target.deletingLastPathComponent(), withIntermediateDirectories: true)
            try fm.moveItem(at: file, to: target)
        }
        // A large copy can take minutes. Check the destination again before deleting its source.
        for (file, target) in duplicates {
            guard target.resolvingSymlinksInPath().path == target.path else { throw ProxyCacheMoveError.conflict(file.lastPathComponent) }
            if lists.contains(file.lastPathComponent) {
                try mergedList(file, target).write(to: target, options: .atomic)
            } else if !fm.contentsEqual(atPath: file.path, andPath: target.path) {
                throw ProxyCacheMoveError.conflict(file.lastPathComponent)
            }
            try fm.removeItem(at: file)
        }
    }

    /// A list (ids) or made.json (id → size) joined into the target's: the target's entries win.
    private static func mergedList(_ file: URL, _ target: URL) throws -> Data {
        let read = { (u: URL) in (try? Data(contentsOf: u)).flatMap { try? JSONSerialization.jsonObject(with: $0) } }
        let merged: Any
        switch (read(file), read(target)) {
        case let (a as [String], b as [String]) where file.lastPathComponent != "made.json":
            let existing = Set(b)
            merged = b + a.filter { !existing.contains($0) }
        case let (a as [String: Any], b as [String: Any]) where file.lastPathComponent == "made.json":
            merged = a.merging(b) { _, theirs in theirs }
        default: throw ProxyCacheMoveError.conflict(file.lastPathComponent)
        }
        return try JSONSerialization.data(withJSONObject: merged)
    }
}

enum ProxyCache {
    /// Where this server's cache is when no Download location is chosen (api/work/cache.ts: DATA_DIR/proxies).
    static func defaultRoot(server: URL, localData: URL?) -> URL {
        relayFolder(for: server, localData: localData).appendingPathComponent("work/proxies", isDirectory: true)
    }

    /// A server's relay folder (ClaudeRequest.swift relayFolder); the tests give their own.
    static var relay: (URL) -> URL = { relayFolder(for: $0, localData: nil) }
    /// Every server's relay folder on this Mac (not This Mac's own server's: its worker never runs); the tests give their own.
    static var relays: () -> [URL] = {
        (try? FileManager.default.contentsOfDirectory(at: appSupport.appendingPathComponent("relay"), includingPropertiesForKeys: nil)) ?? []
    }

    /// The worker's CT_PROXY_DIR for `server`: its folder in the picked Download location, also while that disk is not
    /// connected (the worker tells a missing disk from no pick by it, api/work/cache.ts cacheAway); nil when none was
    /// picked: its default (DATA_DIR/proxies).
    static func workerDir(server: URL, defaults: UserDefaults = .standard) -> String? {
        DownloadLocation.chosen(defaults).map { root(server: server, location: $0).path }
    }

    /// Where a server's worker keeps its cache (CT_PROXY_DIR) and the page plays it from: its folder in the Download
    /// location, named as its relay folder (two servers' accounts of one name never share one), else its default folder.
    static func root(server: URL, location: String? = DownloadLocation.path()) -> URL {
        guard let location else { return relay(server).appendingPathComponent("work/proxies", isDirectory: true) }
        return URL(fileURLWithPath: location).appendingPathComponent(relay(server).lastPathComponent, isDirectory: true)
    }

    private static let lock = NSLock()
    /// per server (its relay folder's path): the account the window was last signed in to there
    private static var accounts: [String: String] = [:]

    private static func key(_ server: URL) -> String { relay(server).path }

    /// What GET /api/auth/check says: the account signed in; none while an admin views as another account.
    struct Check: Decodable {
        let authed: Bool
        let user: User?
        let viewedBy: String?
        struct User: Decodable { let username: String }
        var account: String? { authed && viewedBy == nil ? user?.username : nil }
    }

    static func remember(_ account: String?, for server: URL) {
        let changed = lock.withLock {
            let k = key(server)
            let prev = accounts[k]
            accounts[k] = account
            return prev != account
        }
        if changed { ProjectScheme.invalidateGateCache() }
    }

    /// The window's account on `site`'s server, asked of the server and remembered; when the server doesn't answer
    /// (`offline`), the one remembered. Nil when signed out or the answer is not one.
    static func account(_ site: Site) async -> (name: String?, offline: Bool) {
        do {
            let check: Check = try await site.get("/api/auth/check", timeout: 4)
            remember(check.account, for: site.base)
            return (check.account, false)
        } catch is URLError {
            return (lock.withLock { accounts[key(site.base)] }, true)
        } catch SiteError.status(let code, _) where code != 401 && code != 403 {
            // the server is there but can't answer now (a restart's 502): the same as no answer
            return (lock.withLock { accounts[key(site.base)] }, true)
        } catch {
            remember(nil, for: site.base)
            return (nil, false)
        }
    }

    /// An account's cache folder on a server; nil for a name that isn't a plain account name (api/users.ts USERNAME_RE,
    /// which its folder name, encodeURIComponent of it, leaves as it is).
    static func folder(server: URL, account: String, location: String? = DownloadLocation.path()) -> URL? {
        guard !account.isEmpty, account.count <= 100,
              account.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "_") }) else { return nil }
        return root(server: server, location: location).appendingPathComponent(account, isDirectory: true)
    }

    /// The cache folder a page at `page` may play from: its server's, of the account last said signed in there.
    static func allowed(page: URL?) -> String? {
        guard let page, page.scheme == "http" || page.scheme == "https" else { return nil }
        guard let account = lock.withLock({ accounts[key(page)] }) else { return nil }
        return folder(server: page, account: account)?.path
    }

    /// The same account key for Thumbs, even when the download disk is away. This is only hashed, never
    /// opened. Checking mounted volumes for every picture would hold up a whole screen of cache hits.
    static func thumbnailAccount(page: URL) -> String? {
        guard page.scheme == "http" || page.scheme == "https",
              let account = lock.withLock({ accounts[key(page)] }) else { return nil }
        return folder(server: page, account: account, location: DownloadLocation.chosen())?.path
    }

    /// Whether `path` is in the proxy cache of `page`'s server (any account's folder): only such a refused file asks the
    /// server for the account, so footage that isn't granted is refused at once (no wait for a server that is away).
    static func holds(_ path: String, page: URL) -> Bool {
        (page.scheme == "http" || page.scheme == "https") && path.hasPrefix(root(server: page).path + "/")
    }

    /// per server: the account check under way, so the many first requests of a page make one
    private static var asking: [String: Task<Void, Never>] = [:]

    /// `allowed(page:)` after asking the page's server for the window's account again: for a file refused while the
    /// account was not known yet (no places check ran, as in the editor) or was another one (signed in again in the
    /// window). One check at a time per server: the requests that come during it share its answer. Nil when signed out.
    static func allowed(page: URL?, site: @escaping () async -> Site) async -> String? {
        guard let page, page.scheme == "http" || page.scheme == "https" else { return nil }
        await checkAccount(page: page, site: site)
        return allowed(page: page)
    }

    static func checkAccount(page: URL, site: @escaping () async -> Site) async {
        let k = key(page)
        let check = lock.withLock {
            if let running = asking[k] { return running }
            let running = Task { _ = await account(await site()); lock.withLock { asking[k] = nil } }
            asking[k] = running
            return running
        }
        await check.value
    }

    /// The path of a version's proxy in `folder`, only when the media gate serves it from there (its real path inside the
    /// folder); nil when it isn't there (a download still going is a .part). MediaFiles.url(path:) is its address.
    static func file(_ version: String, in folder: URL) -> String? {
        guard !version.isEmpty, !version.contains("/"), !version.hasPrefix(".") else { return nil }
        let file = folder.appendingPathComponent("\(version).mp4").path
        guard case .file = MediaFiles.gate(file, granted: [], roots: [], cache: folder.path) else { return nil }
        return file
    }

    /// The path of a version's offline original in `folder` (`<version>.original`), only when the media gate serves it from there.
    static func original(_ version: String, in folder: URL) -> String? {
        guard !version.isEmpty, !version.contains("/"), !version.hasPrefix(".") else { return nil }
        let file = folder.appendingPathComponent("\(version).original").path
        guard case .file = MediaFiles.gate(file, granted: [], roots: [], cache: folder.path) else { return nil }
        return file
    }
}
