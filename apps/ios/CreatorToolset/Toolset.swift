import AVKit
import CryptoKit
import SwiftUI
import UIKit

/// The name the screens shared with other Creator Toolset phone code use for the server's client.
typealias ToolsetAPI = API
/// The one-line problem, under the name those screens use.
typealias ToolsetMessage = Problem

extension API {
    typealias Failure = APIError

    /// The server in use on its route in use, read from the saved registry (any thread may ask); nil before one is added.
    static var current: API? {
        #if DEBUG
        if PhoneDemo.on { return PhoneDemo.saved.current.map(API.connected) }   // the screenshots' made-up computers
        #endif
        return ServerRegistry.read().current.map(API.connected)
    }

    /// The server in use in `workspace` when one is given (a chat's or a screen's own), else the phone's pick there.
    static func current(in workspace: String?) -> API? {
        guard var api = current else { return nil }
        if let workspace { api.workspace = workspace }
        return api
    }

    /// For calls that take minutes (an upload's part, transcription, the change stream).
    static let slow: URLSession = {
        let config = URLSessionConfiguration.default
        config.timeoutIntervalForRequest = 600
        return making(config)
    }()

    static let snake: JSONDecoder = {
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        return decoder
    }()

    /// Lists and pictures kept on disk are kept per server, account (an admin's names a viewer's don't) and workspace,
    /// so one workspace's list never shows in another.
    var cacheKey: String { accountKey + (workspace.map { "-\($0)" } ?? "") }

    /// The server and account, whatever workspace: the assistant's one outbox, the change stream.
    var accountKey: String {
        guard let serverId else { return oldKey(server) }
        let owner = accountOwner.map { "@" + $0 } ?? username.map { ":" + $0 } ?? ""
        let bytes = Data("\(serverId.utf8.count):\(serverId)\(owner)".utf8)
        return "account-" + SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
    }

    /// Earlier versions used the active address. Only import addresses belonging to this saved computer.
    var oldAccountKeys: [String] {
        // Old "local" files have no proof of ownership. Leave them on disk, never send them under a new login.
        guard let serverId, accountOwner == nil, username != nil, !previousRoutes.isEmpty else { return [] }
        // A reused LAN address alone cannot tell us which of two saved computers owns an old queue.
        var seen: Set<String> = [accountKey]
        for other in ServerRegistry.read().servers where other.serverId != serverId && other.username == username {
            seen.insert(oldKey(other.home))
            seen.formUnion(other.routes.map { oldKey($0.url) })
        }
        return previousRoutes.map(oldKey).filter { seen.insert($0).inserted }
    }

    var oldCacheKeys: [String] {
        oldAccountKeys.map { $0 + (workspace.map { "-\($0)" } ?? "") }
    }

    private func oldKey(_ server: URL) -> String {
        "\(server.host() ?? "")\(server.port.map { "-\($0)" } ?? "")-\(username ?? "local")"
    }

    /// Downloads a file (a redirect to storage is followed, without the cookie) into `folder` under its name.
    func download(_ path: String, filename: String, into folder: URL) async throws -> URL {
        let temporary: URL
        let response: URLResponse
        do {
            (temporary, response) = try await API.session.download(for: request(path))
        } catch let error as URLError where error.code != .cancelled {
            throw APIError.offline
        }
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status) else {
            try? FileManager.default.removeItem(at: temporary)
            throw APIError.server(status, status == 403 ? "Only admins download this." : "Download failed (\(status))")
        }
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        // Photos reads the type from the extension
        let name = (filename as NSString).pathExtension.isEmpty ? filename + ".mp4" : filename
        let file = folder.appendingPathComponent(name)
        try? FileManager.default.removeItem(at: file)
        try FileManager.default.moveItem(at: temporary, to: file)
        return file
    }

    /// Downloads a file into Photos.
    @MainActor
    func saveToPhotos(_ path: String, filename: String) async throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        try await SaveToPhotos.add([try await download(path, filename: filename, into: folder)])
    }
}

/// Last answers on disk, so a screen shows what it had at once and then checks again (Caches: iOS may clear it; it
/// is simply fetched again). Name a list with `api.cacheKey` in it.
enum DiskCache {
    private static let folder = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
        .appendingPathComponent("toolset", isDirectory: true)

    static func read<T: Decodable>(_ name: String, as type: T.Type = T.self) -> T? {
        guard let data = try? Data(contentsOf: folder.appendingPathComponent(name + ".json")) else { return nil }
        return try? JSONDecoder().decode(T.self, from: data)
    }

    static func read<T: Decodable>(_ prefix: String, for api: API, suffix: String = "", as type: T.Type = T.self) -> T? {
        let name = prefix + api.cacheKey + suffix
        if let cached = read(name, as: type) { return cached }
        migrate(folder.appendingPathComponent(name + ".json"), from: api.oldCacheKeys.map { prefix + $0 + suffix })
        return read(name, as: type)
    }

