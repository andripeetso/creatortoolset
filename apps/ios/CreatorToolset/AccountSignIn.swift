import AuthenticationServices
import CreatorToolsetShared
import SwiftUI

/// The person's Creator Toolset account on this phone: one Sign in with Apple, Google or GitHub, and the phone knows
/// their computers, so none needs an address typed or a code scanned. The account server is asked nothing before a press on
/// a sign-in button. Its token is kept in the Keychain and goes only to the account server.
@MainActor
final class Account: ObservableObject {
    static let shared = Account()
    static let site = URL(string: "https://creatortoolset.com/")!
    static let setupURL = site.appending(path: "download")
    /// The connect service: it lists the computers linked to the account and connects this phone to one.
    static let connectService = URL(string: "https://connect.creatortoolset.com/")!
    static let providers = ["apple", "google", "github"]

    struct Profile: Codable, Equatable {
        var name: String
        var email: String
        /// "apple", "google" or "github": a hosted server is signed in to with the same one.
        var provider: String
        var title: String { !name.isEmpty ? name : !email.isEmpty ? email : "\(provider.capitalized) account" }
    }

    @Published private(set) var profile: Profile?
    private let key = "account"
    private var token: String? { Keychain.get(key) }
    /// The token is bound to this phone's DPoP key (signed in with its proof): it goes out only with that key's proof
    /// on every call, so a copy of it is useless elsewhere. A token from an app before binding goes as a Bearer.
    private let boundKey = "account.bound"
    var bound: Bool { UserDefaults.standard.bool(forKey: boundKey) }
    private var credential: Credential? { token.map { Credential(kind: bound ? .dpop : .bearer, token: $0) } }
    /// Monotonic counter bumped on sign-in and sign-out so stale awaits never wipe a newer session or resurrect a signed-out profile.
    private var generation: UInt64 = 0

    #if DEBUG
    /// `-signinDemo list|none|password|old|add|problem|partly|code|wrong|setup` at launch: a made-up account and its
    /// computers, for simulator screenshots (`add` opens Add a computer from More; `problem` is a sign-in that failed,
    /// `partly` a list whose added computers didn't load, `code` asks for the sign-in code, `wrong` after a wrong one,
    /// `setup` says to set it up on the website). No server is asked anything.
    static let demo = UserDefaults.standard.string(forKey: "signinDemo")
    #endif

    init() {
        if token != nil, let data = UserDefaults.standard.data(forKey: key) {
            profile = try? JSONDecoder().decode(Profile.self, from: data)
        }
        #if DEBUG
        if let demo = Self.demo, demo != "problem" { profile = Profile(name: "Sam Tiny", email: "sam@tinyacrobatics.com", provider: "apple") }
        #endif
    }

    /// A press on Sign in with Apple or Google: the account server's sign-in in the system's sheet, then the one-time
    /// code it ends with swapped for the token. False = the person closed the sheet.
    func signIn(_ provider: String) async throws -> Bool {
        let pkce = Pkce.make()
        let start = Self.loginURL(Self.site, provider, challenge: pkce.challenge)
        // asked first without following it: no connection is said here, not on a page inside the sheet
        guard try await Self.redirects(start) else { throw AccountError.refused("Sign-in isn't set up on creatortoolset.com yet") }
        guard let code = try await WebSheet.shared.open(start, ends: "account") else { return false }
        let tokenURL = API(server: Self.site, cookie: nil).url("/api/account/token")
        let data = try await Self.send(Self.site, "/api/account/token", method: "POST", json: ["code": code, "verifier": pkce.verifier],
                                       headers: ["DPoP": try DPoP.proof(method: "POST", url: tokenURL)])
        let reply = try JSONDecoder().decode(AccountToken.self, from: data)
        generation &+= 1
        Keychain.set(key, reply.token)
        guard token != nil else { throw AccountError.refused("The Keychain didn't keep the sign-in") }
        UserDefaults.standard.set(true, forKey: boundKey)
        keep(Profile(name: reply.name ?? "", email: reply.email ?? "", provider: provider))
        return true
    }

