import SwiftUI
import UIKit

/// The script, read big: hooks first (numbered), then each block as a
/// paragraph (carousel slides numbered). Under it three controls, like a camera:
/// the slow scroll, the big record button (the camera with the script by the lens),
/// and the scroll's speed. Prompter opens full screen with no camera for filming on
/// another camera. The screen stays awake while it is open.
struct ScriptReaderView: View {
    let session: WorkshopSession
    @Environment(\.verticalSizeClass) private var verticalSizeClass
    @AppStorage("scriptTextSize") private var textSize = 26.0
    @AppStorage("scriptSpeed") private var speed = ScrollSpeed.base
    @AppStorage("scriptMarginX") private var marginX = ScriptLayout.defaultMarginX
    @State private var docs: [WorkshopDoc]?
    @State private var error: String?
    @State private var needsSignIn = false
    @State private var playing = false
    @State private var recorder = false
    @State private var prompter = false
    @State private var sizing = false
    @State private var orientationToken = UUID()

    private var landscape: Bool { verticalSizeClass == .compact }

    var body: some View {
        // AnyLayout keeps ScriptText's identity and scroll position across portrait ↔ landscape rotation
        let layout = landscape ? AnyLayout(HStackLayout(spacing: 0)) : AnyLayout(VStackLayout(spacing: 0))
        layout {
            VStack(spacing: 0) {
                if let description {
                    DisclosureGroup {
                        Text(description).font(.callout).textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.top, 4)
                    } label: {
                        Text("Post description").font(.footnote).foregroundStyle(.secondary)
                    }
                    .tint(Color.secondary)
                    .padding(.horizontal, 20)
                    .padding(.vertical, 6)
                }
                script
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            controls
        }
        .navigationTitle(session.title)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.hidden, for: .tabBar)
        .toolbar {
            ToolbarItemGroup(placement: .topBarTrailing) {
                Button("Prompter") {
                    playing = false
                    prompter = true
                }
                .disabled(!hasScript)

                Button("Aa") { sizing = true }
                    .accessibilityLabel("Prompter settings")
                    .popover(isPresented: $sizing) {
                        ScriptSettingsControl(size: $textSize, speed: $speed, marginX: $marginX)
                            .presentationCompactAdaptation(.popover)
                    }
            }
        }
        .task {
            await load()
            // a debug build opens the text size without taps: -TextSize YES
            if debugArg("TextSize") != nil { sizing = true }
        }
        .fullScreenCover(isPresented: $prompter) {
            ScriptPrompterView(docs: docs ?? [], size: $textSize, speed: $speed, marginX: $marginX)
        }
        .fullScreenCover(isPresented: $recorder) {
            PrompterRecorder(docs: docs ?? [], size: $textSize, speed: $speed, marginX: $marginX)
        }
        .onAppear { ScriptSession.enter(orientationToken) }
        .onDisappear {
            ScriptSession.leave(orientationToken)
            playing = false
        }
    }

    private var description: String? {
        docs?.compactMap { $0.caption?.text }.first.map(scriptText).flatMap { $0.isEmpty ? nil : $0 }
    }

    private var hasScript: Bool {
        docs?.contains { !$0.blocks.isEmpty || !($0.hooks ?? []).isEmpty } == true
    }

    @ViewBuilder private var script: some View {
        if let docs {
            if hasScript {
                ScriptText(docs: docs, size: CGFloat(textSize), playing: playing, speed: CGFloat(speed), marginX: CGFloat(marginX)) {
                    playing = false
                }
            } else {
                ContentUnavailableView("No script yet", systemImage: "doc.text")
            }
        } else if needsSignIn {
            SignInAgainButton { await load() }.padding().frame(maxHeight: .infinity)
        } else if let error {
            Problem(text: error).padding()
            Spacer()
        } else {
            ProgressView().frame(maxHeight: .infinity)
        }
    }

    private var controls: some View {
        let layout = landscape ? AnyLayout(VStackLayout()) : AnyLayout(HStackLayout())
        return layout {
            RoundControl(label: playing ? "Pause scrolling" : "Scroll the script") { playing.toggle() } content: {
                Image(systemName: playing ? "pause.fill" : "play.fill")
            }
            Spacer()
            Button {
                playing = false
                recorder = true
            } label: {
                RecordMark(ring: .primary)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Film with the script on screen")
            .disabled(!hasScript)
            .opacity(hasScript ? 1 : 0.4)
            Spacer()
            SpeedControl(speed: $speed)
        }
        .padding(.horizontal, landscape ? 12 : 40)
        .padding(.top, landscape ? 16 : 12)
        .padding(.bottom, landscape ? 16 : 8)
        .background(.bar)
    }

    private func load() async {
        guard let api = API.current else {
            needsSignIn = true
            return
        }
        do {
            docs = try await api.sessionDocs(session.id)
            error = nil
            needsSignIn = false
        } catch {
            needsSignIn = error.needsToolsetSignIn
            self.error = needsSignIn ? nil : error.localizedDescription
        }
    }
}

