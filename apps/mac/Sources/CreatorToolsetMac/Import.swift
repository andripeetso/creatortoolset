import CryptoKit
import Foundation
import ImageIO
import UniformTypeIdentifiers

// The Media Library's imports on this Mac, for a server here or elsewhere (the page's `import:` asks on the thisMac
// handler, TitleBar.swift; src/lib/thisMac.ts):
// - import:copy:{"id","files":[{"from","to"}],"workspace"?} copies dropped, picked, or workspace-granted media files into
//   the library's folder on this Mac and answers when it is done with { copied:[{from,to}], failed:[{from,error}], stopped? }.
//   `from` must lie under a recent drop or pick of this window, or (when `workspace` is given) pass MediaFiles.gate for that
//   server and workspace as a regular non-hidden media file; `to` under ~/Movies/Creator Toolset, a folder chosen in this app's
//   folder picker, a listed Media folder's Imports/, or a named folder in this workspace's allowed Source media. The folder a destination is in
//   must be there: a Media folder whose drive isn't connected is never made on the internal disk, its copy fails and the
//   page offers Retry. A Media folder this Mac isn't allowed to read yet says so ("Allow … on this Mac"). A `from` inside
//   any Media folder of any server this Mac is signed in to (any workspace's; real paths) is never copied: it is that
//   library's footage.
//   A file is never overwritten: the same name, size and contents there is taken as copied already, another file gets " 2", " 3"…
//   A cancelled or failed copy removes its partial file. The destination joins the folders whose media the page may
//   play and scan (MediaFiles).
// - import:progress:<id> → { bytes, of, file? }, import:cancel:<id> → { ok }.
// - import:scan:{"path"} → { files:[{path,size,mtime}] }: the media files under a granted folder (MediaFiles), for
//   Look for new files. Hidden entries, packages and links are skipped; at most 20 000.
// - import:print:{"paths":[…]} → { prints:{ path: hex } }: each granted file's quick fingerprint, the same as the page's
//   quickPrint (src/lib/onMac.ts), which the server's duplicate check compares.
// - import:locate:{"folder"?,"files":[…]} → Locate… in the Media Library (Locate.swift).
// - import:chosen:{"workspace","paths":[…]} → { kept }: the page's own drop, in its workspace: each path that is exactly a
//   recent drop or pick of this window is remembered for that server and workspace (MediaFiles.chosen, the AI Editor's
//   copyFrom). A path the page names that this window wasn't given is left out.
// - import:make:{"in","names":[…]} → { made:[path], failed:[{name,error}], children:[name] }: setup's Library folder on
//   Done. Each named folder missing in `in` is made (an existing one is left as it is); `children` are the folders in `in`
//   after (no names: only that, for a dropped folder's Found). `in` must be a folder this app may write or read (a pick, a
//   drop, the library's default place) or inside one; a folder granted in a pick or a drop also gives the folder it is in,
//   never a dropped file. A name is one plain folder name, never a path.

func isImportAsk(_ ask: String) -> Bool { ask.hasPrefix("import:") }

struct ImportPair: Equatable {
    let from: String
    let to: String
}

enum ImportAsk: Equatable {
    case copy(id: String, files: [ImportPair], workspace: String?)
    case progress(String)
    case cancel(String)
    case scan(String)
    case print([String])
    /// the whole files' SHA-256 (Blur faces: the key a blurred render links to its original on), by path
    case hash([String], review: Bool = false)
    case locate(folder: String?, files: [LocateFile])
    case make(in: String, names: [String])
    case thumb(path: String, max: Int)
    /// what the server lists a file by (MacIndex.read), made by this app instead of the page
    case index(String)
    case chosen(workspace: String, paths: [String])
}

