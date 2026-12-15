// Input for one running reply. A kept process gets a new channel for each reply.
import Foundation

final class LiveInput {
    typealias Exchange = ([String: Any]) throws -> [String: Any]?
    private let exchange: Exchange
    private let lock = NSLock()
    private var closed = false
    private var started = false
    private var queued = false
    private var heldResult = false
    private var receipts = [String: Bool]()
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
                    let accepted = lock.withLock { receipts[id] } ?? send(id, text)
                    lock.withLock { receipts[id] = accepted }
                    guard try exchange(["id": id, "accepted": accepted]) != nil else { return }
                } catch {
                    Thread.sleep(forTimeInterval: 1)
                }
            }
        }.start()
    }

    // This worker has negotiated a protocol with no live input. Release any
    // offer immediately and let the chat show only its normal queue.
    func unavailable() {
        _ = try? exchange(["supported": false])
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
        // A tool may run longer than the poll interval. A late acknowledgement
        // still counts until the worker exits, when finish() releases this wait.
        done.wait()
        return lock.withLock { accepted }
    }

    // The CLI may finish the preceding prompt after it has queued a steer.
    // Keep its stdin open until that command starts and produces its own result.
    func holdResultIfQueued() -> Bool {
        lock.withLock {
            heldResult = queued
            return queued
        }
    }

    // Return true to deliver a result held while waiting for a refused command.
    func claudeEvent(_ line: String) -> Bool {
        guard let id = lock.withLock({ pending?.id }),
              let obj = try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any] else { return false }
        if obj["type"] as? String == "command_lifecycle", obj["command_uuid"] as? String == id {
            switch obj["state"] as? String {
            case "queued":
                lock.withLock { if pending?.id == id { queued = true } }
            case "started":
                resolve(id, accepted: true)
            case "discarded", "cancelled", "refused":
                let resume = lock.withLock { heldResult }
                resolve(id, accepted: false)
                return resume
            default: break
            }
        } else if (obj["user_message_uuids"] as? [String])?.contains(id) == true ||
                    obj["user_message_uuid"] as? String == id ||
                    (obj["type"] as? String == "user" && obj["isReplay"] as? Bool == true && obj["uuid"] as? String == id) {
            resolve(id, accepted: true)
        }
        return false
    }

    func resolve(_ id: String, accepted: Bool) {
        lock.withLock {
            guard pending?.id == id else { return }
            queued = false
            heldResult = false
            pending?.answer(accepted)
            pending = nil
        }
    }

    @discardableResult
    func finish() -> [String] {
        lock.withLock {
            closed = true
            pending?.answer(false)
            pending = nil
        }
        // Let the server record any accepted input before it receives /done.
        // A long poll with no input never delays completion.
        delivering.wait()
        return lock.withLock { receipts.compactMap { $0.value ? $0.key : nil } }
    }
}

func claudeSteer(_ id: String, _ text: String) -> Data {
    jsonLine(["type": "user", "uuid": id, "priority": "next", "message": ["role": "user", "content": text]])
}
