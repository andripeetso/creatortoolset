import Foundation

/// Local history survives the server it describes. The bundled server handles consent and delivery.
enum MacIncidents {
    private static let queue = DispatchQueue(label: "MacIncidents", qos: .utility)
    private static let file = appSupport.appendingPathComponent("mac-incidents.json")

    static func mayReport(release: Bool, telemetry: String?, optedOut: Bool) -> Bool {
        release && telemetry != "0" && !optedOut
    }

    private static var enabled: Bool {
        mayReport(release: releaseEnv(Bundle.main.infoDictionary)["CT_CHANNEL"] == "release",
                  telemetry: ProcessInfo.processInfo.environment["CT_TELEMETRY"],
                  optedOut: FileManager.default.fileExists(atPath: LocalServer.currentDataDir.appendingPathComponent("no-ping").path))
    }

    private static func rows() -> [[String: Any]] {
        (try? JSONSerialization.jsonObject(with: Data(contentsOf: file))) as? [[String: Any]] ?? []
    }

    private static let version = releaseEnv(Bundle.main.infoDictionary)["CT_VERSION"] ?? ""

    static func record(_ kind: String, status: Int32 = 0, count: Int = 0, at: Date = Date(), eligible: Bool = true,
                       launchVersion: String? = nil) {
        guard !AppLog.underTests else { return }
        let allowed = eligible && enabled
        queue.async {
            let previous = rows()
            let event: [String: Any] = ["id": UUID().uuidString, "at": Int64(at.timeIntervalSince1970 * 1000), "kind": kind,
                                        "status": Int(status), "count": count, "enabled": allowed, "version": launchVersion ?? version]
            try? FileManager.default.createDirectory(at: appSupport, withIntermediateDirectories: true)
            try? JSONSerialization.data(withJSONObject: Array(previous.suffix(39)) + [event]).write(to: file, options: .atomic)
        }
    }

    /// A manual report also works while the window uses a remote server. Keep IDs and consent local.
    static func recent(_ done: @escaping @MainActor @Sendable ([String: Any]) -> Void) {
        queue.async {
            let items = rows().suffix(30).map { $0.filter { ["at", "kind", "status", "count"].contains($0.key) } }
            DispatchQueue.main.async { done(["incidents": items]) }
        }
    }

    /// Only a crash header for this exact bundle. Never copy the report body, incident ID or filename.
    static func isCrash(_ data: Data, bundle: String) -> Bool {
        guard let line = data.split(separator: 10, maxSplits: 1).first,
              let header = (try? JSONSerialization.jsonObject(with: line)) as? [String: Any] else { return false }
        return header["bundleID"] as? String == bundle && header["bug_type"] as? String == "309"
    }

    // A force quit or early exit may leave no .ips. Track only the unfinished step, never label it a crash.
    enum LaunchStage: Int { case shell = 1, server, signIn }
    private static let stageKey = "unfinishedLaunchStage"

    static func launchStage(_ stage: LaunchStage, defaults: UserDefaults = .standard) {
        guard defaults.integer(forKey: stageKey) != 0 else { return } // later server restarts
        defaults.set(stage.rawValue, forKey: stageKey)
    }

    static func finishLaunch(defaults: UserDefaults = .standard) {
        defaults.removeObject(forKey: stageKey)
    }

    static func beginLaunch(defaults: UserDefaults) -> LaunchStage? {
        let previous = LaunchStage(rawValue: defaults.integer(forKey: stageKey))
        defaults.set(LaunchStage.shell.rawValue, forKey: stageKey)
        return previous
    }

    static func onLaunch() {
        guard !AppLog.underTests else { return }
        let defaults = UserDefaults.standard
        let now = Date()
        let since = defaults.object(forKey: "lastCrashScan") as? Date
        let previousLaunchAllowed = defaults.bool(forKey: "lastCrashScanEnabled")
        let previousVersion = defaults.string(forKey: "lastCrashScanVersion")
        defaults.set(version, forKey: "lastCrashScanVersion")
        let interrupted = beginLaunch(defaults: defaults)
        // Checking the opt-out file can wait on an external disk. An exit before that check finishes
        // must not inherit permission from an earlier launch.
        defaults.set(false, forKey: "lastCrashScanEnabled")
        defaults.set(now, forKey: "lastCrashScan")
        queue.async {
            UserDefaults.standard.set(enabled, forKey: "lastCrashScanEnabled")
            guard let since else { return }
            if let interrupted {
                record("mac-launch-interrupted", status: Int32(interrupted.rawValue), at: since, eligible: previousLaunchAllowed, launchVersion: previousVersion)
            }
            let dir = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Logs/DiagnosticReports")
            let names = [Bundle.main.executableURL?.lastPathComponent, Bundle.main.infoDictionary?["CFBundleName"] as? String].compactMap { $0 }
            let files = (try? FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: [.contentModificationDateKey])) ?? []
            for url in files where url.pathExtension == "ips" && names.contains(where: { url.lastPathComponent.hasPrefix($0 + "-") }) {
                guard let date = try? url.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate,
                      date > since, date <= now, let handle = try? FileHandle(forReadingFrom: url) else { continue }
                defer { try? handle.close() }
                if let bytes = try? handle.read(upToCount: 8192), isCrash(bytes, bundle: AppIdentity.bundleID) {
                    record("mac-crash", at: date, eligible: previousLaunchAllowed, launchVersion: previousVersion)
                }
            }
        }
    }

    /// Available bytes only. A shared volume needs one warning.
    static func disks() -> [String: Any] {
        let system = FileManager.default.homeDirectoryForCurrentUser
        let data = LocalServer.currentDataDir
        func volume(_ url: URL) -> URLResourceValues? {
            try? url.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey, .volumeAvailableCapacityKey, .volumeUUIDStringKey])
        }
        let a = volume(system), b = volume(data)
        func free(_ v: URLResourceValues?) -> Int64? {
            v?.volumeAvailableCapacityForImportantUsage ?? v?.volumeAvailableCapacity.map { Int64($0) }
        }
        var result: [String: Any] = ["same": a?.volumeUUIDString != nil && a?.volumeUUIDString == b?.volumeUUIDString]
        result["system"] = free(a)
        result["data"] = free(b)
        return result
    }
}
