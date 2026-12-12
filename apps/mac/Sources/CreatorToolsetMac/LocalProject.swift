import AVFoundation
import AppKit
import Foundation

// One screen recording kept on disk as a folder, `<yyyy-MM-dd HH.mm.ss>.ctrec/`, holding project.json, screen.mp4,
// screen-events.json, optional screen-keys.json, thumb.jpg and, once the editor saves, screen-look.json. The folder is the only copy until the
// user saves or shares the video, so nothing here deletes anything except through `delete()` (Trash).

enum LocalProjectError: Error, Equatable {
    case lookTooLarge
    case lookNotJSON
}

struct LocalProject {
    /// project.json as written to disk.
    private struct Meta: Codable {
        var v = 1
        var id: String
        var name: String
        var state: String
        var createdAt: Date
        var durationMs: Int
        var width: Int
        var height: Int
        var tracks: [String]
        var camera: Bool
        /// Workspace picked when recording (optional for recordings from before this field).
        var workspace: String?
    }

    private static let stamp: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.dateFormat = "yyyy-MM-dd HH.mm.ss"
        return f
    }()

    let id: String
    let folder: URL
    var name: String
    var createdAt: Date
    var durationMs: Int
    var width: Int
    var height: Int
    var tracks: [String]
    var camera: Bool
    /// "recording" until markReady, then "ready".
    var state: String
    /// Workspace picked in the recorder toolbar/preview for this recording, if any.
    var workspace: String?

    var screenURL: URL { folder.appendingPathComponent("screen.mp4") }
    var eventsURL: URL { folder.appendingPathComponent("screen-events.json") }
    var keysURL: URL { folder.appendingPathComponent("screen-keys.json") }
    var cameraURL: URL { folder.appendingPathComponent("camera.mp4") }
    /// Its video files: what a library lists when it is sent to the Editor where it is, so what that library may read.
    var mediaURLs: [URL] { [screenURL] + (camera ? [cameraURL] : []) }
    /// Where the face is in the camera file, for the editor's Follow my face (CameraFaces.swift).
    var facesURL: URL { folder.appendingPathComponent("camera-faces.json") }
    var thumbURL: URL { folder.appendingPathComponent("thumb.jpg") }
    var lookURL: URL { folder.appendingPathComponent("screen-look.json") }
    private var metaURL: URL { folder.appendingPathComponent("project.json") }

    /// Creates the folder and a project.json in state "recording". Throws if the folder for that second already exists.
    static func create(in root: URL, at date: Date, workspace: String? = nil) throws -> LocalProject {
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        let label = stamp.string(from: date)
        let folder = root.appendingPathComponent("\(label).ctrec", isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: false)
        let id = (0..<12).map { _ in String(Int.random(in: 0...15), radix: 16) }.joined()
        let project = LocalProject(id: id, folder: folder, name: "Screen recording \(label)", createdAt: date,
                                   durationMs: 0, width: 0, height: 0, tracks: [], camera: false, state: "recording",
                                   workspace: workspace)
        try project.writeMeta()
        ProjectStore.register(project, root: root)
        return project
    }

    static func open(folder: URL) throws -> LocalProject {
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        let meta = try decoder.decode(Meta.self, from: Data(contentsOf: folder.appendingPathComponent("project.json")))
        guard ProjectStore.isValidID(meta.id) else { throw CocoaError(.fileReadCorruptFile) }
        return LocalProject(id: meta.id, folder: folder, name: meta.name, createdAt: meta.createdAt,
                            durationMs: meta.durationMs, width: meta.width, height: meta.height,
                            tracks: meta.tracks, camera: meta.camera, state: meta.state, workspace: meta.workspace)
    }

    func writeEvents(_ data: Data) throws {
        try data.write(to: eventsURL, options: .atomic)
    }

    /// The original recording sent to Review and Save the streams both use eventsURL. Keycaps stay in
    /// this local project. A failed optional key save must still let the recording become ready.
    func writeEvents(_ events: ScreenEvents) throws -> Bool {
        var pointer = events
        pointer.keys = nil
        try writeEvents(JSONEncoder().encode(pointer))
        guard let keys = events.keys, !keys.isEmpty else { return true }
        do {
            try JSONEncoder().encode(keys).write(to: keysURL, options: .atomic)
            return true
        } catch {
            return false
        }
    }

    /// Match Review's recording limit. A long take can have thousands of zooms and cuts.
    static let maxLookBytes = 32 * 1024 * 1024
    func writeLook(_ data: Data) throws {
        guard data.count <= Self.maxLookBytes else { throw LocalProjectError.lookTooLarge }
        guard (try? JSONSerialization.jsonObject(with: data, options: .fragmentsAllowed)) != nil else {
            throw LocalProjectError.lookNotJSON
        }
        try data.write(to: lookURL, options: .atomic)
    }

    /// Records what the finished file holds and sets state "ready".
    mutating func markReady(durationMs: Int, width: Int, height: Int, tracks: [String], camera: Bool) throws {
        self.durationMs = durationMs
        self.width = width
        self.height = height
        self.tracks = tracks
        self.camera = camera
        state = "ready"
        try writeMeta()
    }

    /// Updates the recording's chosen workspace on disk (when picked or changed in the preview panel).
    mutating func setWorkspace(_ workspace: String?) throws {
        guard self.workspace != workspace else { return }
        self.workspace = workspace
        try writeMeta()
    }

    /// A JPEG of the frame at 0.5 s (the first frame when the video is shorter), at most 640 px on either side.
    func writeThumb(from video: URL) async throws {
        let asset = AVURLAsset(url: video)
        let generator = AVAssetImageGenerator(asset: asset)
        generator.appliesPreferredTrackTransform = true
        generator.maximumSize = CGSize(width: 640, height: 640)
        let seconds = try await asset.load(.duration).seconds
        let at = CMTime(seconds: seconds > 0.5 ? 0.5 : 0, preferredTimescale: 600)
        let (image, _) = try await generator.image(at: at)
        guard let jpeg = NSBitmapImageRep(cgImage: image).representation(using: .jpeg, properties: [.compressionFactor: 0.8]) else {
            throw CocoaError(.fileWriteUnknown)
        }
        try jpeg.write(to: thumbURL, options: .atomic)
    }

    /// Moves the whole folder to the Trash.
    func delete() throws {
        ProjectStore.invalidate(id: id, root: folder.deletingLastPathComponent())
        try FileManager.default.trashItem(at: folder, resultingItemURL: nil)
    }

    var listing: [String: Any] {
        ["id": id, "name": name, "createdAt": Int(createdAt.timeIntervalSince1970 * 1000), "durationMs": durationMs,
         "width": width, "height": height, "camera": camera,
         "keys": FileManager.default.fileExists(atPath: keysURL.path),
         "workspace": workspace as Any? ?? NSNull(),
         // where its files are, so the page can add them to a library that reads files in place (Send to Editor)
         "screenPath": screenURL.path, "cameraPath": camera ? cameraURL.path : NSNull()]
    }

    private func writeMeta() throws {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        encoder.outputFormatting = [.sortedKeys]
        let meta = Meta(id: id, name: name, state: state, createdAt: createdAt, durationMs: durationMs,
                        width: width, height: height, tracks: tracks, camera: camera, workspace: workspace)
        try encoder.encode(meta).write(to: metaURL, options: .atomic)
    }
}