/// An `import:` ask as its parts; nil when it is malformed.
func importAsk(_ ask: String) -> ImportAsk? {
    guard isImportAsk(ask) else { return nil }
    let rest = ask.dropFirst("import:".count)
    let isID = { (s: Substring) in !s.isEmpty && s.count <= 100 && s.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "_") } }
    for (verb, make) in [("progress:", ImportAsk.progress), ("cancel:", ImportAsk.cancel)] where rest.hasPrefix(verb) {
        let id = rest.dropFirst(verb.count)
        return isID(id) ? make(String(id)) : nil
    }
    guard let colon = rest.firstIndex(of: ":"),
          let json = (try? JSONSerialization.jsonObject(with: Data(rest[rest.index(after: colon)...].utf8))) as? [String: Any] else { return nil }
    switch rest[..<colon] {
    case "copy":
        guard let id = json["id"] as? String, isID(Substring(id)), let list = json["files"] as? [[String: Any]] else { return nil }
        let workspace: String?
        if let raw = json["workspace"], !(raw is NSNull) {
            guard let ws = raw as? String, !ws.isEmpty, ws.count <= 200 else { return nil }
            workspace = ws
        } else {
            workspace = nil
        }
        let files = list.compactMap { f in (f["from"] as? String).flatMap { from in (f["to"] as? String).map { ImportPair(from: from, to: ($0 as NSString).expandingTildeInPath) } } }
        return files.count == list.count ? .copy(id: id, files: files, workspace: workspace) : nil
    case "scan": return (json["path"] as? String).map(ImportAsk.scan)
    case "print": return (json["paths"] as? [String]).map { ImportAsk.print(Array($0.prefix(5000))) }
    case "hash": return (json["paths"] as? [String]).map { ImportAsk.hash(Array($0.prefix(100)), review: json["review"] as? Bool == true) }
    case "make":
        guard let folder = json["in"] as? String, let names = json["names"] as? [String], names.count <= 10 else { return nil }
        return .make(in: (folder as NSString).expandingTildeInPath, names: names)
    case "chosen":
        guard let ws = json["workspace"] as? String, !ws.isEmpty, ws.count <= 200, let paths = json["paths"] as? [String], paths.count <= 1000 else { return nil }
        return .chosen(workspace: ws, paths: paths)
    case "thumb":
        guard let path = json["path"] as? String else { return nil }
        let max = (json["max"] as? NSNumber)?.intValue ?? 480
        return .thumb(path: path, max: Swift.min(Swift.max(max, 64), 2048))
    case "index": return (json["path"] as? String).map(ImportAsk.index)
    case "locate":
        guard let list = json["files"] as? [[String: Any]] else { return nil }
        let files = list.compactMap { f in
            (f["id"] as? String).flatMap { id in (f["path"] as? String).flatMap { path in (f["bytes"] as? NSNumber).map { LocateFile(id: id, path: path, bytes: $0.int64Value) } } }
        }
        return files.count == list.count ? .locate(folder: json["folder"] as? String, files: files) : nil
    default: return nil
    }
}

final class Imports: @unchecked Sendable {
    static let shared = Imports()
    static let maxScan = 20_000
    private static let chosenKey = "importFolders"

    /// The library's default folder on this Mac: every copy destination under it is allowed.
    static var home = FileManager.default.homeDirectoryForCurrentUser
    static var defaultRoot: String { home.appendingPathComponent("Movies/Creator Toolset").path }
    /// The folders a copy may write into: the default and each one chosen in this app's folder picker.
    static var destinations: [String] { [defaultRoot] + (UserDefaults.standard.stringArray(forKey: chosenKey) ?? []) }
    /// A copy from `server`'s page: that server's Media folders' Imports/ first (so a copy there checks that Media folder
    /// is there, never a picked folder around it), then `destinations`.
    static func copyDestinations(server: String) -> [String] { MediaFiles.importsFolders(server: server) + destinations }
    /// A named library import mirrors the open folder under this workspace's Source media.
    static func libraryFolders(server: String, workspace: String?) -> [String] {
        guard !server.isEmpty, let workspace, !workspace.isEmpty else { return [] }
        let media = MediaFiles.serverFolders(server).filter { $0.use == "media" }
        return MediaFiles.folderGrants(media, workspace: workspace) { MediaFiles.isAllowed($0, server: server) }
    }
    static func chose(_ folder: String) {
        let old = UserDefaults.standard.stringArray(forKey: chosenKey) ?? []
        if !old.contains(folder) { UserDefaults.standard.set(old + [folder], forKey: chosenKey) }
    }
    static func unchoose(_ folder: String) {
        let old = UserDefaults.standard.stringArray(forKey: chosenKey) ?? []
        if old.contains(folder) { UserDefaults.standard.set(old.filter { $0 != folder }, forKey: chosenKey) }
    }

    private struct Job {
        var bytes: Int64 = 0
        var of: Int64 = 0
        var file: String?
        var cancelled = false
    }

    private let lock = NSLock()
    private var jobs: [String: Job] = [:]

    private func with<T>(_ id: String, _ change: (inout Job) -> T) -> T? {
        lock.lock()
        defer { lock.unlock() }
        guard var job = jobs[id] else { return nil }
        let out = change(&job)
        jobs[id] = job
        return out
    }

