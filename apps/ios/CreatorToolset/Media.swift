import AVKit
import SwiftUI
import VisionKit
import WebKit

/// A picture from the server (a thumbnail, a cover), loaded with the sign-in cookie and kept in memory.
struct RemoteImage: View {
    let path: String
    /// The screen's server and workspace; nil: the one in use.
    var api: API?
    @EnvironmentObject private var servers: Servers
    @State private var image: UIImage?

    private static let cache = NSCache<NSString, UIImage>()

    var body: some View {
        ZStack {
            Color.secondary.opacity(0.15)
            if let image {
                Image(uiImage: image).resizable().scaledToFill()
            }
        }
        .clipped()
        .task(id: path) { await load() }
    }

    private func load() async {
        guard let api = api ?? servers.api else { return }
        let key = "\(api.cacheKey)\(path)" as NSString
        if let hit = Self.cache.object(forKey: key) { return image = hit }
        guard let data = try? await api.data(api.request(path)), let loaded = UIImage(data: data) else { return }
        Self.cache.setObject(loaded, forKey: key)
        image = loaded
    }
}

extension API {
    /// A player for a media path. The cookie is scoped to the server's host, so a redirect to a bucket never gets it.
    /// A device session's player (Bearer or DPoP) carries a media ticket in a cookie (`TicketPlayer`).
    func player(_ path: String, opening: AssistantMedia.Opening? = nil) -> AVPlayer {
        if webNeedsTicket { return TicketPlayer(api: self, path: path, opening: opening) }
        let item = AVPlayerItem(asset: playerAsset(path))
        let start = opening?.configure(item, resume: .zero)
        let player = AVPlayer(playerItem: item)
        if let start { player.seek(to: start, toleranceBefore: .zero, toleranceAfter: .zero) }
        return player
    }

    /// The asset for a media path: its URL as it is, never a credential in it (URLs end up in access logs).
    func playerAsset(_ path: String, ticket: String? = nil) -> AVURLAsset {
        AVURLAsset(url: url(path), options: playerOptions(ticket: ticket))
    }

    /// The player's range requests: the cookie (or a DPoP session's media ticket as a cookie), and the workspace as a
    /// header (a header option is not scoped to the host, so neither cookie ever rides in it).
    func playerOptions(ticket: String? = nil) -> [String: Any] {
        var cookies: [HTTPCookie] = []
        if let cookie, let host = server.host(),
           let c = HTTPCookie(properties: [.name: "cap_auth", .value: cookie, .domain: host, .path: "/"]) {
            cookies.append(c)
        }
        if let ticket, let c = MediaTicket.cookie(ticket, for: server) { cookies.append(c) }
        var options: [String: Any] = [AVURLAssetHTTPCookiesKey: cookies]
        // a header option follows a redirect to any host, so no session ever rides in one
        if let workspace { options["AVURLAssetHTTPHeaderFieldsKey"] = [WorkspacePick.header: workspace] }
        return options
    }
}

extension AssistantMedia.Opening {
    /// Apply the same bounds to the first item and every ticket renewal.
    func configure(_ item: AVPlayerItem, resume: CMTime) -> CMTime {
        let first = CMTime(seconds: start, preferredTimescale: 60000)
        let last = CMTime(seconds: end, preferredTimescale: 60000)
        item.reversePlaybackEndTime = first
        item.forwardPlaybackEndTime = last
        return resume.isNumeric && resume >= first && resume < last ? resume : first
    }
}

/// A device session's player: its item comes once its media ticket is in, a moment later, playing if `play()` was already
/// asked. A ticket lives 5 minutes, so an item that played and then fails (its range request got a 401) is loaded
/// again with a new ticket from where it was. One that fails before it ever played stays failed (no loop).
final class TicketPlayer: AVPlayer {
    private let api: API
    private let path: String
    private var watch: NSKeyValueObservation?
    /// The current item got to play once.
    private var played = false

    private let opening: AssistantMedia.Opening?

    init(api: API, path: String, opening: AssistantMedia.Opening? = nil) {
        self.opening = opening
        self.api = api
        self.path = path
        super.init()
        load(at: .zero, playing: false)
    }

