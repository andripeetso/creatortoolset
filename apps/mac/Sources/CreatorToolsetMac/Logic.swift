// The parts that are plain functions of their inputs, so the unit tests can check them
// without a window, a site or a worker.
import CreatorToolsetShared
import Foundation

/// Settings text to a site address (https, or http for localhost only: the session cookie is sent by hand, so
/// it must never go in clear to another host); host and optional port. nil when it isn't one.
func siteURL(from text: String) -> URL? {
    guard let url = URL(string: text.trimmingCharacters(in: .whitespacesAndNewlines)),
          let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https",
          let host = url.host else { return nil }
    guard scheme == "https" || HostClass.isLoopback(host) else { return nil }
    let port = url.port.map { ":\($0)" } ?? ""
    return URL(string: "\(scheme)://\(host)\(port)")
}

/// Same scheme, host and port as the site: the window keeps these links, anything else opens in the default browser,
/// and only such a page may ask the app for anything (TitleBar.swift). The scheme and port count: http:// must never
/// match https://, and on 127.0.0.1 another program can serve a page on another port.
func isSite(_ url: URL, _ site: URL) -> Bool {
    guard let urlScheme = url.scheme?.lowercased(), let siteScheme = site.scheme?.lowercased(),
          urlScheme == siteScheme else { return false }
    func port(_ u: URL) -> Int? {
        u.port ?? ["https": 443, "http": 80][u.scheme?.lowercased() ?? ""]
    }
    return url.host?.lowercased() == site.host?.lowercased() && port(url) == port(site)
}

/// Same scheme, host and port check for a WKSecurityOrigin (where port == 0 means the scheme's default port).
func isSiteOrigin(scheme: String, host: String, port: Int, site: URL) -> Bool {
    let s = scheme.lowercased()
    guard let siteScheme = site.scheme?.lowercased(), s == siteScheme else { return false }
    let defaults = ["https": 443, "http": 80]
    let originPort = port != 0 ? port : defaults[s]
    let sitePort = site.port ?? defaults[siteScheme]
    return host.lowercased() == site.host?.lowercased() && originPort == sitePort
}

/// Links the page hands to macOS: web and mail only. A page's own link to smb://, file:// or another app's scheme is refused.
func opensOutside(_ url: URL) -> Bool {
    ["http", "https", "mailto"].contains(url.scheme?.lowercased() ?? "")
}

/// A team invite from a server's join page: creatortoolset://join?link=https://tools.example.com/join/<token>. The
/// invite's own link, for "Add server" to add that server and open the invite there; nil for anything else.
func inviteLink(from url: URL) -> String? {
    guard url.scheme?.lowercased() == "creatortoolset", url.host?.lowercased() == "join",
          let link = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first(where: { $0.name == "link" })?.value,
          serverInput(link)?.signInPath?.hasPrefix("/join/") == true else { return nil }
    return link
}

/// A link to a specific server's page: creatortoolset://open?link=https://studio.example.com/review/<id>?v=2.
/// Returns the server's origin and the path, query and fragment to load there; nil for anything else.
struct OpenLink: Equatable {
    let site: URL
    let href: String
}

func openLink(from url: URL) -> OpenLink? {
    guard url.scheme?.lowercased() == "creatortoolset", url.host?.lowercased() == "open",
          let raw = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first(where: { $0.name == "link" })?.value else { return nil }
    return siteLink(from: raw)
}

/// An https (or loopback http) link split into its server origin and on-site href; nil when invalid or non-https remote.
func siteLink(from raw: String) -> OpenLink? {
    guard let site = siteURL(from: raw), let parts = URLComponents(string: raw) else { return nil }
    let path = "/" + parts.percentEncodedPath.drop(while: { $0 == "/" })
    let href = path + (parts.percentEncodedQuery.map { "?" + $0 } ?? "") + (parts.percentEncodedFragment.map { "#" + $0 } ?? "")
    guard let resolved = URL(string: href, relativeTo: site)?.absoluteURL, isSite(resolved, site) else { return nil }
    return OpenLink(site: site, href: href)
}

/// The id of a listed server matching `site` (same scheme, host and port), or nil when it isn't in the list yet.
func matchingServerID(for site: URL, in list: [ServerEntry], local: URL?) -> String? {
    if let local, isSite(site, local), list.contains(where: { $0.id == thisMacID }) { return thisMacID }
    return list.first { entry in
        entry.id != thisMacID && siteURL(from: entry.url).map { isSite(site, $0) } == true
    }?.id
}