    /// Forgets the account on this phone. A computer reached only through the account goes with it; one still
    /// reachable another way stays saved.
    func signOut() {
        Task { await signOutNow() }
    }

    /// The connect service stops pushing to this phone first (it needs the account to ask), then the account goes.
    func signOutNow() async {
        let gen = generation
        let oldCredential = credential
        await AccountPush.signingOut()
        // the account's site forgets this token too (best effort: offline, it is still gone from this phone)
        if let oldCredential {
            let url = API(server: Self.site, cookie: nil).url("/api/account/sign-out")
            _ = try? await Self.send(Self.site, "/api/account/sign-out", method: "POST", json: [:], headers: oldCredential.headers(method: "POST", url: url))
        }
        guard generation == gen, token == oldCredential?.token else { return }
        forgetHere()
    }

    /// Deletes the account on its site (its sign-ins and its list of servers; App Store rule 5.1.1(v)), then forgets it
    /// here as Sign out does. The connect service stops pushing to this phone first, while the account can still ask.
    func deleteAccount() async throws {
        // a token from before binding is refused (403): stop before notifications are switched off
        guard bound else { throw APIError.server(403, "Sign in again to delete the account") }
        let gen = generation
        let oldToken = token
        await AccountPush.signingOut()
        _ = try await ask("/api/account/me", method: "DELETE")
        guard generation == gen, token == oldToken else { return }
        forgetHere()
    }

    private func forgetHere() {
        generation &+= 1
        Keychain.set(key, nil)
        UserDefaults.standard.removeObject(forKey: key)
        UserDefaults.standard.removeObject(forKey: boundKey)
        profile = nil
        AccountServers.shared.signedOut()
    }

    /// The hosted servers this account signed in to.
    func hosted() async throws -> [Computer] {
        let gen = generation
        let usedToken = token
        let me = try JSONDecoder().decode(AccountMe.self, from: try await ask("/api/account/me"))
        if generation == gen, token == usedToken, profile != nil {
            keep(Profile(name: me.name ?? "", email: me.email ?? "", provider: profile?.provider ?? ""))
        }
        return Computer.list(hosted: me.servers?.map(\.host) ?? [], added: [])
    }

    /// A hosted server, signed in to with the account's own Apple or Google in a second sheet (the sheets share the
    /// phone's browser sign-ins, so Apple or Google should not ask a second time). Nil = the person closed the sheet;
    /// `.needsPassword` = a server that does not sign in this way, which takes a username and password.
    func signIn(to computer: Computer) async throws -> SignIn.Outcome? {
        guard let provider = profile?.provider, Self.providers.contains(provider) else { return .needsPassword }
        let pkce = Pkce.make()
        let start = Self.loginURL(computer.url, provider, challenge: pkce.challenge, forSite: true)
        // an older server would sign the sheet's own browser in and never come back to the app: asked first
        guard try await Self.reaching(computer.url, { try await SignIn.takesAppSignIn(computer.url) }),
              try await Self.redirects(start) else { return .needsPassword }
        guard let code = try await WebSheet.shared.open(start, ends: "signin") else { return nil }
        return try await Self.reaching(computer.url) { try await SignIn.app(computer.url, code: code, verifier: pkce.verifier) }
    }

    /// A one-time ticket (5 min) from the account's sign-in service for a hosted server this account signed in to,
    /// bound to the key this phone's account token is bound to (its proof rides with the call) and `challenge`: the
    /// server trades it for a session (`AccountServers.hostedSession`). Needs a bound token.
    func serverTicket(host: String, challenge: String) async throws -> String {
        let data = try await ask("/api/account-signin/app-ticket", method: "POST", json: ["host": host, "challenge": challenge])
        return try JSONDecoder().decode(ServerTicket.self, from: data).ticket
    }

    /// Takes a hosted server off the account's list. The phone's own sign-in to it stays.
    func forget(_ computer: Computer) async throws {
        do {
            _ = try await ask("/api/account/servers/\(computer.name)", method: "DELETE")
        } catch APIError.server(404, _) {
            // an account server from before the list: nothing to take off
        }
    }

