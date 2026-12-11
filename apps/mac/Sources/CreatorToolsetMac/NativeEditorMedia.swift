// Media resolution for the native FilmCraft editor (NativeEditorBridge.swift).
// Resolves each TimelineSource (and take/library clip) to a real local file path:
// 1. Local sources (`local == true`) with an existing `localPath` that passes MediaFiles.gate.
// 2. Confirmed local originals on this Mac (Places / hinted paths) gated by MediaFiles.gate,
//    or this account's ProxyCache file for the open server.
// 3. Authenticated download of `/api/library/media/<versionId>/play` (or `/thumb`) using Site cookies into a
//    deterministic cache folder (`~/Library/Caches/Creator Toolset/NativeEditorMedia/<serverHash>/`), written
//    atomically via temp-rename with bounded concurrency.
import CryptoKit
import Darwin
import Foundation

private actor NativeEditorDownloadCoordinator {
    static let shared = NativeEditorDownloadCoordinator()

    private var inFlight: [String: Task<String?, Never>] = [:]
    private var lastEvictionByRoot: [String: Date] = [:]

    func run(key: String, operation: @escaping @Sendable () async -> String?) async -> String? {
        if let existing = inFlight[key] {
            return await existing.value
        }
        let task = Task<String?, Never> {
            await operation()
        }
        inFlight[key] = task
        let result = await task.value
        inFlight[key] = nil
        return result
    }

    func shouldEvict(rootPath: String, minInterval: TimeInterval = 60, now: Date = Date()) -> Bool {
        if let last = lastEvictionByRoot[rootPath], now.timeIntervalSince(last) < minInterval {
            return false
        }
        lastEvictionByRoot[rootPath] = now
        return true
    }
}

enum NativeEditorMedia {
    static let defaultMaxConcurrency = 4
    static let defaultMaxCacheBytes: Int64 = 4 * 1024 * 1024 * 1024 // 4 GiB
    static let stalePartAgeSeconds: TimeInterval = 3600 // 1 hour

