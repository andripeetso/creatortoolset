// Input for one running reply. A kept process gets a new channel for each reply.
import Foundation

final class LiveInput {
    typealias Exchange = ([String: Any]) throws -> [String: Any]?
    private let exchange: Exchange
    private let lock = NSLock()
    private var closed = false
    private var started = false
    private var queuedCommands = Set<String>()
    private let delivering = DispatchGroup()
    private var pending: (id: String, answer: (Bool) -> Void)?

    init(exchange: @escaping Exchange) { self.exchange = exchange }

    // Poll independently of visible text, including during a long tool call. No
    // slot is taken in the work queue and a lost acknowledgement can't replay input.
    func start(_ send: @escaping (String, String) -> Bool) {
        guard lock.withLock({ () -> Bool in
            guard !closed && !started else { return false }
            started = true
            return true
        }) else { return }
        Thread { [self] in
            var last: (id: String, accepted: Bool)?
            while !lock.withLock({ closed }) {
                do {
                    guard let message = try exchange([:]) else { return }
                    guard let id = message["id"] as? String, let text = message["text"] as? String else { continue }
                    guard lock.withLock({ () -> Bool in
                        guard !closed else { return false }
                        delivering.enter()
                        return true
                    }) else { return }
                    defer { delivering.leave() }
                    let accepted = last?.id == id ? last!.accepted : send(id, text)
                    last = (id, accepted)
                    guard try exchange(["id": id, "accepted": accepted]) != nil else { return }
                } catch {
                    Thread.sleep(forTimeInterval: 1)
                }
            }
        }.start()
    }

    // JSON-RPC clients use a string id so it cannot collide with the integer
    // ids used by setup, turn/start, and reads of paginated tool output.
    func request(_ id: String, write: () -> Bool) -> Bool {
        let done = DispatchSemaphore(value: 0)
        var accepted = false
        guard lock.withLock({ () -> Bool in
            guard !closed else { return false }
            pending = (id, { accepted = $0; done.signal() })
            return true
        }) else { return false }
        if !write() { resolve(id, accepted: false) }
        if done.wait(timeout: .now() + 15) == .timedOut { resolve(id, accepted: false) }
        return lock.withLock { accepted }
    }

    // The CLI may finish the preceding prompt after it has queued a steer.
    // Keep its stdin open until that command starts and produces its own result.
    func claudeEvent(_ line: String) {
        guard lock.withLock({ pending != nil || !queuedCommands.isEmpty }),
              let obj = try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any] else { return }
        var started = obj["user_message_uuids"] as? [String] ?? []
        if let id = obj["user_message_uuid"] as? String { started.append(id) }
        if obj["type"] as? String == "user", obj["isReplay"] as? Bool == true, let id = obj["uuid"] as? String {
            started.append(id)
        }
        if obj["type"] as? String == "command_lifecycle", let id = obj["command_uuid"] as? String {
            switch obj["state"] as? String {
            case "queued":
                lock.withLock { if pending?.id == id { queuedCommands.insert(id) } }
                resolve(id, accepted: true)
            case "started": started.append(id)
            case "discarded", "cancelled", "refused":
                _ = lock.withLock { queuedCommands.remove(id) }
                resolve(id, accepted: false)
            default: break
            }
        }
        for id in started {
            _ = lock.withLock { queuedCommands.remove(id) }
            resolve(id, accepted: true)
        }
    }

    var waitingForCommand: Bool { lock.withLock { !queuedCommands.isEmpty } }

    func resolve(_ id: String, accepted: Bool) {
        lock.withLock {
            guard pending?.id == id else { return }
            pending?.answer(accepted)
            pending = nil
        }
    }

    func finish() {
        lock.withLock {
            closed = true
            pending?.answer(false)
            pending = nil
        }
        // Let the server record any accepted input before it receives /done.
        // A long poll with no input never delays completion.
        delivering.wait()
    }
}

func claudeSteer(_ id: String, _ text: String) -> Data {
    jsonLine(["type": "user", "uuid": id, "priority": "next", "message": ["role": "user", "content": text]])
}
