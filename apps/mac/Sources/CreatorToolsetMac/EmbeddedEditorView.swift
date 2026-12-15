// The editor inside the main window: a view whose CAMetalLayer libfilmcraft_embed.dylib draws into (FilmcraftEmbed.swift).
// It lies under the web view, which is see-through where the page left its slot and hands this view the presses, the
// wheel and the drops there (AppWebView, TitleBar.swift). This view sends the editor its size, the pointer and the
// keyboard, and runs its frames.
import AppKit
import QuartzCore

/// Where the page left room for the editor (the "native-editor:viewport" ask), in CSS pixels from the top left of the
/// page's viewport.
struct EditorViewport: Equatable {
    var visible = false
    var rect = CGRect.zero
    /// The pointer in the slot is the editor's; off while the page shows something over all of it.
    var interactive = false
    /// What the page draws over the slot (a menu, a dialog, a toast): the pointer there is the page's.
    var holes: [CGRect] = []

    init() {}

    init?(_ json: [String: Any]) {
        guard let rect = Self.rect(json) else { return nil }
        self.rect = rect
        visible = json["visible"] as? Bool ?? true
        interactive = json["interactive"] as? Bool ?? true
        holes = (json["holes"] as? [[String: Any]] ?? []).compactMap(Self.rect)
    }

    private static func rect(_ json: [String: Any]) -> CGRect? {
        guard let x = json["x"] as? Double, let y = json["y"] as? Double,
              let width = json["width"] as? Double, let height = json["height"] as? Double,
              [x, y, width, height].allSatisfy(\.isFinite), width >= 0, height >= 0 else { return nil }
        return CGRect(x: x, y: y, width: width, height: height)
    }

    /// Whether the pointer at this point of the page is the editor's.
    func takes(_ point: CGPoint) -> Bool {
        visible && interactive && rect.contains(point) && !holes.contains { $0.contains(point) }
    }
}

/// What one frame of the editor answered (fc_embed_frame).
struct EditorFrame: Equatable {
    struct DesignerExport: Equatable {
        let path: String
        let frames: Int
        let videos: Int
        /// nil means nothing selected. An empty array means only loose layers were selected.
        let selected: [Int]?
        let selectedVideos: Int
    }
    var designerExport: DesignerExport?
    /// Milliseconds until it wants the next frame: 0 at once, -1 not before it wakes this app.
    var after = -1.0
    var cursor = "default"
    var themeChoice: String?
    /// Where text is being typed, in the view's points from its top left; nil when nowhere.
    var ime: CGRect?

    init(_ json: String) {
        guard let reply = (try? JSONSerialization.jsonObject(with: Data(json.utf8))) as? [String: Any] else { return }
        after = reply["after"] as? Double ?? -1
        cursor = reply["cursor"] as? String ?? "default"
        themeChoice = reply["themeChoice"] as? String
        if let summary = reply["designerExport"] as? [String: Any], let path = summary["path"] as? String,
           let frames = summary["frames"] as? Int, let videos = summary["videos"] as? Int {
            designerExport = DesignerExport(path: path, frames: frames, videos: videos,
                                            selected: summary["selected"] as? [Int], selectedVideos: summary["selectedVideos"] as? Int ?? 0)
        }
        if let at = reply["ime"] as? [String: Any], let x = at["x"] as? Double, let y = at["y"] as? Double,
           let w = at["w"] as? Double, let h = at["h"] as? Double {
            ime = CGRect(x: x, y: y, width: w, height: h)
        }
    }
}

/// The editor wants a frame (called from any of its threads): the main thread is asked, and nothing calls back in.
private func editorWoke(_ user: UnsafeMutableRawPointer?) {
    guard let user else { return }
    let view = Unmanaged<EmbeddedEditorView>.fromOpaque(user)
    DispatchQueue.main.async { MainActor.assumeIsolated { view.takeUnretainedValue().wantFrame() } }
}

