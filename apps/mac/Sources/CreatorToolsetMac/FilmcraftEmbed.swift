// libfilmcraft_embed.dylib: the editor drawn into a layer of this app's window (EmbeddedEditorView.swift). Its six
// functions are described in apps/editor-native/apps/embed/include/filmcraft_embed.h; every call is on the main thread.
import Darwin
import Foundation

struct FilmcraftEmbed {
    typealias Wake = @convention(c) (UnsafeMutableRawPointer?) -> Void

    var create: @convention(c) (UnsafeMutableRawPointer?, UnsafePointer<CChar>?) -> UnsafeMutableRawPointer?
    var lastError: @convention(c) () -> UnsafePointer<CChar>?
    var destroy: @convention(c) (UnsafeMutableRawPointer?) -> Void
    var event: @convention(c) (UnsafeMutableRawPointer?, UnsafePointer<CChar>?) -> Void
    var frame: @convention(c) (UnsafeMutableRawPointer?) -> UnsafePointer<CChar>?
    var setWake: @convention(c) (UnsafeMutableRawPointer?, Wake?, UnsafeMutableRawPointer?) -> Void

    /// The library in this app (Contents/Frameworks), or a build of your own that CT_EDITOR_DYLIB names by its full path.
    static func url(environment: [String: String] = ProcessInfo.processInfo.environment, bundle: Bundle = .main) -> URL? {
        if let own = environment["CT_EDITOR_DYLIB"], !own.isEmpty { return URL(fileURLWithPath: own) }
        return bundle.privateFrameworksURL?.appendingPathComponent("libfilmcraft_embed.dylib")
    }

    /// Loaded at the first ask, once: nil when this app has no editor or it does not load.
    static let shared: FilmcraftEmbed? = url().flatMap(load)

    static func load(_ url: URL) -> FilmcraftEmbed? {
        guard FileManager.default.fileExists(atPath: url.path) else { return nil }
        guard let library = dlopen(url.path, RTLD_NOW | RTLD_LOCAL) else {
            AppLog.write("[native-editor] could not load \(url.lastPathComponent): \(dlerror().map { String(cString: $0) } ?? "no reason given")")
            return nil
        }
        func function<T>(_ name: String) -> T? { dlsym(library, name).map { unsafeBitCast($0, to: T.self) } }
        guard let create: @convention(c) (UnsafeMutableRawPointer?, UnsafePointer<CChar>?) -> UnsafeMutableRawPointer? = function("fc_embed_create"),
              let lastError: @convention(c) () -> UnsafePointer<CChar>? = function("fc_embed_last_error"),
              let destroy: @convention(c) (UnsafeMutableRawPointer?) -> Void = function("fc_embed_destroy"),
              let event: @convention(c) (UnsafeMutableRawPointer?, UnsafePointer<CChar>?) -> Void = function("fc_embed_event"),
              let frame: @convention(c) (UnsafeMutableRawPointer?) -> UnsafePointer<CChar>? = function("fc_embed_frame"),
              let setWake: @convention(c) (UnsafeMutableRawPointer?, Wake?, UnsafeMutableRawPointer?) -> Void = function("fc_embed_set_wake") else {
            AppLog.write("[native-editor] \(url.lastPathComponent) lacks one of the fc_embed functions")
            return nil
        }
        return FilmcraftEmbed(create: create, lastError: lastError, destroy: destroy, event: event, frame: frame, setWake: setWake)
    }
}
