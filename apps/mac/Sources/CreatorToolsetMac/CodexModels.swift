import Foundation

/// Ask the signed-in CLI for its catalog without starting a thread or sending a prompt.
/// Codex speaks line-delimited JSON-RPC over stdio, just like the ACP transport.
func liveCodexModels(binary: String, home: URL, timeout: TimeInterval = 8) throws -> [[String: Any]] {
    let cli = realPath(binary)
    let env = driverEnv(base: withBinaryOnPath(ProcessInfo.processInfo.environment, binary: cli), home: home.path)
    let command = AcpCommand(executable: cli, arguments: ["app-server"], cwd: FileManager.default.temporaryDirectory, environment: env)
    let connection = try AcpConnection(command: command, onUpdate: { _ in }, onPermission: { _ in .deny })
    defer { connection.close() }
    let deadline = Date().addingTimeInterval(timeout)
    func request(_ method: String, _ params: [String: Any] = [:]) throws -> [String: Any] {
        let left = deadline.timeIntervalSinceNow
        guard left > 0 else { throw AcpError(message: "Codex didn't finish listing models in time.", timedOut: true) }
        return try connection.request(method, params, timeout: left)
    }

    _ = try request("initialize", ["clientInfo": ["name": "creator_toolset", "version": "1.0"]])
    try connection.notify("initialized", [:])
    let account = try request("account/read")
    guard account["account"] is [String: Any] else { return [] }
    var info: [[String: Any]] = []
    var seen = Set<String>()
    var cursors = Set<String>()
    var params: [String: Any] = [:]
    while true {
        let page = try request("model/list", params)
        guard let models = page["data"] as? [[String: Any]] else { return [] }
        for model in models {
            guard model["hidden"] as? Bool != true,
                  let id = (model["model"] as? String ?? model["id"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !id.isEmpty, seen.insert(id).inserted else { continue }
            var row: [String: Any] = ["id": id]
            if let name = model["displayName"] as? String, !name.isEmpty { row["name"] = String(name.prefix(80)) }
            if let levels = model["supportedReasoningEfforts"] as? [[String: Any]] {
                let offered = levels.compactMap { $0["reasoningEffort"] as? String }
                row["efforts"] = claudeEfforts.filter { $0 != defaultEffort && offered.contains($0) }
            }
            info.append(row)
        }
        guard let cursor = page["nextCursor"] as? String, !cursor.isEmpty else { return info }
        guard cursors.insert(cursor).inserted else { return [] }
        params["cursor"] = cursor
    }
}