/// Full-screen teleprompter with no camera: black background, editable text size, speed and X margins,
/// and tap-to-hide controls so the phone can sit beside another camera.
struct ScriptPrompterView: View {
    let docs: [WorkshopDoc]
    @Binding var size: Double
    @Binding var speed: Double
    @Binding var marginX: Double
    @Environment(\.dismiss) private var dismiss
    @State private var playing = false
    @State private var sizing = false
    @State private var controlsHidden = false
    @State private var resetToken = 0
    @State private var orientationToken = UUID()

    var body: some View {
        GeometryReader { geo in
            let landscape = geo.size.width > geo.size.height
            ZStack {
                Color.black.ignoresSafeArea()
                ScriptText(docs: docs, size: CGFloat(size), playing: playing, speed: CGFloat(speed),
                           marginX: CGFloat(marginX), prompter: true, resetToken: resetToken,
                           onTap: { withAnimation(.easeInOut(duration: 0.2)) { controlsHidden.toggle() } }) {
                    playing = false
                }
                .padding(geo.safeAreaInsets)
            }
            .overlay(alignment: landscape ? .leading : .top) {
                utilityBar(landscape: landscape)
                    .padding(.top, geo.safeAreaInsets.top)
                    .padding(.leading, geo.safeAreaInsets.leading)
                    .padding(.trailing, landscape ? 0 : geo.safeAreaInsets.trailing)
                    .padding(.bottom, landscape ? geo.safeAreaInsets.bottom : 0)
                    .opacity(controlsHidden ? 0 : 1)
                    .allowsHitTesting(!controlsHidden)
            }
            .overlay(alignment: landscape ? .trailing : .bottom) {
                playbackBar(landscape: landscape)
                    .padding(.top, landscape ? geo.safeAreaInsets.top : 0)
                    .padding(.leading, landscape ? 0 : geo.safeAreaInsets.leading)
                    .padding(.trailing, geo.safeAreaInsets.trailing)
                    .padding(.bottom, geo.safeAreaInsets.bottom)
                    .opacity(controlsHidden ? 0 : 1)
                    .allowsHitTesting(!controlsHidden)
            }
            .ignoresSafeArea()
        }
        .preferredColorScheme(.dark)
        .statusBarHidden()
        .onAppear { ScriptSession.enter(orientationToken) }
        .onDisappear {
            ScriptSession.leave(orientationToken)
            playing = false
        }
    }

    private func utilityBar(landscape: Bool) -> some View {
        let layout = landscape ? AnyLayout(VStackLayout(spacing: 8)) : AnyLayout(HStackLayout(spacing: 8))
        return layout {
            Button { dismiss() } label: {
                Image(systemName: "xmark").font(.title3.weight(.semibold)).frame(width: 44, height: 44)
                    .background(.black.opacity(0.6), in: Circle())
            }
            .accessibilityLabel("Close")
            Spacer()
            Button {
                playing = false
                resetToken += 1
            } label: {
                Image(systemName: "arrow.counterclockwise").font(.title3).frame(width: 44, height: 44)
                    .background(.black.opacity(0.6), in: Circle())
            }
            .accessibilityLabel("Back to top")
            Button("Aa") { sizing = true }
                .font(.headline)
                .frame(width: 44, height: 44)
                .background(.black.opacity(0.6), in: Circle())
                .accessibilityLabel("Prompter settings")
                .popover(isPresented: $sizing) {
                    ScriptSettingsControl(size: $size, speed: $speed, marginX: $marginX)
                        .presentationCompactAdaptation(.popover)
                }
        }
        .foregroundStyle(.white)
        .padding(.horizontal, landscape ? 8 : 12)
        .padding(.vertical, landscape ? 12 : 6)
    }