    private func keep(_ profile: Profile) {
        UserDefaults.standard.set(try? JSONEncoder().encode(profile), forKey: key)
        self.profile = profile
    }

    /// The account server, as this account. 401 = the token no longer works: the account is forgotten here.
    private func ask(_ path: String, method: String = "GET", json: [String: String]? = nil) async throws -> Data {
        guard let credential else { throw AccountError.signedOut }
        let gen = generation
        let usedToken = credential.token
        do {
            return try await Self.send(Self.site, path, method: method, json: json,
                                       headers: credential.headers(method: method, url: API(server: Self.site, cookie: nil).url(path)))
        } catch APIError.server(401, _) {
            if generation == gen && token == usedToken { signOut() }
            throw AccountError.signedOut
        }
    }

    /// A short token the connect service trusts for this account: the account's own token never goes there.
    /// `orNone`: nil when the account server has no connect service (503), which is nothing to report.
    func relayToken(orNone: Bool = false) async throws -> String? {
        do {
            return try JSONDecoder().decode(RelayToken.self, from: try await ask("/api/account/relay-token", method: "POST")).token
        } catch APIError.server(503, _) where orNone {
            return nil
        }
    }

    /// `create=0` keeps sign-in separate from the website’s explicit choice to create an account.
    static func loginURL(_ server: URL, _ provider: String, challenge: String, forSite: Bool = false) -> URL {
        API(server: server, cookie: nil).url("/api/account/login/\(provider)?\(forSite ? "for=site&" : "")app=1\(forSite ? "" : "&create=0")&challenge=\(challenge)")
    }

    /// Whether a sign-in start answers with its redirect to Apple or Google (anything else: no sign-in there).
    private static func redirects(_ url: URL) async throws -> Bool {
        var request = URLRequest(url: url)
        request.httpShouldHandleCookies = false
        request.timeoutInterval = 15
        let (_, response) = try await reaching(url) { try await NoRedirect.session.data(for: request) }
        return (300..<400).contains((response as? HTTPURLResponse)?.statusCode ?? 0)
    }

    /// One request to the account server or the connect service. An answer outside 200..<300 throws the server's words.
    private static func send(_ base: URL, _ path: String, method: String = "GET", json: [String: String]? = nil,
                             headers: [String: String] = [:]) async throws -> Data {
        var request = API(server: base, cookie: nil).request(path, method: method, json: json)
        for (k, v) in headers { request.setValue(v, forHTTPHeaderField: k) }
        request.httpShouldHandleCookies = false
        let (data, response) = try await reaching(base) { try await API.session.data(for: request) }
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status) else { throw APIError.server(status, API.message(data, status: status)) }
        return data
    }

    /// No connection, or the server does not answer: said with the server's name.
    private static func reaching<T>(_ url: URL, _ work: () async throws -> T) async throws -> T {
        do {
            return try await work()
        } catch is URLError {
            throw AccountError.unreachable(url.host() ?? url.absoluteString)
        }
    }
}

enum AccountError: LocalizedError, Equatable {
    case unreachable(String)
    case signedOut
    /// The server's own words, or what went wrong on the phone.
    case refused(String)

    var errorDescription: String? {
        switch self {
        case .unreachable(let host): return "Can't reach \(host). Check the connection and try again."
        case .signedOut: return "Signed out of the account. Sign in again."
        case .refused(let words): return words
        }
    }
}

/// POST /api/account/token → the account's token and who it is.
struct AccountToken: Decodable {
    let token: String
    let name: String?
    let email: String?
}

/// POST /api/account-signin/app-ticket → a hosted server's one-time ticket.
struct ServerTicket: Decodable { let ticket: String }

/// POST /api/account/relay-token → the short token for the connect service.
struct RelayToken: Decodable { let token: String }

/// GET /api/account/me. `servers` are the hosted servers this account signed in to; an older account server sends none.
struct AccountMe: Decodable {
    struct Hosted: Decodable { let host: String }
    let name: String?
    let email: String?
    let servers: [Hosted]?
}

