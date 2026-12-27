// Creator Toolset, the Mac app: the site in a window, this Mac's AI in the menu bar, and
// Review notes as Mac notifications. The web app stays the one UI (see README.md).
import Sparkle
import SwiftUI
import WebKit

@main
enum CreatorToolsetMacEntry {
    static func main() {
        MacIncidents.onLaunch()
        if #available(macOS 15.0, *) {
            CreatorToolsetMacApp15.main()
        } else {
            CreatorToolsetMacApp.main()
        }
    }
}

/// Shared launch state for both the macOS 15+ App (which suppresses auto-opening the main window until
/// AppDelegate decides it is a normal interactive launch) and the macOS 14 fallback App.
@MainActor
private final class LaunchBootstrap {
    let shell: Shell
    /// Sparkle: reads the appcast at FEED_URL every hour and installs what it finds (Info.plist keys from
    /// build-app.sh). A build without a feed (`swift run`) starts no updater.
    let updater = SPUUpdater(hostBundle: .main, applicationBundle: .main,
                             userDriver: UpdateDriver(hostBundle: .main, delegate: nil),
                             delegate: UpdateWhenIdle.shared)

    init() {
        let defaults = UserDefaults.standard
        let quietAt = defaults.object(forKey: UpdateWhenIdle.quietRelaunchKey) as? Date
        defaults.removeObject(forKey: UpdateWhenIdle.quietRelaunchKey)
        AppDelegate.quietLaunch = isQuietRelaunch(at: quietAt, now: Date())
        let shell = Shell()
        if !shell.runsHere { MacIncidents.finishLaunch() }
        self.shell = shell
        AppDelegate.shell = shell   // links arrive at the delegate, also while the window is closed
        watchForUpdates(updater)
    }
}

@MainActor
private func bindOpenWindow(_ shell: Shell, _ openWindow: OpenWindowAction) {
    shell.openWindowID = { openWindow(id: $0) }
}

@available(macOS 15.0, *)
struct CreatorToolsetMacApp15: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    @Environment(\.openWindow) private var openWindow
    @StateObject private var shell: Shell
    private let updater: SPUUpdater

    init() {
        let boot = LaunchBootstrap()
        _shell = StateObject(wrappedValue: boot.shell)
        updater = boot.updater
    }

    var body: some Scene {
        let _ = bindOpenWindow(shell, openWindow)
        Window("Creator Toolset", id: "main") {
            WebWindow(shell: shell)
        }
        .mainWindowChrome(shell: shell, updater: updater)
        .defaultLaunchBehavior(.suppressed)

        SecondaryScenes(shell: shell, updater: updater)
    }
}

struct CreatorToolsetMacApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    @Environment(\.openWindow) private var openWindow
    @StateObject private var shell: Shell
    private let updater: SPUUpdater

    init() {
        let boot = LaunchBootstrap()
        _shell = StateObject(wrappedValue: boot.shell)
        updater = boot.updater
    }

    var body: some Scene {
        let _ = bindOpenWindow(shell, openWindow)
        Window("Creator Toolset", id: "main") {
            WebWindow(shell: shell)
        }
        .mainWindowChrome(shell: shell, updater: updater)

        SecondaryScenes(shell: shell, updater: updater)
    }
}

private struct SecondaryScenes: Scene {
    @ObservedObject var shell: Shell
    let updater: SPUUpdater

    var body: some Scene {
        Window("About \(AboutDetails.appName)", id: "about") {
            AboutView()
        }
        .windowStyle(.hiddenTitleBar)
        .windowResizability(.contentSize)
        .defaultPosition(.center)
        .commandsRemoved()

        Window("This Mac", id: "this-mac") {
            ThisMacView(shell: shell)
        }
        .windowResizability(.contentMinSize)

        Window("Run your own server", id: "guide") {
            GuideView(shell: shell)
        }
        .windowResizability(.contentMinSize)

        MenuBarExtra {
            ActivityPanel(shell: shell, checkForUpdates: { updater.checkForUpdates() })
        } label: {
            MenuBarLabel(shell: shell)
        }
        .menuBarExtraStyle(.window)
    }
}