/// A link the window should open: creatortoolset://review/<id>?v=2 (the scheme the app registers), or the site's own
/// https link, as `open -a "Creator Toolset" <url>` delivers it. The path, query and fragment to load in the window;
/// nil for anything else.
func appHref(from url: URL, site: URL) -> String? {
    guard let c = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return nil }
    let path: String
    switch c.scheme?.lowercased() {
    case "creatortoolset":   // creatortoolset://review/abc: "review" is the URL's host
        path = "/" + (c.percentEncodedHost ?? "") + c.percentEncodedPath
    case "http", "https":
        guard isSite(url, site) else { return nil }
        path = c.percentEncodedPath.isEmpty ? "/" : c.percentEncodedPath
    default:
        return nil
    }
    let normalized = path.replacingOccurrences(of: "//", with: "/")
    return normalized + (c.percentEncodedQuery.map { "?" + $0 } ?? "") + (c.percentEncodedFragment.map { "#" + $0 } ?? "")
}

/// The cookies the site would be sent: cookies for its host or a parent domain of it (Secure ones only over https).
func cookies(for site: URL, in all: [HTTPCookie]) -> [HTTPCookie] {
    guard let host = site.host?.lowercased() else { return [] }
    return all.filter { cookie in
        if cookie.isSecure && site.scheme != "https" { return false }
        let domain = cookie.domain.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "."))
        return host == domain || host.hasSuffix("." + domain)
    }
}

/// "name.ext", then "name (2).ext", … so a download never replaces a file.
func uniqueURL(in folder: URL, named name: String) -> URL {
    var candidate = folder.appendingPathComponent(name)
    let ext = candidate.pathExtension
    let stem = candidate.deletingPathExtension().lastPathComponent
    var n = 2
    while FileManager.default.fileExists(atPath: candidate.path) {
        candidate = folder.appendingPathComponent(ext.isEmpty ? "\(stem) (\(n))" : "\(stem) (\(n)).\(ext)")
        n += 1
    }
    return candidate
}

/// Companion camera export beside `url`: `<base> (camera).<ext>` (matching Recorder's writeStreams).
func companionCameraURL(for url: URL) -> URL {
    let ext = url.pathExtension
    let stem = url.deletingPathExtension().lastPathComponent
    let name = ext.isEmpty ? "\(stem) (camera)" : "\(stem) (camera).\(ext)"
    return url.deletingLastPathComponent().appendingPathComponent(name)
}

/// Payload sent by the page's `record-save-place:<json>` (mac-record.ts askSavePlace).
struct ExportSaveRequest: Decodable {
    let name: String
    let reveal: Bool?
    let cameraName: String?
    let message: String?
    /// Send to Media Library: the folder the files go into with no panel, when it is this server's own (Imports.exportFolder).
    let dir: String?
}

/// A Designer export uses only the folder picked in the native panel. The page gets an ID
/// for this batch and asks for one file at a time, independently of queued screen recordings.
struct DesignExportFolder {
    let id = UUID().uuidString
    let url: URL

    func place(for name: String, in folder: String) -> ExportPlace? {
        guard folder == id, !name.hasPrefix("."), !name.contains("/"), !name.contains(":"),
              !name.contains("\0"), ["png", "mp4", "otio", "zip"].contains((name as NSString).pathExtension) else { return nil }
        return ExportPlace(name: name, url: url.appendingPathComponent(name), reveal: false, revealURLs: [], replace: false)
    }
}

/// One export destination.
struct ExportPlace: Equatable {
    let name: String
    let url: URL
    let reveal: Bool
    /// Files to highlight together in Finder when `reveal` is true.
    let revealURLs: [URL]
    /// True only for a path the user confirmed in NSSavePanel (safe to replace if present).
    let replace: Bool
}

/// Queue of save destinations for one export (screen alone, or screen + collision-free companion camera beside it).
/// `replace`: false for a place no Save panel confirmed (Imports.exportFolder).
func exportSaveQueue(screenName: String, url: URL, reveal: Bool, cameraName: String?, replace: Bool = true) -> [ExportPlace] {
    guard let cameraName else { return [ExportPlace(name: screenName, url: url, reveal: reveal, revealURLs: [url], replace: replace)] }
    let rawCam = companionCameraURL(for: url)
    let camURL = uniqueURL(in: rawCam.deletingLastPathComponent(), named: rawCam.lastPathComponent)
    return [
        ExportPlace(name: screenName, url: url, reveal: false, revealURLs: [], replace: replace),
        ExportPlace(name: cameraName, url: camURL, reveal: reveal, revealURLs: [url, camURL], replace: false),
    ]
}

/// Removes and returns the queued destination asked for under `name`; nil when none was (never another file's place).
func takeExportPlace(named name: String, from queue: inout [ExportPlace]) -> ExportPlace? {
    guard let i = queue.firstIndex(where: { $0.name == name }) else { return nil }
    return queue.remove(at: i)
}