    /// One ask answered: `sources` are this window's recent drops and picks. A copy, a scan and prints run off the
    /// main thread, and `done` is called on the main thread.
    func answer(_ ask: String, sources: [String], server: String = "", workspace: String? = nil, done: @escaping ([String: Any]) -> Void) {
        let main = { (reply: [String: Any]) in DispatchQueue.main.async { done(reply) } }
        let assistant = assistantFolderPath(server: server, home: Self.home).map { [$0] } ?? []
        switch importAsk(ask) {
        case .copy(let id, let files, let askWorkspace)?:
            lock.lock()
            let taken = jobs[id] != nil
            if !taken { jobs[id] = Job() }
            lock.unlock()
            if taken { return done(["error": "That copy is running already."]) }
            let effectiveWorkspace = (askWorkspace ?? workspace).flatMap { !$0.isEmpty && $0.count <= 200 ? $0 : nil }
            DispatchQueue.global(qos: .userInitiated).async {
                let granted = ((!server.isEmpty && effectiveWorkspace != nil) ? MediaFiles.granted(server: server, workspace: effectiveWorkspace!) : []) + assistant
                main(self.copy(id: id, files, sources: sources, granted: granted, destinations: Self.copyDestinations(server: server),
                               libraryFolders: Self.libraryFolders(server: server, workspace: effectiveWorkspace),
                               waiting: MediaFiles.importsFolders(server: server, allowed: false), media: MediaFiles.signedInMediaFolders(), grant: { MediaFiles.add($0, server: server) }))
            }
        case .progress(let id)?:
            done(with(id) { j in ["bytes": j.bytes, "of": j.of, "file": j.file ?? NSNull()] as [String: Any] } ?? ["bytes": 0, "of": 0])
        case .cancel(let id)?:
            _ = with(id) { $0.cancelled = true }
            done(["ok": true])
        case .scan(let path)?:
            DispatchQueue.global(qos: .userInitiated).async { main(Self.scan(path, granted: MediaFiles.granted(server: server, workspace: nil))) }
        case .print(let paths)?:
            DispatchQueue.global(qos: .userInitiated).async {
                let granted = MediaFiles.granted(server: server, workspace: nil)
                var prints: [String: String] = [:]
                // a file on a network disk that doesn't answer gets no print (Places.swift)
                for p in paths where Places.shared.reachable(p) && (Self.inside(p, granted) != nil || Self.isAssistantMedia(p, assistant)) { prints[p] = Self.quickPrint(p) }
                main(["prints": prints])
            }
        case .hash(let paths, let review)?:
            DispatchQueue.global(qos: .utility).async {
                let granted = MediaFiles.granted(server: server, workspace: nil)
                var hashes: [String: String] = [:]
                for p in paths where Places.shared.reachable(p) && (Self.inside(p, granted) != nil || Self.isAssistantMedia(p, assistant)) {
                    hashes[p] = review ? Self.reviewHash(p) : (try? LibraryCopyJob.sha256(of: URL(fileURLWithPath: p)))
                }
                main(["hashes": hashes])
            }
        case .locate(let folder, let files)?:
            DispatchQueue.global(qos: .userInitiated).async { main(Locate.answer(folder: folder, files: files, allowed: MediaFiles.granted(server: server, workspace: nil) + Self.destinations, grant: { MediaFiles.add($0, server: server) })) }
        case .make(let folder, let names)?:
            DispatchQueue.global(qos: .userInitiated).async {
                let mine = MediaFiles.granted(server: server, workspace: nil) + Self.destinations
                main(Self.make(in: folder, names: names, allowed: mine + sources, folders: mine.filter(Self.isFolder)))
            }
        case .thumb(let path, let max)?:
            DispatchQueue.global(qos: .userInitiated).async {
                let allowed = MediaFiles.granted(server: server, workspace: nil) + (Self.isAssistantMedia(path, assistant) ? assistant : []) + Self.destinations + sources
                main(Self.thumb(path, max: max, allowed: allowed))
            }
        case .index(let path)?:
            DispatchQueue.global(qos: .userInitiated).async {
                let allowed = MediaFiles.granted(server: server, workspace: nil) + (Self.isAssistantMedia(path, assistant) ? assistant : []) + Self.destinations + sources
                main(Self.index(path, allowed: allowed))
            }
        case .chosen(let workspace, let paths)?:
            let kept = paths.map { URL(fileURLWithPath: $0).path }.filter(sources.contains)   // the window's drops are kept as URL paths
            if !server.isEmpty, !kept.isEmpty { MediaFiles.chosen(kept, server: server, workspace: workspace) }
            done(["kept": kept.count])
        case nil: done(["error": "Not an import this app knows."])
        }
    }

    private static func isAssistantMedia(_ path: String, _ assistant: [String]) -> Bool {
        MediaFiles.isMedia(path) && MediaFiles.isMedia(resolved(path)) && inside(path, assistant) != nil
    }

