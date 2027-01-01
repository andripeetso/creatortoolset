import ActivityKit

/// One activity per queue. No file names, thumbnails or account information on the Lock Screen.
struct UploadActivity: ActivityAttributes {
    struct ContentState: Codable, Hashable {
        enum Phase: String, Codable {
            case preparing = "Preparing upload"
            case sending = "Uploading"
            case waiting = "Waiting to retry"
            case finishing = "Finishing upload"
        }

        let phase: Phase
        let remaining: Int
        let percent: Int

        var count: String { remaining == 1 ? "1 file left" : "\(remaining) files left" }
        var detail: String { "\(count) · \(percent)%" }
    }
}