    private func playbackBar(landscape: Bool) -> some View {
        let layout = landscape ? AnyLayout(VStackLayout(spacing: 16)) : AnyLayout(HStackLayout(spacing: 24))
        return layout {
            RoundControl(label: playing ? "Pause scrolling" : "Scroll the script") { playing.toggle() } content: {
                Image(systemName: playing ? "pause.fill" : "play.fill")
            }
            if !landscape { Spacer() }
            SpeedControl(speed: $speed)
        }
        .foregroundStyle(.white)
        .padding(.horizontal, landscape ? 12 : 40)
        .padding(.vertical, landscape ? 16 : 0)
        .padding(.bottom, landscape ? 0 : 20)
    }
}

/// Keeps the screen awake and landscape unlocked while any script or prompter screen is open,
/// including across fullScreenCover handoffs.
@MainActor
enum ScriptSession {
    private static var tokens: Set<UUID> = []

    static func enter(_ token: UUID) {
        tokens.insert(token)
        UIApplication.shared.isIdleTimerDisabled = true
        Orientation.allowLandscape(true, token: token)
    }

    static func leave(_ token: UUID) {
        tokens.remove(token)
        Orientation.allowLandscape(false, token: token)
        Task { @MainActor in
            if tokens.isEmpty { UIApplication.shared.isIdleTimerDisabled = false }
        }
    }
}

/// Ranges and horizontal margin math shared by the reader, standalone prompter and camera prompter.
enum ScriptLayout {
    static let sizeRange: ClosedRange<Double> = 16...72
    static let speedRange: ClosedRange<Double> = 5...100
    static let marginXRange: ClosedRange<Double> = 0...35
    static let defaultMarginX = 5.0
    static let minTextWidth: CGFloat = 140

    /// Horizontal inset per side in points for a percentage of `width`, always leaving at least `minTextWidth`.
    static func horizontalInset(marginPercent: CGFloat, width: CGFloat) -> CGFloat {
        let clamped = min(max(marginPercent, marginXRange.lowerBound), marginXRange.upperBound)
        let maxInset = max(0, (width - minTextWidth) / 2)
        return min(width * clamped / 100, maxInset)
    }
}

/// The slow scroll's speed as he reads it: 0.5×, 1×, 1.5×, 2×. It is kept in points per second
/// (1× is 25, as it always was), so the reader and the camera share one setting.
enum ScrollSpeed {
    static let base = 25.0
    static let steps = [0.5, 1, 1.5, 2]

    /// "1×", "1.5×".
    static func label(_ points: Double) -> String {
        let times = (points / base * 10).rounded() / 10
        return (times == times.rounded() ? String(Int(times)) : String(times)) + "×"
    }

    /// The next step up from this speed; after the fastest, the slowest again.
    static func next(after points: Double) -> Double {
        (steps.first { $0 * base > points + 0.01 } ?? steps[0]) * base
    }
}

/// A round control beside the record button, in the reader and in the camera.
struct RoundControl<Content: View>: View {
    let label: String
    let action: () -> Void
    @ViewBuilder var content: () -> Content

    var body: some View {
        Button(action: action) {
            content()
                .font(.headline)
                .frame(width: 56, height: 56)
                .background(.thinMaterial, in: Circle())
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
    }
}

/// Shows the scroll's speed; a tap moves it one step on.
struct SpeedControl: View {
    @Binding var speed: Double

    var body: some View {
        RoundControl(label: "Scroll speed, \(ScrollSpeed.label(speed))") { speed = ScrollSpeed.next(after: speed) } content: {
            Text(ScrollSpeed.label(speed)).font(.subheadline.weight(.semibold)).monospacedDigit()
        }
    }
}

/// The record button: a ring around a red disc, a red square while it records. The ring is white
/// over the camera, and the colour of the text on the script's own page (dark on a light page).
struct RecordMark: View {
    var recording = false
    var ring: Color = .white

    var body: some View {
        ZStack {
            Circle().stroke(ring, lineWidth: 4).frame(width: 78, height: 78)
            RoundedRectangle(cornerRadius: recording ? 8 : 30)
                .fill(.red)
                .frame(width: recording ? 32 : 60, height: recording ? 32 : 60)
        }
        .animation(.easeInOut(duration: 0.2), value: recording)
    }
}

/// Font size, scroll speed and horizontal margins for reading and prompting.
struct ScriptSettingsControl: View {
    @Binding var size: Double
    @Binding var speed: Double
    @Binding var marginX: Double

    var body: some View {
        VStack(spacing: 14) {
            slider("Text size", "\(Int(size.rounded())) pt", value: $size, range: ScriptLayout.sizeRange, step: 1)
            slider("Speed", ScrollSpeed.label(speed), value: $speed, range: ScriptLayout.speedRange, step: 2.5)
            slider("X margins", "\(Int(marginX.rounded()))%", value: $marginX, range: ScriptLayout.marginXRange, step: 1)
        }
        .padding(16)
        .frame(width: 260)
    }