    /// Resolves a copy source `from`: either inside this window's ephemeral `sources` (recent drops and picks), or — when
    /// not in `sources` — a regular non-hidden media file approved by `MediaFiles.gate` for this server+workspace's `granted`
    /// folders. Returns the path to read and its byte size, or nil when refused.
    private static func allowedSource(_ from: String, sources: [String], granted: [String], places: Places) -> (path: String, bytes: Int64)? {
        if inside(from, sources) != nil {
            guard let bytes = ((try? FileManager.default.attributesOfItem(atPath: from))?[.size] as? NSNumber)?.int64Value else { return nil }
            return (from, bytes)
        }
        guard !granted.isEmpty,
              !URL(fileURLWithPath: from).lastPathComponent.hasPrefix("."),
              case .file(let real, _) = MediaFiles.gate(from, granted: granted, places: places) else { return nil }
        guard !URL(fileURLWithPath: real).lastPathComponent.hasPrefix(".") else { return nil }
        let bytes: Int64? = places.guarded(real) {
            var isDir: ObjCBool = false
            guard FileManager.default.fileExists(atPath: real, isDirectory: &isDir), !isDir.boolValue,
                  let attrs = try? FileManager.default.attributesOfItem(atPath: real),
                  attrs[.type] as? FileAttributeType == .typeRegular,
                  let size = (attrs[.size] as? NSNumber)?.int64Value else { return nil }
            return size
        } ?? nil
        guard let bytes else { return nil }
        return (real, bytes)
    }