/// Finds local projects. The only way from an id (which comes from a URL) to a folder.
enum ProjectStore {
    private static let lock = NSLock()
    /// Per-root id -> folder URL cache so scheme range requests do not rescan all `.ctrec` folders on every call.
    private static var indexByRoot: [String: [String: URL]] = [:]
    private static var scans = 0

    static var scanCount: Int { lock.withLock { scans } }

    private static func rootKey(_ root: URL) -> String {
        root.resolvingSymlinksInPath().standardizedFileURL.path
    }

    static func register(_ project: LocalProject, root: URL) {
        let key = rootKey(root)
        lock.withLock {
            var map = indexByRoot[key] ?? [:]
            map[project.id] = project.folder
            indexByRoot[key] = map
        }
    }

    static func invalidate(id: String, root: URL) {
        let key = rootKey(root)
        lock.withLock {
            indexByRoot[key]?.removeValue(forKey: id)
        }
    }

    static func clearCache(for root: URL? = nil) {
        lock.withLock {
            if let root {
                indexByRoot.removeValue(forKey: rootKey(root))
            } else {
                indexByRoot.removeAll()
            }
        }
    }

    /// Exactly 12 lowercase hex characters.
    static func isValidID(_ id: String) -> Bool {
        id.utf8.count == 12 && id.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
    }

    /// Ready projects, newest first.
    static func list(root: URL) -> [LocalProject] {
        all(root: root).filter { $0.state == "ready" }.sorted { $0.createdAt > $1.createdAt }
    }

    /// Any project with this id, ready or still recording. Uses the cached id->folder map and rescans on miss or change.
    static func project(id: String, root: URL) -> LocalProject? {
        guard isValidID(id) else { return nil }
        let key = rootKey(root)
        if let cachedFolder = lock.withLock({ indexByRoot[key]?[id] }) {
            if let opened = try? LocalProject.open(folder: cachedFolder), opened.id == id {
                return opened
            }
            lock.withLock { indexByRoot[key]?.removeValue(forKey: id) }
        }
        return all(root: root).first { $0.id == id }
    }

    private static func all(root: URL) -> [LocalProject] {
        let entries = (try? FileManager.default.contentsOfDirectory(at: root, includingPropertiesForKeys: nil,
                                                                    options: [.skipsHiddenFiles])) ?? []
        let projects = entries.filter { $0.pathExtension == "ctrec" }.compactMap { try? LocalProject.open(folder: $0) }
        let key = rootKey(root)
        var map: [String: URL] = [:]
        for p in projects { map[p.id] = p.folder }
        lock.withLock {
            scans += 1
            indexByRoot[key] = map
        }
        return projects
    }
}
