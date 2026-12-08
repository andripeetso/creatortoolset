// One runner per server this Mac is signed in to and switched on for, whatever the window shows (Shell.swift). Each
// server has its own device runner (Relay.swift) and its own worker (Worker.swift); the workers' jobs take one Mac-wide
// turn, so this Mac still runs one worker job at a time.
import Combine
import Foundation

/// What a server's runner does for the app; the device runner (RelayRunner) in the app, a fake in the tests.
protocol HostRelay: AnyObject {
    var isStopped: Bool { get }
    func start()
    func stop()
    func reportNow()
    func reportNow(done: (@Sendable () -> Void)?)
    func modelsChanged()
}

extension HostRelay {
    func reportNow(done: (@Sendable () -> Void)?) {
        reportNow()
        done?()
    }
}

extension RelayRunner: HostRelay {}

/// The servers whose runner runs: switched on, paired (a token), and This Mac's own server only while it runs.
func runnerHosts(listed: [URL], on: (String) -> Bool, hasToken: (String) -> Bool, localHost: String?, localRunning: Bool) -> Set<String> {
    Set(listed.compactMap(\.host).filter { on($0) && hasToken($0) && ($0 != localHost || localRunning) })
}

/// "Take work from this server", per server. The old one switch for all servers is the default of a server first
/// paired after this version; the servers paired before it keep its value.
struct HostSwitches {
    static let key = "aiOnHosts"
    static let oldKey = "aiOnThisMac"
    static let migratedKey = "aiHostsMigrated"
    private let defaults: UserDefaults
    private(set) var on: [String: Bool]
    /// The old switch's value, frozen: nothing writes it again.
    let aiDefault: Bool
    /// Servers whose pairing failed this run: no runner until the window shows them again (memory only).
    var pairFailed: Set<String> = []

    /// `paired`: the servers this Mac has a token for now, migrated once.
    init(defaults: UserDefaults = .standard, paired: [String]) {
        self.defaults = defaults
        aiDefault = defaults.bool(forKey: Self.oldKey)
        var on = defaults.dictionary(forKey: Self.key) as? [String: Bool] ?? [:]
        if !defaults.bool(forKey: Self.migratedKey) {
            for host in paired where on[host] == nil { on[host] = aiDefault }
            defaults.set(on, forKey: Self.key)
            defaults.set(true, forKey: Self.migratedKey)
        }
        self.on = on
    }

    func aiOn(_ host: String) -> Bool { on[host] ?? aiDefault }
    /// Whether the server gets a runner now.
    func runs(_ host: String) -> Bool { aiOn(host) && !pairFailed.contains(host) }

    mutating func set(_ host: String, _ value: Bool) {
        on[host] = value
        defaults.set(on, forKey: Self.key)
    }

    /// Canonical per-environment key for a server URL: lowercased `host` on default ports (80/443), or `host:port`
    /// for non-default ports, so distinct server environments on the same host keep independent `aiOn` flags.
    static func environmentKey(for url: URL) -> String {
        guard let host = url.host?.lowercased(), !host.isEmpty else { return "" }
        let scheme = url.scheme?.lowercased()
        let defaultPort = scheme == "https" ? 443 : scheme == "http" ? 80 : nil
        if let port = url.port, port != defaultPort {
            return host.contains(":") && !host.hasPrefix("[") ? "[\(host)]:\(port)" : "\(host):\(port)"
        }
        return host
    }

    static func hostKey(for url: URL) -> String { environmentKey(for: url) }

    /// Per-environment `aiOn` lookup with fallback to legacy bare-host preference and frozen global default.
    func aiOn(for url: URL) -> Bool {
        let env = Self.environmentKey(for: url)
        guard !env.isEmpty else { return aiDefault }
        if let explicit = on[env] { return explicit }
        if let host = url.host?.lowercased(), host != env, let legacy = on[host] { return legacy }
        return aiDefault
    }

    /// Whether the server environment at `url` gets a runner now.
    func runs(for url: URL) -> Bool {
        let env = Self.environmentKey(for: url)
        let host = url.host?.lowercased() ?? ""
        return aiOn(for: url) && !pairFailed.contains(env) && !pairFailed.contains(host)
    }

    mutating func set(for url: URL, _ value: Bool) {
        let env = Self.environmentKey(for: url)
        guard !env.isEmpty else { return }
        set(env, value)
    }

