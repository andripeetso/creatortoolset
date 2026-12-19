import Foundation

/// Local history survives the server it describes. The bundled server handles consent and delivery.
enum MacIncidents {
    private static let queue = DispatchQueue(label: "MacIncidents", qos: .utility)
    private static let file = appSupport.appendingPathComponent("mac-incidents.json")

    static func record(_ kind: String, status: Int32 = 0, count: Int = 0, at: Date = Date()) {
        guard !AppLog.underTests else { return }
        let data = LocalServer.currentDataDir
        queue.async {
            let previous = (try? JSONSerialization.jsonObject(with: Data(contentsOf: file))) as? [[String: Any]] ?? []
            let event: [String: Any] = ["at": Int64(at.timeIntervalSince1970 * 1000), "kind": kind,
                                        "status": Int(status), "count": count,
                                        "enabled": !FileManager.default.fileExists(atPath: data.appendingPathComponent("no-ping").path)]
            try? FileManager.default.createDirectory(at: appSupport, withIntermediateDirectories: true)
            try? JSONSerialization.data(withJSONObject: Array(previous.suffix(39)) + [event]).write(to: file, options: .atomic)
        }
    }

    /// Only a crash header for this exact bundle. Never copy the report body, incident ID or filename.
    static func isCrash(_ data: Data, bundle: String) -> Bool {
        guard let line = data.split(separator: 10, maxSplits: 1).first,
              let header = (try? JSONSerialization.jsonObject(with: line)) as? [String: Any] else { return false }
        return header["bundleID"] as? String == bundle && header["bug_type"] as? String == "309"
    }

    static func onLaunch() {
        guard !AppLog.underTests else { return }
        queue.async {
            let key = "lastCrashScan"
            let now = Date()
            let since = UserDefaults.standard.object(forKey: key) as? Date
            UserDefaults.standard.set(now, forKey: key)
            guard let since else { return }
            let dir = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Logs/DiagnosticReports")
            let names = [Bundle.main.executableURL?.lastPathComponent, Bundle.main.infoDictionary?["CFBundleName"] as? String].compactMap { $0 }
            let files = (try? FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: [.contentModificationDateKey])) ?? []
            for url in files where url.pathExtension == "ips" && names.contains(where: { url.lastPathComponent.hasPrefix($0 + "-") }) {
                guard let date = try? url.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate,
                      date > since, date <= now, let handle = try? FileHandle(forReadingFrom: url) else { continue }
                defer { try? handle.close() }
                if let bytes = try? handle.read(upToCount: 8192), isCrash(bytes, bundle: AppIdentity.bundleID) {
                    record("mac-crash", at: date)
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