    /// Copies `files` (see the top of this file), keeping the job's progress; the reply when it ends. Each destination
    /// folder written into is granted (`grant`) for playing and scanning.
    /// `granted`: this server+workspace's granted folders (never `workspace: nil`); `waiting`: Imports/ of Media folders not
    /// allowed on this Mac yet; `media`: every listed Media folder, never copied from.
    func copy(id: String, _ files: [ImportPair], sources: [String], granted: [String] = [], destinations: [String], libraryFolders: [String] = [], waiting: [String] = [], media: [String] = [],
              places: Places = .shared, grant: (String) -> Void = { _ in }) -> [String: Any] {
        defer { lock.lock(); jobs[id] = nil; lock.unlock() }
        let size = { (p: String) in ((try? FileManager.default.attributesOfItem(atPath: p))?[.size] as? NSNumber)?.int64Value }
        let resolved: [(pair: ImportPair, source: (path: String, bytes: Int64)?)] = files.map { f in
            (f, Self.allowedSource(f.from, sources: sources, granted: granted, places: places))
        }
        // only what this window was given (or granted to this server+workspace) counts: a page learns nothing of other files from the total
        _ = with(id) {
            $0.of = resolved.compactMap { item in
                guard let src = item.source, Self.inside(src.path, media) == nil else { return nil }
                return src.bytes
            }.reduce(0, +)
        }
        var copied: [[String: String]] = []
        var failed: [[String: String]] = []
        var stopped = false
        for item in resolved {
            let f = item.pair
            if with(id, { $0.cancelled }) == true { stopped = true; break }
            // a file this window wasn't given (and not a workspace-granted regular media file) gets the one answer, in a
            // Media folder or not: a page learns nothing of other paths from it (AddFinalDialog copyIn)
            guard let src = item.source else {
                failed.append(["from": f.from, "error": "Not a file from a drop or a pick in this window."]); continue
            }
            if let inMedia = Self.inside(src.path, media) {
                failed.append(["from": f.from, "error": "\(f.from) is in the Media folder \(inMedia): drop the folder with the footage itself"]); continue
            }
            // A real subfolder, never a loose file at the top of Source media. Resolve links before
            // accepting the path and check the source folder itself before creating any children.
            let parent = (f.to as NSString).deletingLastPathComponent
            let library = Self.destination(parent, libraryFolders).flatMap { folder in
                MediaFiles.isPlainMedia(f.to) && Self.inside(f.to, [folder]) != nil ? folder : nil
            }
            guard let root = library ?? Self.destination(f.to, destinations) else {
                failed.append(["from": f.from, "error": Self.allowFirst(f.to, waiting: waiting) ?? "Not a folder this app copies into."]); continue
            }
            let holder = library ?? (root as NSString).deletingLastPathComponent
            if let err = Self.copyHolderError(holder, places: places) {
                failed.append(["from": f.from, "error": err]); continue
            }
            // a name another copy is still writing (its part file there) is taken: this copy gets " 2"
            let name = Self.freeName(f.to, size: src.bytes, sizeAt: { size($0) ?? (FileManager.default.fileExists(atPath: Self.partPath($0)) ? -1 : nil) }) {
                Self.sameContents(src.path, $0) { self.with(id) { $0.cancelled } == true }
            }
            if with(id, { $0.cancelled }) == true { stopped = true; break }
            _ = with(id) { $0.file = f.from }
            if !name.copied {
                do {
                    try FileManager.default.createDirectory(atPath: (name.path as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
                    try copyFile(src.path, to: name.path, id: id)
                } catch is CancellationError {
                    stopped = true
                    break
                } catch {
                    failed.append(["from": f.from, "error": error.localizedDescription]); continue
                }
            } else {
                _ = with(id) { $0.bytes += src.bytes }
            }
            if library == nil { grant(root) }
            copied.append(["from": f.from, "to": name.path])
        }
        var reply: [String: Any] = ["copied": copied, "failed": failed]
        if stopped { reply["stopped"] = true }
        return reply
    }

    /// Checks that the Media folder holding an import copy destination is mounted, reachable, and present on disk.
    /// Returns the user-facing error message when it cannot be copied into, or nil when ready.
    static func copyHolderError(_ holder: String, places: Places = .shared) -> String? {
        let disks = places.diskList()
        if let disk = MediaFiles.unmountedDisk(holder, disks: disks) {
            return "\(disk) isn't connected."
        }
        guard places.reachable(holder, wake: true) else {
            let name = Places.disk(of: holder, in: disks)?.name ?? (holder as NSString).lastPathComponent
            return "\(name) isn't connected."
        }
        guard FileManager.default.fileExists(atPath: holder) else {
            return "\((holder as NSString).lastPathComponent) folder not found. Re-point it in Library settings."
        }
        return nil
    }

    /// The line for a place under the Imports/ of a Media folder not allowed on this Mac yet (`waiting`), or nil.
    static func allowFirst(_ to: String, waiting: [String]) -> String? {
        inside(to, waiting).map { "Allow \((($0 as NSString).deletingLastPathComponent as NSString).lastPathComponent) on this Mac in Settings → Folders first." }
    }

    /// Where an export sent to the Media Library is written with no Save panel: `dir` (the page's importTarget; "~/" as a
    /// copy's `to`) when an .mp4 called `name` in it lies in one of `destinations`: the asking server's own Media folders'
    /// Imports/, never another server's folder or one only picked for copies. Nothing is made or granted here: the page
    /// has only asked. `error`: the line the page shows (the Media folder isn't allowed on this Mac yet, or its drive
    /// isn't connected: never onto the internal disk instead). nil: not such a place, so the panel asks.
    static func exportFolder(_ dir: String, name: String, destinations: [String], waiting: [String] = [], places: Places = .shared) -> (folder: URL, error: String?)? {
        let path = (dir as NSString).expandingTildeInPath
        let to = (path as NSString).appendingPathComponent(name)
        guard !name.contains("/"), name.lowercased().hasSuffix(".mp4") else { return nil }
        let folder = URL(fileURLWithPath: path, isDirectory: true)
        guard let root = destination(to, destinations) else { return allowFirst(to, waiting: waiting).map { (folder, $0) } }
        return (folder, copyHolderError((root as NSString).deletingLastPathComponent, places: places))
    }

    /// Where a copy is written until it is whole: a hidden file beside `to`, which a folder scan skips (LocationAgent.list),
    /// so a half-written clip is never indexed under its real name.
    static func partPath(_ to: String) -> String {
        let url = URL(fileURLWithPath: to)
        return url.deletingLastPathComponent().appendingPathComponent(".\(url.lastPathComponent).copying").path
    }

    /// One file, 1 MB at a time, into a hidden part file (partPath), renamed to `to` once whole; neither may exist yet
    /// (O_EXCL, RENAME_EXCL: nothing is overwritten, a link there is refused). Cancelled or failed: the part file is
    /// removed. The copy keeps the original's modification date.
    static func copyOne(from: String, to: String, cancelled: () -> Bool = { false }, onBytes: (Int64) -> Void = { _ in }) throws {
        let input = try FileHandle(forReadingFrom: URL(fileURLWithPath: from))
        defer { try? input.close() }
        let part = Self.partPath(to)
        // never removed first: it may be another copy still writing (freeName skips that name); one a crash left stays hidden
        let fd = open(part, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o644)
        guard fd >= 0 else { throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }
        let output = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        do {
            while true {
                if cancelled() { throw CancellationError() }
                guard let chunk = try input.read(upToCount: 1 << 20), !chunk.isEmpty else { break }
                try output.write(contentsOf: chunk)
                onBytes(Int64(chunk.count))
            }
            try output.close()
            // the date first, so the file never shows under its name with today's
            if let date = (try? FileManager.default.attributesOfItem(atPath: from))?[.modificationDate] {
                try? FileManager.default.setAttributes([.modificationDate: date], ofItemAtPath: part)
            }
            try Self.renameNew(part, to)
        } catch {
            try? output.close()
            unlink(part)
            throw error
        }
    }

    private func copyFile(_ from: String, to: String, id: String) throws {
        try Self.copyOne(
            from: from,
            to: to,
            cancelled: { self.with(id) { $0.cancelled } == true },
            onBytes: { n in _ = self.with(id) { $0.bytes += n } }
        )
    }

    /// Renames `from` to `to`, never over a file there. A share that can't refuse in the rename itself (SMB, some exFAT)
    /// is checked first. shortcut: that check and the rename can race another writer of the same name; none writes into Imports/ but this app.
    static func renameNew(_ from: String, _ to: String) throws {
        if renamex_np(from, to, UInt32(RENAME_EXCL)) == 0 { return }
        guard errno == ENOTSUP || errno == EINVAL else { throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }
        var st = stat()
        if lstat(to, &st) == 0 { throw POSIXError(.EEXIST) }
        guard rename(from, to) == 0 else { throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }
    }

    /// Where a file of `size` bytes meant for `to` goes: `to` when nothing is there; `copied` when a file of that size and
    /// matching contents (`same`) is there already (under `to` or a numbered name, a copy made before); else the first free
    /// "name 2.ext", "name 3.ext"…
    static func freeName(_ to: String, size: Int64, sizeAt: (String) -> Int64?, same: (String) -> Bool) -> (path: String, copied: Bool) {
        let url = URL(fileURLWithPath: to)
        let ext = url.pathExtension
        let base = url.deletingPathExtension().path
        for n in 1... {
            let p = n == 1 ? to : "\(base) \(n)" + (ext.isEmpty ? "" : ".\(ext)")
            guard let there = sizeAt(p) else { return (p, false) }
            if there == size, same(p) { return (p, true) }
        }
        return (to, false)
    }

    /// Whether `a` and existing destination `b` (never following a link at `b`) are regular files with identical bytes.
    static func sameContents(_ a: String, _ b: String, cancelled: () -> Bool = { false }) -> Bool {
        var lb = stat()
        guard lstat(b, &lb) == 0, (lb.st_mode & S_IFMT) == S_IFREG else { return false }
        let fdB = open(b, O_RDONLY | O_NOFOLLOW)
        guard fdB >= 0 else { return false }
        let fb = FileHandle(fileDescriptor: fdB, closeOnDealloc: true)
        guard let fa = FileHandle(forReadingAtPath: a) else { return false }
        defer { try? fa.close(); try? fb.close() }
        var sa = stat(), sb = stat()
        guard fstat(fa.fileDescriptor, &sa) == 0, fstat(fb.fileDescriptor, &sb) == 0,
              (sa.st_mode & S_IFMT) == S_IFREG, (sb.st_mode & S_IFMT) == S_IFREG,
              sa.st_size == sb.st_size else { return false }
        if sa.st_dev == sb.st_dev && sa.st_ino == sb.st_ino { return true }
        do {
            while true {
                if cancelled() { return false }
                let ca = try fa.read(upToCount: 1 << 20) ?? Data()
                if ca.isEmpty { return (try fb.read(upToCount: 1) ?? Data()).isEmpty }
                var cb = Data()
                while cb.count < ca.count {
                    if cancelled() { return false }
                    let piece = try fb.read(upToCount: ca.count - cb.count) ?? Data()
                    if piece.isEmpty { return false }
                    cb.append(piece)
                }
                if ca != cb { return false }
            }
        } catch {
            return false
        }
    }

    /// "import:index": what the server lists a video or a sound by (MacIndex.read: length, size, card picture, strip,
    /// stills, when and where it was filmed), read by this app: the page's own decode stops while its window is behind
    /// other apps, and a file added from a chat then waited for the window to come back. Only a file inside a folder
    /// this app may read (`allowed`); { error } otherwise.
    static func index(_ path: String, allowed: [String]) -> [String: Any] {
        guard inside(path, allowed) != nil else { return ["error": "Not a file this app may read"] }
        guard Places.shared.reachable(path) else { return ["error": "Its disk isn't answering"] }
        return MacIndex.read(path)
    }

    /// "import:thumb": a picture's thumbnail made here, for a file the page's own decode can't read (HEIC it can't
    /// decode, RAW): macOS reads it (ImageIO: HEIC, DNG and every camera RAW it knows), its orientation applied, at most
    /// `max` pixels on its long side, as a JPEG. Only a file inside a folder this app may read (`allowed`). The reply is
    /// { thumb: base64 JPEG, width, height } (the full picture's size, turned), or { error }.
    static func thumb(_ path: String, max: Int, allowed: [String]) -> [String: Any] {
        guard inside(path, allowed) != nil else { return ["error": "Not a file this app may read"] }
        guard Places.shared.reachable(path) else { return ["error": "Its disk isn't answering"] }
        let url = URL(fileURLWithPath: path)
        guard let source = CGImageSourceCreateWithURL(url as CFURL, [kCGImageSourceShouldCache: false] as CFDictionary) else { return ["error": "Not a picture macOS can read"] }
        let props = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any] ?? [:]
        var width = (props[kCGImagePropertyPixelWidth] as? NSNumber)?.intValue ?? 0
        var height = (props[kCGImagePropertyPixelHeight] as? NSNumber)?.intValue ?? 0
        // EXIF orientations 5-8 turn the picture on its side
        if let o = (props[kCGImagePropertyOrientation] as? NSNumber)?.intValue, (5...8).contains(o) { swap(&width, &height) }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: max,
            kCGImageSourceShouldCacheImmediately: false,
        ]
        guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return ["error": "Not a picture macOS can read"] }
        let data = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(data as CFMutableData, UTType.jpeg.identifier as CFString, 1, nil) else { return ["error": "Could not make the picture"] }
        CGImageDestinationAddImage(dest, image, [kCGImageDestinationLossyCompressionQuality: 0.82] as CFDictionary)
        guard CGImageDestinationFinalize(dest) else { return ["error": "Could not make the picture"] }
        return ["thumb": (data as Data).base64EncodedString(), "width": width, "height": height]
    }

    /// The root of `roots` that `path` lies in (or is), comparing real paths (links resolved) in one Unicode form; nil
    /// when it lies in none or is not a plain absolute path. A path that does not exist yet is resolved from its nearest
    /// existing folder, so a link inside a root never leads a copy out of it.
    /// The folders directly in `path`, by name: no hidden ones, no packages or files, at most `limit`, sorted. [] when it
    /// can't be read (or isn't there yet).
    static func subfolders(_ path: String, limit: Int = 500) -> [String] {
        let url = URL(fileURLWithPath: path, isDirectory: true)
        let items = (try? FileManager.default.contentsOfDirectory(at: url, includingPropertiesForKeys: [.isDirectoryKey, .isPackageKey], options: [.skipsHiddenFiles])) ?? []
        let names = items.filter { u in
            let v = try? u.resourceValues(forKeys: [.isDirectoryKey, .isPackageKey])
            return v?.isDirectory == true && v?.isPackage != true
        }.map(\.lastPathComponent)
        return Array(names.sorted { $0.localizedStandardCompare($1) == .orderedAscending }.prefix(limit))
    }

    /// The Library folder's missing folders made in `folder` (see the top of this file). `allowed`: the entries this app may
    /// use; `folder` must be inside one of them, or be the folder one of `folders` is in. Only a folder grant (`folders`)
    /// gives that parent rule, never a dropped file. `grant` lets a copy write into each made one: a destination, and not
    /// read or listed beyond that.
    static func make(in folder: String, names: [String], allowed: [String], folders: [String] = [], grant: (String) -> Void = { Imports.chose($0) }) -> [String: Any] {
        let parentOfAllowed = folders.contains { (($0 as NSString).deletingLastPathComponent as NSString).standardizingPath == (folder as NSString).standardizingPath }
        guard inside(folder, allowed) != nil || parentOfAllowed else { return ["error": "That folder isn't one this app may use. Choose it again."] }
        var made: [String] = []
        var failed: [[String: String]] = []
        let fm = FileManager.default
        for name in names {
            guard !name.isEmpty, !name.contains("/"), !name.hasPrefix("."), name.count <= 255 else {
                failed.append(["name": name, "error": "Not a folder name"])
                continue
            }
            let path = (folder as NSString).appendingPathComponent(name)
            var isDir: ObjCBool = false
            if fm.fileExists(atPath: path, isDirectory: &isDir) {
                if !isDir.boolValue { failed.append(["name": name, "error": "A file has that name"]) }
                continue
            }
            do {
                // the Library folder itself may be new too (the default place, a name typed in the panel's New Folder)
                try fm.createDirectory(atPath: path, withIntermediateDirectories: true)
                grant(path)
                made.append(path)
            } catch {
                failed.append(["name": name, "error": error.localizedDescription])
            }
        }
        return ["made": made, "failed": failed, "children": subfolders(folder)]
    }

    /// A path that is a folder (not a file): only a folder can be granted as a parent (`make`).
    static func isFolder(_ path: String) -> Bool {
        var directory: ObjCBool = false
        return FileManager.default.fileExists(atPath: path, isDirectory: &directory) && directory.boolValue
    }

    static func inside(_ path: String, _ roots: [String]) -> String? {
        let parts = path.split(separator: "/")
        guard path.hasPrefix("/"), !parts.contains(".."), !parts.contains(".") else { return nil }
        let p = resolved(path)
        return roots.first { root in
            let r = resolved(root)
            return r != "/" && (p == r || p.hasPrefix(r + "/"))
        }
    }

    /// The copy destination root `to` lies under (never a root itself), or nil.
    static func destination(_ to: String, _ roots: [String]) -> String? {
        guard let root = inside(to, roots), resolved(to) != resolved(root) else { return nil }
        return root
    }

    static func resolved(_ path: String) -> String {
        let near = MediaFiles.nearestExisting(path)
        guard let r = realpath(near, nil) else { return path.precomposedStringWithCanonicalMapping }
        defer { free(r) }
        let rest = path.dropFirst(near == "/" ? 0 : near.count)
        let joined = String(cString: r) + (rest.hasPrefix("/") || rest.isEmpty ? "" : "/") + rest
        return (joined.hasPrefix("//") ? String(joined.dropFirst()) : joined).precomposedStringWithCanonicalMapping
    }

    /// The media files under `path` when it is a granted folder (or inside one): { files } or { error }.
    static func scan(_ path: String, granted: [String], max: Int = maxScan) -> [String: Any] {
        guard Places.shared.reachable(path, wake: true) else { return ["error": "That folder's disk isn't connected."] }
        var directory: ObjCBool = false
        guard inside(path, granted) != nil, FileManager.default.fileExists(atPath: path, isDirectory: &directory), directory.boolValue else {
            return ["error": "This app may not read that folder. Drop it on the window first."]
        }
        let keys: [URLResourceKey] = [.isRegularFileKey, .isSymbolicLinkKey, .isPackageKey, .fileSizeKey, .contentModificationDateKey]
        guard let walk = FileManager.default.enumerator(at: URL(fileURLWithPath: path, isDirectory: true), includingPropertiesForKeys: keys,
                                                        options: [.skipsHiddenFiles, .skipsPackageDescendants]) else { return ["files": []] }
        // each file named under `path` as given: the walk answers real paths (/private/var for /var), and the page
        // matches what it already has by the path it gave
        let real = URL(fileURLWithPath: path).resolvingSymlinksInPath().path
        let given = path.hasSuffix("/") && path.count > 1 ? String(path.dropLast()) : path
        var files: [[String: Any]] = []
        for case let url as URL in walk {
            guard let v = try? url.resourceValues(forKeys: Set(keys)), v.isSymbolicLink != true else { continue }
            if v.isPackage == true { walk.skipDescendants(); continue }
            guard v.isRegularFile == true, MediaFiles.isMedia(url.path), let size = v.fileSize else { continue }
            let found = url.resolvingSymlinksInPath().path
            let named = found.hasPrefix(real + "/") ? given + found.dropFirst(real.count) : url.path
            files.append(["path": named, "size": size, "mtime": ((v.contentModificationDate?.timeIntervalSince1970 ?? 0) * 1000).rounded()])
            if files.count >= max { break }
        }
        return ["files": files.sorted { ($0["path"] as? String ?? "") < ($1["path"] as? String ?? "") }]
    }

    // Reopening a verified film should cost one stat, even after relaunching. Read permission
    // is checked by the caller on every request. An in-place edit changes ctime even if mtime is restored.
    static func reviewHash(_ path: String, defaults: UserDefaults = .standard,
                           read: (URL) throws -> String = LibraryCopyJob.sha256) -> String? {
        func stamp() -> String? {
            var f = stat()
            guard stat(path, &f) == 0, (f.st_mode & S_IFMT) == S_IFREG else { return nil }
            return "\(f.st_dev):\(f.st_ino):\(f.st_size):\(f.st_mtimespec.tv_sec):\(f.st_mtimespec.tv_nsec):\(f.st_ctimespec.tv_sec):\(f.st_ctimespec.tv_nsec)"
        }
        guard let before = stamp() else { return nil }
        let key = "reviewHash." + LibraryCopyJob.hex(SHA256.hash(data: Data(path.utf8)))
        if let saved = defaults.dictionary(forKey: key), saved["stamp"] as? String == before,
           let hash = saved["hash"] as? String { return hash }
        guard let hash = try? read(URL(fileURLWithPath: path)), stamp() == before else { return nil }
        defaults.set(["stamp": before, "hash": hash], forKey: key)
        return hash
    }

    /// SHA-256 over the size as decimal text, the first MiB, and the last MiB when the file is over 2 MiB: the page's
    /// quickPrint, byte for byte. Nil when the file can't be read.
    static func quickPrint(_ path: String) -> String? {
        let mib: UInt64 = 1 << 20
        guard let file = FileHandle(forReadingAtPath: path), let size = try? file.seekToEnd() else { return nil }
        defer { try? file.close() }
        var hash = SHA256()
        hash.update(data: Data(String(size).utf8))
        do {
            try file.seek(toOffset: 0)
            hash.update(data: try file.read(upToCount: Int(mib)) ?? Data())
            if size > 2 * mib {
                try file.seek(toOffset: size - mib)
                hash.update(data: try file.read(upToCount: Int(mib)) ?? Data())
            }
        } catch { return nil }
        return hash.finalize().map { String(format: "%02x", $0) }.joined()
    }
}