    mutating func clearPairFailed(for url: URL) {
        pairFailed.remove(Self.environmentKey(for: url))
        if let host = url.host?.lowercased() { pairFailed.remove(host) }
    }
}

/// Resolves the `host:port`-scoped runners that should be active for `listed` server URLs.
func wantedRunnerURLs(
    listed urls: [URL],
    switches: HostSwitches,
    localURL: URL?,
    localRunning: Bool,
    token: (URL) -> String?
) -> [String: URL] {
    let localKey = localURL.map { HostSwitches.hostKey(for: $0) }
    var wanted: [String: URL] = [:]
    for url in urls {
        let hostKey = HostSwitches.hostKey(for: url)
        guard !hostKey.isEmpty, wanted[hostKey] == nil else { continue }
        guard switches.runs(for: url), token(url) != nil else { continue }
        if hostKey == localKey && !localRunning { continue }
        wanted[hostKey] = url
    }
    return wanted
}

/// Whether `hostKey` identifies This Mac's own bundled local server (`localURL`), matching both host and port so an
/// SSH-tunneled remote server on another `127.0.0.1` port is never treated as `thisMac`.
func isLocalServerHostKey(_ hostKey: String, localURL: URL?) -> Bool {
    guard !hostKey.isEmpty, let localURL else { return false }
    return HostSwitches.hostKey(for: localURL) == hostKey
}

extension DeviceVault {
    /// True when `url` is the sole server environment (`hostKey`) on its hostname in `servers` (or `servers` is empty),
    /// so a legacy bare-host token/deviceID from before `host:port` scoping belongs unambiguously to `url`.
    static func allowsLegacyBareHost(for url: URL, among servers: [URL] = []) -> Bool {
        guard !servers.isEmpty, let bare = url.host?.lowercased(), !bare.isEmpty else { return true }
        var keys = Set<String>()
        let own = HostSwitches.hostKey(for: url)
        if !own.isEmpty { keys.insert(own) }
        for other in servers where other.host?.lowercased() == bare {
            let k = HostSwitches.hostKey(for: other)
            if !k.isEmpty { keys.insert(k) }
        }
        return keys.count <= 1
    }

    /// Promotes legacy bare-host token and deviceID entries to `host:port` for single-environment non-default-port
    /// servers so adding another port on the same host later keeps both environments isolated.
    static func migrateUnambiguousLegacyHosts(
        for servers: [URL],
        service: String = DeviceVault.service,
        defaults: UserDefaults = .standard
    ) {
        for url in servers {
            let key = HostSwitches.hostKey(for: url)
            guard !key.isEmpty,
                  let bare = url.host?.lowercased(), bare != key,
                  allowsLegacyBareHost(for: url, among: servers) else { continue }
            let candidates = Array(NSOrderedSet(array: [bare, url.host ?? bare])) as? [String] ?? [bare]
            if token(for: key, service: service) == nil {
                for old in candidates {
                    if let legacy = token(for: old, service: service), save(legacy, for: key, service: service) {
                        for c in candidates { remove(for: c, service: service) }
                        break
                    }
                }
            }
            if defaults.string(forKey: "deviceID.\(key)") == nil {
                for old in candidates {
                    if let legacyID = defaults.string(forKey: "deviceID.\(old)") {
                        defaults.set(legacyID, forKey: "deviceID.\(key)")
                        for c in candidates { defaults.removeObject(forKey: "deviceID.\(c)") }
                        break
                    }
                }
            }
        }
    }

    static func token(
        for url: URL,
        among servers: [URL] = [],
        allowLegacyHostFallback: Bool = true,
        service: String = DeviceVault.service
    ) -> String? {
        let key = HostSwitches.hostKey(for: url)
        guard !key.isEmpty else { return nil }
        if let hit = token(for: key, service: service) { return hit }
        let bare = url.host?.lowercased() ?? ""
        if bare == key {
            if let raw = url.host, raw != key, let hit = token(for: raw, service: service) { return hit }
            return nil
        }
        guard allowLegacyHostFallback, allowsLegacyBareHost(for: url, among: servers) else { return nil }
        if !bare.isEmpty, let hit = token(for: bare, service: service) { return hit }
        if let raw = url.host, raw != bare, let hit = token(for: raw, service: service) { return hit }
        return nil
    }

    @discardableResult
    static func save(_ token: String, for url: URL, service: String = DeviceVault.service) -> Bool {
        let key = HostSwitches.hostKey(for: url)
        guard !key.isEmpty else { return false }
        return save(token, for: key, service: service)
    }