    private func load(at time: CMTime, playing: Bool) {
        Task { @MainActor [weak self] in
            guard let self,
                  let ticket = try? await api.mediaTicket(api.url(path).path(percentEncoded: false)) else { return }
            let item = AVPlayerItem(asset: api.playerAsset(path, ticket: ticket))
            watch = item.observe(\.status) { [weak self] item, _ in
                DispatchQueue.main.async {
                    guard let self, item === self.currentItem else { return }
                    if item.status == .readyToPlay { self.played = true }
                    if item.status == .failed, self.played {
                        self.load(at: item.currentTime(), playing: self.rate != 0 || self.timeControlStatus != .paused)
                    }
                }
            }
            played = false
            let start = opening?.configure(item, resume: time) ?? time
            replaceCurrentItem(with: item)
            if start != .zero { await seek(to: start, toleranceBefore: .zero, toleranceAfter: .zero) }
            if playing && currentItem === item { play() }
        }
    }
}

/// Keep the preview and the editing controls usable when the phone rotates.
struct VideoEditorLayout<Preview: View, Controls: View>: View {
    let portraitFraction: CGFloat
    @ViewBuilder var preview: () -> Preview
    @ViewBuilder var controls: () -> Controls
    @State private var orientationToken = UUID()

    var body: some View {
        GeometryReader { geometry in
            let size = geometry.size
            let wide = size.width > size.height
            let layout = wide ? AnyLayout(HStackLayout(spacing: 0)) : AnyLayout(VStackLayout(spacing: 0))
            layout {
                preview()
                    .frame(width: wide ? size.width * 0.46 : size.width, height: wide ? size.height : size.height * portraitFraction)
                    .background(.black, ignoresSafeAreaEdges: [])
                    .clipped()
                controls().frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .onAppear { Orientation.enter(orientationToken, keepAwake: false) }
        .onDisappear { Orientation.leave(orientationToken) }
    }
}

/// The iPhone's own player (the one Photos uses): scrubbing, ±10 s, speed, full screen, Picture in Picture, AirPlay,
/// sound with the ring switch on silent. Its controls stay hidden until a tap, so a big play button shows until it
/// first plays. `overlay` rides on the video, full screen too (captions drawn over a video); it never takes touches.
struct NativePlayer<Overlay: View>: View {
    let player: AVPlayer
    let overlay: Overlay
    @State private var started = false

    init(player: AVPlayer, @ViewBuilder overlay: () -> Overlay) {
        self.player = player
        self.overlay = overlay()
    }

    var body: some View {
        PlayerController(player: player, overlay: overlay)
            .overlay {
                if !started {
                    Button { player.play() } label: {
                        Image(systemName: "play.fill")
                            .font(.system(size: 28))
                            .foregroundStyle(.white)
                            .frame(width: 68, height: 68)
                            .background(.ultraThinMaterial, in: Circle())
                    }
                    .accessibilityLabel("Play")
                }
            }
            .onReceive(player.publisher(for: \.timeControlStatus)) { status in
                if status != .paused, !started { started = true }
            }
            .onChange(of: ObjectIdentifier(player)) { _, _ in started = player.timeControlStatus != .paused }
            .id(ObjectIdentifier(player))   // another video starts with its button again
    }
}

extension NativePlayer where Overlay == EmptyView {
    init(player: AVPlayer) { self.init(player: player) { EmptyView() } }
}

private struct PlayerController<Overlay: View>: UIViewControllerRepresentable {
    let player: AVPlayer
    let overlay: Overlay

    func makeUIViewController(context: Context) -> AVPlayerViewController {
        // playback, not the default ambient: the silent switch mutes ambient sound
        try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .moviePlayback)
        let controller = AVPlayerViewController()
        controller.player = player
        controller.videoGravity = .resizeAspect
        controller.allowsPictureInPicturePlayback = true
        controller.canStartPictureInPictureAutomaticallyFromInline = true
        controller.entersFullScreenWhenPlaybackBegins = false
        controller.exitsFullScreenWhenPlaybackEnds = true
        if Overlay.self != EmptyView.self, let content = controller.contentOverlayView {
            let host = UIHostingController(rootView: overlay)
            host.safeAreaRegions = []
            host.view.backgroundColor = .clear
            host.view.isUserInteractionEnabled = false
            host.view.frame = content.bounds
            host.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
            content.addSubview(host.view)
            context.coordinator.host = host
        }
        return controller
    }

    func updateUIViewController(_ controller: AVPlayerViewController, context: Context) {
        if controller.player !== player { controller.player = player }
        context.coordinator.host?.rootView = overlay
    }

    func makeCoordinator() -> Coordinator { Coordinator() }

    final class Coordinator {
        var host: UIHostingController<Overlay>?
    }
}

extension API {
    /// The sign-in cookie for the web view. Secure only on https: the `.secure` key makes a cookie secure whatever
    /// its value, and a secure cookie is never sent to an http server (the one on the person's own computer).
    var webCookie: HTTPCookie? {
        guard let cookie, let host = server.host() else { return nil }
        var properties: [HTTPCookiePropertyKey: Any] = [.name: "cap_auth", .value: cookie, .domain: host, .path: "/"]
        if server.scheme == "https" { properties[.secure] = "TRUE" }
        return HTTPCookie(properties: properties)
    }
}

extension API {
    func pageURL(_ path: String) -> URL {
        let address = url(path)
        guard let workspace, !workspace.isEmpty, Workspaces.asked(in: path) == nil else { return address }
        return address.appending(queryItems: [URLQueryItem(name: "ws", value: workspace)])
    }
}

@MainActor
final class WebSignIn: ObservableObject {
    let store = WKWebsiteDataStore.nonPersistent()
    @Published private(set) var ready = false
    @Published private(set) var failed = false

