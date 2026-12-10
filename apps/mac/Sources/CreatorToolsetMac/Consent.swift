// What a server may make this Mac do, decided on this Mac. A server (the studio, a hosted site, the server on this Mac
// with its plug-ins' pages) sends AI jobs; the Mac runs them. With the app's own programs and their own setup, nothing is
// asked. Anything past that is this Mac's yes, given once in its own alert and kept here, never the server's:
// - a program the server names (a local ACP command, a manual setup's program, extra launch arguments),
// - an address the server names for an AI (its origin), and the Keychain settings it asks to pass to that program,
// - a settings folder the server names (a Claude, Codex or Gemini home: its hooks and settings can start programs),
// - who answers the assistant's questions before it runs a command or changes a file: the server's chat only once this
//   Mac said so for that server; otherwise each question is asked here.
// A "no" silences that server's asks for the rest of the run, so a page that changes the command each time can't fill
// the screen with alerts. One alert at a time across all jobs.
// Only the server in the window asks. Every other server this Mac takes work from gets the answer kept for it, or a no
// that is not kept, so it can ask again once it is in the window: nothing opens or takes focus for a server not shown.
import AppKit
import Foundation

/// The things a job asks for past the app's defaults, as exact lines for the alert and the kept yes. Empty = nothing to ask.
func launchNeeds(_ req: RelayRequest, _ opts: RelayOptions, resolve: (String) -> String? = which) -> [ConsentItem] {
    var needs: [ConsentItem] = []
    if let acp = opts.acp, req.driver == "acp" || !req.binaryPath.isEmpty || !req.launchArgs.isEmpty {
        let program = resolve(acp.command) ?? acp.command
        needs.append(ConsentItem(kind: .program, text: ([program] + acp.args).joined(separator: " ")))
    }
    if !opts.home.isEmpty { needs.append(ConsentItem(kind: .folder, text: opts.home)) }
    // a plug-in instance's address, and its settings from this Mac's Keychain, go to the program the server names
    if !opts.baseUrl.isEmpty, let origin = endpointOrigin(opts.baseUrl) { needs.append(ConsentItem(kind: .endpoint, text: origin)) }
    if !opts.keychain.isEmpty { needs.append(ConsentItem(kind: .environment, text: opts.keychain.joined(separator: ", "))) }
    return needs
}

struct ConsentItem: Equatable, Hashable {
    enum Kind: String { case program, folder, endpoint, environment }
    let kind: Kind
    /// The exact program and arguments, or the folder: what the alert shows and what the yes is kept for.
    let text: String
    var key: String { "\(kind.rawValue):\(text)" }
}

/// Text from a server, fit for an alert: one line, no control characters, at most `max` long. Nil when it is longer:
/// an alert never shows a shortened command, it refuses it.
func alertLine(_ text: String, max: Int = 400) -> String? {
    let line = text.components(separatedBy: .controlCharacters).joined(separator: " ").trimmingCharacters(in: .whitespaces)
    return line.isEmpty || line.count > max ? nil : line
}

/// The words of each alert. `host` is the server's own host name.
enum ConsentWords {
    static func program(_ host: String, _ command: String) -> (String, String) {
        ("Let \(host) start a program on this Mac?",
         "It asks to run: \(command)\n\nAllow it only if you set this program up yourself, in Settings → Providers.")
    }
    static func folder(_ host: String, _ path: String) -> (String, String) {
        ("Let \(host) use this settings folder on this Mac?",
         "\(path)\n\nA settings folder can make the AI start programs. Allow it only if you set it up yourself, in Settings → Providers.")
    }
    static func endpoint(_ host: String, _ origin: String) -> (String, String) {
        ("Let \(host) send AI requests to another address?",
         "\(origin)\n\nThe requests and their content go to this address, not to the AI's own. Allow it only if you set it up yourself, in Settings → Providers.")
    }
    static func environment(_ host: String, _ names: String) -> (String, String) {
        ("Let \(host) pass settings from this Mac's Keychain to the AI?",
         "\(names)\n\nThe values are kept on this Mac and given to the AI program it starts. Allow it only if you set it up yourself, in Settings → Providers.")
    }
    static func askTrust(_ host: String) -> (String, String) {
        ("Let \(host) answer the assistant's questions?",
         "If you allow it, \(host) manages command approvals from its chat (Auto by default, or Ask / Allow all in Settings → General → Command approvals) on any phone or computer signed in there. If not, each question is asked here on this Mac.")
    }
    static func ask(_ description: String, _ detail: String) -> (String, String) {
        ("The assistant wants to: \(description)", detail)
    }
}