    static func remove(
        for url: URL,
        among servers: [URL] = [],
        allowLegacyHostFallback: Bool = true,
        service: String = DeviceVault.service
    ) {
        let key = HostSwitches.hostKey(for: url)
        guard !key.isEmpty else { return }
        let hadScoped = token(for: key, service: service) != nil
        remove(for: key, service: service)
        let bare = url.host?.lowercased() ?? ""
        if bare == key {
            if let raw = url.host, raw != key { remove(for: raw, service: service) }
            return
        }
        if !hadScoped, allowLegacyHostFallback, allowsLegacyBareHost(for: url, among: servers) {
            if !bare.isEmpty { remove(for: bare, service: service) }
            if let raw = url.host, raw != bare { remove(for: raw, service: service) }
        }
    }

    static func deviceID(
        for url: URL,
        among servers: [URL] = [],
        allowLegacyHostFallback: Bool = true,
        defaults: UserDefaults = .standard
    ) -> String? {
        let key = HostSwitches.hostKey(for: url)
        guard !key.isEmpty else { return nil }
        if let hit = defaults.string(forKey: "deviceID.\(key)") { return hit }
        let bare = url.host?.lowercased() ?? ""
        if bare == key {
            if let raw = url.host, raw != key, let hit = defaults.string(forKey: "deviceID.\(raw)") { return hit }
            return nil
        }
        guard allowLegacyHostFallback, allowsLegacyBareHost(for: url, among: servers) else { return nil }
        if !bare.isEmpty, let hit = defaults.string(forKey: "deviceID.\(bare)") { return hit }
        if let raw = url.host, raw != bare, let hit = defaults.string(forKey: "deviceID.\(raw)") { return hit }
        return nil
    }

    static func setDeviceID(
        _ id: String?,
        for url: URL,
        among servers: [URL] = [],
        allowLegacyHostFallback: Bool = true,
        defaults: UserDefaults = .standard
    ) {
        let key = HostSwitches.hostKey(for: url)
        guard !key.isEmpty else { return }
        if let id {
            defaults.set(id, forKey: "deviceID.\(key)")
            return
        }
        let hadScoped = defaults.string(forKey: "deviceID.\(key)") != nil
        defaults.removeObject(forKey: "deviceID.\(key)")
        let bare = url.host?.lowercased() ?? ""
        if bare == key {
            if let raw = url.host, raw != key { defaults.removeObject(forKey: "deviceID.\(raw)") }
            return
        }
        if !hadScoped, allowLegacyHostFallback, allowsLegacyBareHost(for: url, among: servers) {
            if !bare.isEmpty { defaults.removeObject(forKey: "deviceID.\(bare)") }
            if let raw = url.host, raw != bare { defaults.removeObject(forKey: "deviceID.\(raw)") }
        }
    }

    /// Checks whether `hostKey` has a token in `service` (falling back to a legacy bare-host token only when
    /// `servers` is provided and `hostKey` is the sole environment on that hostname).
    static func hasToken(
        forHostKey hostKey: String,
        among servers: [URL] = [],
        service: String = DeviceVault.service
    ) -> Bool {
        guard !hostKey.isEmpty else { return false }
        if token(for: hostKey, service: service) != nil { return true }
        if !servers.isEmpty,
           let url = URL(string: "http://\(hostKey)"),
           url.port != nil,
           allowsLegacyBareHost(for: url, among: servers),
           let bare = url.host?.lowercased(),
           bare != hostKey {
            return token(for: bare, service: service) != nil
        }
        return false
    }
}

/// The notice when a server refused this Mac's token.
func removedNotice(_ server: String) -> String {
    "This Mac was removed from \(server). Turn on “Take work from this server” there to add it again."
}

/// Whether running AI jobs still hold back a downloaded update: never past `cap` (a busy server elsewhere would hold it
/// for good; what the relaunch cuts off goes back to its server by its lease, as on any quit).
func aiHoldsUpdate(running: Int, drawing: Bool, waited: TimeInterval, cap: TimeInterval = 30 * 60) -> Bool {
    waited < cap && (running > 0 || drawing)
}

@MainActor
final class Runners {
    final class Handle {
        let id: UUID
        let url: URL
        let token: String
        let relay: HostRelay
        let worker: Worker
        var statusWatch: AnyCancellable?
        init(id: UUID, url: URL, token: String, relay: HostRelay, worker: Worker) {
            self.id = id
            self.url = url
            self.token = token
            self.relay = relay
            self.worker = worker
        }
    }