/// Chunked writer for exports (`exportSave` handler, macExportSave): writes into a `.part` sibling on
/// the same volume and atomically moves it into place on `close`, supporting >4 GiB files without WKDownload.
final class ExportFileStore: @unchecked Sendable {
    enum WriteError: LocalizedError {
        case unknownHandle
        case invalidData
        case createFailed(String)

        var errorDescription: String? {
            switch self {
            case .unknownHandle: return "Export save session was not found"
            case .invalidData: return "Invalid export chunk data"
            case .createFailed(let path): return "Could not create export file at \(path)"
            }
        }
    }

    private struct Entry {
        let place: ExportPlace
        let tempURL: URL
        let handle: FileHandle
        let design: Bool
    }

    private let lock = NSLock()
    private var entries: [String: Entry] = [:]

    func open(place: ExportPlace, design: Bool = false) throws -> String {
        let fm = FileManager.default
        // a place no panel showed (Imports.exportFolder) may be in a folder not made yet: made now, so a stopped export leaves none
        if !design { try fm.createDirectory(at: place.url.deletingLastPathComponent(), withIntermediateDirectories: true) }
        let tempURL = alphaWorkFile(beside: place.url, ext: "part")
        guard fm.createFile(atPath: tempURL.path, contents: nil) else {
            throw WriteError.createFailed(tempURL.path)
        }
        do {
            let handle = try FileHandle(forWritingTo: tempURL)
            let id = UUID().uuidString
            lock.withLock { entries[id] = Entry(place: place, tempURL: tempURL, handle: handle, design: design) }
            return id
        } catch {
            try? fm.removeItem(at: tempURL)
            throw error
        }
    }

    func write(id: String, base64: String) throws {
        guard let data = Data(base64Encoded: base64) else { throw WriteError.invalidData }
        try write(id: id, data: data)
    }

    func write(id: String, data: Data) throws {
        guard let entry = lock.withLock({ entries[id] }) else { throw WriteError.unknownHandle }
        try entry.handle.write(contentsOf: data)
    }

    func close(id: String) throws -> ExportPlace {
        guard let entry = lock.withLock({ entries.removeValue(forKey: id) }) else { throw WriteError.unknownHandle }
        let fm = FileManager.default
        do {
            try entry.handle.close()
            var dest = entry.place.url
            if fm.fileExists(atPath: dest.path) {
                if entry.place.replace {
                    // confirmed in the Save panel: swapped in whole, so a failure keeps the old file
                    _ = try fm.replaceItemAt(dest, withItemAt: entry.tempURL)
                } else {
                    // the camera's file: something appeared there while rendering, so it gets a name of its own
                    dest = uniqueURL(in: dest.deletingLastPathComponent(), named: dest.lastPathComponent)
                    try fm.moveItem(at: entry.tempURL, to: dest)
                }
            } else {
                try fm.moveItem(at: entry.tempURL, to: dest)
            }
            let revealURLs = entry.place.revealURLs.map { $0 == entry.place.url ? dest : $0 }
            return ExportPlace(name: entry.place.name, url: dest, reveal: entry.place.reveal, revealURLs: revealURLs, replace: entry.place.replace)
        } catch {
            try? entry.handle.close()
            try? fm.removeItem(at: entry.tempURL)
            throw error
        }
    }

    func abort(id: String) {
        guard let entry = lock.withLock({ entries.removeValue(forKey: id) }) else { return }
        try? entry.handle.close()
        try? FileManager.default.removeItem(at: entry.tempURL)
    }

    func abortAll(screenOnly: Bool = false) {
        let all = lock.withLock {
            let ids = entries.keys.filter { !screenOnly || entries[$0]?.design == false }
            return ids.compactMap { entries.removeValue(forKey: $0) }
        }
        for entry in all {
            try? entry.handle.close()
            try? FileManager.default.removeItem(at: entry.tempURL)
        }
    }
}

/// Whether the AI comes on by itself when the open server answers: only when it was on before and no runner runs yet.
/// A first run is off (no pairing until the person presses Connect). Pure, so the tests check it without a window.
func startsAIWhenReady(aiOn: Bool, running: Bool) -> Bool { aiOn && !running }

/// One line of the site's inbox (api/review.ts notifications): the fields the bell shows.
struct ReviewNote: Decodable {
    let id: String
    let kind: String
    let by: String
    let name: String
    let text: String?
    let href: String
    let read: Bool?
}

struct NotesResponse: Decodable {
    let items: [ReviewNote]
    let unread: Int
}

/// The bell's wording (NotificationBell.tsx VERB).
private let verbs = [
    "comment": "commented on", "reply": "replied on", "approved": "approved", "changes": "requested changes on",
    "version": "uploaded a new version of", "ready": "made a cut for your review:", "producing": "started producing",
    "delivered": "delivered", "workshop": "finished a turn in", "failed": "could not finish a job in",
    "waiting": "is still waiting on",
]