    /// Keep the mounted page and its edits through ticket renewal, including a failed attempt.
    func refresh(_ api: API, session: URLSession = API.session) async -> Duration? {
        let ok = await api.signIn(store.httpCookieStore, session: session)
        guard !Task.isCancelled else { return nil }
        failed = !ok
        if ok { ready = true }
        if !ok { return ready ? .seconds(10) : nil }
        return api.webNeedsTicket ? MediaTicket.refresh : nil
    }
}

struct WebAppView: View {
    let api: API
    var path = "/"

    var body: some View {
        let url = api.pageURL(path)
        SignedPage(api: api, url: url)
            .id([url.absoluteString, api.key, api.username, api.accountOwner])
    }
}

private struct SignedPage: View {
    let api: API
    let url: URL
    @StateObject private var signIn = WebSignIn()
    @Environment(\.scenePhase) private var phase
    @State private var retry = 0

    var body: some View {
        VStack(spacing: 0) {
            if signIn.failed {
                HStack {
                    Text(signIn.ready ? "Reconnecting…" : "Couldn’t connect to this server.")
                    Button("Retry") { retry += 1 }
                }
                .padding()
            }
            if signIn.ready {
                EmbeddedPage(store: signIn.store, url: url)
            } else if !signIn.failed {
                ProgressView("Connecting…")
            }
        }
        .task(id: phase == .active ? retry : nil) {
            guard phase == .active else { return }
            while !Task.isCancelled, let delay = await signIn.refresh(api) {
                do { try await Task.sleep(for: delay) } catch { return }
            }
        }
    }
}

private struct EmbeddedPage: UIViewRepresentable {
    let store: WKWebsiteDataStore
    let url: URL

    func makeUIView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = store
        configuration.allowsInlineMediaPlayback = true
        let view = WKWebView(frame: .zero, configuration: configuration)
        view.allowsBackForwardNavigationGestures = true
        view.isOpaque = false
        view.backgroundColor = .systemBackground
        view.load(URLRequest(url: url))
        return view
    }

    func updateUIView(_ view: WKWebView, context: Context) {}
}

/// Reads the sign-in code the computer shows (Settings → Computers → Add your phone). In the app, not the
/// Camera app: the code works once, and Safari would spend it.
struct CodeScanner: UIViewControllerRepresentable {
    let found: (String) -> Void

    /// The device can scan. `isAvailable` stays false until camera access is granted, so it is not asked here.
    static var supported: Bool { DataScannerViewController.isSupported }

    /// Camera access, asked the first time.
    static func cameraAllowed() async -> Bool { await AVCaptureDevice.requestAccess(for: .video) }

    func makeUIViewController(context: Context) -> DataScannerViewController {
        let scanner = DataScannerViewController(recognizedDataTypes: [.barcode(symbologies: [.qr])],
                                                isHighlightingEnabled: true)
        scanner.delegate = context.coordinator
        try? scanner.startScanning()
        return scanner
    }

    func updateUIViewController(_ controller: DataScannerViewController, context: Context) {}

    func makeCoordinator() -> Coordinator { Coordinator(found: found) }

    final class Coordinator: NSObject, DataScannerViewControllerDelegate {
        let found: (String) -> Void
        private var done = false
        init(found: @escaping (String) -> Void) { self.found = found }

        func dataScanner(_ scanner: DataScannerViewController, didAdd items: [RecognizedItem], allItems: [RecognizedItem]) {
            for case .barcode(let code) in items {
                guard !done, let text = code.payloadStringValue else { continue }
                done = true
                scanner.stopScanning()
                found(text)
            }
        }
    }
}
