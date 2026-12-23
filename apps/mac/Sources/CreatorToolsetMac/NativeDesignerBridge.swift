// The Designer in the main window (apps/designer-native): the page asks ("native-designer:…" on the thisMac handler,
// src/lib/native-designer.ts) and this opens a design's own document in the embedded Designer and saves it back to
// the server, with each of its frames drawn as a picture.
//
// The Designer is driven by commands alone, over its loopback control server (the same JSON lines as the editor's):
// "engine.execute" runs any command the Designer's own menus run, so nothing here knows what a layer is.
import AppKit
import Foundation

// MARK: - The page's asks

/// A design with no document of its own yet, as commands that rebuild it (src/lib/design/native-script.ts): its pictures
/// are named in the steps as "ct-picture:<id>", which become the files fetched here.
struct DesignerScript {
    var steps: [[String: Any]]
    var pictures: [String]
}

enum NativeDesignerAsk {
    case status
    /// `fonts`: the font files the design may be set in (the app's own and the person's), by their address on the server.
    case open(designId: String, rect: EditorViewport, script: DesignerScript?, fonts: [String])
    case viewport(EditorViewport)
    case focus([Int])
    case motion([String: Any])
    /// `frames`: each frame is also drawn and sent as a picture (slower: when the page leaves, and before an export).
    /// `over`: also over a document saved on the server by someone else since this one was opened ("Keep mine").
    case save(frames: Bool, over: Bool)
    case saveMessage
    case export(posters: Bool)
    /// Keep a recovered working copy over the original pages the person just reviewed.
    case saveOriginal
    /// Takes the server's document in place of the one open here, whose unsaved changes go.
    case reload
    /// Each frame that moves is drawn as a video and sent beside its picture: for an export, after a full save.
    case videos
    case close
}

func isNativeDesignerAsk(_ ask: String) -> Bool {
    switch ask {
    case "native-designer:status", "native-designer:save", "native-designer:save-quick", "native-designer:save-over",
         "native-designer:save-original", "native-designer:reload", "native-designer:videos", "native-designer:close": return true
    default: return ["open", "viewport", "session"].contains { ask.hasPrefix("native-designer:\($0):") }
    }
}

/// A design's id as the server makes them (a UUID): it becomes part of a path here and of an address there.
func isValidDesignID(_ value: String) -> Bool {
    UUID(uuidString: value) != nil && value.count == 36
}