private extension Scene {
    func mainWindowChrome(shell: Shell, updater: SPUUpdater) -> some Scene {
        // first open: most of the screen (the 960×640 minimum squeezed every page)
        defaultSize(roomyWindowFrame(screen: NSScreen.main?.visibleFrame ?? CGRect(x: 0, y: 0, width: 1440, height: 900)).size)
            .windowStyle(.hiddenTitleBar)
            .commands {
                CommandGroup(replacing: .appInfo) {
                    Button("About \(AboutDetails.appName)") { shell.openWindowID?("about") }
                    UpdateMenuItem { updater.checkForUpdates() }
                }
                // the one Settings: the server's own (This Mac is a section there, and in the Servers menu)
                CommandGroup(replacing: .appSettings) {
                    Button("Settings…") { shell.openSettings() }.keyboardShortcut(",", modifiers: .command)
                }
                CommandMenu("Record") {
                    if Recorder.available {
                        // its shortcut is global and the user's own (RecordShortcut.swift), shown in Recording Shortcut
                        Button("New Recording…") { shell.recorder.openToolbar() }
                        Button("Stop Recording") { shell.recorder.stop() }.keyboardShortcut(".", modifiers: [.command, .option])
                        Divider()
                        Button("All Recordings") { shell.showWindow(href: "/record") }
                        RecordingMenu(recorder: shell.recorder)
                    } else {
                        Text("Screen recording needs macOS 15")
                    }
                }
                CommandMenu("Servers") {
                    ServersMenu(shell: shell)
                }
                CommandMenu("Go") {
                    AppToolItems(shell: shell)
                    Divider()
                    Button("Back") { shell.webView.goBack() }.keyboardShortcut("[", modifiers: .command)
                    Button("Forward") { shell.webView.goForward() }.keyboardShortcut("]", modifiers: .command)
                    Button("Reload") { shell.webView.reload() }.keyboardShortcut("r", modifiers: .command)
                    PluginMenuItems(shell: shell)
                }
            }
    }
}

/// Sparkle installs a downloaded update when the app quits, and this app lives in the menu bar and never quits, so
/// updates waited forever (a build two days old while newer ones shipped). Instead: install and relaunch while the
/// person is away (`updateMayInstall`), with no AI job on this Mac and no recording; when they press Restart to Update
/// (the page's Update button, the menus: Updates.swift); or when they quit, as before.
final class UpdateWhenIdle: NSObject, ObservableObject, SPUUpdaterDelegate {
    static let shared = UpdateWhenIdle()
    /// The quiet update found its idle moment itself: no question then.
    private var quiet = false
    /// When this process started, and the defaults where a relaunch onto an update writes its time (`chainsUpdate`)
    /// and whether the relaunched app should stay quietly in the menu bar (`relaunchesQuietly`).
    private let launched = Date()
    static let relaunchKey = "updateRelaunchedAt"
    static let quietRelaunchKey = "updateQuietRelaunchAt"

    /// The downloaded update: its version, whether its release is marked critical (release.sh CRITICAL=1), since when
    /// it waits, and whether Restart to Update was pressed and now waits for what's running (Update When Done).
    struct Held: Equatable {
        let version: String
        var critical: Bool
        let since: Date
        var waiting = false
    }
    @MainActor @Published private(set) var held: Held?
    /// Sparkle's install of the held update, run once: by the quiet moment or by a press.
    @MainActor private var install: (() -> Void)?
    /// watchForUpdates sets it; nil in a build without a feed.
    @MainActor var updater: SPUUpdater?
    /// A server this Mac works for needs a newer app (Worker.swift, exit 3): the update is offered as a critical one.
    @MainActor private var needed = false

    /// The server needs a newer app: a held update gets its card on the page at once (as a critical release does), and
    /// with none held a check runs now; what it finds is held the same way.
    @MainActor func neededByServer() {
        needed = true
        if held != nil { held?.critical = true } else { updater?.checkForUpdatesInBackground() }
    }

    /// A check now, unless one runs or an update is held (Sparkle does nothing then).
    @MainActor func checkNow() {
        guard let updater, !updater.sessionInProgress else { return }
        updater.checkForUpdatesInBackground()
    }