func noteTitle(_ note: ReviewNote) -> String {
    // a cut: what it is and what to do ("Reel: a new cut to review"), not who made it and its file name
    note.kind == "ready" ? "\(note.name): a new cut to review" : "\(note.by) \(verbs[note.kind] ?? "updated") \(note.name)"
}

/// Unread notes not seen before. `seen` is nil on the first run: nothing is shown then, the
/// inbox is only remembered, so old items don't flood the Mac.
func freshNotes(_ items: [ReviewNote], seen: [String]?) -> [ReviewNote] {
    guard let seen else { return [] }
    return items.filter { $0.read != true && !seen.contains($0.id) }
}

/// The one Mac notification a refresh posts for its fresh notes: the note itself, or for several one line that counts them
/// (a burst of cuts, or an inbox seen again, never becomes a stack of banners). `ids`: the notes a click marks read.
struct MacNote: Equatable {
    let title: String
    let body: String
    let href: String
    let ids: [String]
}

func macNote(_ fresh: [ReviewNote]) -> MacNote? {
    guard let first = fresh.first else { return nil }
    if fresh.count == 1 { return MacNote(title: noteTitle(first), body: first.text ?? "", href: first.href, ids: [first.id]) }
    let cuts = fresh.allSatisfy { $0.kind == "ready" }
    var names: [String] = []
    for n in fresh where !names.contains(n.name) { names.append(n.name) }
    let more = names.count > 3 ? " and \(names.count - 3) more" : ""
    return MacNote(title: cuts ? "\(fresh.count) videos wait for your review" : "\(fresh.count) new notifications",
                   body: names.prefix(3).joined(separator: ", ") + more,
                   href: Set(fresh.map(\.href)).count == 1 ? first.href : cuts ? "/review" : "/", ids: fresh.map(\.id))
}

/// The ids to remember next time: this inbox first, then what was remembered, capped.
func rememberedIDs(_ items: [ReviewNote], seen: [String]?) -> [String] {
    var ids = items.map(\.id)
    for id in seen ?? [] where !ids.contains(id) { ids.append(id) }
    return Array(ids.prefix(200))
}

/// The main window's size on first open: most of the screen, up to 1440×920 (the pages are laid out for that), never
/// under the 960×640 minimum.
func roomyWindowFrame(screen: CGRect) -> CGRect {
    let w = max(960, min(1440, (screen.width * 0.85).rounded()))
    let h = max(640, min(920, (screen.height * 0.85).rounded()))
    return CGRect(x: (screen.midX - w / 2).rounded(), y: (screen.midY - h / 2).rounded(), width: w, height: h)
}

/// A window still at (or near) the minimum size grows to roomyWindowFrame once: earlier builds opened it that small
/// and macOS keeps the size, even across a reinstall. nil = leave it.
func grownWindowFrame(current: CGRect, screen: CGRect) -> CGRect? {
    current.width < 1000 && current.height < 700 ? roomyWindowFrame(screen: screen) : nil
}

/// A screenshot's size for the assistant: at most `longest` pixels on its longest side, never enlarged.
func fittedSize(width: Int, height: Int, longest: Int = 2000) -> (width: Int, height: Int) {
    let side = max(width, height)
    guard side > longest, side > 0 else { return (width, height) }
    let scale = Double(longest) / Double(side)
    return (max(1, Int((Double(width) * scale).rounded())), max(1, Int((Double(height) * scale).rounded())))
}

/// Where DaVinci Resolve's own script runner (fuscript, no Python) is, or nil when Resolve isn't installed: the helper
/// stays off then. `exists` is the file check (FileManager in the app, a fake in the tests).
func resolveScriptRunner(exists: (String) -> Bool) -> String? {
    let runner = "/Applications/DaVinci Resolve/DaVinci Resolve.app/Contents/Libraries/Fusion/fuscript"
    return exists(runner) ? runner : nil
}

/// Review notes and macOS's notification prompt: a fresh note waits while macOS is undecided and the app is in the
/// background (nothing asked from behind), asks once with a line first when the app is in front, and posts otherwise
/// (answered, or asked before: a declined prompt makes the post a no-op).
enum NotePostStep: Equatable { case wait, askFirst, post }

func notePostStep(undetermined: Bool, appActive: Bool, asked: Bool) -> NotePostStep {
    guard undetermined, !asked else { return .post }
    return appActive ? .askFirst : .wait
}

/// Closing the last window keeps the app in the menu bar, and says so once. Not while the app is quitting: quitting
/// (and the relaunches that quit) closes the windows too.
func closeNoticeNeeded(quitting: Bool, said: Bool) -> Bool { !quitting && !said }