    static func migrate(_ file: URL, from names: [String]) {
        let files = names.map { file.deletingLastPathComponent().appendingPathComponent($0 + ".json") }
        let key = URLResourceKey.contentModificationDateKey
        let latest = files.compactMap { url in
            (try? url.resourceValues(forKeys: [key]).contentModificationDate).map { (url, $0) }
        }.max { $0.1 < $1.1 }
        if let source = latest?.0 { try? FileManager.default.copyItem(at: source, to: file) }
    }

    // Keep consecutive saves in order without encoding entire lists on the main thread.
    private static let writer = DispatchQueue(label: "toolset.cache", qos: .utility)

    static func writeLater<T: Encodable & Sendable>(_ name: String, _ value: T) {
        writer.async { write(name, value) }
    }

    static func write<T: Encodable>(_ name: String, _ value: T) {
        guard let data = try? JSONEncoder().encode(value) else { return }
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        try? data.write(to: folder.appendingPathComponent(name + ".json"), options: .atomic)
    }
}

/// Pictures from a server (the screen's own; the one in use by default): memory while the app runs, disk between
/// launches, so a grid appears at once the second time. Kept per server, account and workspace.
@MainActor
final class ToolsetImages {
    static let shared = ToolsetImages()
    private let memory = NSCache<NSString, UIImage>()
    private var loading: [String: Task<UIImage?, Never>] = [:]
    private static let folder = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
        .appendingPathComponent("toolset-images", isDirectory: true)

    /// (a test gives its own)
    var session = API.session

    init() { memory.totalCostLimit = 100 * 1024 * 1024 }

    /// `api`: the screen's server and workspace, so a picture never comes from a workspace picked since it opened.
    func image(_ path: String, maxPixels: Int, api: API? = API.current) async -> UIImage? {
        #if DEBUG
        if PhoneDemo.on { return PhoneDemo.picture(path) }
        #endif
        guard let api else { return nil }
        let key = "\(api.cacheKey)|\(maxPixels)|\(path)"
        if let hit = memory.object(forKey: key as NSString) { return hit }
        if let running = loading[key] { return await running.value }
        let digest = SHA256.hash(data: Data(key.utf8)).map { String(format: "%02x", $0) }.joined()
        let folder = Self.folder
        let file = folder.appendingPathComponent(digest + ".jpg")
        let session = session
        let task = Task<UIImage?, Never> {
            if let saved = await Task.detached(priority: .userInitiated, operation: {
                UIImage(contentsOfFile: file.path)?.preparingForDisplay()
            }).value { return saved }
            guard !api.unrouted, let data = try? await api.data(api.request(path), session: session) else { return nil }
            return await Task.detached(priority: .userInitiated) {
                let image = Self.decode(data, maxPixels: maxPixels)
                if let jpeg = image?.jpegData(compressionQuality: 0.8) {
                    try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
                    try? jpeg.write(to: file, options: .atomic)
                }
                return image
            }.value
        }
        loading[key] = task
        let image = await task.value
        loading[key] = nil
        if let image, let cg = image.cgImage {
            memory.setObject(image, forKey: key as NSString, cost: cg.bytesPerRow * cg.height)
        }
        return image
    }

    /// A picture decoded no larger than `maxPixels` on its long edge (a grid cell needs a few hundred pixels).
    nonisolated static func decode(_ data: Data, maxPixels: Int) -> UIImage? {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
        let options: [CFString: Any] = [kCGImageSourceCreateThumbnailFromImageAlways: true,
                                        kCGImageSourceCreateThumbnailWithTransform: true,
                                        kCGImageSourceShouldCacheImmediately: true,
                                        kCGImageSourceThumbnailMaxPixelSize: maxPixels]
        guard let cg = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return nil }
        return UIImage(cgImage: cg)
    }
}

/// A picture from `api` (the screen's server and workspace; nil: the one in use), nil path: the placeholder.
struct ToolsetImage: View {
    let path: String?
    var maxPixels = 400
    var contentMode: ContentMode = .fill
    var api: API?
    @State private var image: UIImage?
    @State private var loadedKey: String?

    var body: some View {
        let key = "\(api?.cacheKey ?? "")|\(api?.unrouted == true)|\(maxPixels)|\(path ?? "")"
        ZStack {
            Rectangle().fill(Color(.secondarySystemBackground))
            if let image, loadedKey == key {
                Image(uiImage: image).resizable().aspectRatio(contentMode: contentMode)
            }
        }
        .task(id: key) {
            guard let path else { image = nil; loadedKey = nil; return }
            let next = await ToolsetImages.shared.image(path, maxPixels: maxPixels, api: api ?? API.current)
            guard !Task.isCancelled else { return }
            image = next
            loadedKey = key
        }
    }
}

/// A launch argument in a debug build (`-OpenPath /review/<id>` for simulator checks without taps); always nil in a
/// release build.
func debugArg(_ key: String) -> String? {
    #if DEBUG
    return UserDefaults.standard.string(forKey: key)
    #else
    return nil
    #endif
}

/// "0:12", "1:04:09".
func clock(_ seconds: Double) -> String {
    let s = Int(max(0, seconds.rounded(.down)))
    return s >= 3600 ? String(format: "%d:%02d:%02d", s / 3600, s / 60 % 60, s % 60)
        : String(format: "%d:%02d", s / 60, s % 60)
}
