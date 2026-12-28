// One app-server process per chat request. Its folder, permission profile and
// tool token belong to that reply. All steering stays on its original turn.
import Foundation

struct CodexTurn: RunStream {
    let cwd: String
    let model: String
    let effort: String
    let resume: String
    let prompt: String
    let pictures: [String]
    let ephemeral: Bool
    let open: Bool
    private(set) var nativeThread: String?
    private(set) var nativeTurn: String?
    private(set) var text = ""
    private(set) var failure: String?
    private(set) var completed = false
    private(set) var usage: [String: Any] = [:]
    private(set) var previousUsage: [String: Int]?
    var seen: [String: [String: Any]] { usage.isEmpty ? [:] : ["codex": usage] }

    private func rpc(_ id: Int, _ method: String, _ params: [String: Any]) -> Data {
        jsonLine(["jsonrpc": "2.0", "id": id, "method": method, "params": params])
    }

    var opening: String {
        String(decoding: rpc(1, "initialize", ["clientInfo": ["name": "creator_toolset", "version": appVersion]]), as: UTF8.self)
    }

    private mutating func fail(_ reason: String) -> [StreamUpdate] {
        failure = reason
        nativeTurn = nil
        return [.result]
    }

    mutating func feed(_ line: String) -> [StreamUpdate] {
        guard !completed, failure == nil,
              let obj = try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any] else { return [] }
        if let method = obj["method"] as? String {
            if let id = obj["id"] {
                // No interactive permission requests in this runner.
                return [.write(jsonLine(["jsonrpc": "2.0", "id": id, "error": ["code": -32601, "message": "Unsupported request"]]))]
            }
            guard let p = obj["params"] as? [String: Any], let thread = nativeThread,
                  p["threadId"] as? String == thread else { return [] }
            // Resuming a thread replays its lifetime counters before the new turn starts.
            // Keep that starting point fixed through tool calls and duplicate notifications.
            if method == "thread/tokenUsage/updated", let update = p["tokenUsage"] as? [String: Any],
               let total = update["total"] as? [String: Any] {
                let counts = total.mapValues { Int(number($0)) }
                guard let current = nativeTurn else {
                    if !resume.isEmpty { previousUsage = counts }
                    return []
                }
                guard p["turnId"] as? String == current else { return [] }
                // Some versions start with the first new call instead of replaying the old totals.
                if previousUsage == nil {
                    let last = update["last"] as? [String: Any]
                    previousUsage = [:]
                    if !resume.isEmpty, let last {
                        for (key, value) in counts {
                            if let n = last[key] { previousUsage?[key] = max(0, value - Int(number(n))) }
                        }
                    }
                }
                func delta(_ key: String) -> Int {
                    let n = counts[key] ?? 0, prior = previousUsage?[key] ?? 0
                    return n >= prior ? n - prior : n
                }
                usage = codexUsage(["input_tokens": delta("inputTokens"), "cached_input_tokens": delta("cachedInputTokens"),
                                    "output_tokens": delta("outputTokens"), "reasoning_output_tokens": delta("reasoningOutputTokens")])
                return []
            }
            let turn = p["turn"] as? [String: Any]
            if method == "turn/started", nativeTurn == nil { nativeTurn = turn?["id"] as? String }
            guard let current = nativeTurn, (p["turnId"] ?? turn?["id"]) as? String == current else { return [] }
            let item = p["item"] as? [String: Any] ?? [:]
            let kind = item["type"] as? String
            switch method {
            case "item/started":
                switch kind {
                case "agentMessage": text = ""
                case "commandExecution": return [.step("Running a command")]
                case "webSearch": return [.step("Searching the web")]
                case "fileChange": return [.step("Editing files")]
                case "mcpToolCall" where item["server"] as? String != "creator-toolset": return [.step("Using a tool")]
                default: break
                }
            case "item/agentMessage/delta":
                text += p["delta"] as? String ?? ""
                return [.text(text)]
            case "item/completed" where kind == "agentMessage":
                text = item["text"] as? String ?? text
                return [.text(text)]
            case "turn/completed":
                guard turn?["status"] as? String == "completed" else {
                    return fail((turn?["error"] as? [String: Any])?["message"] as? String ?? "The turn did not finish")
                }
                nativeTurn = nil
                completed = true
                return [.result]
            default: break
            }
            return []
        }
        guard let id = obj["id"] as? Int else { return [] }
        if let error = obj["error"] as? [String: Any] {
            return fail(error["message"] as? String ?? "Could not start the turn")
        }
        let result = obj["result"] as? [String: Any] ?? [:]
        switch id {
        case 1:
            var params: [String: Any] = ["cwd": cwd, "approvalPolicy": "never"]
            if open { params["sandbox"] = "danger-full-access" }
            if !model.isEmpty { params["model"] = model }
            if resume.isEmpty { params["ephemeral"] = ephemeral } else { params["threadId"] = resume }
            return [.write(jsonLine(["jsonrpc": "2.0", "method": "initialized"]) +
                           rpc(2, resume.isEmpty ? "thread/start" : "thread/resume", params))]
        case 2:
            guard let thread = (result["thread"] as? [String: Any])?["id"] as? String,
                  resume.isEmpty || resume == thread else { return fail("Could not open the conversation") }
            nativeThread = thread
            let input = pictures.map { ["type": "localImage", "path": $0] } + [["type": "text", "text": prompt]]
            var params: [String: Any] = ["threadId": thread, "input": input]
            if let effort = explicitEffort(effort) { params["effort"] = effort }
            return [.write(rpc(3, "turn/start", params))]
        case 3:
            guard let turn = (result["turn"] as? [String: Any])?["id"] as? String else { return fail("Could not start the turn") }
            nativeTurn = turn
        default: break
        }
        return []
    }
}