    func updater(_ updater: SPUUpdater, willInstallUpdateOnQuit item: SUAppcastItem,
                 immediateInstallationBlock install: @escaping () -> Void) -> Bool {
        MainActor.assumeIsolated {
            self.install = install
            held = Held(version: item.displayVersionString, critical: item.isCriticalUpdate || needed, since: Date())
            if chainsUpdate(relaunchedAt: UserDefaults.standard.object(forKey: Self.relaunchKey) as? Date, launched: launched, now: Date()) {
                UserDefaults.standard.removeObject(forKey: Self.relaunchKey)
                held?.waiting = true
                // no question, also for nobody at the Mac after a quiet one: it installs once nothing would be cut off
                whenIdle(every: 5, inBackground: false) { [weak self] in
                    MainActor.assumeIsolated {
                        self?.quiet = true
                        self?.installHeld()
                    }
                }
            }
        }
        whenIdle(every: 60, inBackground: true) { [weak self] in
            MainActor.assumeIsolated {
                guard let self, self.install != nil else { return }   // a press installed it already
                self.quiet = true
                self.installHeld()
            }
        }
        return true
    }

    /// Restart to Update. Something running is asked about first (below), as for any install that is not the quiet one.
    @MainActor func installNow() {
        guard held != nil, install != nil else { return }
        quiet = false   // a press asks first, whatever a quiet install that failed left set
        held?.waiting = true
        installHeld()
    }

    @MainActor private func installHeld() {
        guard let install else { return }
        self.install = nil
        install()
    }

    /// A held update's cycle only ends when its install failed or was called off: nothing is held any more, so the
    /// buttons go back to Check for Updates… instead of waiting for an install that won't come.
    func updater(_ updater: SPUUpdater, didFinishUpdateCycleFor updateCheck: SPUUpdateCheck, error: (any Error)?) {
        MainActor.assumeIsolated {
            held = nil
            install = nil
        }
        // this launch's check found nothing newer: the relaunch it came from asks no more
        if let at = UserDefaults.standard.object(forKey: Self.relaunchKey) as? Date, at < launched {
            UserDefaults.standard.removeObject(forKey: Self.relaunchKey)
        }
    }

    /// The relaunch opens the page the window was on, not Home — and stays quietly in the menu bar if the app was
    /// not active or had no visible window (so background updates never pop up over a show or game).
    func updaterWillRelaunchApplication(_ updater: SPUUpdater) {
        let now = Date()
        MainActor.assumeIsolated {
            AppDelegate.shell?.rememberPageForRelaunch()
            let hasVisible = NSApp.windows.contains { $0.isVisible && $0.styleMask.contains(.titled) }
            if relaunchesQuietly(appActive: NSApp.isActive, hasVisibleWindow: hasVisible) {
                UserDefaults.standard.set(now, forKey: Self.quietRelaunchKey)
            } else {
                UserDefaults.standard.removeObject(forKey: Self.quietRelaunchKey)
            }
        }
        UserDefaults.standard.set(now, forKey: Self.relaunchKey)
    }

    /// Every install and relaunch passes here once. Something the relaunch would
    /// cut off: ask first. Update When Done waits for it; Update Now goes ahead.
    func updater(_ updater: SPUUpdater, shouldPostponeRelaunchForUpdate item: SUAppcastItem,
                 untilInvokingBlock install: @escaping () -> Void) -> Bool {
        MainActor.assumeIsolated {
            guard !quiet, let shell = AppDelegate.shell else { return false }
            let cut = Self.wouldInterrupt(shell)
            guard !cut.isEmpty else { return false }
            let a = NSAlert()
            a.messageText = "Updating now stops what's running"
            a.informativeText = cut.map { "• \($0)" }.joined(separator: "\n")
                + (shell.runsHere ? "\n\nAI Editor steps start again by themselves after the update." : "")
            a.addButton(withTitle: "Update When Done")
            a.addButton(withTitle: "Update Now")
            // asked from the run loop, not inside Sparkle's call: see UpdateDriver
            RunLoop.main.perform {
                MainActor.assumeIsolated {
                    NSApp.activate()
                    if a.runModal() == .alertFirstButtonReturn { self.whenIdle(every: 5, inBackground: false, install) } else { install() }
                }
            }
            return true
        }
    }

    /// One line per thing a relaunch cuts off. The server's own work only counts when it runs on this Mac.
    /// `countAI` false: the AI jobs are past the wait's cap (aiHoldsUpdate) and no longer count.
    @MainActor static func wouldInterrupt(_ shell: Shell, countAI: Bool = true) -> [String] {
        var cut: [String] = []
        if shell.recorder.busy && shell.recorder.phase != .toolbar { cut.append("Your screen recording") }
        let ai = countAI ? shell.runners.running : 0
        if ai > 0 { cut.append("\(ai) AI request\(ai == 1 ? "" : "s") on this Mac") }
        if shell.runsHere { cut += shell.rows.active.filter { $0.id != "mac" }.map { "\($0.title) (\($0.detail))" } }
        return cut
    }

