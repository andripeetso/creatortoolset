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
    /// `frames`: each frame is also drawn and sent as a picture (slower: when the page leaves, and before an export).
    /// `over`: also over a document saved on the server by someone else since this one was opened ("Keep mine").
    case save(frames: Bool, over: Bool)
    /// Takes the server's document in place of the one open here, whose unsaved changes go.
    case reload
    case close
}

func isNativeDesignerAsk(_ ask: String) -> Bool {
    switch ask {
    case "native-designer:status", "native-designer:save", "native-designer:save-quick", "native-designer:save-over",
         "native-designer:reload", "native-designer:close": return true
    default: return ["open", "viewport"].contains { ask.hasPrefix("native-designer:\($0):") }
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

func nativeDesignerAsk(_ ask: String) -> NativeDesignerAsk? {
    switch ask {
    case "native-designer:status": return .status
    case "native-designer:save": return .save(frames: true, over: false)
    case "native-designer:save-quick": return .save(frames: false, over: false)
    case "native-designer:save-over": return .save(frames: true, over: true)
    case "native-designer:reload": return .reload
    case "native-designer:close": return .close
    default: break
    }
    func json(_ prefix: String) -> [String: Any]? {
        guard ask.hasPrefix(prefix) else { return nil }
        return (try? JSONSerialization.jsonObject(with: Data(ask.dropFirst(prefix.count).utf8))) as? [String: Any]
    }
    if let body = json("native-designer:viewport:") { return EditorViewport(body).map(NativeDesignerAsk.viewport) }
    if let body = json("native-designer:open:") {
        guard let id = body["designId"] as? String, isValidDesignID(id),
              let rect = (body["rect"] as? [String: Any]).flatMap(EditorViewport.init) else { return nil }
        // an address that is no font's is left out, never fetched
        let fonts = (body["fonts"] as? [String] ?? []).filter(isValidDesignerFont)
        guard let made = body["script"] as? [String: Any] else { return .open(designId: id, rect: rect, script: nil, fonts: fonts) }
        guard let steps = made["steps"] as? [[String: Any]], let pictures = made["pictures"] as? [String],
              pictures.allSatisfy(isValidDesignPicture) else { return nil }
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

/// The frames of the page that shows, from the Designer's "document.inspect" answer: what a carousel's slides are.
func designerFrames(_ document: [String: Any]) -> [(id: Int, name: String)] {
    let pages = document["pages"] as? [[String: Any]] ?? []
    let current = document["currentPage"] as? Int
    let page = pages.first { $0["id"] as? Int == current } ?? pages.first
    return (page?["children"] as? [[String: Any]] ?? []).compactMap { layer in
        guard layer["type"] as? String == "FRAME", let id = layer["id"] as? Int else { return nil }
        return (id, layer["name"] as? String ?? "")
    }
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
    /// When the working copy was last written, as of the document last sent to the server (or fetched from it): one
    /// written since holds a save the server does not have (⌘S in the Designer saves there). nil: nothing sent yet.
    private var sentModified: Date?
    /// It has changes that are not on the server.
    private(set) var isDirty = false
    /// Moves with every open and close: what an earlier one was still waiting for is no longer wanted.
    private var generation: UInt64 = 0
    private var pollTask: Task<Void, Never>?
    private var unloadTask: Task<Void, Never>?
    /// One save at a time: a second asked meanwhile waits for the first and then runs.
    private var saving: Task<[String: Any], Never>?

    var isRunning: Bool { controlPort != nil && controlToken != nil }

    /// Most frames kept as pictures (DESIGN_LIMITS.nativeFrames, contracts/design.ts).
    nonisolated static let maxFrames = 60
    /// How long a closed Designer stays loaded: reopening within it is instant, after it the memory goes back.
    nonisolated static let unloadAfter: Duration = .seconds(300)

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
    }

    nonisolated static func sentFile(in folder: URL) -> URL { folder.appendingPathComponent("sent.json") }

    nonisolated static func writeSent(_ sent: Sent, in folder: URL) {
        guard let data = try? JSONEncoder().encode(sent) else { return }
        try? data.write(to: sentFile(in: folder), options: .atomic)
    }

    /// A working copy left in `folder` that holds a save the server does not have, with what was last sent of it: one
    /// written after that, or never sent at all (a design rebuilt here whose first save never arrived). A copy the
    /// server has all of is taken away: the server's is fetched again.
    nonisolated static func unsentCopy(in folder: URL) -> (copy: URL, sent: Sent?)? {
        let files = (try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: [.contentModificationDateKey])) ?? []
        guard let copy = files.first(where: { $0.pathExtension == "figcraft" }) else { return nil }
        let sent = (try? Data(contentsOf: sentFile(in: folder))).flatMap { try? JSONDecoder().decode(Sent.self, from: $0) }
        // a copy whose time cannot be read is kept: never thrown away on a guess
        let written = modified(copy)
        if written == nil || unsent(copyModified: written, sentModified: sent.map { Date(timeIntervalSince1970: $0.modified) }) { return (copy, sent) }
        try? FileManager.default.removeItem(at: copy)
        try? FileManager.default.removeItem(at: sentFile(in: folder))
        return nil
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

    func handleAsk(_ rawAsk: String) async -> [String: Any] {
        guard let ask = nativeDesignerAsk(rawAsk) else { return ["ok": false, "error": "Invalid Designer request."] }
        switch ask {
        case .status:
            return statusReply()
        case .open(let designId, let rect, let script, let fonts):
            webView?.editorViewport = rect   // in place before it is shown
            return await open(designId: designId, script: script, fonts: fonts)
        case .viewport(let viewport):
            if webView?.editorView === view { webView?.editorViewport = viewport }
            return ["ok": true]
        case .save(let frames, let over):
            return await save(frames: frames, over: over)
        case .reload:
            return await reload()
        case .close:
            await close()
            return ["ok": true]
        }
    }

    func statusReply() -> [String: Any] {
        ["available": FilmcraftEmbed.designer != nil, "running": isRunning, "open": activeDesignId != nil,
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
            try made.start(port: port, token: token, dataDir: "designer")
        } catch {
            webView?.editorView = nil
            throw error
        }
        view = made
        controlPort = port
        controlToken = token
        AppLog.write("[native-designer] started in the window, control server on 127.0.0.1:\(port)")
    }

    /// One request to the Designer.
    private func rpc(_ method: String, _ params: [String: Any] = [:], timeout: TimeInterval = 30) async throws -> Any {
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

    /// Its document taken out of the Designer, whatever it has not saved with it.
    private func closeTab() async {
        guard let doc = activeDoc, let docs = try? await run("doc.list", [:], timeout: 5) as? [[String: Any]],
              let index = Self.entry(of: doc, in: docs)?["index"] as? Int else { return }
        _ = try? await run("file.close", ["index": index, "force": true], timeout: 10)
    }

    // MARK: Open

    /// The font files given to the running Designer, by their address: each once a run.
    private var loadedFonts = Set<String>()

    /// Hands the Designer the fonts a design may be set in, before the design opens: the app's own and the person's are
    /// files of the server, not fonts of this Mac, and words set in one would be drawn in another. One that does not
    /// load is logged and the design opens without it.
    private func loadFonts(_ fonts: [String], site: Site) async {
        for address in fonts where !loadedFonts.contains(address) {
            do {
                let bytes = try await site.getData(address)
                _ = try await run("text.loadFont", ["data": bytes.base64EncodedString()], timeout: 60)
                loadedFonts.insert(address)
            } catch {
                AppLog.write("[native-designer] the font at \(address) was not loaded: \(error.localizedDescription)")
            }
        }
    }

    private func open(designId: String, script: DesignerScript?, fonts: [String] = []) async -> [String: Any] {
        generation &+= 1
        let gen = generation
        do {
            try ensureRunning()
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
                return ["ok": true]
            }
            if activeDesignId != nil { await closeDocument() }
            await loadFonts(fonts, site: site)
            // the design as the server has it now, read for certain: a design whose document could not be asked about
            // is never rebuilt from its script over that document
            let answer = try await site.getData("/api/designs/\(designId)")
            guard let info = (try? JSONSerialization.jsonObject(with: answer)) as? [String: Any], info["id"] as? String == designId else {
                throw SiteError.status(0, "The server did not answer with the design.")
            }
            let folder = Self.workFolder(base: site.base, designId: designId, root: workRoot)
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            let kept = (info["native"] as? [String: Any])?["at"] as? Double
            let left = Self.unsentCopy(in: folder)
            let doc = left?.copy ?? folder.appendingPathComponent(designerFileName(info["name"] as? String ?? ""))
            if left != nil {
                _ = try await run("file.open", ["path": doc.path], timeout: 120)
            } else if kept != nil {
                let (downloaded, _) = try await site.download("/api/designs/\(designId)/native")
                try? FileManager.default.removeItem(at: doc)
                try FileManager.default.moveItem(at: downloaded, to: doc)
                if let written = Self.modified(doc) { Self.writeSent(Sent(modified: written.timeIntervalSince1970, at: kept), in: folder) }
                _ = try await run("file.open", ["path": doc.path], timeout: 120)
            } else if let script {
                let pictures = folder.appendingPathComponent("pictures")
                try FileManager.default.createDirectory(at: pictures, withIntermediateDirectories: true)
                for id in script.pictures {
                    let (downloaded, _) = try await site.download("/api/designs/\(designId)/pictures/\(id)")
                    try? FileManager.default.removeItem(at: pictures.appendingPathComponent(id))
                    try FileManager.default.moveItem(at: downloaded, to: pictures.appendingPathComponent(id))
                }
                _ = try await run("file.new", ["name": String(doc.deletingPathExtension().lastPathComponent)])
                _ = try await run("command.batch", ["label": "Open design", "commands": designerSteps(script.steps, picturesIn: pictures)], timeout: 300)
                _ = try await run("file.save", ["path": doc.path], timeout: 120)
                try? FileManager.default.removeItem(at: pictures)   // they are in the document now
            } else {
                throw NSError(domain: "NativeDesignerBridge", code: 2, userInfo: [NSLocalizedDescriptionKey: "This design has no Designer document yet."])
            }
            guard generation == gen else { return ["ok": false, "error": "Another design was opened."] }
            activeDesignId = designId
            activeBase = site.base
            activeDoc = doc
            // the server's save this document started from. A copy left here says its own; one that never said, while
            // the server has a document, started from none of them: its save is refused, and the person picks
            activeAt = left == nil ? kept : (left?.sent?.at ?? (kept == nil ? nil : 0))
            // a copy left here or a design just rebuilt is not on the server yet; one just fetched is
            sentModified = left != nil ? left?.sent.map { Date(timeIntervalSince1970: $0.modified) } : (kept == nil ? nil : Self.modified(doc))
            lastSend = .distantPast
            lastSendFailed = false
            isDirty = Self.unsent(copyModified: Self.modified(doc), sentModified: sentModified)
            let dark = NSApp?.effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            _ = try? await run(dark ? "view.themeDark" : "view.themeLight")
            _ = try? await run("view.zoomFit")
            webView?.editorOpen = true
            if let view, !view.isHidden { view.window?.makeFirstResponder(view) }
            startPolling()
            if isDirty { emit(["type": "dirty", "designId": designId, "dirty": true]) }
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
    func save(frames: Bool, over: Bool = false) async -> [String: Any] {
        if let running = saving { _ = await running.value }
        let task = Task { @MainActor in await self.saveNow(frames: frames, over: over) }
        saving = task
        let answer = await task.value
        if saving == task { saving = nil }
        return answer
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

    private func saveNow(frames: Bool, over: Bool) async -> [String: Any] {
        guard isRunning, let designId = activeDesignId, let base = activeBase, let doc = activeDoc else {
            return ["ok": false, "error": "No design is open in the Designer."]
        }
        let gen = generation
        do {
            guard let site = await getSite?(), site.base == base else {
                throw NSError(domain: "NativeDesignerBridge", code: 3, userInfo: [NSLocalizedDescriptionKey: "The server changed: open the design again before saving."])
            }
            // the working copy first, when the Designer has something it has not written: what is on this Mac
            // outlives a crash, whatever becomes of the send
            let docs = try await run("doc.list", [:], timeout: 5) as? [[String: Any]] ?? []
            if Self.entry(of: doc, in: docs)?["dirty"] as? Bool != false { _ = try await onDesign("file.save", [:], timeout: 120) }
            let written = Self.modified(doc)
            let size = ((try? doc.resourceValues(forKeys: [.fileSizeKey]))?.fileSize) ?? 0
            guard frames || over || Self.sendsNow(bytes: size, sinceLast: Date().timeIntervalSince(lastSend), lastFailed: lastSendFailed) else {
                await pollOnce(tell: true)
                return ["ok": true, "sent": false]
            }
            lastSend = Date()
            lastSendFailed = true   // until it is through
            let bytes = try await Task.detached { try Data(contentsOf: doc) }.value
            // each frame as a picture, for the lists, a plain browser and downloads
            let document = try await rpc("document.inspect", ["depth": 1, "fields": ["name", "type"], "document": doc.path]) as? [String: Any] ?? [:]
            let all = Array(designerFrames(document).prefix(Self.maxFrames))
            let drawn = frames ? all : []
            // `frames`: how many it has now, so pictures of frames that are gone go with this save
            let since = over ? "" : activeAt.map { "&since=\(Int64($0))" } ?? ""
            let kept = try await site.putBytes("/api/designs/\(designId)/native?frames=\(all.count)\(since)", bytes)
            lastSendFailed = false
            if generation == gen {
                sentModified = written
                if let at = (((try? JSONSerialization.jsonObject(with: kept)) as? [String: Any])?["native"] as? [String: Any])?["at"] as? Double { activeAt = at }
                if let written { Self.writeSent(Sent(modified: written.timeIntervalSince1970, at: activeAt), in: doc.deletingLastPathComponent()) }
            }
            let folder = doc.deletingLastPathComponent().appendingPathComponent("frames")
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            var skipped = 0
            for (n, frame) in drawn.enumerated() {
                let file = folder.appendingPathComponent("\(n).png")
                do {
                    _ = try await onDesign("file.export", ["ids": [frame.id], "format": "png", "path": file.path], timeout: 120)
                    let png = try await Task.detached { try Data(contentsOf: file) }.value
                    var address = URLComponents(string: "/api/designs/\(designId)/native/frames/\(n)")!
                    address.queryItems = [URLQueryItem(name: "count", value: String(all.count)), URLQueryItem(name: "name", value: frame.name)]
                    _ = try await site.putBytes(address.string ?? "", png)
                } catch {
                    // one frame too large to keep as a picture never loses the document's save
                    skipped += 1
                    AppLog.write("[native-designer] frame \(n + 1) was not kept as a picture: \(error.localizedDescription)")
                }
            }
            try? FileManager.default.removeItem(at: folder)
            guard generation == gen else { return ["ok": true, "frames": all.count] }
            emit(["type": "saved", "designId": designId, "frames": all.count, "skipped": skipped, "at": activeAt ?? 0])
            // what was changed while it was being sent is still not there: the page is told either way, since it
            // saves again only when told
            await pollOnce(tell: true)
            return ["ok": true, "frames": all.count, "skipped": skipped]
        } catch SiteError.status(409, _) {
            // saved on the server by someone else since this one was opened: the person says which stays
            emit(["type": "save_error", "designId": designId, "changed": true])
            return ["ok": false, "changed": true, "error": "This design was changed somewhere else since it was opened here."]
        } catch {
            emit(["type": "save_error", "designId": designId, "error": error.localizedDescription])
            // still to be saved: told again, so the page tries again by itself
            if generation == gen { await pollOnce(tell: true) }
            return ["ok": false, "error": error.localizedDescription]
        }
    }

    // MARK: Close

    /// The open document closed in the Designer. Its working copy goes only when the server has everything in it.
    private func closeDocument() async {
        stopPolling()
        await pollOnce()   // as it is now, not as it was a second ago
        let doc = activeDoc, clean = !isDirty
        if !clean { _ = try? await onDesign("file.save", [:], timeout: 60) }   // the copy kept here is whole
        await closeTab()
        if clean, let doc { try? FileManager.default.removeItem(at: doc.deletingLastPathComponent()) }
        activeDesignId = nil
        activeBase = nil
        activeDoc = nil
        activeAt = nil
        sentModified = nil
        isDirty = false
    }

    /// The server's document in place of the one open here ("Take that version"): what was changed here and not saved goes.
    private func reload() async -> [String: Any] {
        guard isRunning, let designId = activeDesignId, let folder = activeDoc?.deletingLastPathComponent() else {
            return ["ok": false, "error": "No design is open in the Designer."]
        }
        stopPolling()
        await closeTab()
        try? FileManager.default.removeItem(at: folder)
        activeDesignId = nil
        activeBase = nil
        activeDoc = nil
        activeAt = nil
        sentModified = nil
        isDirty = false
        return await open(designId: designId, script: nil)
    }

    func close() async {
        generation &+= 1
        let gen = generation
        let closed = activeDesignId
        // hidden before the wait, not after: an open that starts meanwhile shows it again and must not be undone
        if webView?.editorView === view { webView?.editorOpen = false }
        guard isRunning else { return }
        if closed != nil { await closeDocument() }
        guard generation == gen else { return }
        if let closed { emit(["type": "closed", "designId": closed]) }
        scheduleUnload()
    }

    private func scheduleUnload() {
        unloadTask?.cancel()
        let at = generation
        unloadTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: Self.unloadAfter)
            guard let self, !Task.isCancelled, self.generation == at, self.activeDesignId == nil else { return }
            guard let view = self.view, view.destroy() else { return }
            if self.webView?.editorView === view { self.webView?.editorView = nil }
            self.view = nil
            self.controlPort = nil
            self.controlToken = nil
            self.loadedFonts = []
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
                await self.pollOnce()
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
        guard let designId = activeDesignId, let doc = activeDoc, let docs = try? await run("doc.list", [:], timeout: 5) as? [[String: Any]] else { return }
        let own = Self.entry(of: doc, in: docs)
        if own == nil {
            do {
                _ = try await run("file.open", ["path": doc.path], timeout: 120)
            } catch {
                AppLog.write("[native-designer] the design's document could not be opened again: \(error.localizedDescription)")
            }
        }
        let dirty = own?["dirty"] as? Bool == true || Self.unsent(copyModified: Self.modified(doc), sentModified: sentModified)
        guard activeDesignId == designId, tell || dirty != isDirty else { return }
        isDirty = dirty
        emit(["type": "dirty", "designId": designId, "dirty": dirty])
    }

    private func emit(_ detail: [String: Any]) {
        dispatchEvent?(detail)
    }
}
