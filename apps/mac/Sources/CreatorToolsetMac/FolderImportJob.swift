// Bringing a folder on this Mac into a Media Library hosted elsewhere (the server's lib/folder-import.ts and
// library/watch.ts POST /api/library/import-folder, device job "folder-import"). Walks the folder, copies files from
// outside the Media folders once into `<first Media folder>/Imports/<name>/` (never uploading raw footage from chat,
// never overwriting, never writing to a disconnected drive), computes quick prints (and MacIndex metadata when
// indexing in place), and posts the files and top-level scripts back.
import Foundation

/// The device job kind this Mac lists for importing a folder into a remote Media Library.
let folderImportKind = "folder-import"

struct FolderImportJob {
    let api: DeviceAPI
    let step: EditorJob
    let server: String
    /// How long to wait for recently-modified files (<10 s old) to stop growing. Tests may pass 0.
    let settleDelay: TimeInterval
    /// Time budget before returning partial progress (`working > 0`) so the server's 55 s timeout is not hit.
    let budgetSeconds: TimeInterval
    /// Called when a destination folder under Imports/ is written into, so this Mac may play/probe/send its files.
    let grant: (String) -> Void
    /// True once the relay runner has stopped, so a slow copy stops promptly instead of running detached forever.
    let stopped: () -> Bool

    init(api: DeviceAPI, step: EditorJob, server: String = "", settleDelay: TimeInterval = 2.0,
         budgetSeconds: TimeInterval = 40.0, grant: ((String) -> Void)? = nil, stopped: @escaping () -> Bool = { false }) {
        self.api = api
        self.step = step
        let srv = server.isEmpty ? MediaFiles.serverKey(api.base) : server
        self.server = srv
        self.settleDelay = settleDelay
        self.budgetSeconds = budgetSeconds
        self.grant = grant ?? { MediaFiles.add($0, server: srv) }
        self.stopped = stopped
    }

    static let maxFiles = 200
    static let maxScripts = 10
    static let maxScriptBytes = 64 * 1024
    static let rawExtensions: Set<String> = ["dng", "cr2", "cr3", "arw", "nef", "raf", "rw2", "orf"]
    static let scriptExtensions: Set<String> = ["txt", "md", "markdown", "fountain", "srt", "vtt"]
    static let imageExtensions: Set<String> = Set(MediaFiles.types.filter { $0.value.hasPrefix("image/") }.keys)

    struct Failure: Error {
        let message: String
    }

    struct Options {
        let path: String
        let sinceMs: Int64
        let copyTo: String
        let inPlace: [String]
        let keepOut: [String]
        let blur: Bool
        let send: String   // "all", "proxies", or ""
        let drive: Bool

        init(from raw: [String: String]) {
            path = ((raw["path"] ?? "") as NSString).expandingTildeInPath
            sinceMs = Int64(raw["since"] ?? "") ?? 0
            let rawCopyTo = raw["copyTo"] ?? ""
            copyTo = rawCopyTo.isEmpty ? "" : (rawCopyTo as NSString).expandingTildeInPath
            inPlace = Self.stringArray(raw["inPlace"]).map { ($0 as NSString).expandingTildeInPath }
            keepOut = Self.stringArray(raw["keepOut"]).map { ($0 as NSString).expandingTildeInPath }
            blur = raw["blur"] == "1"
            send = raw["send"] ?? ""
            drive = raw["disk"] == "1"
        }

        private static func stringArray(_ json: String?) -> [String] {
            guard let json, !json.isEmpty, let data = json.data(using: .utf8),
                  let arr = (try? JSONSerialization.jsonObject(with: data)) as? [String] else { return [] }
            return arr
        }
    }

    private struct WalkedFile {
        let path: String
        let relPath: String
        let size: Int64
        let mtimeMs: Int64
        let changedMs: Int64
    }