/// Both editors acquire their drawable during embed.frame on the main thread. Only the frame
/// requested for a chat wave needs to be readable. Wait for the editor's GPU work to finish
/// before sampling it, and leave the normal display path alone between switches.
private final class EditorMetalLayer: CAMetalLayer {
    var nextFrame: ((CAMetalDrawable?) -> Void)?

    override func nextDrawable() -> CAMetalDrawable? {
        guard let nextFrame else { return super.nextDrawable() }
        self.nextFrame = nil
        let only = framebufferOnly
        framebufferOnly = false
        defer { framebufferOnly = only }
        let frame = super.nextDrawable()
        nextFrame(frame)
        return frame
    }

    /// The editor stayed idle or closed without acquiring a drawable.
    func cancelRequest() {
        nextFrame?(nil)
        nextFrame = nil
    }
}

final class EmbeddedEditorView: NSView, NSTextInputClient {
    private let embed: FilmcraftEmbed
    private let metal = EditorMetalLayer()
    private var editor: UnsafeMutableRawPointer?
    /// Retained self-pointer handed to Rust's wake callback; released on the main queue after destroy.
    private var wakeBox: UnsafeMutableRawPointer?
    /// The web view over this one: it says which points are the editor's (AppWebView.editorTakes).
    weak var page: AppWebView?