/// GET /v1/computers on the connect service: the computers added to the account.
struct AddedComputers: Decodable {
    struct One: Decodable {
        let id: String
        let name: String
        let hostname: String
        let status: String
    }
    let computers: [One]
}

/// One of the account's computers: a hosted server it signed in to, or a computer added to the account (reached
/// through the connect service, with the computer's own password).
struct Computer: Identifiable, Equatable {
    /// The connect service's id of a computer added to the account; nil for a hosted server.
    let addedId: String?
    let name: String
    let url: URL
    var offline = false
    var id: String { url.absoluteString }

    /// https, and only a plain host name (with a port at most): the name comes from a server, and a sign-in code or a
    /// password is sent there.
    static func origin(_ host: String) -> URL? {
        guard host.count <= 253, host.wholeMatch(of: #/[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:[0-9]{1,5})?/#) != nil else { return nil }
        return SignIn.parse("https://" + host)?.origin
    }

    /// One list: hosted servers by host, added computers by name. A computer the connect service has dropped is left
    /// out; one whose link is down is "offline".
    static func list(hosted: [String], added: [AddedComputers.One]) -> [Computer] {
        hosted.compactMap { host in origin(host).map { Computer(addedId: nil, name: host, url: $0) } }
            + added.compactMap { c in
                guard c.status != "gone", c.id.wholeMatch(of: #/[0-9a-f]{32}/#) != nil, let url = origin(c.hostname) else { return nil }
                return Computer(addedId: c.id, name: c.name.isEmpty ? c.hostname : c.name, url: url,
                                offline: c.status == "inactive" || c.status == "down")
            }
    }

    /// Straight after a sign-in, an account with exactly one computer connects to it without showing a list. Not when
    /// it is offline or already on this phone: then the list says so.
    static func only(_ list: [Computer], here: [Server]) -> Computer? {
        guard list.count == 1, let one = list.first, !one.offline, !here.contains(where: { $0.id == one.id }) else { return nil }
        return one
    }

    #if DEBUG
    static let demo = list(hosted: ["studio.example.com"], added: [
        .init(id: String(repeating: "a", count: 32), name: "Sam's Mac", hostname: String(repeating: "a", count: 32) + ".tunnels.example.com", status: "healthy"),
        .init(id: String(repeating: "b", count: 32), name: "Office Mac", hostname: String(repeating: "b", count: 32) + ".tunnels.example.com", status: "inactive"),
    ])
    #endif
}

typealias Pkce = CreatorToolsetShared.Pkce

/// Where a sign-in sheet ended: creatortoolset://account (the account) or creatortoolset://signin (a hosted server),
/// with ?code=<a one-time code> or ?error=<the server's words>. Any other link is nil.
enum SheetEnd: Equatable {
    case code(String)
    case error(String)

    init?(_ url: URL, _ what: String) {
        guard url.scheme?.lowercased() == "creatortoolset", url.host()?.lowercased() == what else { return nil }
        let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        func value(_ name: String) -> String? { items.first { $0.name == name }?.value.flatMap { $0.isEmpty ? nil : $0 } }
        if let code = value("code") {
            self = .code(code)
        } else if let words = value("error") {
            self = .error(words)
        } else {
            return nil
        }
    }
}

/// Serializes sheet presentations so a new sheet never starts while the previous one is still dismissing.
/// Each slot stays held until `onDismiss` signals that the dismissal transition finished.
@MainActor
final class SheetPresentationQueue {
    private var busy = false
    private var waiters: [(id: UUID, continuation: CheckedContinuation<Void, Error>)] = []

    /// Acquires the presentation slot, waiting until any prior sheet has finished dismissing.
    func acquire() async throws {
        if !busy {
            busy = true
            return
        }
        let id = UUID()
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                if Task.isCancelled {
                    continuation.resume(throwing: CancellationError())
                    return
                }
                waiters.append((id, continuation))
            }
        } onCancel: {
            Task { @MainActor [weak self] in
                guard let self, let index = self.waiters.firstIndex(where: { $0.id == id }) else { return }
                let waiter = self.waiters.remove(at: index)
                waiter.continuation.resume(throwing: CancellationError())
            }
        }
    }