    /// Calls `go` once no AI job of any server runs on this Mac (waiting at most 30 min for them: aiHoldsUpdate) and
    /// nothing records; for the quiet updates also only while nobody is at the Mac (`updateMayInstall`).
    private func whenIdle(every seconds: TimeInterval, inBackground: Bool, _ go: @escaping () -> Void) {
        let since = Date()
        Timer.scheduledTimer(withTimeInterval: seconds, repeats: true) { timer in
            MainActor.assumeIsolated {
                guard let shell = AppDelegate.shell, !shell.recorder.busy else { return }
                let holds = aiHoldsUpdate(running: shell.runners.running, drawing: shell.runners.drawing, waited: Date().timeIntervalSince(since))
                guard !holds else { return }
                if inBackground {
                    let away = CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: CGEventType(rawValue: ~0)!)
                    guard updateMayInstall(appActive: NSApp.isActive, aiJobs: 0, recording: shell.recorder.busy,
                                           secondsSinceInput: away) else { return }
                } else {
                    guard Self.wouldInterrupt(shell, countAI: false).isEmpty else { return }
                }
                timer.invalidate()
                go()
            }
        }
    }
}

/// How long a quit waits for the Designer to save before it asks.
let quitWaitsForDesigner: TimeInterval = 10

/// `work`'s answer, or nil once `seconds` pass without one. The work itself goes on.
@MainActor func answer<T: Sendable>(within seconds: TimeInterval, _ work: @escaping @MainActor () async -> T) async -> T? {
    await withCheckedContinuation { (done: CheckedContinuation<T?, Never>) in
        var waiting = true
        let finish: @MainActor (T?) -> Void = { value in
            guard waiting else { return }
            waiting = false
            done.resume(returning: value)
        }
        Task { @MainActor in finish(await work()) }
        Task { @MainActor in
            try? await Task.sleep(for: .seconds(seconds))
            finish(nil)
        }
    }
}

/// Whether a downloaded update may quit and relaunch the app now: the app is in the background, nothing runs in it,
/// and nobody has touched the keyboard or the mouse for 5 minutes. In the background alone was not enough: a minute
/// in another app (the owner, 11-11, with a release about every hour) closed this one while he was working with it,
/// three times in an afternoon, and each looked like a crash.
func updateMayInstall(appActive: Bool, aiJobs: Int, recording: Bool, secondsSinceInput: Double) -> Bool {
    !appActive && aiJobs == 0 && !recording && secondsSinceInput >= 300
}

/// Whether an update the launch check just downloaded installs at once, unasked: this launch is an update's relaunch
/// (written at `relaunchedAt`, before this process started) from under 10 minutes ago. Sparkle looks for nothing newer
/// while it holds a download, so Restart to update landed on a version already behind (0.20.0, then 0.20.1 two minutes
/// later) and the person had to restart twice.
func chainsUpdate(relaunchedAt: Date?, launched: Date, now: Date) -> Bool {
    guard let at = relaunchedAt else { return false }
    return at <= launched && now.timeIntervalSince(at) < 600
}

/// Whether an update relaunch stays quietly in the menu bar instead of popping open the main window:
/// true whenever the app was in the background or had no visible window.
func relaunchesQuietly(appActive: Bool, hasVisibleWindow: Bool) -> Bool {
    !appActive || !hasVisibleWindow
}

/// Whether a saved quiet-relaunch timestamp is fresh enough to suppress presenting the window on this launch.
func isQuietRelaunch(at: Date?, now: Date) -> Bool {
    guard let at else { return false }
    let elapsed = now.timeIntervalSince(at)
    return elapsed >= 0 && elapsed < 300
}

/// Whether macOS started the app as an "Open at login" item (kAEOpenApplication with keyAELaunchedAsLogInItem).
@MainActor func launchedAsLoginItem() -> Bool {
    guard let event = NSAppleEventManager.shared().currentAppleEvent,
          event.eventID == kAEOpenApplication,
          let prop = event.paramDescriptor(forKeyword: keyAEPropData) else { return false }
    return prop.enumCodeValue == keyAELaunchedAsLogInItem
}