/// A font file's address on the server: one of the app's own (/fonts/<file>) or one the person added
/// (/api/designs/fonts/<id>). Nothing else is fetched and handed to the Designer as a font.
func isValidDesignerFont(_ value: String) -> Bool {
    value.range(of: #"^(/fonts/[A-Za-z0-9._-]+\.(ttf|otf)|/api/designs/fonts/[0-9a-f]{16})$"#, options: .regularExpression) != nil && !value.contains("..")
}

/// A design's picture as the server names them (api/designs.ts PICTURE).
func isValidDesignPicture(_ value: String) -> Bool {
    value.range(of: #"^[a-z0-9]{8}\.(jpg|png|webp)$"#, options: .regularExpression) != nil
}

/// A conversion describes layers. Its only files are pictures already named in this design.
private func validConversion(_ step: [String: Any], pictures: [String]) -> Bool {
    guard let params = step["params"] as? [String: Any], let command = step["command"] as? String else { return false }
    switch command {
    case "image.place":
        guard let path = params["path"] as? String else { return false }
        return pictures.contains { path == "ct-picture:" + $0 }
    case "file.import":
        return params["name"] as? String == "drawing.svg" && params["data"] is String && params["path"] == nil
    case "node.create", "node.set", "node.reparent", "text.fit", "text.style", "image.adjust", "image.cropZoom",
         "object.group", "object.flipH", "object.flipV", "fill.add", "fill.set", "guide.add", "select.none": return true
    default: return false
    }
}

func nativeDesignerAsk(_ ask: String) -> NativeDesignerAsk? {
    switch ask {
    case "native-designer:status": return .status
    case "native-designer:save": return .save(frames: true, over: false)
    case "native-designer:save-quick": return .save(frames: false, over: false)
    case "native-designer:save-message": return .saveMessage
    case "native-designer:export": return .export(posters: false)
    case "native-designer:export-posters": return .export(posters: true)
    case "native-designer:save-over": return .save(frames: true, over: true)
    case "native-designer:save-original": return .saveOriginal
    case "native-designer:reload": return .reload
    case "native-designer:videos": return .videos
    case "native-designer:close": return .close
    default: break
    }
    func json(_ prefix: String) -> [String: Any]? {
        guard ask.hasPrefix(prefix) else { return nil }
        return (try? JSONSerialization.jsonObject(with: Data(ask.dropFirst(prefix.count).utf8))) as? [String: Any]
    }
    if let body = json("native-designer:viewport:") { return EditorViewport(body).map(NativeDesignerAsk.viewport) }
    if let body = json("native-designer:motion:"), let design = body["design"] as? String, isValidDesignID(design) {
        return .motion(body)
    }
    if let body = json("native-designer:focus:"), let ids = body["ids"] as? [Int],
       !ids.isEmpty, ids.allSatisfy({ $0 > 0 }) { return .focus(ids) }
    if let body = json("native-designer:open:") {
        guard let id = body["designId"] as? String, isValidDesignID(id),
              let rect = (body["rect"] as? [String: Any]).flatMap(EditorViewport.init) else { return nil }
        // an address that is no font's is left out, never fetched
        let fonts = (body["fonts"] as? [String] ?? []).filter(isValidDesignerFont)
        guard let made = body["script"] as? [String: Any] else { return .open(designId: id, rect: rect, script: nil, fonts: fonts) }
        guard let steps = made["steps"] as? [[String: Any]], let pictures = made["pictures"] as? [String],
              pictures.allSatisfy(isValidDesignPicture), steps.allSatisfy({ validConversion($0, pictures: pictures) }) else { return nil }
        return .open(designId: id, rect: rect, script: DesignerScript(steps: steps, pictures: pictures), fonts: fonts)
    }
    return nil
}

/// A design's name as a file's: what shows on the Designer's own tab.
func designerFileName(_ name: String) -> String {
    let kept = name.unicodeScalars.filter { !CharacterSet.controlCharacters.contains($0) && !"/:\\".unicodeScalars.contains($0) }
    let trimmed = String(String.UnicodeScalarView(kept)).trimmingCharacters(in: .whitespaces).prefix(80)
    return (trimmed.isEmpty || trimmed.hasPrefix(".") ? "Design" : String(trimmed)) + ".figcraft"
}

/// The steps with each "ct-picture:<id>" replaced by that picture's file in `folder`.
func designerSteps(_ steps: [[String: Any]], picturesIn folder: URL) -> [[String: Any]] {
    func placed(_ value: Any) -> Any {
        if let text = value as? String, text.hasPrefix("ct-picture:") {
            let id = String(text.dropFirst("ct-picture:".count))
            return isValidDesignPicture(id) ? folder.appendingPathComponent(id).path : text
        }
        if let list = value as? [Any] { return list.map(placed) }
        if let map = value as? [String: Any] { return map.mapValues(placed) }
        return value
    }
    return steps.map { $0.mapValues(placed) }
}

// MARK: - NativeDesignerBridge

@MainActor
final class NativeDesignerBridge {
    // wired by Shell
    var getSite: (() async -> Site)?
    var dispatchEvent: (([String: Any]) -> Void)?
    weak var webView: AppWebView?

    private var view: EmbeddedEditorView?
    private var controlPort: UInt16?
    private var controlToken: String?
    /// The design that is open, the server it is on, and its document's working copy on this Mac.
    private(set) var activeDesignId: String?
    private var activeBase: URL?
    private var activeDoc: URL?
    /// When the server's document was saved, as this Mac last knew it (Design.native.at): a save here names it, so a
    /// document someone else saved since (the assistant, another Mac) is never written over unasked.
    private var activeAt: Double?
    /// The page behind the server's slides. Switching pages does not mark the file dirty.
    private var savedPage: Int?
    /// When the working copy was last written, as of the document last sent to the server (or fetched from it): one
    /// written since holds a save the server does not have (⌘S in the Designer saves there). nil: nothing sent yet.
    private var sentModified: Date?
    /// It has changes that are not on the server.
    private(set) var isDirty = false
    /// Moves with every open and close: what an earlier one was still waiting for is no longer wanted.
    private var generation: UInt64 = 0
    private var pollTask: Task<Void, Never>?
    private var unloadTask: Task<Void, Never>?
    private var activeScope: String?
    private var sourceAt: Double?
    private var needsPictures = false
    private var needsRevision = false
    private var savedFrameCount = 0
    private var selection: [Int]?
    private var exportSummary: EditorFrame.DesignerExport?

    /// Recently closed clean designs kept open in the Designer so switching back is instant (oldest first).
    private struct WarmDoc {
        let base: URL
        let designId: String
        let doc: URL
        let at: Double
        let sentModified: Date
    }
    private var warmDocs: [WarmDoc] = []

    var isRunning: Bool { controlPort != nil && controlToken != nil }

    /// How long a closed Designer stays loaded: reopening within it is instant, after it the memory goes back.
    nonisolated static let unloadAfter: Duration = .seconds(300)
    /// Maximum managed designs kept open in the Designer at once (including the active one).
    nonisolated static let maxWarmTabs = 3
    /// Disk budget for clean cached working copies; unsent local edits are never pruned.
    nonisolated static let maxCacheBytes = 512 * 1024 * 1024

    /// Where the working copies are kept (a test names a folder of its own).
    var workRoot = appSupport

    /// A Designer that is already running elsewhere (a test's stand-in for its control server).
    func attachForTesting(port: UInt16, token: String) {
        controlPort = port
        controlToken = token
    }

    /// Where a design's document is worked on: one folder a design a server, inside this app's own.
    nonisolated static func workFolder(base: URL, designId: String, root: URL = appSupport) -> URL {
        let host = (base.host ?? "local") + (base.port.map { "-\($0)" } ?? "")
        let safe = String(host.map { $0.isLetter || $0.isNumber || $0 == "." || $0 == "-" ? $0 : "_" })
        return root.appendingPathComponent("designer/work").appendingPathComponent(safe).appendingPathComponent(designId)
    }

    /// What is written beside a working copy each time the server has all of it (sent, or just fetched): the copy's own
    /// file time then, and the server's save it matches (Design.native.at). Both are read back on the machine that
    /// wrote them, so no two clocks are ever compared.
    struct Sent: Codable, Equatable {
        var modified: Double
        var at: Double?
        var source: Double? = nil
    }

    nonisolated static func sentFile(in folder: URL) -> URL { folder.appendingPathComponent("sent.json") }

    nonisolated static func writeSent(_ sent: Sent, in folder: URL) {
        guard let data = try? JSONEncoder().encode(sent) else { return }
        try? data.write(to: sentFile(in: folder), options: .atomic)
    }

    /// A working copy left in `folder` that holds a save the server does not have, with what was last sent of it: one
    /// written after that, or never sent at all (a design rebuilt here whose first save never arrived). Clean copies
    /// stay on disk as a cache and return nil here.
    nonisolated static func unsentCopy(in folder: URL) -> (copy: URL, sent: Sent?)? {
        let files = (try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: [.contentModificationDateKey])) ?? []
        guard let copy = files.first(where: { $0.pathExtension == "figcraft" }) else { return nil }
        let sent = (try? Data(contentsOf: sentFile(in: folder))).flatMap { try? JSONDecoder().decode(Sent.self, from: $0) }
        // Compare in the stored time base. Converting the saved seconds back to Date can round
        // down and make an unchanged copy look like a newer edit on the next open.
        guard let written = modified(copy), let sent, written.timeIntervalSince1970 <= sent.modified else { return (copy, sent) }
        return nil
    }

    /// A clean cached working copy in `folder` that matches the server's `at` timestamp.
    nonisolated static func cachedCopy(in folder: URL, matching at: Double?) -> URL? {
        guard let at else { return nil }
        let files = (try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: [.contentModificationDateKey])) ?? []
        guard let copy = files.first(where: { $0.pathExtension == "figcraft" }) else { return nil }
        guard let written = modified(copy),
              let sent = (try? Data(contentsOf: sentFile(in: folder))).flatMap({ try? JSONDecoder().decode(Sent.self, from: $0) }),
              written.timeIntervalSince1970 <= sent.modified,
              sent.at == at else { return nil }
        return copy
    }

    /// Removes stale cached `.figcraft` files and `sent.json` from a folder that has no unsent edits.
    private nonisolated static func removeCleanFiles(in folder: URL) {
        let fm = FileManager.default
        let files = (try? fm.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)) ?? []
        for file in files where file.pathExtension == "figcraft" || file.lastPathComponent == "sent.json" {
            try? fm.removeItem(at: file)
        }
    }

    /// Trims clean cached working folders oldest-first once their combined size passes `maxBytes`.
    /// Folders in `protected` (active or warm tabs) and folders with unsent edits are never removed.
    nonisolated static func pruneDiskCache(in root: URL, keeping protected: Set<URL>, maxBytes: Int = maxCacheBytes) {
        let work = root.appendingPathComponent("designer/work")
        let fm = FileManager.default
        guard let hosts = try? fm.contentsOfDirectory(at: work, includingPropertiesForKeys: nil) else { return }
        let protectedPaths = Set(protected.map { $0.standardizedFileURL.path })
        var clean: [(folder: URL, bytes: Int, used: Date)] = []
        for host in hosts {
            guard let folders = try? fm.contentsOfDirectory(at: host, includingPropertiesForKeys: nil) else { continue }
            for folder in folders {
                if protectedPaths.contains(folder.standardizedFileURL.path) { continue }
                let files = (try? fm.contentsOfDirectory(at: folder, includingPropertiesForKeys: [.fileSizeKey, .contentModificationDateKey])) ?? []
                guard let copy = files.first(where: { $0.pathExtension == "figcraft" }),
                      let values = try? copy.resourceValues(forKeys: [.fileSizeKey, .contentModificationDateKey]),
                      let written = values.contentModificationDate else { continue }
                let sentURL = sentFile(in: folder)
                guard let sent = (try? Data(contentsOf: sentURL)).flatMap({ try? JSONDecoder().decode(Sent.self, from: $0) }),
                      written.timeIntervalSince1970 <= sent.modified else { continue }
                clean.append((folder, values.fileSize ?? 0, modified(sentURL) ?? written))
            }
        }
        clean.sort { $0.used > $1.used }
        var total = 0
        for (index, item) in clean.enumerated() {
            total += item.bytes
            if index > 0 && total > maxBytes {
                try? fm.removeItem(at: item.folder)
            }
        }
    }

    nonisolated static func modified(_ file: URL) -> Date? {
        (try? file.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate
    }

    /// Whether a working copy holds a save the server does not have: written after the one last sent, or never sent.
    nonisolated static func unsent(copyModified: Date?, sentModified: Date?) -> Bool {
        guard let copyModified else { return false }
        guard let sentModified else { return true }
        return copyModified > sentModified
    }

    // MARK: Asks

    // A FIFO covers opening, saving, replacing and closing. Awaiting just the previous save
    // would let all its waiters race each other on the next turn of the main actor.
    private var waiters: [CheckedContinuation<Void, Never>] = []
    private var busy = false
    private func animatorInfo(_ id: String, site: Site) async throws -> (rev: Int, name: String, fps: Double, overlay: Bool) {
        let data = try await site.getData("/api/animator/\(id)")
        guard let json = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let item = json["item"] as? [String: Any], item["hasClip"] as? Bool == true,
              let fps = (item["clipFps"] ?? item["fps"]) as? Double, fps > 0 else {
            throw NativeEditorRPCError.remoteError("Export the animation in Animator first.")
        }
        // A legacy export has no recorded revision. Never assign it the current project revision.
        return (item["clipRev"] as? Int ?? 0, item["name"] as? String ?? "Animation", fps, (item["clipMode"] ?? item["mode"]) as? String == "overlay")
    }

    private func acquire() async {
        if !busy { busy = true; return }
        await withCheckedContinuation { waiters.append($0) }
    }
    private func release() {
        if waiters.isEmpty { busy = false } else { waiters.removeFirst().resume() }
    }

    func handleAsk(_ rawAsk: String) async -> [String: Any] {
        var command = rawAsk
        var scope: String?
        var discard = false
        var expected: Double?
        let invalid: [String: Any] = ["ok": false, "error": "This Designer view is no longer open."]
        let prefix = "native-designer:session:"
        if rawAsk.hasPrefix(prefix) {
            guard let body = try? JSONSerialization.jsonObject(with: Data(rawAsk.dropFirst(prefix.count).utf8)) as? [String: Any],
                  let key = body["scope"] as? String, !key.isEmpty, let action = body["action"] as? String else { return invalid }
            // Light and System can have the same page colour but a different checkmark in Preferences.
            if action == "theme-system" || action == "theme-fixed" {
                guard key == activeScope, let webView, let view, webView.editorView === view else { return invalid }
                view.followAppearance(of: webView, system: action == "theme-system")
                return ["ok": true]
            }
            // Interrupt a long export without queuing behind it or closing the design.
            if action == "stop-export" {
                guard key == activeScope else { return invalid }
                stoppedExports &+= 1
                if exporting { videoRun &+= 1 }
                return ["ok": true]
            }
            scope = key
            command = "native-designer:" + action
            discard = body["discard"] as? Bool == true
            expected = body["expected"] as? Double
        }
        guard let ask = nativeDesignerAsk(command) else { return ["ok": false, "error": "Invalid Designer request."] }
        if case .status = ask { return statusReply() }
        if case .viewport(let viewport) = ask {
            if scope == activeScope, webView?.editorView === view { webView?.editorViewport = viewport }
            return ["ok": true]
        }
        // The page has already left. Release its slot before waiting for a save so a
        // returning Editor can show its draft. The document still closes in queue order.
        if case .close = ask, let scope, scope == activeScope, let view, webView?.editorView === view {
            webView?.editorOpen = false
        }
        // A video still being drawn is not waited for when the page leaves or wants another document.
        switch ask {
        case .open, .close, .reload: videoRun &+= 1
        default: break
        }
        // A close can still be drawing previews. Tell the incoming page before waiting for it.
        if busy, case .open(let designId, _, _, _) = ask {
            openingProgress("closing", designId: designId, scope: scope)
        }
        // Stop also applies while waiting for a previous save to finish.
        let stopped = stoppedExports
        await acquire()
        defer { release() }
        if case .open(let designId, let rect, let script, let fonts) = ask {
            webView?.editorViewport = rect
            let answer = await open(designId: designId, script: script, fonts: fonts, source: expected, scope: scope)
            if answer["ok"] as? Bool == true {
                activeScope = scope
                selection = nil
                exportSummary = nil
                return ["ok": true, "dirty": isDirty, "pending": needsPictures, "at": activeAt ?? 0]
            }
            return answer
        }
        guard scope == activeScope else { return invalid }
        switch ask {
        case .motion(var body):
            guard let scope, let doc = activeDoc, let id = activeDesignId, body["design"] as? String == id else { return invalid }
            body["document"] = doc.path
            let gen = generation
            do {
                if body["export"] as? Bool == true {
                    let only = (body["frames"] as? [Int]).map(Set.init)
                    let run = videoRun
                    let saved = await saveNow(frames: true, currentPage: true, only: only)
                    guard saved["ok"] as? Bool == true else { return saved }
                    guard activeScope == scope, generation == gen, run == videoRun else { return invalid }
                    let drawn = await drawVideos(only: only)
                    guard activeScope == scope, generation == gen, run == videoRun else { return invalid }
                    return drawn["ok"] as? Bool == true ? saved : drawn
                }
                // Only this Mac chooses import paths. The page supplies an Animator ID,
                // and the current account must be able to read that exact version.
                var scratch: URL?
                defer { if let scratch { try? FileManager.default.removeItem(at: scratch) } }
                if let edits = body["edits"] as? [Any], edits.contains(where: { ($0 as? [String: Any])?["op"] as? String == "link" }) {
                    guard let site = await getSite?(), site.base == activeBase else { return invalid }
                    let folder = doc.deletingLastPathComponent().appendingPathComponent(UUID().uuidString)
                    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
                    scratch = folder
                    var checked: [[String: Any]] = []
                    for case var entry as [String: Any] in edits {
                        if entry["op"] as? String == "link" {
                            guard let source = entry["animation"] as? String, isValidDesignID(source) else { return invalid }
                            let metadata = try await animatorInfo(source, site: site)
                            let (file, _) = try await site.download("/api/animator/\(source)/clip")
                            defer { try? FileManager.default.removeItem(at: file) }
                            let current = try await animatorInfo(source, site: site)
                            guard current.rev == metadata.rev, current.overlay == metadata.overlay, current.fps == metadata.fps, activeScope == scope, generation == gen else { return invalid }
                            let asset = folder.appendingPathComponent(UUID().uuidString + (metadata.overlay ? ".webm" : ".mp4"))
                            try FileManager.default.copyItem(at: file, to: asset)
                            entry["pictures"] = [asset.path]
                            entry["overlay"] = metadata.overlay
                            entry["revision"] = metadata.rev
                            entry["name"] = metadata.name
                            entry["fps"] = metadata.fps
                        }
                        checked.append(entry)
                    }
                    guard checked.count == edits.count, activeScope == scope, generation == gen else { return invalid }
                    body["edits"] = checked
                }
                let result = try await rpc("designer.motion", body, timeout: 75)
                guard activeScope == scope, generation == gen, activeDoc == doc else { return invalid }
                return ["ok": true, "result": result]
            } catch NativeEditorRPCError.remoteError(let reason) {
                return ["ok": false, "error": reason]
            } catch {
                return ["ok": false, "error": "Could not reach the open design."]
            }
        case .focus(let ids):
            guard scope != nil, let doc = activeDoc else { return invalid }
            do {
                // A link may point back to the design while a different tab is in front.
                guard let docs = try await run("doc.list") as? [[String: Any]],
                      let tab = Self.entry(of: doc, in: docs), let index = tab["index"] as? Int else { return invalid }
                if tab["active"] as? Bool != true { _ = try await run("doc.switch", ["index": index]) }
                let picked = try await onDesign("select.set", ["ids": ids]) as? [String: Any]
                guard let selection = picked?["selection"] as? [Int], !selection.isEmpty else {
                    return ["ok": false, "error": "Those frames are no longer in the design."]
                }
                _ = try await onDesign("view.zoomSelection")
                return ["ok": true]
            } catch {
                return ["ok": false, "error": "Could not show those frames in the Designer."]
            }
        case .save(let frames, let over):
            guard over else { return await saveNow(frames: frames, currentPage: frames) }
            guard let expected, expected > 0 else { return ["ok": false, "changed": true, "error": "Check the other version first."] }
            return await saveNow(frames: frames, replacing: (at: expected, source: nil))
        case .saveMessage:
            // The final poll in saveNow reads the actual layers, including a whole
            // Section or a text layer. The page may still be showing its previous poll.
            var result = await saveNow(frames: false, currentPage: true, only: [], forceSend: true)
            guard scope == activeScope else { return invalid }
            result["picked"] = selection ?? []
            result["dirty"] = isDirty
            return result
        case .export(let posters):
            // The last painted selection at click time can be newer than the page's last poll.
            guard stopped == stoppedExports, let scope, let summary = view?.designerExport, summary.path == activeDoc?.path else { return invalid }
            if summary.selected?.isEmpty == true { return ["ok": false, "error": "Select a frame to export."] }
            let only = summary.selected.map { Set($0) }
            // Older saves indexed only direct children of the page, missing frames in sections.
            if summary.frames != savedFrameCount { needsRevision = true }
            exporting = true
            defer { exporting = false }
            let run = videoRun
            var result = await saveNow(frames: true, currentPage: true, only: only, exportRun: run)
            guard result["ok"] as? Bool == true else { return result }
            guard scope == activeScope, run == videoRun else { return invalid }
            if !posters {
                let drawn = await drawVideos(only: only)
                guard drawn["ok"] as? Bool == true else { return drawn }
            }
            if let ids = summary.selected { result["selected"] = ids }
            return result
        case .saveOriginal:
            guard let expected, expected > 0, (activeAt ?? 0) == 0 else {
                return ["ok": false, "changed": true, "error": "Check the original design first."]
            }
            return await saveNow(frames: true, replacing: (at: 0, source: expected))
        case .reload:
            return await reload(discard: discard, expected: expected)
        case .videos:
            return await drawVideos()
        case .close:
            return await closeNow()
        default:
            return invalid
        }
    }

    func statusReply() -> [String: Any] {
        ["scoped": true, "motion": true, "videos": true, "selectionExport": true, "available": FilmcraftEmbed.designer != nil, "running": isRunning, "open": activeDesignId != nil,
         "designId": activeDesignId as Any? ?? NSNull(), "dirty": isDirty]
    }

    // MARK: The Designer's control server

    private func ensureRunning() throws {
        unloadTask?.cancel()
        unloadTask = nil
        if isRunning {
            // the editor may have had the slot under the page meanwhile (NativeEditorBridge.swift)
            if webView?.editorView !== view { webView?.editorView = view }
            return
        }
        guard let embed = FilmcraftEmbed.designer else {
            throw NSError(domain: "NativeDesignerBridge", code: 1, userInfo: [NSLocalizedDescriptionKey: "Could not find the Designer in this app."])
        }
        let port = try NativeEditorRPC.pickFreePort()
        let token = try NativeEditorRPC.generateToken()
        let made = EmbeddedEditorView(embed)
        webView?.editorView = made   // under the page, at its slot: the Designer starts at its real size
        do {
            try made.start(port: port, token: token, dataDir: "designer", root: workRoot)
        } catch {
            webView?.editorView = nil
            throw error
        }
        view = made
        made.onDesignerExport = { [weak self] summary in self?.showExport(summary) }
        made.onThemeChoice = { [weak self] choice in
            guard let self, let id = self.activeDesignId, self.webView?.editorView === self.view else { return }
            self.emit(["type": "theme", "designId": id, "choice": choice])
        }
        controlPort = port
        controlToken = token
        AppLog.write("[native-designer] started in the window, control server on 127.0.0.1:\(port)")
    }

    /// One request to the Designer.
    func rpc(_ method: String, _ params: [String: Any] = [:], timeout: TimeInterval = 30) async throws -> Any {
        guard let port = controlPort, let token = controlToken else { throw NativeEditorRPCError.remoteError("The Designer is not running.") }
        let payload: [String: Any] = ["token": token, "method": method, "params": params, "timeoutMs": Int(timeout * 1000)]
        guard JSONSerialization.isValidJSONObject(payload), var line = try? JSONSerialization.data(withJSONObject: payload) else {
            throw NativeEditorRPCError.encodingFailed
        }
        line.append(UInt8(ascii: "\n"))
        // the socket waits a little longer than the Designer does, so its own answer (a timeout's too) is the one read
        let reply = try await Task.detached(priority: .userInitiated) { [line] in
            try NativeEditorRPC.sendRawLine(line, port: port, timeout: timeout + 5)
        }.value
        return try NativeEditorRPC.decodeReply(reply)
    }

    /// One command, on the document in front.
    private func run(_ command: String, _ params: [String: Any] = [:], timeout: TimeInterval = 30) async throws -> Any {
        try await rpc("engine.execute", ["command": command, "params": params], timeout: timeout)
    }

    /// One command on the open design's own document, named by its file: the Designer has tabs of its own, and the
    /// person may have another in front (a new file, one they opened).
    private func onDesign(_ command: String, _ params: [String: Any] = [:], timeout: TimeInterval = 30) async throws -> Any {
        guard let doc = activeDoc else { throw NativeEditorRPCError.remoteError("No design is open in the Designer.") }
        return try await rpc("engine.execute", ["command": command, "params": params, "document": doc.path], timeout: timeout)
    }

    /// The open design's own document among the Designer's ("doc.list"), by its file; nil when its tab was closed.
    nonisolated static func entry(of doc: URL, in docs: [[String: Any]]) -> [String: Any]? {
        let own = doc.standardizedFileURL.path
        return docs.first { ($0["path"] as? String).map { URL(fileURLWithPath: $0).standardizedFileURL.path } == own }
    }

    /// The engine refuses a dirty tab unless the user explicitly chose to discard it.
    private func closeTab(_ file: URL, discard: Bool = false) async throws {
        guard let docs = try await run("doc.list") as? [[String: Any]] else { throw NativeEditorRPCError.invalidResponse("No tab list") }
        guard let index = Self.entry(of: file, in: docs)?["index"] as? Int else { return }
        _ = try await run("file.close", ["index": index, "force": discard], timeout: 10)
        guard let remaining = try await run("doc.list") as? [[String: Any]], Self.entry(of: file, in: remaining) == nil else {
            throw NativeEditorRPCError.remoteError("The design is still open. Save its changes and try again.")
        }
    }

    private func hasEdits(_ file: URL) async throws -> Bool {
        guard let docs = try await run("doc.list") as? [[String: Any]] else { throw NativeEditorRPCError.invalidResponse("No tab list") }
        return Self.entry(of: file, in: docs)?["dirty"] as? Bool == true || Self.unsent(copyModified: Self.modified(file), sentModified: sentModified)
    }

    // MARK: Open

    /// The font files given to the running Designer, by their address: each once a run.
    private var loadedFonts = Set<String>()

    /// Hands the Designer the fonts a design may be set in, before the design opens: the app's own and the person's are
    /// files of the server, not fonts of this Mac, and words set in one would be drawn in another. One that does not
    /// load is logged and the design opens without it.
    private func loadFonts(_ fonts: [String], site: Site, progress: (Int, Int) -> Void) async {
        let missing = fonts.filter { !loadedFonts.contains($0) }
        // Overlap the network round trips, keeping only a few files in memory and registering faces in order.
        let batchSize = 4
        for start in stride(from: 0, to: missing.count, by: batchSize) {
            let batch = missing[start..<min(start + batchSize, missing.count)]
            let downloads = batch.map { address in Task { try await site.getData(address) } }
            for (index, download) in downloads.enumerated() {
                let address = missing[start + index]
                progress(start + index + 1, missing.count)
                do {
                    let bytes = try await download.value
                    _ = try await run("text.loadFont", ["data": bytes.base64EncodedString()], timeout: 60)
                    loadedFonts.insert(address)
                } catch {
                    AppLog.write("[native-designer] the font at \(address) was not loaded: \(error.localizedDescription)")
                }
            }
        }
    }

    // activeScope still belongs to the previous tab until this open succeeds.
    private func openingProgress(_ stage: String, designId: String, scope: String?, n: Int = 0, of: Int = 0) {
        guard let scope else { return }
        dispatchEvent?(["type": "opening", "designId": designId, "scope": scope, "stage": stage, "n": n, "of": of])
    }

    private func open(designId: String, script: DesignerScript?, fonts: [String], source: Double?, scope: String?) async -> [String: Any] {
        generation &+= 1
        let gen = generation
        let began = Date()
        func progress(_ stage: String, _ n: Int = 0, _ of: Int = 0) {
            guard generation == gen else { return }
            // one line a stage: the log then says where a slow opening waited
            if n <= 1 { AppLog.write("[native-designer] opening \(designId): \(stage)") }
            openingProgress(stage, designId: designId, scope: scope, n: n, of: of)
        }
        do {
            try ensureRunning()
            if let webView { view?.followAppearance(of: webView) }
            guard let site = await getSite?() else { throw SiteError.status(0) }
            // open here already: its changes stay as they are. Its tab is opened again if it was closed there, and
            // brought to the front if another was
            if activeDesignId == designId, activeBase == site.base, let doc = activeDoc {
                await pollOnce()
                if let docs = try? await run("doc.list", [:], timeout: 5) as? [[String: Any]], let index = Self.entry(of: doc, in: docs)?["index"] as? Int {
                    _ = try? await run("doc.switch", ["index": index])
                }
                webView?.editorOpen = true
                startPolling()
                emit(["type": "dirty", "designId": designId, "dirty": isDirty])
                return ["ok": true]
            }
            if activeDesignId != nil {
                progress("closing")
                try await closeDocument()
            }
            await loadFonts(fonts, site: site) { progress("fonts", $0, $1) }
            progress("checking")
            // the design as the server has it now, read for certain: a design whose document could not be asked about
            // is never rebuilt from its script over that document
            let answer = try await site.getData("/api/designs/\(designId)")
            guard let info = (try? JSONSerialization.jsonObject(with: answer)) as? [String: Any], info["id"] as? String == designId else {
                throw SiteError.status(0, "The server did not answer with the design.")
            }
            let folder = Self.workFolder(base: site.base, designId: designId, root: workRoot)
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            let kept = (info["native"] as? [String: Any])?["at"] as? Double
            let original = info["updatedAt"] as? Double

            let targetDoc = folder.appendingPathComponent(designerFileName(info["name"] as? String ?? ""))
            var doc = targetDoc
            var reusedWarm = false
            var warmDirty = false
            var openedAt = kept
            var openedSent: Date?
            var openedSource = original

            if let warmIndex = warmDocs.firstIndex(where: { $0.base == site.base && $0.designId == designId }) {
                let warm = warmDocs[warmIndex]
                guard let docs = try await run("doc.list", [:], timeout: 5) as? [[String: Any]] else {
                    throw NativeEditorRPCError.invalidResponse("No tab list")
                }
                if let tab = Self.entry(of: warm.doc, in: docs), let index = tab["index"] as? Int {
                    let dirtyTab = tab["dirty"] as? Bool == true || Self.unsent(copyModified: Self.modified(warm.doc), sentModified: warm.sentModified)
                    if dirtyTab || (kept != nil && warm.at == kept) {
                        if tab["active"] as? Bool != true {
                            _ = try await run("doc.switch", ["index": index])
                        }
                        warmDocs.remove(at: warmIndex)
                        doc = warm.doc
                        reusedWarm = true
                        warmDirty = dirtyTab
                        openedAt = dirtyTab ? warm.at : kept
                        openedSent = warm.sentModified
                        if !dirtyTab, let written = Self.modified(doc) {
                            Self.writeSent(Sent(modified: written.timeIntervalSince1970, at: kept), in: folder)
                        }
                    } else {
                        try await closeTab(warm.doc)
                        warmDocs.remove(at: warmIndex)
                    }
                } else {
                    warmDocs.remove(at: warmIndex)
                }
            }

            if !reusedWarm {
                func openClean(_ file: URL) async throws {
                    if let written = Self.modified(file) {
                        Self.writeSent(Sent(modified: written.timeIntervalSince1970, at: kept), in: folder)
                        openedSent = written
                    }
                    progress("canvas")
                    do {
                        _ = try await run("file.open", ["path": file.path], timeout: 120)
                    } catch {
                        Self.removeCleanFiles(in: folder)
                        throw error
                    }
                    openedAt = kept
                }
                if kept == nil, let source, source != original { throw NativeEditorRPCError.remoteError("This design changed. Open it again to convert the current version.") }
                let left = Self.unsentCopy(in: folder)
                let cached = left == nil ? Self.cachedCopy(in: folder, matching: kept) : nil
                await evictWarm(keeping: max(0, Self.maxWarmTabs - 1))
                if let left {
                    doc = left.copy
                    progress("canvas")
                    _ = try await run("file.open", ["path": doc.path], timeout: 120)
                    // the server's save this document started from. A copy left here says its own; one that never said, while
                    // the server has a document, started from none of them: its save is refused, and the person picks
                    openedAt = left.sent?.at ?? (kept == nil ? nil : 0)
                    openedSent = left.sent.map { Date(timeIntervalSince1970: $0.modified) }
                    openedSource = left.sent?.source
                } else if let cached {
                    doc = cached.standardizedFileURL != targetDoc.standardizedFileURL && rename(cached.path, targetDoc.path) == 0 ? targetDoc : cached
                    try await openClean(doc)
                } else if let kept {
                    Self.removeCleanFiles(in: folder)
                    progress("download")
                    let (downloaded, _) = try await site.download("/api/designs/\(designId)/native?v=\(Int64(kept))")
                    try? FileManager.default.removeItem(at: doc)
                    try FileManager.default.moveItem(at: downloaded, to: doc)
                    try await openClean(doc)
                } else if let script {
                    Self.removeCleanFiles(in: folder)
                    let pictures = folder.appendingPathComponent("pictures")
                    try FileManager.default.createDirectory(at: pictures, withIntermediateDirectories: true)
                    for (index, id) in script.pictures.enumerated() {
                        progress("pictures", index + 1, script.pictures.count)
                        let (downloaded, _) = try await site.download("/api/designs/\(designId)/pictures/\(id)")
                        try? FileManager.default.removeItem(at: pictures.appendingPathComponent(id))
                        try FileManager.default.moveItem(at: downloaded, to: pictures.appendingPathComponent(id))
                    }
                    progress("building")
                    _ = try await run("file.new", ["name": String(doc.deletingPathExtension().lastPathComponent)])
                    _ = try await run("command.batch", ["label": "Open design", "commands": designerSteps(script.steps, picturesIn: pictures)], timeout: 300)
                    _ = try await run("file.save", ["path": doc.path], timeout: 120)
                    Self.writeSent(Sent(modified: 0, at: nil, source: original), in: folder)
                    try? FileManager.default.removeItem(at: pictures)   // they are in the document now
                    openedAt = nil
                    openedSent = nil
                } else {
                    throw NSError(domain: "NativeDesignerBridge", code: 2, userInfo: [NSLocalizedDescriptionKey: "This design has no Designer document yet."])
                }
            }
            guard generation == gen else { return ["ok": false, "error": "Another design was opened."] }
            activeDesignId = designId
            activeBase = site.base
            activeDoc = doc
            activeAt = openedAt
            savedPage = (info["native"] as? [String: Any])?["page"] as? Int
            sentModified = openedSent
            sourceAt = openedSource
            let frames = (info["native"] as? [String: Any])?["frames"] as? [[String: Any]] ?? []
            savedFrameCount = frames.count
            // Old saves may have stale or missing previews, even when the stored frame list looks complete.
            needsRevision = kept != nil && (info["native"] as? [String: Any])?["revision"] == nil
            needsPictures = kept == nil || needsRevision || frames.contains { ($0["w"] as? Int ?? 0) == 0 }
            selection = nil
            lastSend = .distantPast
            lastSendFailed = false
            isDirty = warmDirty || Self.unsent(copyModified: Self.modified(doc), sentModified: sentModified)
            if !reusedWarm {
                _ = try? await run("view.zoomFit")
                pruneDiskCache()
            }
            webView?.editorOpen = true
            if let view, !view.isHidden { view.window?.makeFirstResponder(view) }
            startPolling()
            if isDirty { emit(["type": "dirty", "designId": designId, "dirty": true]) }
            AppLog.write("[native-designer] opened \(designId) in \(Int(Date().timeIntervalSince(began))) s")
            return ["ok": true]
        } catch {
            if generation == gen, webView?.editorView === view { webView?.editorOpen = activeDesignId != nil }
            AppLog.write("[native-designer] open failed: \(error.localizedDescription)")
            return ["ok": false, "error": error.localizedDescription]
        }
    }

    // MARK: Save

    /// The document saved to its working copy and sent to the server; with `frames`, each of its frames drawn and sent
    /// as a picture too. Drawing them holds the Designer for a moment, so a save while designing leaves them out.
    func save(frames: Bool) async -> [String: Any] {
        await acquire()
        defer { release() }
        return await saveNow(frames: frames, currentPage: frames)
    }

    /// When the document was last sent, or tried: a large one is not sent at every change.
    private var lastSend = Date.distantPast
    private var lastSendFailed = false

    /// Whether a save made while designing also sends the document to the server now. Its working copy on this Mac is
    /// written every time; a small document is sent every time too. A large one (photos in it) goes whole at each
    /// send, so it is sent at most once a minute, and after a send that failed not before a quarter of one.
    /// shortcut: the whole document at every send; send only what changed when designs outgrow a minute's wait.
    nonisolated static func sendsNow(bytes: Int, sinceLast: TimeInterval, lastFailed: Bool) -> Bool {
        if lastFailed { return sinceLast >= 15 }
        return bytes <= 5_000_000 || sinceLast >= 60
    }

    private func saveNow(frames: Bool, currentPage: Bool = false, replacing: (at: Double, source: Double?)? = nil,
                         only: Set<Int>? = nil, forceSend: Bool = false, exportRun: UInt64? = nil) async -> [String: Any] {
        guard isRunning, let designId = activeDesignId, let base = activeBase, let doc = activeDoc else {
            return ["ok": false, "error": "No design is open in the Designer."]
        }
        let gen = generation
        do {
            // Keep a durable copy even when the server changed or went away.
            let docs = try await run("doc.list") as? [[String: Any]] ?? []
            if Self.entry(of: doc, in: docs)?["dirty"] as? Bool != false {
                _ = try await onDesign("file.save", [:], timeout: 120)
            }
            guard let written = Self.modified(doc) else { throw NativeEditorRPCError.remoteError("The working copy could not be read.") }
            let changed = Self.unsent(copyModified: written, sentModified: sentModified)
            // Preserve "Set as opening page" in the file. Ask for the visible page's slides
            // separately, even when the only action since the last export was a page switch.
            var page: Int?
            if currentPage || changed {
                guard let pages = try await onDesign("page.list") as? [[String: Any]],
                      let selected = pages.first(where: { $0["current"] as? Bool == true })?["id"] as? Int else {
                    throw NativeEditorRPCError.remoteError("Could not read the current Designer page.")
                }
                if pages.count > 1 { page = selected }
            }
            let sendDocument = changed || replacing != nil || needsRevision || (currentPage && page != savedPage)
            if changed { needsPictures = true }
            if !sendDocument && !(frames && needsPictures) {
                await pollOnce(tell: true)
                return ["ok": true, "at": activeAt ?? 0]
            }
            let size = (try? doc.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
            guard frames || forceSend || Self.sendsNow(bytes: size, sinceLast: Date().timeIntervalSince(lastSend), lastFailed: lastSendFailed) else {
                await pollOnce(tell: true)
                return ["ok": true, "sent": false]
            }
            guard let site = await getSite?(), site.base == base else {
                throw NativeEditorRPCError.remoteError("The server changed. Open the design again before saving.")
            }
            var native: [String: Any]
            if sendDocument {
                lastSend = Date()
                lastSendFailed = true
                let bytes = try await Task.detached { try Data(contentsOf: doc) }.value
                guard Self.modified(doc) == written else { throw NativeEditorRPCError.remoteError("The design changed while saving. Trying again.") }
                let since = Int64(replacing?.at ?? activeAt ?? 0)
                let source = since == 0 ? "&source=\(Int64(replacing?.source ?? sourceAt ?? 0))" : ""
                let selected = page.map { "&page=\($0)" } ?? ""
                let saved = try await site.putBytes("/api/designs/\(designId)/native?since=\(since)\(source)\(selected)", bytes)
                guard let info = try JSONSerialization.jsonObject(with: saved) as? [String: Any],
                      let kept = info["native"] as? [String: Any], let at = kept["at"] as? Double, generation == gen else {
                    throw NativeEditorRPCError.remoteError("The save was not confirmed.")
                }
                native = kept
                lastSendFailed = false
                activeAt = at
                savedPage = kept["page"] as? Int
                sentModified = written
                Self.writeSent(Sent(modified: written.timeIntervalSince1970, at: at), in: doc.deletingLastPathComponent())
                if currentPage && savedPage != page {
                    throw NativeEditorRPCError.remoteError("Update the server to export the selected Designer page.")
                }
            } else {
                let bytes = try await site.getData("/api/designs/\(designId)")
                guard let info = try JSONSerialization.jsonObject(with: bytes) as? [String: Any],
                      let kept = info["native"] as? [String: Any], kept["at"] as? Double == activeAt else { throw SiteError.status(409) }
                native = kept
            }
            guard let slides = native["frames"] as? [[String: Any]], let revision = native["revision"] as? String, isValidDesignID(revision) else {
                throw NativeEditorRPCError.remoteError("Update this server to save Designer pictures.")
            }
            needsRevision = false
            savedFrameCount = slides.count
            needsPictures = slides.contains { ($0["w"] as? Int ?? 0) == 0 }
            if frames && needsPictures {
                let folder = doc.deletingLastPathComponent().appendingPathComponent("frames")
                try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
                defer { try? FileManager.default.removeItem(at: folder) }
                // A frame that moves says so with its picture. A Designer that cannot tell still saves the pictures.
                let missing = slides.enumerated().filter { ($0.element["w"] as? Int ?? 0) == 0 }
                let wanted = missing.filter { item in only.map { $0.contains(item.element["id"] as? Int ?? -1) } ?? true }
                let (moves, posters) = (try? await moving(doc, ids: wanted.compactMap { $0.element["id"] as? Int })) ?? ([:], [])
                for (index, item) in wanted.enumerated() {
                    if let exportRun {
                        guard exportRun == videoRun else {
                            if sendDocument || index > 0 {
                                emit(["type": "saved", "designId": designId, "frames": slides.count, "pending": needsPictures, "at": activeAt ?? 0])
                            }
                            await pollOnce(tell: true)
                            return ["ok": false, "error": "Export stopped"]
                        }
                        emit(["type": "export-progress", "designId": designId, "stage": "slides", "n": index + 1, "of": wanted.count])
                    }
                    let (n, slide) = item
                    guard let id = slide["id"] as? Int else { throw NativeEditorRPCError.remoteError("Reopen the document to update its slides.") }
                    let file = folder.appendingPathComponent("\(revision)-\(n).png")
                    let poster = !posters.contains(id) ? nil : try await rpc("designer.poster", [
                        "document": doc.path, "frame": id, "path": file.path
                    ], timeout: 120) as? [String: Any]
                    if poster?["drawn"] as? Bool != true {
                        _ = try await onDesign("file.export", ["ids": [id], "format": "png", "path": file.path], timeout: 120)
                    }
                    // The user can edit during the network calls. Never attach such an edit to the older revision.
                    guard generation == gen, !(try await hasEdits(doc)) else {
                        throw NativeEditorRPCError.remoteError("The design changed while drawing its frames. Save again to finish the export.")
                    }
                    let png = try await Task.detached { try Data(contentsOf: file) }.value
                    let ms = moves[id].map { "&ms=\($0)" } ?? ""
                    _ = try await site.putBytes("/api/designs/\(designId)/native/frames/\(n)?revision=\(revision)\(ms)", png)
                }
                needsPictures = wanted.count < missing.count
            }
            emit(["type": "saved", "designId": designId, "frames": slides.count, "pending": needsPictures, "at": activeAt ?? 0])
            await pollOnce(tell: true)
            return ["ok": true, "frames": slides.count, "at": activeAt ?? 0]
        } catch SiteError.status(409, _) {
            emit(["type": "save_error", "designId": designId, "changed": true])
            return ["ok": false, "changed": true, "error": "This design was changed somewhere else since it was opened here."]
        } catch {
            emit(["type": "save_error", "designId": designId, "error": error.localizedDescription])
            await pollOnce(tell: true)
            return ["ok": false, "error": error.localizedDescription]
        }
    }

    // MARK: Videos

    /// Moves when the page leaves, reloads or opens another design: a video still being drawn is no longer wanted.
    private var videoRun: UInt64 = 0
    private var exporting = false
    private var stoppedExports: UInt64 = 0

    /// Which of these frames of the saved working copy move (video, animation or narration), and how
    /// many milliseconds each plays.
    private func moving(_ doc: URL, ids: [Int]) async throws -> ([Int: Int], Set<Int>) {
        if ids.isEmpty { return ([:], []) }
        let answer = try await rpc("designer.moving", ["document": doc.path, "ids": ids], timeout: 120) as? [String: Any]
        guard let frames = answer?["frames"] as? [[String: Any]] else { throw NativeEditorRPCError.invalidResponse("No frame list") }
        let posters = Set(frames.compactMap { $0["poster"] is Int ? $0["id"] as? Int : nil })
        return (Self.lengths(frames), posters)
    }

    /// The Designer's `designer.moving` answer by frame: its id to how long it plays. A row without both is left out.
    nonisolated static func lengths(_ frames: [[String: Any]]) -> [Int: Int] {
        var lengths: [Int: Int] = [:]
        for frame in frames {
            if let id = frame["id"] as? Int, let ms = frame["ms"] as? Int, ms > 0 { lengths[id] = ms }
        }
        return lengths
    }

    /// The server keeps the version with each video across computers and working copies.
    /// Check older videos for missing sound before spending minutes drawing them again.
    nonisolated static func videoRequests(_ slides: [[String: Any]], only: Set<Int>? = nil) -> (missing: [Int], legacy: [Int]) {
        var missing: [Int] = [], legacy: [Int] = []
        for slide in slides {
            guard let id = slide["id"] as? Int, only?.contains(id) ?? true else { continue }
            if slide["video"] as? Bool != true { missing.append(id) }
            else if (slide["videoVersion"] as? Int ?? 0) < 1 { legacy.append(id) }
        }
        return (missing, legacy)
    }

    /// Each frame that moves, drawn as an MP4 and sent beside its picture, for the save the server has. The Designer
    /// reads the working copy once and draws them one after another on a thread of its own (a minute of video takes
    /// minutes); it is asked how far it is, so the page can say. The person may keep the window, but an edit ends it:
    /// the videos would be of an older design.
    private func drawVideos(only: Set<Int>? = nil) async -> [String: Any] {
        guard isRunning, let designId = activeDesignId, let base = activeBase, let doc = activeDoc else {
            return ["ok": false, "error": "No design is open in the Designer."]
        }
        let (gen, run) = (generation, videoRun)
        do {
            guard let site = await getSite?(), site.base == base else {
                throw NativeEditorRPCError.remoteError("The server changed. Open the design again before exporting.")
            }
            let bytes = try await site.getData("/api/designs/\(designId)")
            guard videoRun == run else { return ["ok": false, "error": "Export stopped"] }
            guard let info = try JSONSerialization.jsonObject(with: bytes) as? [String: Any], let native = info["native"] as? [String: Any],
                  native["at"] as? Double == activeAt, let slides = native["frames"] as? [[String: Any]],
                  let revision = native["revision"] as? String, isValidDesignID(revision), !(try await hasEdits(doc)) else { throw SiteError.status(409) }
            let requests = Self.videoRequests(slides, only: only)
            var ids = requests.missing
            if !requests.legacy.isEmpty {
                let answer = try await rpc("designer.moving", ["document": doc.path, "ids": requests.legacy, "checkAudio": true], timeout: 120) as? [String: Any]
                guard let rows = answer?["frames"] as? [[String: Any]] else { throw NativeEditorRPCError.invalidResponse("No frame list") }
                ids += rows.compactMap { $0["audio"] as? Bool == true ? $0["id"] as? Int : nil }
                guard videoRun == run else { return ["ok": false, "error": "Export stopped"] }
                guard generation == gen, activeDoc == doc, !(try await hasEdits(doc)) else { throw SiteError.status(409) }
            }
            guard !ids.isEmpty else { return ["ok": true, "videos": 0] }
            // a folder of this save's own: what an earlier export left of another save is never taken for this one
            let folder = doc.deletingLastPathComponent().appendingPathComponent("videos-\(revision)")
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            defer { try? FileManager.default.removeItem(at: folder) }
            let ask: [String: Any] = ["document": doc.path, "ids": ids, "folder": folder.path]
            var drawn: [[String: Any]] = []
            do {
                while true {
                    guard let state = try await rpc("designer.video", ask) as? [String: Any] else { throw NativeEditorRPCError.invalidResponse("No video state") }
                    if state["done"] as? Bool == true {
                        drawn = state["videos"] as? [[String: Any]] ?? []
                        break
                    }
                    // nothing is said of a design whose frames all stand still
                    if let of = state["videos"] as? Int, of > 0 {
                        emit(["type": "video", "designId": designId, "n": max(1, state["video"] as? Int ?? 1), "of": of,
                              "drawn": state["drawn"] as? Int ?? 0, "frames": state["of"] as? Int ?? 0])
                    }
                    try await Task.sleep(for: .milliseconds(400))
                    guard generation == gen, videoRun == run, !(try await hasEdits(doc)) else {
                        throw NativeEditorRPCError.remoteError("The design changed while its video was drawn. Export again.")
                    }
                }
            } catch {
                _ = try? await rpc("designer.video", ["folder": folder.path, "stop": true])
                throw error
            }
            for (index, video) in drawn.enumerated() {
                guard videoRun == run else { return ["ok": false, "error": "Export stopped"] }
                if exporting {
                    emit(["type": "export-progress", "designId": designId, "stage": "upload", "n": index + 1, "of": drawn.count])
                }
                guard let id = video["id"] as? Int, let path = video["path"] as? String,
                      let n = slides.firstIndex(where: { $0["id"] as? Int == id }) else { continue }
                let mp4 = try await Task.detached { try Data(contentsOf: URL(fileURLWithPath: path)) }.value
                guard videoRun == run else { return ["ok": false, "error": "Export stopped"] }
                guard generation == gen, activeDoc == doc, !(try await hasEdits(doc)) else { throw SiteError.status(409) }
                let version = video["audio"] is Bool ? "&videoVersion=1" : ""
                _ = try await site.putBytes("/api/designs/\(designId)/native/frames/\(n)/video?revision=\(revision)\(version)", mp4)
            }
            guard videoRun == run else { return ["ok": false, "error": "Export stopped"] }
            guard generation == gen, activeDoc == doc, native["at"] as? Double == activeAt else { throw SiteError.status(409) }
            return ["ok": true, "videos": drawn.count]
        } catch SiteError.status(409, _) {
            return ["ok": false, "changed": true, "error": "The design changed. Export again to get the new slides."]
        } catch {
            AppLog.write("[native-designer] drawing videos failed: \(error.localizedDescription)")
            return ["ok": false, "error": error.localizedDescription]
        }
    }

    // MARK: Close

    private func parkWarm(_ entry: WarmDoc) {
        warmDocs.removeAll { $0.base == entry.base && $0.designId == entry.designId }
        warmDocs.append(entry)
    }

    private func closeWarmTab(_ entry: WarmDoc) async -> Bool {
        guard let docs = try? await run("doc.list", [:], timeout: 5) as? [[String: Any]] else { return false }
        guard let tab = Self.entry(of: entry.doc, in: docs) else { return true }
        do {
            // If the user edited a parked tab directly in Designer, save it to disk before closing
            // so unsentCopy recovers it on the next open.
            if tab["dirty"] as? Bool == true {
                _ = try await rpc("engine.execute", ["command": "file.save", "params": [:], "document": entry.doc.path], timeout: 120)
            }
            try await closeTab(entry.doc)
            return true
        } catch {
            AppLog.write("[native-designer] could not close cached tab \(entry.designId): \(error.localizedDescription)")
            return false
        }
    }

    @discardableResult
    private func evictWarm(keeping limit: Int) async -> Bool {
        var evicted = false
        var index = 0
        while warmDocs.count > limit && index < warmDocs.count {
            if await closeWarmTab(warmDocs[index]) {
                warmDocs.remove(at: index)
                evicted = true
            } else {
                index += 1
            }
        }
        return evicted
    }

    private func pruneDiskCache() {
        var keep = Set(warmDocs.map { $0.doc.deletingLastPathComponent() })
        if let activeDoc { keep.insert(activeDoc.deletingLastPathComponent()) }
        Self.pruneDiskCache(in: workRoot, keeping: keep)
    }

    @discardableResult
    private func closeDocument() async throws -> String? {
        guard let doc = activeDoc else { return nil }
        var warning: String?
        var shouldPrune = false
        stopPolling()
        do {
            // A quick save can be clean and still owe every picture. On navigation, finish that work
            // even if no dirty event has reached the page yet.
            let saved = await saveNow(frames: true)
            let docs = try await run("doc.list") as? [[String: Any]] ?? []
            let tab = Self.entry(of: doc, in: docs)
            if tab?["dirty"] as? Bool == true {
                _ = try await onDesign("file.save", [:], timeout: 120)
            }
            guard let written = Self.modified(doc) else { throw NativeEditorRPCError.remoteError("The working copy is missing.") }
            let hasUnsent = Self.unsent(copyModified: written, sentModified: sentModified)
            if !hasUnsent, saved["ok"] as? Bool == true, let at = activeAt, let sentModified, tab != nil,
               let designId = activeDesignId, let base = activeBase {
                parkWarm(WarmDoc(base: base, designId: designId, doc: doc, at: at, sentModified: sentModified))
                shouldPrune = await evictWarm(keeping: Self.maxWarmTabs)
            } else {
                try await closeTab(doc)
                shouldPrune = true
                if hasUnsent {
                    warning = "Your edits are saved on this Mac. Reopen the design to send them to the server."
                } else if saved["ok"] as? Bool != true {
                    warning = "The document is saved. Reopen the design to finish drawing its slides."
                }
            }
        } catch {
            isDirty = true
            startPolling()
            throw error
        }
        activeDesignId = nil
        activeScope = nil
        activeBase = nil
        activeDoc = nil
        activeAt = nil
        savedPage = nil
        sentModified = nil
        isDirty = false
        needsPictures = false
        needsRevision = false
        if shouldPrune { pruneDiskCache() }
        return warning
    }

    /// Download and open the replacement before releasing the working copy. Only an explicit
    /// choice may discard edits. An automatic refresh checks again after each slow operation.
    private func reload(discard: Bool, expected: Double?) async -> [String: Any] {
        guard let id = activeDesignId, let old = activeDoc, let site = await getSite?(), site.base == activeBase else {
            return ["ok": false, "error": "Open the design again before reloading."]
        }
        let folder = old.deletingLastPathComponent()
        let next = folder.appendingPathComponent("Design-\(UUID().uuidString).figcraft")
        let conflict: [String: Any] = ["ok": false, "changed": true, "error": "This design has local changes."]
        do {
            if !discard, try await hasEdits(old) { return conflict }
            let data = try await site.getData("/api/designs/\(id)")
            guard let info = try JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let native = info["native"] as? [String: Any], let at = native["at"] as? Double else { throw SiteError.status(404) }
            if let expected, expected != at { return conflict }
            let (downloaded, _) = try await site.download("/api/designs/\(id)/native?v=\(Int64(at))")
            try FileManager.default.moveItem(at: downloaded, to: next)
            guard let written = Self.modified(next) else { throw SiteError.status(0, "The new copy could not be read.") }
            _ = try await run("file.open", ["path": next.path], timeout: 120)
            if !discard, try await hasEdits(old) {
                try await closeTab(next)
                try? FileManager.default.removeItem(at: next)
                return conflict
            }
            try await closeTab(old, discard: discard)
            activeDoc = next
            activeAt = at
            savedPage = native["page"] as? Int
            sentModified = written
            isDirty = false
            selection = nil
            needsRevision = native["revision"] == nil
            savedFrameCount = (native["frames"] as? [[String: Any]])?.count ?? 0
            needsPictures = needsRevision || ((native["frames"] as? [[String: Any]]) ?? []).contains { ($0["w"] as? Int ?? 0) == 0 }
            Self.writeSent(Sent(modified: written.timeIntervalSince1970, at: at), in: folder)
            try? FileManager.default.removeItem(at: old)
            await pollOnce(tell: true)
            return ["ok": true, "at": at]
        } catch {
            try? await closeTab(next)
            try? FileManager.default.removeItem(at: next)
            await pollOnce(tell: true)
            return ["ok": false, "error": error.localizedDescription]
        }
    }

    func close() async {
        await acquire()
        defer { release() }
        _ = await closeNow()
    }

    private func closeNow() async -> [String: Any] {
        let closed = activeDesignId
        if webView?.editorView === view { webView?.editorOpen = false }
        let warning: String?
        do {
            warning = try await closeDocument()
        } catch {
            if let closed { emit(["type": "save_error", "designId": closed, "error": error.localizedDescription]) }
            return ["ok": false, "error": error.localizedDescription]
        }
        generation &+= 1
        if let closed { emit(["type": "closed", "designId": closed]) }
        if isRunning { scheduleUnload() }
        if let warning { return ["ok": false, "error": warning] }
        return ["ok": true]
    }

    /// The one-second poll can be behind the last keystroke. Ask the engine itself before
    /// quitting, including any independent files the user opened in its other tabs.
    func readyToQuit() async -> Bool {
        await acquire()
        defer { release() }
        guard isRunning else { return true }
        if activeDoc != nil {
            let result = await saveNow(frames: true)
            if result["ok"] as? Bool != true { return false }
        }
        return await tabsClean()
    }

    private func tabsClean() async -> Bool {
        guard let docs = try? await run("doc.list", [:], timeout: 5) as? [[String: Any]] else { return false }
        return docs.allSatisfy { $0["dirty"] as? Bool == false }
    }

    private func scheduleUnload() {
        unloadTask?.cancel()
        let at = generation
        unloadTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: Self.unloadAfter)
            guard let self, !Task.isCancelled, self.generation == at, self.activeDesignId == nil else { return }
            guard await self.tabsClean(), !Task.isCancelled, !self.busy, self.generation == at,
                  let view = self.view, view.destroy() else { return }
            if self.webView?.editorView === view { self.webView?.editorView = nil }
            self.view = nil
            self.controlPort = nil
            self.controlToken = nil
            self.loadedFonts = []
            self.warmDocs = []
            AppLog.write("[native-designer] unloaded after \(Self.unloadAfter) closed")
        }
    }

    /// The app quits: the Designer goes with it. What was not sent stays in its working copy for the next open.
    func terminateSynchronously() {
        generation &+= 1
        unloadTask?.cancel()
        unloadTask = nil
        stopPolling()
        if webView?.editorView === view {
            webView?.editorOpen = false
            webView?.editorView = nil
        }
        view?.destroy()
        view = nil
        controlPort = nil
        controlToken = nil
        loadedFonts = []
        warmDocs = []
        activeDesignId = nil
        activeBase = nil
        activeDoc = nil
    }

    // MARK: Whether it has changes

    private func startPolling() {
        guard pollTask == nil else { return }
        pollTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(1))
                guard let self, !Task.isCancelled else { return }
                guard !self.busy else { continue }
                await self.acquire()
                await self.pollOnce()
                self.release()
            }
        }
    }

    private func stopPolling() {
        pollTask?.cancel()
        pollTask = nil
    }

    /// Reads whether the open design has changes the server does not have, and tells the page when that changed (with
    /// `tell`, either way): changes the Designer has not saved, or a working copy saved after the one last sent. A
    /// design whose tab was closed in the Designer is opened there again, from its working copy.
    func pollOnce(tell: Bool = false) async {
        guard let designId = activeDesignId, let doc = activeDoc else { return }
        guard let docs = try? await run("doc.list", [:], timeout: 5) as? [[String: Any]] else {
            if tell, activeDesignId == designId, activeDoc == doc {
                selection = nil
                isDirty = true
                emit(["type": "dirty", "designId": designId, "dirty": true])
            }
            return
        }
        let own = Self.entry(of: doc, in: docs)
        if own == nil {
            do {
                _ = try await run("file.open", ["path": doc.path], timeout: 120)
            } catch {
                AppLog.write("[native-designer] the design's document could not be opened again: \(error.localizedDescription)")
            }
        }
        if own?["active"] as? Bool == true,
           let info = try? await rpc("document.inspect", ["depth": 0, "fields": ["name"], "document": doc.path], timeout: 5) as? [String: Any] {
            guard activeDesignId == designId, activeDoc == doc else { return }
            // The working copy already knows about a clip while its saved preview is still a PNG.
            if let summary = view?.designerExport { showExport(summary, tell: tell) }
            let picked = info["selection"] as? [Int] ?? []
            if picked != selection || tell {
                selection = picked
                emit(["type": "selection", "designId": designId, "ids": picked])
            }
        } else if selection != nil {
            selection = nil
            emit(["type": "selection", "designId": designId, "ids": []])
        }
        let dirty = own?["dirty"] as? Bool == true || Self.unsent(copyModified: Self.modified(doc), sentModified: sentModified)
        guard activeDesignId == designId, tell || dirty != isDirty else { return }
        isDirty = dirty
        emit(["type": "dirty", "designId": designId, "dirty": dirty])
    }

    /// Selection changes update the button on the next paint, even during a preview upload.
    private func showExport(_ summary: EditorFrame.DesignerExport, tell: Bool = false) {
        guard let id = activeDesignId, summary.path == activeDoc?.path, summary != exportSummary || tell else { return }
        exportSummary = summary
        var event: [String: Any] = ["type": "export", "designId": id, "frames": summary.frames, "videos": summary.videos]
        if let ids = summary.selected {
            event["selected"] = ids
            event["selectedVideos"] = summary.selectedVideos
        }
        emit(event)
    }

    private func emit(_ detail: [String: Any]) {
        var event = detail
        if let activeScope { event["scope"] = activeScope }
        dispatchEvent?(event)
    }
}