    private func slider(_ title: String, _ shown: String, value: Binding<Double>,
                        range: ClosedRange<Double>, step: Double) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack {
                Text(title).font(.subheadline.weight(.medium))
                Spacer()
                Text(shown).font(.subheadline).foregroundStyle(.secondary).monospacedDigit()
            }
            // rounded here, not `step:`: a stepped slider draws a tick per step
            Slider(value: Binding(get: { min(max(value.wrappedValue, range.lowerBound), range.upperBound) },
                                  set: { value.wrappedValue = ($0 / step).rounded() * step }),
                   in: range) {
                Text(title)
            }
        }
    }
}

/// The script's text view: a UITextView is already a scroll view, so the
/// slow scroll is its own offset moved at 30 Hz.
struct ScriptText: UIViewRepresentable {
    let docs: [WorkshopDoc]
    let size: CGFloat
    let playing: Bool
    let speed: CGFloat
    var marginX: CGFloat = CGFloat(ScriptLayout.defaultMarginX)
    /// over the camera (PrompterRecorder): white text with a shadow
    var onCamera = false
    /// full-screen standalone prompter: extra top/bottom padding so lines clear the chrome and scroll to eye level
    var prompter = false
    var resetToken = 0
    var onTap: (() -> Void)?
    let onEnd: () -> Void

    final class TextView: UITextView {
        var marginXPercent: CGFloat = CGFloat(ScriptLayout.defaultMarginX) {
            didSet { if oldValue != marginXPercent { applyInsets() } }
        }
        var prompterPadding = false {
            didSet { if oldValue != prompterPadding { applyInsets() } }
        }

        override func layoutSubviews() {
            super.layoutSubviews()
            applyInsets()
        }

        func applyInsets() {
            guard bounds.width > 0 else { return }
            let x = ScriptLayout.horizontalInset(marginPercent: marginXPercent, width: bounds.width)
            let top: CGFloat = prompterPadding ? 64 : 12
            let bottom: CGFloat = prompterPadding ? max(120, bounds.height * 0.45) : 40
            let inset = UIEdgeInsets(top: top, left: x, bottom: bottom, right: x)
            if textContainerInset != inset {
                textContainerInset = inset
            }
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> TextView {
        let view = TextView()
        view.isEditable = false
        view.isSelectable = onTap == nil
        view.backgroundColor = .clear
        view.alwaysBounceVertical = true
        view.marginXPercent = marginX
        view.prompterPadding = prompter
        if onTap != nil {
            let tap = UITapGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.tapped))
            tap.cancelsTouchesInView = false
            view.addGestureRecognizer(tap)
        }
        return view
    }

    func updateUIView(_ view: TextView, context: Context) {
        let coordinator = context.coordinator
        coordinator.speed = speed
        coordinator.onTap = onTap
        coordinator.onEnd = onEnd
        view.marginXPercent = marginX
        view.prompterPadding = prompter
        if coordinator.size != size || coordinator.docCount != docs.count {
            coordinator.size = size
            coordinator.docCount = docs.count
            view.attributedText = Self.render(docs, size: size, onCamera: onCamera)
        }
        if coordinator.resetToken != resetToken {
            coordinator.resetToken = resetToken
            view.setContentOffset(CGPoint(x: 0, y: -view.adjustedContentInset.top), animated: true)
        }
        if playing, coordinator.timer == nil {
            coordinator.timer = Timer.scheduledTimer(withTimeInterval: 1.0 / 30, repeats: true) { [weak coordinator, weak view] _ in
                guard let coordinator, let view else { return }
                coordinator.step(view)
            }
        } else if !playing {
            coordinator.timer?.invalidate()
            coordinator.timer = nil
        }
    }

    static func dismantleUIView(_ view: TextView, coordinator: Coordinator) {
        coordinator.timer?.invalidate()
        coordinator.timer = nil
    }