    /// A server's runner and worker, not started yet; the id is the handle's, for the runner's callbacks.
    var make: (_ host: String, _ url: URL, _ token: String, _ id: UUID) -> (HostRelay, Worker) = { _, _, _, _ in
        fatalError("Runners.make is set by the Shell")
    }
    /// Something the menu shows changed: a status, a worker's row, a runner started or stopped.
    var onChange: () -> Void = {}
    private(set) var handles: [String: Handle] = [:]
    private var statuses: [String: AIStatus] = [:]
    /// The server the window shows; its runner's error is the menu's dot.
    var windowHost: String?

    var isEmpty: Bool { handles.isEmpty }
    func relay(for host: String?) -> HostRelay? { host.flatMap { handles[$0]?.relay } }
    func worker(for host: String?) -> Worker? { host.flatMap { handles[$0]?.worker } }
    func isCurrent(_ host: String, _ id: UUID) -> Bool { handles[host]?.id == id }
    func forEach(_ body: (HostRelay) -> Void) { handles.values.forEach { body($0.relay) } }

    /// The window's server's status (nothing running there: empty).
    var windowStatus: AIStatus { windowHost.flatMap { statuses[$0] } ?? AIStatus() }
    var running: Int { statuses.values.reduce(0) { $0 + $1.running } }
    var drawing: Bool { statuses.values.contains { $0.drawing } }
    /// The workers' rows, one per server, in a steady order.
    var workRows: [ActivityRow] {
        handles.keys.sorted().compactMap { host in handles[host]?.worker.status.map { workRow($0, host: host) } }
    }

    /// Starts the servers in `wanted` that have no runner and stops the rest. A server whose token or address changed,
    /// or whose runner stopped itself (a refusal), starts again with what is there now.
    func sync(_ wanted: [String: URL], token: (String) -> String?) {
        for (host, h) in handles where wanted[host] != h.url || h.relay.isStopped || token(host) != h.token {
            stop(host: host)
        }
        for (host, url) in wanted where handles[host] == nil {
            guard let t = token(host) else { continue }
            let id = UUID()
            let (relay, worker) = make(host, url, t, id)
            let h = Handle(id: id, url: url, token: t, relay: relay, worker: worker)
            h.statusWatch = worker.objectWillChange.sink { [weak self] in self?.onChange() }
            handles[host] = h
            relay.start()
        }
        onChange()
    }

    /// A Download location change: each idle worker is let go, so its next step starts one with the new folder
    /// (CT_PROXY_DIR). A worker in a step keeps the folder it started with until that step ends.
    func restartIdleWorkers() {
        for h in handles.values where h.worker.status == nil {
            if let pid = h.worker.release() { DispatchQueue.global().async { Worker.stopGroups([pid]) } }
        }
    }

    /// Stops one server's runner and its worker (the worker's group off the main thread).
    func stop(host: String) {
        guard let h = handles.removeValue(forKey: host) else { return }
        // what the stopped runner still finishes is no longer told here, so its count and its row would stay for good
        statuses[host] = nil
        h.relay.stop()
        if let pid = h.worker.release() { DispatchQueue.global().async { Worker.stopGroups([pid]) } }
        onChange()
    }

    /// Whether a refusal of `token` is this server's: its runner still has that token and the vault still holds it. A
    /// late refusal from a runner already replaced (the server was paired again) is not.
    func refused(host: String, token: String, vault: String?) -> Bool {
        handles[host]?.token == token && vault == token
    }

    /// On quit: every runner stops, and every worker's group gets one shared grace, then whatever is left is killed.
    func stopAll(grace: TimeInterval = 10) {
        let pids = handles.values.compactMap { h -> pid_t? in
            h.relay.stop()
            return h.worker.release()
        }
        handles = [:]
        statuses = [:]
        Worker.stopGroups(pids, grace: grace)
    }

    /// A runner's status. Returns the AppLog line when its error appears, changes or clears, and nil otherwise, so
    /// a server that keeps failing the same way writes one line, not one every poll.
    func note(_ status: AIStatus, host: String) -> String? {
        let old = statuses[host]?.lastError
        statuses[host] = status
        onChange()
        guard old != status.lastError else { return nil }
        return "relay \(host): \(status.lastError ?? "ok")"
    }
}