final class AppDelegate: NSObject, NSApplicationDelegate {
    @MainActor static var shell: Shell?
    /// True when this process started from a quiet background update relaunch.
    @MainActor static var quietLaunch = false
    /// Set once the user explicitly asks to open a window this launch (prevents quiet-launch cleanup from closing it).
    @MainActor static var windowRequested = false
    /// Windows closed by a quiet launch: suppressed in NSWindow.willCloseNotification without a timing race.
    @MainActor private static var quietClosed: Set<ObjectIdentifier> = []

    /// Set when the app starts quitting: quitting (and the relaunches that quit) closes the windows too.
    static var quitting = false

    /// The menu bar item stays up when the window is closed.
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        false
    }

    /// The app's icon clicked (Dock, Finder, Spotlight) while it runs: the window back, also after the red button
    /// closed it and took the app out of the Dock, when the system's own reopen did nothing.
    @MainActor func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        Self.windowRequested = true
        if let shell = Self.shell {
            shell.showWindow()
            return false
        }
        NSApp.setActivationPolicy(.regular)
        NSApp.activate(ignoringOtherApps: true)
        return true
    }

    @MainActor func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        if Self.shell?.nativeEditor.isDirty == true {
            NSApp.activate(ignoringOtherApps: true)
            let alert = NSAlert()
            alert.messageText = "You have unsaved changes in the editor."
            alert.informativeText = "Quitting discards them."
            alert.addButton(withTitle: "Cancel")
            alert.addButton(withTitle: "Quit Anyway")
            guard alert.runModal() == .alertSecondButtonReturn else {
                ScreenPermission.cancelRelaunch()
                return .terminateCancel
            }
        }
        if let designer = Self.shell?.nativeDesigner, designer.isRunning {
            Task { @MainActor in
                // nil: no answer yet (a design still opening, a slow save). The app takes no clicks or keys while
                // a quit waits, so it asks instead of looking frozen until the Designer is done.
                let ready = await answer(within: quitWaitsForDesigner) { await designer.readyToQuit() }
                if ready != true {
                    NSApp.activate(ignoringOtherApps: true)
                    let alert = NSAlert()
                    alert.messageText = ready == nil ? "The Designer is still working." : "The Designer has unsaved changes."
                    alert.informativeText = (ready == nil ? "Cancel to let it finish." : "Cancel to save your work.")
                        + " Quitting now may lose changes in an open tab."
                    alert.addButton(withTitle: "Cancel")
                    alert.addButton(withTitle: "Quit Anyway")
                    guard alert.runModal() == .alertSecondButtonReturn else {
                        ScreenPermission.cancelRelaunch()
                        NSApp.reply(toApplicationShouldTerminate: false)
                        return
                    }
                }
                if self.finishQuit() == .terminateNow { NSApp.reply(toApplicationShouldTerminate: true) }
            }
            return .terminateLater
        }
        return finishQuit()
    }

    @MainActor private func finishQuit() -> NSApplication.TerminateReply {
        AppDelegate.quitting = true
        Self.shell?.nativeEditor.terminateSynchronously()
        Self.shell?.nativeDesigner.terminateSynchronously()
        // the server on this Mac exits before the app does; reply on the main RunLoop (not DispatchQueue.main)
        // so .terminateLater cannot deadlock even if NSApp.terminate was called from a main-queue block
        guard let server = Self.shell?.server, server.stopForQuit(then: {
            let main = CFRunLoopGetMain()
            CFRunLoopPerformBlock(main, CFRunLoopMode.commonModes.rawValue) {
                MainActor.assumeIsolated { NSApp.reply(toApplicationShouldTerminate: true) }
            }
            CFRunLoopWakeUp(main)
        }) else { return .terminateNow }
        return .terminateLater
    }

    @MainActor func applicationWillTerminate(_ notification: Notification) {
        MacIncidents.finishLaunch()
        ScreenPermission.spawnRelaunchIfRequested()
    }

    @MainActor func applicationDidFinishLaunching(_ notification: Notification) {
        QuitGuard.shared.install()
        let stayQuiet = Self.quietLaunch || launchedAsLoginItem()
        if stayQuiet {
            // macOS 14 (no defaultLaunchBehavior): close any auto-opened window and stay quietly in the menu bar
            let closeTitled = {
                guard !Self.windowRequested else { return }
                for w in NSApp.windows where w.styleMask.contains(.titled) {
                    Self.quietClosed.insert(ObjectIdentifier(w))
                    w.orderOut(nil)
                    w.close()
                }
                NSApp.setActivationPolicy(.accessory)
            }
            closeTitled()
            RunLoop.main.perform {
                MainActor.assumeIsolated {
                    closeTitled()
                }
            }
        } else {
            // Info.plist sets LSUIElement = true and macOS 15+ suppresses auto-open so quiet launches never steal focus;
            // a normal launch opens the main window, joins the Dock and comes forward.
            Self.shell?.showWindow()
        }
        // the last window closed: out of the Dock and the app switcher, still in the menu bar (Shell.showWindow brings it back)
        NotificationCenter.default.addObserver(forName: NSWindow.willCloseNotification, object: nil, queue: .main) { note in
            let closing = note.object as? NSWindow
            RunLoop.main.perform {   // not a main-queue block: its runModal would hold dictation back (UpdateDriver)
                MainActor.assumeIsolated {
                    let quietClose = closing.map { AppDelegate.quietClosed.remove(ObjectIdentifier($0)) != nil } ?? false
                    guard !NSApp.windows.contains(where: { $0 !== closing && $0.isVisible && $0.styleMask.contains(.titled) }) else { return }
                    NSApp.setActivationPolicy(.accessory)
                    let key = "keepsRunningSaid"
                    guard closeNoticeNeeded(quitting: AppDelegate.quitting || quietClose, said: UserDefaults.standard.bool(forKey: key)) else { return }
                    UserDefaults.standard.set(true, forKey: key)
                    let a = NSAlert()
                    a.messageText = "Creator Toolset keeps running"
                    a.informativeText = "It stays in the menu bar. Click its icon there to open the window again, or choose Quit to stop it."
                    a.runModal()
                }
            }
        }
    }

    /// A creatortoolset:// link (or the site's own https link) opened anywhere: that page in the window, brought forward.
    @MainActor func application(_ application: NSApplication, open urls: [URL]) {
        guard let shell = Self.shell else { return }
        for url in urls {
            // an account sign-in's one-time code: swapped for the account, never loaded as a page
            if let code = accountCode(from: url) {
                shell.accountLink(code)
                continue
            }
            if isConnectDone(url) {
                shell.showWindow()
                continue
            }
            // a team invite: that server added and made the one the window opens, once the person says yes (any web
            // page can open this link, so the server's name is shown first)
            if let link = inviteLink(from: url), let host = serverInput(link)?.url.host {
                NSApp.activate(ignoringOtherApps: true)
                let a = NSAlert()
                a.messageText = "Join a team on \(host)?"
                a.informativeText = "Creator Toolset adds this server, opens it from now on and shows the invite. Join only if you know who sent it."
                a.addButton(withTitle: "Join")
                a.addButton(withTitle: "Cancel")
                if a.runModal() == .alertFirstButtonReturn { shell.addServer(link) }
                continue
            }
            // a page link for a specific server: creatortoolset://open?link=https://<server>/review/<id>. Known servers
            // switch and open right away; an unknown server asks before adding itself.
            if let link = openLink(from: url) {
                if !shell.openKnown(link), let host = link.site.host {
                    NSApp.activate(ignoringOtherApps: true)
                    let a = NSAlert()
                    a.messageText = "Open \(host) in Creator Toolset?"
                    a.informativeText = "Creator Toolset adds this server and opens the link there. Open only if you trust this server."
                    a.addButton(withTitle: "Open")
                    a.addButton(withTitle: "Cancel")
                    if a.runModal() == .alertFirstButtonReturn { shell.addServer(link.site.absoluteString, href: link.href) }
                }
                continue
            }
            if ["http", "https"].contains(url.scheme?.lowercased() ?? ""),
               let link = siteLink(from: url.absoluteString), shell.openKnown(link) {
                continue
            }
            if let href = appHref(from: url, site: shell.base) { shell.showWindow(href: href) }
        }
    }
}