    /// Walks `opts.path`, copies files outside `inPlace` into `copyTo` when needed, indexes/fingerprints each file,
    /// and returns the JSON body for POST /api/devices/relay/job/folder-import/:id.
    static func collect(_ opts: Options, server: String = "", settleDelay: TimeInterval = 2.0,
                        budgetSeconds: TimeInterval = 40.0, grant: (String) -> Void = { _ in },
                        stopped: () -> Bool = { false }) throws -> [String: Any] {
        let started = Date()
        if let why = FolderListJob.refused(opts.path, drive: opts.drive) {
            throw Failure(message: why)
        }
        let rootURL = URL(fileURLWithPath: opts.path).resolvingSymlinksInPath()
        let rootPath = rootURL.path
        if !opts.keepOut.isEmpty, Imports.inside(rootPath, opts.keepOut) != nil {
            throw Failure(message: "That folder is left out or not footage.")
        }

        let keys: [URLResourceKey] = [.isRegularFileKey, .isSymbolicLinkKey, .isPackageKey, .fileSizeKey, .contentModificationDateKey, .creationDateKey]
        guard let walk = FileManager.default.enumerator(
            at: rootURL,
            includingPropertiesForKeys: keys,
            options: [.skipsHiddenFiles, .skipsPackageDescendants]
        ) else {
            throw Failure(message: "\(opts.path) could not be read on this Mac.")
        }

        var rawFiles: [(url: URL, real: String, rel: String, size: Int64, mtimeMs: Int64, changedMs: Int64)] = []
        var editorDirs = Set<String>()
        for case let url as URL in walk {
            guard let v = try? url.resourceValues(forKeys: Set(keys)), v.isSymbolicLink != true else { continue }
            if v.isPackage == true { walk.skipDescendants(); continue }
            guard v.isRegularFile == true else { continue }
            let real = url.resolvingSymlinksInPath().path
            if !opts.keepOut.isEmpty, Imports.inside(real, opts.keepOut) != nil { continue }
            let rel: String
            if real.hasPrefix(rootPath + "/") {
                rel = String(real.dropFirst(rootPath.count + 1))
            } else {
                rel = url.lastPathComponent
            }
            if url.lastPathComponent == "project.json" {
                let dir = (rel as NSString).deletingLastPathComponent
                editorDirs.insert(dir)
            }
            let size = Int64(v.fileSize ?? 0)
            let mtimeMs = Int64(((v.contentModificationDate?.timeIntervalSince1970 ?? 0) * 1000).rounded())
            let createdMs = Int64(((v.creationDate?.timeIntervalSince1970 ?? 0) * 1000).rounded())
            let changedMs = max(mtimeMs, createdMs)
            rawFiles.append((url: url, real: real, rel: rel, size: size, mtimeMs: mtimeMs, changedMs: changedMs))
        }

        var media: [WalkedFile] = []
        var scriptURLs: [(url: URL, path: String)] = []
        for item in rawFiles {
            if item.size <= 0 || item.changedMs < opts.sinceMs { continue }
            let inEditorDir = editorDirs.contains { d in d.isEmpty || item.rel == d || item.rel.hasPrefix(d + "/") }
            if inEditorDir { continue }
            let ext = item.url.pathExtension.lowercased()
            if MediaFiles.isMedia(item.url.path) && !rawExtensions.contains(ext) {
                media.append(WalkedFile(path: item.real, relPath: item.rel, size: item.size, mtimeMs: item.mtimeMs, changedMs: item.changedMs))
            } else if scriptExtensions.contains(ext), !item.rel.contains("/") {
                scriptURLs.append((url: item.url, path: item.real))
            }
        }
        media.sort { $0.relPath.localizedStandardCompare($1.relPath) == .orderedAscending }
        scriptURLs.sort { $0.path.localizedStandardCompare($1.path) == .orderedAscending }

        if media.count > maxFiles {
            throw Failure(message: "\(media.count) files: import at most \(maxFiles) at a time (a narrower folder or a later since).")
        }

        // Files modified within the last 10 s may still be copying: wait briefly and skip any that still grow.
        let nowMs = Int64((Date().timeIntervalSince1970 * 1000).rounded())
        let recent = media.filter { nowMs - $0.changedMs < 10_000 }
        var copying = Set<String>()
        if !recent.isEmpty, settleDelay > 0 {
            Thread.sleep(forTimeInterval: settleDelay)
            for m in recent {
                let currentSize = ((try? FileManager.default.attributesOfItem(atPath: m.path))?[.size] as? NSNumber)?.int64Value
                if currentSize != m.size { copying.insert(m.path) }
            }
        }

        let serverMedia = server.isEmpty ? [] : MediaFiles.serverFolders(server).filter { $0.use == "media" }.map(\.path)
        let inPlaceRoots = Array(Set(opts.inPlace + serverMedia))

        var filesOut: [[String: Any]] = []
        var errorsOut: [[String: Any]] = []
        var checkedCopyHolder = false
        var working = 0
        let ready = media.filter { !copying.contains($0.path) }

        for (idx, m) in ready.enumerated() {
            if stopped() || (idx > 0 && budgetSeconds > 0 && Date().timeIntervalSince(started) >= budgetSeconds) {
                working = ready.count - idx
                break
            }
            let finalPath: String
            var copiedFrom: String? = nil

            if Imports.inside(m.path, inPlaceRoots) != nil {
                finalPath = m.path
            } else {
                guard !opts.copyTo.isEmpty else {
                    throw Failure(message: "Add a Media folder in Settings → Folders first so files from outside can be copied into it.")
                }
                if !checkedCopyHolder {
                    // copyTo is <mediaRoot>/Imports/<name> (or <mediaRoot>/Imports/<date>/<name>).
                    // Match against inPlaceRoots first so a source folder literally named "Imports" works too.
                    var mediaRoot = Imports.inside(opts.copyTo, inPlaceRoots)
                    if mediaRoot == nil {
                        var cur = (opts.copyTo as NSString).deletingLastPathComponent
                        while !cur.isEmpty && cur != "/" {
                            if (cur as NSString).lastPathComponent == "Imports" {
                                mediaRoot = (cur as NSString).deletingLastPathComponent
                                break
                            }
                            cur = (cur as NSString).deletingLastPathComponent
                        }
                    }
                    let holder = mediaRoot ?? (opts.copyTo as NSString).deletingLastPathComponent
                    if let err = Imports.copyHolderError(holder) {
                        throw Failure(message: err)
                    }
                    checkedCopyHolder = true
                }
                let targetPath = (opts.copyTo as NSString).appendingPathComponent(m.relPath)
                if FileManager.default.fileExists(atPath: Imports.partPath(targetPath)) {
                    copying.insert(m.path)
                    continue
                }
                let sizeAt: (String) -> Int64? = { p in
                    if let s = ((try? FileManager.default.attributesOfItem(atPath: p))?[.size] as? NSNumber)?.int64Value { return s }
                    return FileManager.default.fileExists(atPath: Imports.partPath(p)) ? -1 : nil
                }
                let picked = Imports.freeName(targetPath, size: m.size, sizeAt: sizeAt) {
                    Imports.sameContents(m.path, $0, cancelled: stopped)
                }
                if stopped() {
                    working = ready.count - idx
                    break
                }
                if !picked.copied {
                    do {
                        try FileManager.default.createDirectory(atPath: (picked.path as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
                        try Imports.copyOne(from: m.path, to: picked.path, cancelled: stopped)
                    } catch is CancellationError {
                        working = ready.count - idx
                        break
                    } catch {
                        errorsOut.append(["file": m.path, "error": error.localizedDescription])
                        continue
                    }
                }
                grant(opts.copyTo)
                finalPath = picked.path
                copiedFrom = m.path
            }

            guard let quick = Imports.quickPrint(finalPath) else {
                errorsOut.append(["file": finalPath, "error": "Could not read file on this Mac"])
                continue
            }

            let ext = URL(fileURLWithPath: finalPath).pathExtension.lowercased()
            let isImage = imageExtensions.contains(ext)
            let needsIndex = opts.blur || opts.send.isEmpty || (opts.send == "proxies" && isImage)
            var entry: [String: Any]
            if needsIndex {
                entry = MacIndex.read(finalPath)
                if opts.blur {
                    entry["thumb"] = nil
                    entry["sprite"] = nil
                    if let sha = try? LibraryCopyJob.sha256(of: URL(fileURLWithPath: finalPath)) {
                        entry["sha256"] = sha
                    }
                }
            } else {
                entry = ["frames": [String]()]
            }
            entry["name"] = (finalPath as NSString).lastPathComponent
            entry["path"] = finalPath
            entry["size"] = m.size
            entry["quick"] = quick
            entry["modified"] = m.mtimeMs
            if let from = copiedFrom { entry["from"] = from }
            filesOut.append(entry)
        }

        var scriptsOut: [[String: Any]] = []
        for s in scriptURLs.prefix(maxScripts) {
            if let data = try? Data(contentsOf: s.url, options: [.mappedIfSafe]),
               let text = String(data: data.prefix(maxScriptBytes), encoding: .utf8),
               !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                scriptsOut.append(["file": s.path, "text": text])
            }
        }

        var out: [String: Any] = [
            "files": filesOut,
            "scripts": scriptsOut,
            "copying": Array(copying).sorted(),
            "errors": errorsOut,
        ]
        if working > 0 { out["working"] = working }
        return out
    }

    func run() -> (end: CardJob.End, more: Bool) {
        let base = "/api/devices/relay/job/\(folderImportKind)/\(step.id)"
        let opts = Options(from: step.options)
        let why: String
        do {
            let body = try Self.collect(opts, server: server, settleDelay: settleDelay, budgetSeconds: budgetSeconds, grant: grant, stopped: stopped)
            if let reply = try? api.call("POST", base, body, tries: 3, timeout: 120) {
                if reply.status == 200 { return (.done, RelayRunner.editorWaits(reply.data)) }
                if reply.status == 404 || reply.status == 401 { return (.gone, false) }
            }
            why = "This Mac could not send the imported folder to the server."
        } catch let err as Failure {
            why = err.message
        } catch {
            why = error.localizedDescription
        }
        let reply = try? api.call("POST", "\(base)/fail", ["error": String(why.prefix(500))], tries: 4)
        return (.failed(why), reply.map { $0.status == 200 && RelayRunner.editorWaits($0.data) } ?? false)
    }
}