    /// Safe library version id: ASCII letters, digits, `_`, `-`, no path separators or dots.
    static func isValidVersionID(_ id: String) -> Bool {
        !id.isEmpty && id.count <= 128 && id.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "_" || $0 == "-") }
    }

    /// Safe single-segment filename for edit-owned server card files (`/api/editor/<editId>/files/<file>`).
    static func isValidEditFileName(_ file: String) -> Bool {
        !file.isEmpty && file.count <= 255 && !file.hasPrefix(".")
            && !file.contains("/") && !file.contains("\\") && !file.contains("..")
    }

    /// Validates an edit variant segment matching `^(v[1-9]|m[1-9]\d?)$`.
    private static func isValidEditVariant(_ variant: String) -> Bool {
        let vBytes = Array(variant.utf8)
        let d0 = UInt8(ascii: "0"), d1 = UInt8(ascii: "1"), d9 = UInt8(ascii: "9")
        if vBytes.count == 2 && (vBytes[0] == UInt8(ascii: "v") || vBytes[0] == UInt8(ascii: "m")) {
            return (d1...d9).contains(vBytes[1])
        }
        if vBytes.count == 3 && vBytes[0] == UInt8(ascii: "m") {
            return (d1...d9).contains(vBytes[1]) && (d0...d9).contains(vBytes[2])
        }
        return false
    }

    /// Parses an edit-owned card path matching `^cards/(v[1-9]|m[1-9]\d?)/(c(?:[1-9]|1\d|2[0-4]))\.(mp4|webm)$`.
    static func parseCardEditFile(_ file: String) -> (variant: String, card: String, ext: String)? {
        let parts = file.split(separator: "/", omittingEmptySubsequences: false)
        guard parts.count == 3, parts[0] == "cards" else { return nil }
        let variant = String(parts[1])
        guard isValidEditVariant(variant) else { return nil }

        let d0 = UInt8(ascii: "0"), d1 = UInt8(ascii: "1"), d2 = UInt8(ascii: "2"), d4 = UInt8(ascii: "4"), d9 = UInt8(ascii: "9")
        let nameParts = parts[2].split(separator: ".", omittingEmptySubsequences: false)
        guard nameParts.count == 2 else { return nil }
        let card = String(nameParts[0])
        let ext = String(nameParts[1])
        guard ext == "mp4" || ext == "webm" else { return nil }

        let cBytes = Array(card.utf8)
        let validCard: Bool
        if cBytes.count == 2 && cBytes[0] == UInt8(ascii: "c") {
            validCard = (d1...d9).contains(cBytes[1])
        } else if cBytes.count == 3 && cBytes[0] == UInt8(ascii: "c") && cBytes[1] == d1 {
            validCard = (d0...d9).contains(cBytes[2])
        } else if cBytes.count == 3 && cBytes[0] == UInt8(ascii: "c") && cBytes[1] == d2 {
            validCard = (d0...d4).contains(cBytes[2])
        } else {
            validCard = false
        }
        guard validCard else { return nil }
        return (variant, card, ext)
    }

    /// Parses a materialized baked layer clip path matching `^baked/(v[1-9]|m[1-9]\d?)/([a-zA-Z0-9._-]+\.(mp4|webm|wav))$`.
    static func parseBakedEditFile(_ file: String) -> (variant: String, filename: String, ext: String)? {
        let parts = file.split(separator: "/", omittingEmptySubsequences: false)
        guard parts.count == 3, parts[0] == "baked" else { return nil }
        let variant = String(parts[1])
        guard isValidEditVariant(variant) else { return nil }

        let filename = String(parts[2])
        guard !filename.isEmpty, filename.count <= 255, !filename.hasPrefix("."), !filename.contains("..") else { return nil }
        guard filename.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "." || $0 == "_" || $0 == "-") }) else { return nil }
        let ext: String
        if filename.hasSuffix(".mp4") {
            ext = "mp4"
        } else if filename.hasSuffix(".webm") {
            ext = "webm"
        } else if filename.hasSuffix(".wav") {
            ext = "wav"
        } else {
            return nil
        }
        guard filename.count > ext.count + 1 else { return nil }
        return (variant, filename, ext)
    }

    /// Extracts a safe revision token (`Int > 0` or `[a-zA-Z0-9._-]{1,64}` content hash) from a source dictionary's `rev`.
    static func parseSourceRevToken(_ raw: Any?) -> String? {
        if raw is Bool { return nil }
        if let n = raw as? Int { return n > 0 ? String(n) : nil }
        if let d = raw as? Double, d.isFinite {
            let n = Int(d)
            return n > 0 ? String(n) : nil
        }
        if let s = raw as? String {
            let trimmed = s.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty, trimmed.count <= 64 else { return nil }
            guard trimmed.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "." || $0 == "_" || $0 == "-") }) else {
                return nil
            }
            return trimmed
        }
        return nil
    }

    /// Deterministic cache key for an edit-owned card/baked file, including optional integer `rev` so updates bust the disk cache.
    static func editCardCacheKey(editId: String, file: String, rev: Int? = nil) -> String {
        let token = rev.flatMap { $0 > 0 ? String($0) : nil }
        return editCardCacheKey(editId: editId, file: file, revToken: token)
    }

    /// Deterministic cache key for an edit-owned card/baked file, including optional `revToken` (numeric or SHA-256 content hash).
    static func editCardCacheKey(editId: String, file: String, revToken: String?) -> String {
        let raw: String
        if let revToken, !revToken.isEmpty {
            raw = "\(editId)\0\(file)\0\(revToken)"
        } else {
            raw = "\(editId)\0\(file)"
        }
        let digest = SHA256.hash(data: Data(raw.utf8))
        let hex = digest.prefix(12).map { String(format: "%02x", $0) }.joined()
        return "card_\(hex)"
    }

    /// Deterministic 16-hex directory name for a server, keeping two servers' version ids apart.
    static func serverHash(for server: URL) -> String {
        let key = MediaFiles.serverKey(server).lowercased()
        let input = key.isEmpty ? server.absoluteString.lowercased() : key
        let digest = SHA256.hash(data: Data(input.utf8))
        return digest.prefix(8).map { String(format: "%02x", $0) }.joined()
    }

    /// `~/Library/Caches/Creator Toolset/NativeEditorMedia/<serverHash>/` (or under `cacheRoot` in tests).
    static func cacheDirectory(for server: URL, cacheRoot: URL? = nil) -> URL {
        let root = cacheRoot ?? FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("Creator Toolset\(AppIdentity.tag())", isDirectory: true)
            .appendingPathComponent("NativeEditorMedia", isDirectory: true)
        return root.appendingPathComponent(serverHash(for: server), isDirectory: true)
    }

    /// Picks a file extension from the HTTP Content-Type header (falling back to filename / mediaKind / default).
    static func fileExtension(
        forContentType contentType: String?,
        mediaKind: String? = nil,
        isThumb: Bool = false,
        fallbackExt: String? = nil
    ) -> String {
        let mime = contentType?.split(separator: ";").first.map { $0.trimmingCharacters(in: .whitespaces).lowercased() } ?? ""
        switch mime {
        case "video/mp4": return "mp4"
        case "video/quicktime": return "mov"
        case "video/x-m4v": return "m4v"
        case "video/webm": return "webm"
        case "audio/wav", "audio/x-wav", "audio/wave": return "wav"
        case "audio/mpeg": return "mp3"
        case "audio/mp4", "audio/x-m4a": return "m4a"
        case "audio/flac": return "flac"
        case "audio/aiff", "audio/x-aiff": return "aif"
        case "image/png": return "png"
        case "image/jpeg", "image/jpg": return "jpg"
        case "image/webp": return "webp"
        case "image/gif": return "gif"
        case "image/heic": return "heic"
        default:
            if let ext = fallbackExt?.lowercased(), !ext.isEmpty, ext.count <= 10,
               ext.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber) }) {
                return ext
            }
            if isThumb { return "jpg" }
            switch mediaKind?.lowercased() {
            case "image": return "png"
            case "audio": return "m4a"
            default: return "mp4"
            }
        }
    }

    /// Looks for a completed cached file for `cacheKey` in `cacheDir` (never `.part` temp files).
    static func cachedFile(versionId cacheKey: String, in cacheDir: URL, isThumb: Bool = false) -> URL? {
        guard isValidVersionID(cacheKey) else { return nil }
        let fm = FileManager.default
        let exts = isThumb ? ["jpg", "png", "webp"] : ["mp4", "mov", "m4a", "wav", "mp3", "flac", "aif", "png", "jpg", "webp", "m4v", "webm", "gif", "heic"]
        let prefix = isThumb ? "\(cacheKey).thumb." : "\(cacheKey)."
        for ext in exts {
            let candidate = cacheDir.appendingPathComponent(prefix + ext)
            if let values = try? candidate.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey]),
               values.isRegularFile == true, (values.fileSize ?? 0) > 0 {
                touchCachedFile(candidate)
                return candidate
            }
        }
        // Check directory listing in case a different extension was cached
        guard let entries = try? fm.contentsOfDirectory(at: cacheDir, includingPropertiesForKeys: [.isRegularFileKey, .fileSizeKey]) else { return nil }
        for entry in entries {
            let name = entry.lastPathComponent
            guard name.hasPrefix(prefix), !name.hasSuffix(".part") else { continue }
            if !isThumb && name.hasPrefix("\(cacheKey).thumb.") { continue }
            if let values = try? entry.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey]),
               values.isRegularFile == true, (values.fileSize ?? 0) > 0 {
                touchCachedFile(entry)
                return entry
            }
        }
        return nil
    }

    private static func touchCachedFile(_ url: URL) {
        try? FileManager.default.setAttributes([.modificationDate: Date()], ofItemAtPath: url.path)
    }

    /// Evicts stale `.part` temp files (older than `stalePartAge`) and oldest-accessed cached files
    /// across all server folders under `mediaRoot` when total size exceeds `maxBytes`.
    static func evictCache(
        in mediaRoot: URL,
        maxBytes: Int64 = defaultMaxCacheBytes,
        stalePartAge: TimeInterval = stalePartAgeSeconds,
        now: Date = Date()
    ) {
        let fm = FileManager.default
        let keys: Set<URLResourceKey> = [.isRegularFileKey, .fileSizeKey, .contentAccessDateKey, .contentModificationDateKey]
        guard let enumerator = fm.enumerator(
            at: mediaRoot,
            includingPropertiesForKeys: Array(keys),
            options: [.skipsHiddenFiles]
        ) else { return }

        struct Entry {
            let url: URL
            let size: Int64
            let lastUsed: Date
        }

        var entries: [Entry] = []
        var totalBytes: Int64 = 0

        for case let fileURL as URL in enumerator {
            guard let values = try? fileURL.resourceValues(forKeys: keys),
                  values.isRegularFile == true else { continue }
            let modDate = values.contentModificationDate ?? .distantPast
            if fileURL.lastPathComponent.hasSuffix(".part") {
                if now.timeIntervalSince(modDate) >= stalePartAge {
                    try? fm.removeItem(at: fileURL)
                }
                continue
            }
            let size = Int64(values.fileSize ?? 0)
            let accessDate = values.contentAccessDate ?? .distantPast
            let lastUsed = max(accessDate, modDate)
            entries.append(Entry(url: fileURL, size: size, lastUsed: lastUsed))
            totalBytes += size
        }

        guard totalBytes > maxBytes else { return }
        entries.sort { $0.lastUsed < $1.lastUsed }
        for entry in entries {
            guard totalBytes > maxBytes else { break }
            if (try? fm.removeItem(at: entry.url)) != nil {
                totalBytes -= entry.size
            }
        }
    }

    /// Kinds the editor's own decoder reads and no page plays (src/lib/nle/local-media.ts takes them onto the timeline):
    /// read by these names only for a file the person put there from this Mac, inside the same granted folders.
    static let editorKinds = [
        "mts": "video/mp2t", "m2ts": "video/mp2t", "ts": "video/mp2t", "mpg": "video/mpeg", "mpeg": "video/mpeg",
        "wmv": "video/x-ms-wmv", "flv": "video/x-flv", "3gp": "video/3gpp", "avif": "image/avif", "bmp": "image/bmp",
    ]

    /// Validates a local file path against MediaFiles security boundaries (per-server grants + gate).
    static func resolveLocalOriginal(
        _ path: String,
        server: URL,
        workspace: String? = nil,
        extraGranted: [String] = [],
        proxyCacheFolder: String? = nil,
        places: Places = .shared,
        also: [String: String] = [:]
    ) -> String? {
        let serverKey = MediaFiles.serverKey(server)
        guard MediaFiles.isPlain(path) else { return nil }
        if let disk = Places.disk(of: path, in: places.diskList()), disk.network, places.isAway(mount: disk.path) {
            guard places.answers(disk.path, fresh: true, deadline: places.firstReadDeadline, markAwayOnTimeout: false) else {
                return nil
            }
        }
        let granted = MediaFiles.granted(server: serverKey, workspace: workspace) + extraGranted
        guard case .file(let real, _) = MediaFiles.gate(path, granted: granted, cache: proxyCacheFolder, places: places, firstRead: true, also: also) else {
            return nil
        }
        return real
    }

    struct ResolvedMedia: Sendable, Equatable {
        let filePath: String
        let proxyPath: String?

        var mediaBinding: [String: Any] {
            var dict: [String: Any] = ["file_path": filePath]
            if let proxyPath { dict["proxy_path"] = proxyPath }
            return dict
        }
    }

    /// Resolves one timeline source dictionary to a real local file path (and optional proxy path).
    static func resolveSourceMedia(
        key: String,
        source: [String: Any],
        site: Site,
        workspace: String? = nil,
        libraryIds: [String] = [],
        editId: String? = nil,
        hintedOriginalPath: String? = nil,
        skipRemotePlay: Bool = false,
        extraGranted: [String] = [],
        cacheRoot: URL? = nil,
        places: Places = .shared,
        proxyFolder: String? = nil
    ) async -> ResolvedMedia? {
        // 1. Local source edited directly on this Mac before Media Library ingest
        if source["local"] as? Bool == true {
            guard let localPath = source["localPath"] as? String, !localPath.isEmpty else { return nil }
            guard let real = resolveLocalOriginal(
                localPath,
                server: site.base,
                workspace: workspace,
                extraGranted: extraGranted,
                proxyCacheFolder: proxyFolder,
                places: places,
                also: editorKinds
            ) else { return nil }
            return ResolvedMedia(filePath: real, proxyPath: nil)
        }

        // 2. Edit-owned server card/file (checked before versionId because card sources also carry versionId like "card-c1")
        if let file = source["file"] as? String, !file.isEmpty {
            if let existing = source["file_path"] as? String,
               let real = resolveLocalOriginal(existing, server: site.base, workspace: workspace, extraGranted: extraGranted, proxyCacheFolder: proxyFolder, places: places) {
                return ResolvedMedia(filePath: real, proxyPath: nil)
            }
            guard let editId, isValidNativeEditorID(editId) else { return nil }
            let revToken = parseSourceRevToken(source["rev"])
            let query = revToken.map { "?r=\($0)" } ?? ""
            let remotePath: String
            let fallbackExt: String?
            if let parsed = parseCardEditFile(file) {
                remotePath = "/api/editor/\(editId)/cards/\(parsed.variant)/\(parsed.card)/clip\(query)"
                fallbackExt = parsed.ext
            } else if let baked = parseBakedEditFile(file) {
                remotePath = "/api/editor/\(editId)/baked/\(baked.variant)/\(baked.filename)\(query)"
                fallbackExt = baked.ext
            } else if isValidEditFileName(file) {
                var allowed = CharacterSet.urlPathAllowed
                allowed.remove(charactersIn: "/?#")
                guard let encodedFile = file.addingPercentEncoding(withAllowedCharacters: allowed) else { return nil }
                let ext = URL(fileURLWithPath: file).pathExtension
                remotePath = "/api/editor/\(editId)/files/\(encodedFile)"
                fallbackExt = ext.isEmpty ? nil : ext
            } else {
                return nil
            }
            let cacheDir = cacheDirectory(for: site.base, cacheRoot: cacheRoot)
            let cacheKey = editCardCacheKey(editId: editId, file: file, revToken: revToken)
            if let cached = cachedFile(versionId: cacheKey, in: cacheDir, isThumb: false) {
                return ResolvedMedia(filePath: cached.path, proxyPath: nil)
            }
            guard let downloaded = await downloadToCache(
                remotePath: remotePath,
                cacheKey: cacheKey,
                mediaKind: source["mediaKind"] as? String,
                isThumb: false,
                fallbackExt: fallbackExt,
                site: site,
                cacheDir: cacheDir
            ) else { return nil }
            return ResolvedMedia(filePath: downloaded, proxyPath: nil)
        }

        let explicitVersionId = (source["versionId"] as? String).flatMap { $0.isEmpty ? nil : $0 }
        let rawVersion = explicitVersionId ?? key
        guard isValidVersionID(rawVersion) else { return nil }

        let activeProxyFolder: String?
        if let proxyFolder {
            activeProxyFolder = proxyFolder
        } else if let known = ProxyCache.allowed(page: site.base) {
            activeProxyFolder = known
        } else {
            activeProxyFolder = await ProxyCache.allowed(page: site.base, site: { site })
        }
        let cachedProxy = activeProxyFolder.flatMap {
            ProxyCache.file(rawVersion, in: URL(fileURLWithPath: $0))
        }
        let cachedOriginal = activeProxyFolder.flatMap {
            ProxyCache.original(rawVersion, in: URL(fileURLWithPath: $0))
        }

        // 3. Check confirmed local original path or ProxyCache for this server/account
        var candidates: [String] = []
        if let hintedOriginalPath { candidates.append(hintedOriginalPath) }
        for lib in libraryIds {
            if let confirmed = places.confirmed(server: site.base, library: lib, version: rawVersion),
               !candidates.contains(confirmed) {
                candidates.append(confirmed)
            }
        }
        for candidate in candidates {
            // Server-sourced /places paths already passed server ACLs; scope grants to this server (matching places:check).
            if let real = resolveLocalOriginal(
                candidate,
                server: site.base,
                workspace: nil,
                extraGranted: extraGranted,
                proxyCacheFolder: activeProxyFolder,
                places: places
            ) {
                return ResolvedMedia(filePath: real, proxyPath: cachedProxy)
            }
        }

        if let cachedOriginal {
            return ResolvedMedia(filePath: cachedOriginal, proxyPath: cachedProxy)
        }

        if let cachedProxy {
            return ResolvedMedia(filePath: cachedProxy, proxyPath: cachedProxy)
        }

        // 4. NativeEditorMedia deterministic disk cache or authenticated download
        let cacheDir = cacheDirectory(for: site.base, cacheRoot: cacheRoot)
        if let cached = cachedFile(versionId: rawVersion, in: cacheDir, isThumb: false) {
            return ResolvedMedia(filePath: cached.path, proxyPath: nil)
        }

        // Server explicitly reported proxy: null (local-only clip) — never hit /play.
        if skipRemotePlay {
            return nil
        }

        guard let downloaded = await downloadMedia(
            versionId: rawVersion,
            kind: "play",
            mediaKind: source["mediaKind"] as? String,
            isThumb: false,
            site: site,
            cacheDir: cacheDir
        ) else { return nil }
        return ResolvedMedia(filePath: downloaded, proxyPath: nil)
    }

    /// Resolves one timeline source dictionary to a real local file path.
    static func resolveSource(
        key: String,
        source: [String: Any],
        site: Site,
        workspace: String? = nil,
        libraryIds: [String] = [],
        editId: String? = nil,
        hintedOriginalPath: String? = nil,
        skipRemotePlay: Bool = false,
        extraGranted: [String] = [],
        cacheRoot: URL? = nil,
        places: Places = .shared,
        proxyFolder: String? = nil
    ) async -> String? {
        await resolveSourceMedia(
            key: key,
            source: source,
            site: site,
            workspace: workspace,
            libraryIds: libraryIds,
            editId: editId,
            hintedOriginalPath: hintedOriginalPath,
            skipRemotePlay: skipRemotePlay,
            extraGranted: extraGranted,
            cacheRoot: cacheRoot,
            places: places,
            proxyFolder: proxyFolder
        )?.filePath
    }

    /// Resolves (or downloads) a thumbnail for `versionId` into the deterministic cache folder.
    static func resolveThumb(
        versionId: String,
        site: Site,
        cacheRoot: URL? = nil,
        thumbCacheDir: URL? = nil,
        proxyFolder: String? = nil
    ) async -> String? {
        guard isValidVersionID(versionId) else { return nil }
        let cacheDir = cacheDirectory(for: site.base, cacheRoot: cacheRoot)
        if let cached = cachedFile(versionId: versionId, in: cacheDir, isThumb: true) {
            return cached.path
        }
        if let origin = ThumbCache.origin(site.base),
           let account = proxyFolder ?? ProxyCache.allowed(page: site.base) {
            let shared = ThumbCache.file(
                in: thumbCacheDir ?? ThumbCache.dir,
                origin: origin,
                account: account,
                target: "/api/library/media/\(versionId)/thumb"
            )
            if FileManager.default.isReadableFile(atPath: shared.path),
               let size = (try? FileManager.default.attributesOfItem(atPath: shared.path)[.size] as? NSNumber)?.int64Value,
               size > 0 {
                return shared.path
            }
        }
        return await downloadMedia(
            versionId: versionId,
            kind: "thumb",
            mediaKind: "image",
            isThumb: true,
            site: site,
            cacheDir: cacheDir
        )
    }

    /// Resolves a map of timeline sources concurrently with bounded concurrency, including optional proxy paths.
    static func resolveSourcesMedia(
        _ sources: [String: [String: Any]],
        site: Site,
        workspace: String? = nil,
        libraryIds: [String] = [],
        editId: String? = nil,
        hintedPaths: [String: String] = [:],
        localOnlyVersions: Set<String> = [],
        extraGranted: [String] = [],
        cacheRoot: URL? = nil,
        maxConcurrency: Int = defaultMaxConcurrency,
        places: Places = .shared,
        proxyFolder: String? = nil
    ) async -> [String: ResolvedMedia] {
        guard !sources.isEmpty else { return [:] }
        // Resolve the account's ProxyCache folder once before fanning out concurrent tasks
        let resolvedProxyFolder: String?
        if let proxyFolder {
            resolvedProxyFolder = proxyFolder
        } else if let known = ProxyCache.allowed(page: site.base) {
            resolvedProxyFolder = known
        } else {
            resolvedProxyFolder = await ProxyCache.allowed(page: site.base, site: { site })
        }

        // Serialize source dictionaries to Sendable Data blobs so Swift 5.10 / strict concurrency stays clean
        let entries: [(key: String, data: Data, hint: String?, skipRemotePlay: Bool)] = sources.compactMap { key, dict in
            guard let data = try? JSONSerialization.data(withJSONObject: dict) else { return nil }
            let ver = (dict["versionId"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? key
            let skip = localOnlyVersions.contains(ver) || localOnlyVersions.contains(key)
            return (key, data, hintedPaths[ver] ?? hintedPaths[key], skip)
        }

        let limit = max(1, maxConcurrency)
        var resolved: [String: ResolvedMedia] = [:]
        await withTaskGroup(of: (String, ResolvedMedia?).self) { group in
            var index = 0
            func enqueueNext() {
                guard index < entries.count else { return }
                let item = entries[index]
                index += 1
                group.addTask {
                    let dict = (try? JSONSerialization.jsonObject(with: item.data)) as? [String: Any] ?? [:]
                    let media = await resolveSourceMedia(
                        key: item.key,
                        source: dict,
                        site: site,
                        workspace: workspace,
                        libraryIds: libraryIds,
                        editId: editId,
                        hintedOriginalPath: item.hint,
                        skipRemotePlay: item.skipRemotePlay,
                        extraGranted: extraGranted,
                        cacheRoot: cacheRoot,
                        places: places,
                        proxyFolder: resolvedProxyFolder
                    )
                    return (item.key, media)
                }
            }

            for _ in 0..<min(limit, entries.count) { enqueueNext() }
            for await (key, media) in group {
                if let media { resolved[key] = media }
                enqueueNext()
            }
        }
        return resolved
    }

    /// Resolves a map of timeline sources concurrently with bounded concurrency.
    static func resolveSources(
        _ sources: [String: [String: Any]],
        site: Site,
        workspace: String? = nil,
        libraryIds: [String] = [],
        editId: String? = nil,
        hintedPaths: [String: String] = [:],
        localOnlyVersions: Set<String> = [],
        extraGranted: [String] = [],
        cacheRoot: URL? = nil,
        maxConcurrency: Int = defaultMaxConcurrency,
        places: Places = .shared,
        proxyFolder: String? = nil
    ) async -> [String: String] {
        let media = await resolveSourcesMedia(
            sources,
            site: site,
            workspace: workspace,
            libraryIds: libraryIds,
            editId: editId,
            hintedPaths: hintedPaths,
            localOnlyVersions: localOnlyVersions,
            extraGranted: extraGranted,
            cacheRoot: cacheRoot,
            maxConcurrency: maxConcurrency,
            places: places,
            proxyFolder: proxyFolder
        )
        return media.mapValues(\.filePath)
    }

    /// Resolves thumbnails for a list of version ids concurrently with bounded concurrency.
    static func resolveThumbs(
        versionIds: [String],
        site: Site,
        cacheRoot: URL? = nil,
        maxConcurrency: Int = defaultMaxConcurrency
    ) async -> [String: String] {
        let unique = Array(Set(versionIds.filter(isValidVersionID)))
        guard !unique.isEmpty else { return [:] }
        let limit = max(1, maxConcurrency)
        var resolved: [String: String] = [:]
        await withTaskGroup(of: (String, String?).self) { group in
            var index = 0
            func enqueueNext() {
                guard index < unique.count else { return }
                let versionId = unique[index]
                index += 1
                group.addTask {
                    let path = await resolveThumb(versionId: versionId, site: site, cacheRoot: cacheRoot)
                    return (versionId, path)
                }
            }
            for _ in 0..<min(limit, unique.count) { enqueueNext() }
            for await (versionId, path) in group {
                if let path { resolved[versionId] = path }
                enqueueNext()
            }
        }
        return resolved
    }

    /// Downloads `/api/library/media/<versionId>/<kind>` using authenticated Site cookies and atomically renames it.
    private static func downloadMedia(
        versionId: String,
        kind: String,
        mediaKind: String?,
        isThumb: Bool,
        site: Site,
        cacheDir: URL
    ) async -> String? {
        await downloadToCache(
            remotePath: "/api/library/media/\(versionId)/\(kind)",
            cacheKey: versionId,
            mediaKind: mediaKind,
            isThumb: isThumb,
            fallbackExt: nil,
            site: site,
            cacheDir: cacheDir
        )
    }

    /// Deduplicates in-flight downloads per `(cacheDir, cacheKey, isThumb)` and writes atomically via POSIX `rename(2)`.
    private static func downloadToCache(
        remotePath: String,
        cacheKey: String,
        mediaKind: String?,
        isThumb: Bool,
        fallbackExt: String?,
        site: Site,
        cacheDir: URL
    ) async -> String? {
        let dedupKey = "\(cacheDir.path)::\(cacheKey)::\(isThumb ? "thumb" : "media")"
        return await NativeEditorDownloadCoordinator.shared.run(key: dedupKey) {
            // Re-check cache in case an earlier download finished while we waited
            if let cached = cachedFile(versionId: cacheKey, in: cacheDir, isThumb: isThumb) {
                return cached.path
            }
            let fm = FileManager.default
            do {
                try fm.createDirectory(at: cacheDir, withIntermediateDirectories: true)
                let (tempURL, response) = try await site.download(remotePath)
                let ext = fileExtension(
                    forContentType: response.value(forHTTPHeaderField: "Content-Type"),
                    mediaKind: mediaKind,
                    isThumb: isThumb,
                    fallbackExt: fallbackExt
                )
                let fileName = isThumb ? "\(cacheKey).thumb.\(ext)" : "\(cacheKey).\(ext)"
                let finalURL = cacheDir.appendingPathComponent(fileName)
                let stagingURL = cacheDir.appendingPathComponent("\(cacheKey).\(UUID().uuidString).part")
                defer {
                    try? fm.removeItem(at: tempURL)
                    try? fm.removeItem(at: stagingURL)
                }
                // Move into cacheDir first so the final POSIX rename(2) is atomic on the same filesystem
                try fm.moveItem(at: tempURL, to: stagingURL)
                let size = (try? stagingURL.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
                guard size > 0 else { return nil }
                if Darwin.rename(stagingURL.path, finalURL.path) != 0 {
                    let err = errno
                    throw NSError(
                        domain: NSPOSIXErrorDomain,
                        code: Int(err),
                        userInfo: [NSLocalizedDescriptionKey: String(cString: strerror(err))]
                    )
                }
                // Trigger lazy LRU + stale `.part` eviction across the NativeEditorMedia root
                let mediaRoot = cacheDir.deletingLastPathComponent()
                if await NativeEditorDownloadCoordinator.shared.shouldEvict(rootPath: mediaRoot.path) {
                    Task.detached(priority: .background) {
                        evictCache(in: mediaRoot)
                    }
                }
                return finalURL.path
            } catch {
                AppLog.write("[native-editor] media download failed for \(remotePath): \(error.localizedDescription)")
                return nil
            }
        }
    }
}