/// The main window: the server's page, or, with no server picked, a screen to pick or add one.
struct WebWindow: View {
    @ObservedObject var shell: Shell

    var body: some View {
        ZStack {
            WebViewHost(webView: shell.webView)
                .ignoresSafeArea()
            if !shell.hasServer {
                PickServerView(shell: shell)
            } else if shell.runsHere, let problem = shell.serverProblem {
                ServerProblemView(problem: problem, shell: shell)
            }
        }
        .frame(minWidth: 960, minHeight: 640)
        .onAppear {
            // the first window shown: the login item is on for a copy in /Applications, and that is said once
            if LoginItem.setOnce() { Task { @MainActor in LoginItem.explainOnce() } }
        }
        .onDisappear {
            MicTest.stop()
        }
    }
}

/// The server on this Mac could not start: the plain words, Try again and the log (the technical reason is logged).
struct ServerProblemView: View {
    let problem: String
    @ObservedObject var shell: Shell

    var body: some View {
        VStack(spacing: 14) {
            Text(problem).multilineTextAlignment(.center)
            HStack {
                Button("Open log") { shell.openServerLog() }
                Button("Try again") { shell.retryServer() }
                    .keyboardShortcut(.defaultAction)
            }
        }
        .frame(width: 440)
        .padding(32)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(.background)
    }
}