    init(_ embed: FilmcraftEmbed) {
        self.embed = embed
        super.init(frame: .zero)
        wantsLayer = true
        isHidden = true
        // moves come from here: a press, the wheel and a pinch come through the web view's hitTest
        addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseMoved, .mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect], owner: self))
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("not used") }

    override func makeBackingLayer() -> CALayer { metal }
    override var isFlipped: Bool { true }   // the editor counts from the top left
    override var acceptsFirstResponder: Bool { true }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    var isStarted: Bool { editor != nil }

    /// Even an idle editor needs to draw once at the slot's current size. A hidden or closing
    /// window may never present that frame, so a press must be able to carry on without it.
    func waveFrame() async -> CAMetalDrawable? {
        guard isStarted, !isHiddenOrHasHiddenAncestor else { return nil }
        return await withCheckedContinuation { reply in
            metal.cancelRequest()
            metal.nextFrame = { frame in
                guard let frame else { return reply.resume(returning: nil) }
                var waiting = true
                let finish: (CAMetalDrawable?) -> Void = { presented in
                    guard waiting else { return }
                    waiting = false
                    reply.resume(returning: presented)
                }
                frame.addPresentedHandler { drawable in
                    DispatchQueue.main.async { finish(drawable as? CAMetalDrawable) }
                }
                // Allow a slow first draw to finish before timing out its presentation.
                DispatchQueue.main.async {
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { finish(nil) }
                }
            }
            wantFrame()
        }
    }

    /// Makes the editor in this view's layer, with its control server on `port`. `dataDir`: the folder in this app's
    /// own (Application Support) where what the person set in it is kept.
    func start(port: UInt16, token: String, dataDir: String = "editor", root: URL = appSupport) throws {
        let size = bounds.isEmpty ? CGSize(width: 1200, height: 700) : bounds.size
        metal.contentsScale = scale
        let config: [String: Any] = ["width": Double(size.width), "height": Double(size.height), "scale": Double(scale),
                                     "controlPort": Int(port), "controlToken": token,
                                     "dataDir": root.appendingPathComponent(dataDir).path]
        let json = String(decoding: try JSONSerialization.data(withJSONObject: config), as: UTF8.self)
        guard let made = embed.create(Unmanaged.passUnretained(metal).toOpaque(), json) else {
            let why = embed.lastError().map { String(cString: $0) } ?? ""
            throw NSError(domain: "NativeEditorBridge", code: 1,
                          userInfo: [NSLocalizedDescriptionKey: "Could not start the editor" + (why.isEmpty ? "" : ": \(why)")])
        }
        editor = made
        let box = Unmanaged.passRetained(self).toOpaque()
        wakeBox = box
        embed.setWake(made, editorWoke, box)
        told = (size, scale)
        sizeChanged()
        send(["t": "visible", "on": seen])
        send(["t": "focus", "on": focused])
    }

    /// The app quits, or the editor has been closed a while. Not from inside a call (a panel the editor opened runs the
    /// app's loop): false, and the editor stays.
    @discardableResult
    func destroy() -> Bool {
        guard let editor, !calling else { return false }
        self.editor = nil
        metal.cancelRequest()
        themeWatch = nil
        watching.forEach(NotificationCenter.default.removeObserver)
        watching = []
        link?.invalidate()
        link = nil
        late?.invalidate()
        late = nil
        sleeping?.invalidate()
        sleeping = nil
        embed.setWake(editor, nil, nil)
        embed.destroy(editor)
        if let box = wakeBox {
            wakeBox = nil
            // Rust holds its wake lock across `editorWoke` and cleared the slot above, so no new
            // main-queue wake can be enqueued after this point; main-queue FIFO runs any already-queued
            // wakes ahead of this release, then frees the view and its CAMetalLayer.
            DispatchQueue.main.async {
                Unmanaged<EmbeddedEditorView>.fromOpaque(box).release()
            }
        }
        return true
    }

    // MARK: Editor and Designer appearance

    var onThemeChoice: ((String) -> Void)?
    var onDesignerExport: ((EditorFrame.DesignerExport) -> Void)?
    private var themeWatch: NSKeyValueObservation?

    /// Settings → Appearance sets theme-color, including when System changes. Send it with the
    /// view's other state so a delayed frame still receives it without waiting on a document save.
    func followAppearance(of web: AppWebView, system: Bool = false, accent: [UInt8]? = nil) {
        themeWatch = web.observe(\.themeColor, options: [.initial]) { [weak self] page, _ in
            MainActor.assumeIsolated {
                guard let self, self.page === page else { return }
                let dark = page.themeColor?.usingColorSpace(.sRGB).map { $0.brightnessComponent < 0.5 }
                    ?? (page.effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua)
                var event: [String: Any] = ["t": "theme", "dark": dark, "system": system]
                if let accent { event["accent"] = accent }
                self.send(event)
            }
        }
    }

    // MARK: Events in

    private var calling = false
    /// Events that arrived inside a call (a panel the editor opened runs the app's loop): they go in before the next frame.
    private var held: [String] = []

    func send(_ event: [String: Any]) {
        guard let editor, JSONSerialization.isValidJSONObject(event), let data = try? JSONSerialization.data(withJSONObject: event) else { return }
        let json = String(decoding: data, as: UTF8.self)
        if calling {
            held.append(json)
        } else {
            calling = true
            embed.event(editor, json)
            calling = false
        }
        wantFrame()
    }

    // MARK: Frames

    private var link: CADisplayLink?
    private var wanted = false
    /// Runs the frame when no tick comes: a hidden view and a closed window get none, and the editor answers its
    /// control server inside a frame.
    private var late: Timer?
    private var sleeping: Timer?
    private var last = EditorFrame("")
    var designerExport: EditorFrame.DesignerExport? { last.designerExport }

    @objc private func slept(_ sender: Any) { wantFrame() }

    /// A frame is wanted: an event went in, the editor woke, or its last frame asked for the next.
    func wantFrame() {
        guard editor != nil else { return }
        wanted = true
        sleeping?.invalidate()
        sleeping = nil
        link?.isPaused = false
        if late == nil { late = timer(0.05, #selector(tick)) }
    }

    private func timer(_ seconds: Double, _ selector: Selector) -> Timer {
        let timer = Timer(timeInterval: seconds, target: self, selector: selector, userInfo: nil, repeats: false)
        RunLoop.main.add(timer, forMode: .common)
        return timer
    }

    /// The display link's tick, or the timer's when no tick came.
    @objc private func tick(_ sender: Any) {
        late?.invalidate()
        late = nil
        guard let editor, !calling else { return }
        wanted = false
        calling = true
        while !held.isEmpty { embed.event(editor, held.removeFirst()) }
        let reply = EditorFrame(embed.frame(editor).map { String(cString: $0) } ?? "")
        metal.cancelRequest()
        calling = false
        if let choice = reply.themeChoice { onThemeChoice?(choice) }
        if let summary = reply.designerExport, summary != last.designerExport { onDesignerExport?(summary) }
        if reply.ime != last.ime { inputContext?.invalidateCharacterCoordinates() }
        last = reply
        showCursor()
        if reply.after == 0 || wanted { return wantFrame() }
        link?.isPaused = true
        if reply.after > 0 { sleeping = timer(reply.after / 1000, #selector(slept)) }
    }

    // MARK: Size and being seen

    private var scale: CGFloat { window?.backingScaleFactor ?? NSScreen.main?.backingScaleFactor ?? 2 }
    private var told: (size: CGSize, scale: CGFloat)?
    private var watching: [NSObjectProtocol] = []

    /// The page's slot, in the superview's coordinates, and whether a draft is shown in it.
    func place(_ frame: NSRect, shown: Bool) {
        if self.frame != frame { self.frame = frame }
        if isHidden == shown { isHidden = !shown }
        sizeChanged()
    }

    private func sizeChanged() {
        metal.contentsScale = scale
        guard editor != nil, !bounds.isEmpty, told?.size != bounds.size || told?.scale != scale else { return }
        told = (bounds.size, scale)
        send(["t": "resize", "w": Double(bounds.width), "h": Double(bounds.height), "scale": Double(scale)])
    }

    override func viewDidChangeBackingProperties() {
        super.viewDidChangeBackingProperties()
        sizeChanged()
    }

    /// Somebody can see the view: off, the editor draws nothing and its frames go on.
    private var seen = false {
        didSet {
            guard seen != oldValue else { return }
            send(["t": "visible", "on": seen])
            if !seen { inside = false }
        }
    }

    private func windowChanged() {
        seen = !isHiddenOrHasHiddenAncestor && window?.occlusionState.contains(.visible) == true
        focused = window?.firstResponder === self && window?.isKeyWindow == true
    }

    override func viewDidHide() {
        super.viewDidHide()
        windowChanged()
    }

    override func viewDidUnhide() {
        super.viewDidUnhide()
        windowChanged()
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        watching.forEach(NotificationCenter.default.removeObserver)
        watching = []
        link?.invalidate()
        link = nil
        if let window {
            for name in [NSWindow.didBecomeKeyNotification, NSWindow.didResignKeyNotification, NSWindow.didChangeOcclusionStateNotification] {
                watching.append(NotificationCenter.default.addObserver(forName: name, object: window, queue: .main) { [weak self] _ in
                    MainActor.assumeIsolated { self?.windowChanged() }
                })
            }
            let link = displayLink(target: self, selector: #selector(tick))
            link.add(to: .main, forMode: .common)
            self.link = link
        }
        windowChanged()
        sizeChanged()
        wantFrame()
    }

    // MARK: Pointer

    /// The pointer is over the editor's part of the slot: the editor's cursor shows, and the page hears of no moves.
    private var inside = false {
        didSet {
            guard inside != oldValue else { return }
            page?.pageIgnoresPointer(inside)
            if !inside {
                send(["t": "leave"])
                NSCursor.arrow.set()
            }
            showCursor()
        }
    }
    /// Buttons pressed here and not let go: the pointer stays the editor's until they are, wherever it goes.
    private var pressed = 0
    private var cursorHidden = false

    private static let cursors: [String: NSCursor] = [
        "pointer": .pointingHand, "text": .iBeam, "crosshair": .crosshair, "grab": .openHand, "grabbing": .closedHand,
        "not-allowed": .operationNotAllowed, "ew-resize": .resizeLeftRight, "ns-resize": .resizeUpDown,
        "move": .openHand,   // AppKit has no four-arrow cursor, and none for "wait" (the arrow)
    ]

    private func showCursor() {
        let hide = inside && last.cursor == "none"
        if hide != cursorHidden {
            cursorHidden = hide
            if hide { NSCursor.hide() } else { NSCursor.unhide() }
        }
        guard inside, !hide else { return }
        let cursor = Self.cursors[last.cursor] ?? .arrow
        if NSCursor.current !== cursor { cursor.set() }
    }

    private func at(_ event: NSEvent) -> (x: Double, y: Double) {
        let point = convert(event.locationInWindow, from: nil)
        return (Double(point.x), Double(point.y))
    }

    private static func mods(_ flags: NSEvent.ModifierFlags) -> Int {
        (flags.contains(.shift) ? 1 : 0) + (flags.contains(.control) ? 2 : 0) + (flags.contains(.option) ? 4 : 0) + (flags.contains(.command) ? 8 : 0)
    }

    /// The pointer moved with no button held: the editor's where the page says so, and "leave" once when it is not.
    private func moved(_ event: NSEvent) {
        let mine = pressed > 0 || page?.editorTakes(event.locationInWindow) ?? true
        if mine {
            let point = at(event)
            send(["t": "move", "x": point.x, "y": point.y])
        }
        inside = mine
    }

    private func button(_ b: Int, down: Bool, _ event: NSEvent) {
        if down {
            pressed += 1
            inside = true
        }
        let point = at(event)
        send(["t": "button", "x": point.x, "y": point.y, "b": b, "down": down, "mods": Self.mods(event.modifierFlags)])
        guard !down else { return }
        pressed = max(0, pressed - 1)
        if pressed == 0 { moved(event) }   // let go over the page: the pointer is the page's again
    }

    override func mouseMoved(with event: NSEvent) { moved(event) }
    override func mouseEntered(with event: NSEvent) { moved(event) }
    override func mouseExited(with event: NSEvent) { if pressed == 0 { inside = false } }
    override func mouseDown(with event: NSEvent) { button(0, down: true, event) }
    override func mouseUp(with event: NSEvent) { button(0, down: false, event) }
    override func mouseDragged(with event: NSEvent) { moved(event) }
    override func rightMouseDown(with event: NSEvent) { button(1, down: true, event) }
    override func rightMouseUp(with event: NSEvent) { button(1, down: false, event) }
    override func rightMouseDragged(with event: NSEvent) { moved(event) }
    override func otherMouseDown(with event: NSEvent) { if event.buttonNumber == 2 { button(2, down: true, event) } }
    override func otherMouseUp(with event: NSEvent) { if event.buttonNumber == 2 { button(2, down: false, event) } }
    override func otherMouseDragged(with event: NSEvent) { moved(event) }

    override func scrollWheel(with event: NSEvent) {
        if !inside { moved(event) }   // the wheel turned before the pointer moved: the editor learns where it is
        send(["t": "scroll", "dx": Double(event.scrollingDeltaX), "dy": Double(event.scrollingDeltaY),
              "precise": event.hasPreciseScrollingDeltas, "mods": Self.mods(event.modifierFlags)])
    }

    override func magnify(with event: NSEvent) {
        send(["t": "zoom", "f": 1 + Double(event.magnification)])
    }

    /// A drag of files over the editor's part of the slot (AppWebView's dragging methods): "hover", "drop" or "cancel".
    func files(_ phase: String, _ paths: [String], at windowPoint: NSPoint) {
        let point = convert(windowPoint, from: nil)
        send(["t": "files", "phase": phase, "paths": paths, "x": Double(point.x), "y": Double(point.y)])
    }

    // MARK: Keyboard

    private var focused = false {
        didSet { if focused != oldValue { send(["t": "focus", "on": focused]) } }
    }
    /// The text being composed (a dead key, an input method).
    private var marked = ""

    override func becomeFirstResponder() -> Bool {
        focused = window?.isKeyWindow == true
        return true
    }

    override func resignFirstResponder() -> Bool {
        unmarkText()
        focused = false
        return true
    }

    private func key(_ event: NSEvent, down: Bool) {
        send(["t": "key", "code": Int(event.keyCode), "chars": event.charactersIgnoringModifiers ?? "", "down": down,
              "repeat": down && event.isARepeat, "mods": Self.mods(event.modifierFlags)])
    }

    override func keyDown(with event: NSEvent) {
        key(event, down: true)
        guard event.modifierFlags.intersection([.command, .control]).isEmpty else { return }
        // the input system only where text is being typed: elsewhere a held key would bring up its accent menu, and
        // an input method would take the shortcuts
        if last.ime != nil { interpretKeyEvents([event]) } else { insertText(event.characters ?? "", replacementRange: NSRange(location: NSNotFound, length: 0)) }
    }

    override func keyUp(with event: NSEvent) { key(event, down: false) }

    override func flagsChanged(with event: NSEvent) {
        send(["t": "mods", "mods": Self.mods(event.modifierFlags)])
    }

    /// The editor's own shortcuts, while it has the keyboard. Quit, Close, Hide, Minimise, Settings and the next window
    /// stay the app's.
    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        let chord = event.modifierFlags.intersection([.command, .shift, .option, .control])
        guard event.type == .keyDown, window?.firstResponder === self, chord.contains(.command) else {
            return super.performKeyEquivalent(with: event)
        }
        if chord == .command, ["q", "w", "h", "m", ",", "`"].contains(event.charactersIgnoringModifiers?.lowercased() ?? "") { return false }
        key(event, down: true)   // AppKit sends no keyUp for these: the editor lets the key go itself
        return true
    }

    func insertText(_ string: Any, replacementRange: NSRange) {
        unmarkText()
        let typed = (string as? NSAttributedString)?.string ?? string as? String ?? ""
        // return, tab, delete, escape and the arrows went as keys
        let text = String(String.UnicodeScalarView(typed.unicodeScalars.filter { $0.value >= 0x20 && $0.value != 0x7F && !(0xF700...0xF8FF).contains($0.value) }))
        if !text.isEmpty { send(["t": "text", "s": text]) }
    }

    func setMarkedText(_ string: Any, selectedRange: NSRange, replacementRange: NSRange) {
        marked = (string as? NSAttributedString)?.string ?? string as? String ?? ""
        send(["t": "preedit", "s": marked])
    }

    func unmarkText() {
        guard !marked.isEmpty else { return }
        marked = ""
        send(["t": "preedit", "s": ""])
    }

    func hasMarkedText() -> Bool { !marked.isEmpty }
    func markedRange() -> NSRange { marked.isEmpty ? NSRange(location: NSNotFound, length: 0) : NSRange(location: 0, length: marked.utf16.count) }
    func selectedRange() -> NSRange { NSRange(location: NSNotFound, length: 0) }
    func attributedSubstring(forProposedRange range: NSRange, actualRange: NSRangePointer?) -> NSAttributedString? { nil }
    func validAttributesForMarkedText() -> [NSAttributedString.Key] { [] }
    func characterIndex(for point: NSPoint) -> Int { 0 }
    override func doCommand(by selector: Selector) {}   // the key itself already went

    /// Where the input method's window goes: at the text the editor's last frame said is being typed.
    func firstRect(forCharacterRange range: NSRange, actualRange: NSRangePointer?) -> NSRect {
        window?.convertToScreen(convert(last.ime ?? .zero, to: nil)) ?? .zero
    }
}
