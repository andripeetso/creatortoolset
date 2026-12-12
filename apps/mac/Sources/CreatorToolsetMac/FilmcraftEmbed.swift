// libfilmcraft_embed.dylib: the editor drawn into a layer of this app's window (EmbeddedEditorView.swift). Its six
// functions are described in apps/editor-native/apps/embed/include/filmcraft_embed.h; every call is on the main thread.
// libdesigner_embed.dylib is the Designer the same way (apps/designer-native/apps/embed/include/designer_embed.h):
// the same six calls under another prefix, so one view drives either.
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
    static let shared: FilmcraftEmbed? = url().flatMap { load($0) }

    /// The Designer's library in this app, or a build of your own that CT_DESIGNER_DYLIB names by its full path.
    static func designerURL(environment: [String: String] = ProcessInfo.processInfo.environment, bundle: Bundle = .main) -> URL? {
        if let own = environment["CT_DESIGNER_DYLIB"], !own.isEmpty { return URL(fileURLWithPath: own) }
        return bundle.privateFrameworksURL?.appendingPathComponent("libdesigner_embed.dylib")
    }

    /// The Designer, loaded at the first ask, once: nil when this app has none or it does not load.
    static let designer: FilmcraftEmbed? = designerURL().flatMap { load($0, prefix: "dg_embed", log: "native-designer") }

    static func load(_ url: URL, prefix: String = "fc_embed", log: String = "native-editor") -> FilmcraftEmbed? {
        guard FileManager.default.fileExists(atPath: url.path) else { return nil }
        guard let library = dlopen(url.path, RTLD_NOW | RTLD_LOCAL) else {
            AppLog.write("[\(log)] could not load \(url.lastPathComponent): \(dlerror().map { String(cString: $0) } ?? "no reason given")")
            return nil
        }
        func function<T>(_ name: String) -> T? { dlsym(library, name).map { unsafeBitCast($0, to: T.self) } }
        guard let create: @convention(c) (UnsafeMutableRawPointer?, UnsafePointer<CChar>?) -> UnsafeMutableRawPointer? = function("\(prefix)_create"),
              let lastError: @convention(c) () -> UnsafePointer<CChar>? = function("\(prefix)_last_error"),
              let destroy: @convention(c) (UnsafeMutableRawPointer?) -> Void = function("\(prefix)_destroy"),
              let event: @convention(c) (UnsafeMutableRawPointer?, UnsafePointer<CChar>?) -> Void = function("\(prefix)_event"),
              let frame: @convention(c) (UnsafeMutableRawPointer?) -> UnsafePointer<CChar>? = function("\(prefix)_frame"),
              let setWake: @convention(c) (UnsafeMutableRawPointer?, Wake?, UnsafeMutableRawPointer?) -> Void = function("\(prefix)_set_wake") else {
            AppLog.write("[\(log)] \(url.lastPathComponent) lacks one of the \(prefix) functions")
            return nil
        }
        return FilmcraftEmbed(create: create, lastError: lastError, destroy: destroy, event: event, frame: frame, setWake: setWake)
    }
}