    /// Hooks first (numbered), then each block; a carousel's blocks are numbered slides.
    static func render(_ docs: [WorkshopDoc], size: CGFloat, onCamera: Bool = false) -> NSAttributedString {
        let text = NSMutableAttributedString()
        let paragraph = NSMutableParagraphStyle()
        paragraph.lineSpacing = size * 0.15
        paragraph.paragraphSpacing = size * 0.9
        let shadow = NSShadow()
        shadow.shadowColor = UIColor.black.withAlphaComponent(0.8)
        shadow.shadowBlurRadius = 4
        func add(_ line: String, _ font: UIFont, _ color: UIColor = .label) {
            var attributes: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: color, .paragraphStyle: paragraph]
            if onCamera {
                attributes[.foregroundColor] = color == .label ? UIColor.white : UIColor.white.withAlphaComponent(0.7)
                attributes[.shadow] = shadow
            }
            text.append(NSAttributedString(string: line + "\n", attributes: attributes))
        }
        let body = UIFont.systemFont(ofSize: size)
        let heading = UIFont.systemFont(ofSize: size * 0.7, weight: .semibold)
        for doc in docs {
            if docs.count > 1 { add(doc.title, heading, .secondaryLabel) }
            let hooks = (doc.hooks ?? []).map { scriptText($0.text) }.filter { !$0.isEmpty }
            if !hooks.isEmpty {
                add("Hooks", heading, .secondaryLabel)
                for (i, hook) in hooks.enumerated() { add("\(i + 1). \(hook)", body) }
            }
            let blocks = doc.blocks.map { scriptText($0.text) }.filter { !$0.isEmpty }
            for (i, block) in blocks.enumerated() {
                add(doc.kind == "carousel" ? "\(i + 1). \(block)" : block, body)
            }
        }
        return text
    }

    final class Coordinator: NSObject {
        var size: CGFloat = 0
        var docCount = -1
        var speed: CGFloat = 25
        var resetToken = 0
        var onTap: (() -> Void)?
        var onEnd: () -> Void = {}
        var timer: Timer?

        @objc func tapped() { onTap?() }

        /// One tick: the offset moves by the speed (points per second) over the frame.
        func step(_ view: UITextView) {
            let bottom = max(-view.adjustedContentInset.top, view.contentSize.height - view.bounds.height + view.adjustedContentInset.bottom)
            let y = view.contentOffset.y + speed / 30
            if y >= bottom {
                view.setContentOffset(CGPoint(x: 0, y: bottom), animated: false)
                timer?.invalidate()
                timer = nil
                onEnd()
            } else {
                view.setContentOffset(CGPoint(x: 0, y: y), animated: false)
            }
        }
    }
}

/// A project opened by its id (a card on Projects or in a chat, a link): its page. Not in the phone's workspace, it is
/// asked for by id: one in another workspace says which in one line, with a button that switches there; one that can't
/// be read says why.
/// Never a spinner that never ends.
struct SessionRouteView: View {
    let id: String
    @ObservedObject private var model = WorkshopModel.shared
    @ObservedObject private var workspaces = Workspaces.shared
    @State private var found: Found?

    enum Found: Equatable {
        case open(WorkshopSession)
        case elsewhere(String)
        case failed(String)
    }

    var body: some View {
        if let session = model.sessions.first(where: { $0.id == id }) {
            ProjectView(session: session)
        } else if model.needsSignIn {
            SignInAgainButton { await model.load(force: true) }.padding()
        } else if let error = model.error {
            Problem(text: error).padding()
        } else {
            Group {
                switch found {
                case .open(let session): ProjectView(session: session)
                case .elsewhere(let ws):
                    if let entry = workspaces.entries.first(where: { $0.server.id == Servers.shared.currentId && $0.workspace?.id == ws }) {
                        VStack(spacing: 12) {
                            Text("This project is in \(entry.name).").foregroundStyle(.secondary)
                            Button("Switch to \(entry.name)") { workspaces.pick(entry) }.buttonStyle(.bordered)
                        }
                        .padding()
                    } else {
                        Problem(text: "This project is in another workspace.").padding()
                    }
                case .failed(let why): Problem(text: why).padding()
                case nil: ProgressView()
                }
            }
            .task(id: workspaces.picked) { await find() }
        }
    }

    private func find() async {
        await model.load(force: true)
        guard !model.sessions.contains(where: { $0.id == id }), let api = API.current else { return }
        do {
            let asked: WorkshopSession = try await api.get("/api/workshop/sessions/\(id)")
            if workspaces.entries.isEmpty { await workspaces.load() }
            found = Self.found(asked, picked: api.workspace)
        } catch APIError.server(404, _) {
            found = .failed("This project is gone, or this account can't open it")
        } catch {
            found = .failed(error.localizedDescription)
        }
    }

    /// Opens here when it is in the phone's workspace (or names none); otherwise names the workspace it is in.
    nonisolated static func found(_ session: WorkshopSession, picked: String?) -> Found {
        if let ws = session.projectId, ws != picked { return .elsewhere(ws) }
        return .open(session)
    }
}