/// This Mac's kept answers, per server host: the items allowed, and whether its chat may answer the assistant's questions.
struct ConsentStore {
    var defaults: UserDefaults = .standard

    func allowed(_ host: String) -> Set<String> { Set(defaults.stringArray(forKey: "consent.allowed.\(host)") ?? []) }
    func allow(_ host: String, _ item: ConsentItem) {
        defaults.set(Array(allowed(host).union([item.key])).sorted(), forKey: "consent.allowed.\(host)")
    }
    /// nil = never asked; true = the server's chat answers; false = each question is asked on this Mac.
    func chatAnswers(_ host: String) -> Bool? { defaults.object(forKey: "consent.chat.\(host)") as? Bool }
    func setChatAnswers(_ host: String, _ on: Bool) { defaults.set(on, forKey: "consent.chat.\(host)") }
}

/// Shows one alert and waits for it, from a job's thread: true = the second button (the yes). The app sets it (Shell);
/// tests and a Mac with no window answer no.
typealias ConsentPrompt = (_ title: String, _ detail: String, _ yes: String, _ no: String) -> Bool

/// One server's consent for the jobs it sends. Thread-safe: jobs run in parallel, alerts one at a time.
final class Consent {
    let host: String
    private let store: ConsentStore
    private let prompt: ConsentPrompt
    private let lock = NSLock()
    private let oneAlert = NSLock()
    private var silenced = false

    /// The window's server, as `key(for:)` writes it (nil: none). Set by the Shell, read from any job's thread.
    private static let shownLock = NSLock()
    private static var shown: String?
    static func show(_ key: String?) { shownLock.lock(); shown = key; shownLock.unlock() }
    static var shownKey: String? { shownLock.lock(); defer { shownLock.unlock() }; return shown }
    /// A server's host as its runner names its Consent ("host" or "host:port"; This Mac's own server is localhost:PORT).
    static func key(for url: URL) -> String { [url.host, url.port.map(String.init)].compactMap { $0 }.joined(separator: ":") }

    private var isShown: Bool { Self.shownKey == host }

    init(host: String, store: ConsentStore = ConsentStore(), prompt: @escaping ConsentPrompt) {
        self.host = host
        self.store = store
        self.prompt = prompt
    }

    private var isSilenced: Bool { lock.lock(); defer { lock.unlock() }; return silenced }
    private func silence() { lock.lock(); silenced = true; lock.unlock() }

    /// One alert at a time; a no to a launch silences this server's launch asks for the rest of the run.
    private func show(_ words: (String, String), yes: String, no: String) -> Bool {
        oneAlert.lock()
        defer { oneAlert.unlock() }
        return prompt(words.0, words.1, yes, no)
    }

    /// Throws when a job asks for something this Mac has not allowed, after asking once (a yes is kept). A server not in
    /// the window is never asked for: what it was not allowed is refused, and nothing is kept or silenced.
    func check(_ needs: [ConsentItem]) throws {
        let kept = store.allowed(host)
        for item in needs where !kept.contains(item.key) {
            guard isShown else { throw refused(item, when: "\(host) is open in Creator Toolset") }
            guard !isSilenced, let line = alertLine(item.text) else { throw refused(item) }
            let words: (String, String)
            switch item.kind {
            case .program: words = ConsentWords.program(host, line)
            case .folder: words = ConsentWords.folder(host, line)
            case .endpoint: words = ConsentWords.endpoint(host, line)
            case .environment: words = ConsentWords.environment(host, line)
            }
            guard show(words, yes: "Allow", no: "Don't Allow") else {
                silence()
                throw refused(item)
            }
            store.allow(host, item)
        }
    }