struct WebViewHost: NSViewRepresentable {
    let webView: WKWebView

    func makeNSView(context: Context) -> WKWebView { webView }

    func updateNSView(_ nsView: WKWebView, context: Context) {}
}

/// "Pick or add a server": the window when no server is picked (This Mac's server off and none added, or the
/// picked one removed). There is no default site.
struct PickServerView: View {
    @ObservedObject var shell: Shell

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("Pick or add a server").font(.title2.bold())
            Text("Creator Toolset runs on a server: the one this app runs on this Mac, or one of your own.")
                .foregroundStyle(.secondary)
            ForEach(shell.listed) { s in
                Button {
                    shell.select(s.id)
                } label: {
                    Label(s.id == thisMacID ? "Run the server on this Mac" : "\(s.name)  \(s.url)",
                          systemImage: s.id == thisMacID ? "laptopcomputer" : "server.rack")
                }
            }
            AddServerField(shell: shell)
        }
        .frame(width: 440)
        .padding(32)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(.background)
    }
}

/// An address (or a one-time sign-in link) and Add server.
struct AddServerField: View {
    @ObservedObject var shell: Shell
    @State private var address = ""
    @State private var problem: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                TextField("Server address, such as https://tools.example.com", text: $address)
                    .onSubmit { add() }
                Button("Add server") { add() }.disabled(address.trimmingCharacters(in: .whitespaces).isEmpty)
            }
            Text(problem ?? "Then sign in on its page in the window.")
                .font(.caption).foregroundStyle(problem == nil ? Color.secondary : Color.red)
        }
    }

    private func add() {
        problem = shell.addServer(address)
        if problem == nil { address = "" }
    }
}

/// The main menu's Servers: each server (⌥⌘1…⌥⌘9; ⌘⇧3–6 are the system's screenshot keys and ⌃⌘digits reach the
/// Workshop's list), Add server, Run your own server, This Mac.
struct ServersMenu: View {
    @ObservedObject var shell: Shell
    @Environment(\.openWindow) private var openWindow

    var body: some View {
        ForEach(Array(shell.listed.enumerated()), id: \.element.id) { index, s in
            Toggle(s.name, isOn: Binding(get: { shell.current == s.id }, set: { _ in
                shell.select(s.id)
                open("main")
            }))
            .keyboardShortcut(index < 9 ? KeyboardShortcut(KeyEquivalent(Character(String(index + 1))), modifiers: [.command, .option]) : nil)
        }
        if !shell.listed.isEmpty { Divider() }
        // only with a connect service set: without one the server can't start the link, and the item did nothing
        if connectService != nil { Button("Add this Mac to the account…") { Task { await shell.connectThisComputer() } } }
        Button("Add server…") { open("this-mac") }
        Button("Run your own server…") { open("guide") }
        Button("This Mac…") { open("this-mac") }
    }

    private func open(_ id: String) {
        AppDelegate.windowRequested = true
        NSApp.setActivationPolicy(.regular)
        openWindow(id: id)
        NSApp.activate(ignoringOtherApps: true)
    }
}

struct MenuBarLabel: View {
    @ObservedObject var shell: Shell

    var body: some View {
        Image(nsImage: menuBarImage(shell.status, waiting: shell.rows.forYou.count))
            .accessibilityLabel(menuStatusLabel(shell.status, waiting: shell.rows.forYou.count))
    }
}