    /// Signals that the active sheet has finished dismissing (`onDismiss`), advancing the next queued sheet.
    func didDismiss() {
        while !waiters.isEmpty {
            let next = waiters.removeFirst()
            next.continuation.resume()
            return
        }
        busy = false
    }
}

/// The system's sign-in sheet. It shares the phone's browser sign-ins, so Apple or Google asks once for the account
/// and not again for a hosted server.
@MainActor
final class WebSheet: NSObject, ASWebAuthenticationPresentationContextProviding {
    static let shared = WebSheet()

    typealias SessionRunner = @MainActor (URL, @escaping @MainActor (Result<URL?, Error>) -> Void) -> (() -> Void)?
    typealias DismissalWaiter = @MainActor () async -> Void

    private let queue = SheetPresentationQueue()
    private let runSession: SessionRunner?
    private let awaitDismissal: DismissalWaiter?
    private var cancelActive: (() -> Void)?
    private var current: UUID?
    private var done: CheckedContinuation<URL?, Error>?

    override init() {
        self.runSession = nil
        self.awaitDismissal = nil
        super.init()
    }

    init(runSession: @escaping SessionRunner, awaitDismissal: @escaping DismissalWaiter) {
        self.runSession = runSession
        self.awaitDismissal = awaitDismissal
        super.init()
    }

    /// The one-time code the sign-in ended with; nil when the person closed the sheet. The server's `?error=` words
    /// are thrown.
    func open(_ url: URL, ends what: String) async throws -> String? {
        // If a sheet is actively open, cancel it first so its dismissal completes and releases the queue.
        if current != nil {
            cancelActive?()
            finish(.success(nil))
        }
        try await queue.acquire()
        let id = UUID()
        let back: URL? = try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                current = id
                done = continuation
                let complete: @MainActor (Result<URL?, Error>) -> Void = { [weak self] result in
                    guard let self, self.current == id else { return }
                    self.finish(result)
                }
                if let runSession {
                    cancelActive = runSession(url, complete)
                } else {
                    let sheet = ASWebAuthenticationSession(url: url, callbackURLScheme: "creatortoolset") { url, error in
                        Task { @MainActor in
                            if let url {
                                complete(.success(url))
                            } else if (error as? ASWebAuthenticationSessionError)?.code == .canceledLogin {
                                complete(.success(nil))
                            } else {
                                complete(.failure(error ?? AccountError.refused("The sign-in didn't finish")))
                            }
                        }
                    }
                    sheet.presentationContextProvider = self
                    cancelActive = { sheet.cancel() }
                    if !sheet.start() { complete(.failure(AccountError.refused("The sign-in sheet didn't open"))) }
                }
            }
        } onCancel: {
            Task { @MainActor [weak self] in
                guard let self, self.current == id else { return }
                self.cancelActive?()
                self.finish(.failure(CancellationError()))
            }
        }
        guard let back else { return nil }
        switch SheetEnd(back, what) {
        case .code(let code): return code
        case .error(let words): throw AccountError.refused(words)
        case nil: throw AccountError.refused("The sign-in didn't finish")
        }
    }

    /// Answers the sign-in that is waiting, once, and releases the presentation queue once dismissal finishes.
    private func finish(_ result: Result<URL?, Error>) {
        guard done != nil || current != nil else { return }
        done?.resume(with: result)
        done = nil
        cancelActive = nil
        current = nil
        let waiter = awaitDismissal ?? { [weak self] in
            guard let self else { return }
            await Self.waitForWindowDismissal(self.keyWindow())
        }
        Task { @MainActor [weak self] in
            await waiter()
            self?.queue.didDismiss()
        }
    }

    private func keyWindow() -> UIWindow? {
        UIApplication.shared.connectedScenes.compactMap { ($0 as? UIWindowScene)?.keyWindow }.first
    }

    /// Waits for UIKit's active dismissal transition (if any) on the window's top view controller to complete.
    static func waitForWindowDismissal(_ window: UIWindow?) async {
        guard let root = window?.rootViewController else { return }
        func topController() -> UIViewController {
            var top = root
            while let presented = top.presentedViewController { top = presented }
            return top
        }
        func activeCoordinator() -> UIViewControllerTransitionCoordinator? {
            let top = topController()
            return top.transitionCoordinator ?? top.presentingViewController?.transitionCoordinator
        }
        func awaitCoordinator(_ coordinator: UIViewControllerTransitionCoordinator) async -> Bool {
            var animated = false
            await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
                var resumed = false
                let resumeOnce = {
                    guard !resumed else { return }
                    resumed = true
                    continuation.resume()
                }
                animated = coordinator.animate(alongsideTransition: nil) { _ in resumeOnce() }
                if !animated {
                    resumeOnce()
                }
            }
            return animated
        }
        if let coordinator = activeCoordinator(), await awaitCoordinator(coordinator) {
            return
        }
        // If dismissal starts on the next runloop turn, yield once and observe its coordinator if present.
        await Task.yield()
        if let coordinator = activeCoordinator(), await awaitCoordinator(coordinator) {
            return
        }
        // Fallback when `animate(alongsideTransition:)` returns false during late or non-animated teardown.
        for _ in 0..<50 where activeCoordinator() != nil || topController().isBeingDismissed {
            try? await Task.sleep(for: .milliseconds(10))
        }
    }

    /// Asked on the main thread.
    nonisolated func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        MainActor.assumeIsolated {
            keyWindow() ?? ASPresentationAnchor()
        }
    }
}