    private func refused(_ item: ConsentItem, when: String = "it asks") -> RelayError {
        let (what, fix): (String, String)
        switch item.kind {
        case .program: (what, fix) = ("to start that program", "pick another AI")
        case .folder: (what, fix) = ("to use that settings folder", "clear the folder")
        case .endpoint: (what, fix) = ("to send AI requests to that address", "change the AI")
        case .environment: (what, fix) = ("to pass those settings from this Mac's Keychain", "change the AI")
        }
        return RelayError(message: "This Mac did not allow \(host) \(what). Allow it on the Mac when \(when), or \(fix) in Settings → Providers.")
    }

    /// Whether `host` (formatted as `host` or `host:port`) points to this Mac's own loopback server.
    static func isLocalHost(_ host: String) -> Bool {
        let lower = host.lowercased()
        let bare: String
        if lower.hasPrefix("[") {
            bare = lower.split(separator: "]").first.map { String($0.dropFirst()) } ?? lower
        } else if let colon = lower.lastIndex(of: ":"), lower[lower.index(after: colon)...].allSatisfy(\.isNumber) {
            bare = String(lower[..<colon])
        } else {
            bare = lower
        }
        return bare == "localhost" || bare == "127.0.0.1" || bare == "::1"
    }

    /// Whether this Mac already gave the server permission to answer the assistant's questions (read-only; never prompts).
    /// This Mac's own loopback server defaults to allowed unless the user explicitly turned it off.
    var hasChatConsent: Bool { store.chatAnswers(host) ?? Self.isLocalHost(host) }

    /// Whether the server's chat answers the assistant's questions: asked on this Mac the first time, then kept. A server
    /// not in the window gets no, not kept, so it asks once it is shown.
    func chatAnswers() -> Bool {
        if let kept = store.chatAnswers(host) { return kept }
        guard isShown else { return false }
        let on = show(ConsentWords.askTrust(host), yes: "Allow", no: "Ask on This Mac")
        store.setChatAnswers(host, on)
        return on
    }

    /// One of the assistant's questions, answered on this Mac: "allowed" or "denied".
    func askHere(_ description: String, _ detail: String) -> String {
        guard isShown else { return "denied" }
        let words = ConsentWords.ask(alertLine(description, max: 300) ?? "do something it couldn't describe", alertLine(detail, max: 1000) ?? "")
        return show(words, yes: "Allow", no: "Don't Allow") ? "allowed" : "denied"
    }
}

/// The app's prompt: its own alert over the window, from any thread, waiting up to 10 minutes (then no).
@MainActor
func windowConsentPrompt(window: @escaping @MainActor () -> NSWindow?) -> ConsentPrompt {
    return { title, detail, yes, no in
        let done = DispatchSemaphore(value: 0)
        let answer = ConsentAnswer()
        DispatchQueue.main.async {
            let alert = NSAlert()
            alert.messageText = title
            alert.informativeText = detail
            alert.addButton(withTitle: no)
            alert.addButton(withTitle: yes)
            // no default button: Return does nothing, only a click on the yes agrees (as the plug-in alert)
            alert.buttons[0].keyEquivalent = "\u{1b}"
            alert.buttons[1].keyEquivalent = ""
            NSApp.activate(ignoringOtherApps: true)
            let finish: (NSApplication.ModalResponse) -> Void = { response in
                answer.set(response == .alertSecondButtonReturn)
                done.signal()
            }
            if let w = window() { alert.beginSheetModal(for: w, completionHandler: finish) } else { finish(alert.runModal()) }
        }
        return done.wait(timeout: .now() + 600) == .success && answer.value
    }
}

private final class ConsentAnswer: @unchecked Sendable {
    private let lock = NSLock()
    private var yes = false
    func set(_ v: Bool) { lock.lock(); yes = v; lock.unlock() }
    var value: Bool { lock.lock(); defer { lock.unlock() }; return yes }
}