/// A sign-in button that fills its row, which gives it the row's own shape: the system's Continue with Apple button,
/// and plain ones in the same colours for Google and GitHub. `busy`: its sign-in is running, a spinner where the
/// icon sits (the Apple one is drawn plain then, since the system's button can't show one).
struct SignInButton: View {
    let provider: String
    var busy = false
    let press: () -> Void
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        if provider == "apple", !busy {
            // made again when the look changes: the system's button takes its colours once
            AppleButton(dark: scheme == .dark, press: press).frame(height: 52).id(scheme)
        } else {
            Button(action: press) {
                HStack(spacing: 8) {
                    if busy { ProgressView().tint(Color(.systemBackground)) }
                    Text("Continue with \(provider == "github" ? "GitHub" : provider.capitalized)")
                }
                .font(.system(size: 20.5, weight: .medium))   // the size the system's button draws at this height
                .foregroundStyle(Color(.systemBackground))
                .frame(maxWidth: .infinity, minHeight: 52)
                .background(Color.primary)
            }
            .buttonStyle(.plain)
            .accessibilityValue(busy ? "Signing in" : "")
        }
    }
}

/// Only the button: a press opens the account's sign-in sheet, like the Google one.
private struct AppleButton: UIViewRepresentable {
    let dark: Bool
    let press: () -> Void

    func makeUIView(context: Context) -> ASAuthorizationAppleIDButton {
        let button = ASAuthorizationAppleIDButton(type: .continue, style: dark ? .white : .black)
        button.cornerRadius = 0   // the row rounds it, the same as the Google one
        button.addTarget(context.coordinator, action: #selector(Coordinator.pressed), for: .touchUpInside)
        return button
    }

    func updateUIView(_ button: ASAuthorizationAppleIDButton, context: Context) {
        context.coordinator.press = press
        button.isEnabled = context.environment.isEnabled
    }

    func makeCoordinator() -> Coordinator { Coordinator(press: press) }

    final class Coordinator: NSObject {
        var press: () -> Void
        init(press: @escaping () -> Void) { self.press = press }
        @objc func pressed() { press() }
    }
}

/// The account on this phone: who, and Sign out (the computers already connected stay).
struct AccountRow: View {
    let profile: Account.Profile
    let signOut: () -> Void

    var body: some View {
        HStack {
            Text(profile.title)
            Spacer()
            Button("Sign out", action: signOut).buttonStyle(.borderless)
        }
    }
}
