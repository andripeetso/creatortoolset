import AVFoundation
import Vision

/// Derived data stays with the local take. Only rectangle geometry leaves the text scanner.
enum RecordingAnalysis {
    enum Job: String { case words, covers }
    enum Failure: Error { case model, audio }

    static func analyze(_ job: Job, file: URL, duration: Double, model: String?, track: Int,
                        progress: @escaping @Sendable (Double) -> Void) async throws -> Data {
        switch job {
        case .words:
            guard let model else { throw Failure.model }
            guard let ffmpeg = HelperCheckJob.ffmpeg else { throw Failure.audio }
            // The editor chooses an enabled track, including computer sound when the mic is muted.
            let sound = try LookSheets.run(ffmpeg, ["-i", file.path, "-map", "0:a:\(track)", "-vn", "-ac", "1", "-ar", "16000", "-f", "s16le", "pipe:1"])
            try Task.checkCancellation()
            let heard = try SpeechModels.transcript(model: model, languages: [], samples: WAVReader.pcm16(sound), halt: { Task.isCancelled })
            var result = TranscribeJob.body(heard.words, language: heard.language)
            result["wordsTrack"] = track
            return try JSONSerialization.data(withJSONObject: result)
        case .covers:
            let frames = AVAssetImageGenerator(asset: AVURLAsset(url: file))
            frames.appliesPreferredTrackTransform = true
            frames.maximumSize = CGSize(width: 2304, height: 2304)
            frames.requestedTimeToleranceBefore = .zero
            frames.requestedTimeToleranceAfter = CMTime(value: 1, timescale: 12)
            var masks: [[String: Double]] = []
            for t in stride(from: 0.0, to: duration, by: 0.5) {
                try Task.checkCancellation()
                let frame = try await frames.image(at: CMTime(seconds: t, preferredTimescale: 600))
                try autoreleasepool {
                    let read = VNRecognizeTextRequest()
                    read.usesLanguageCorrection = false
                    read.recognitionLevel = .accurate
                    try VNImageRequestHandler(cgImage: frame.image).perform([read])
                    for line in read.results ?? [] {
                        guard let text = line.topCandidates(1).first?.string, sensitive(text) else { continue }
                        let r = line.boundingBox.insetBy(dx: -0.009, dy: -0.009).intersection(CGRect(x: 0, y: 0, width: 1, height: 1))
                        guard !r.isNull else { continue }
                        masks.append(["start": max(0, t - 0.35), "end": min(duration, t + 0.65),
                                      "x": r.minX, "y": 1 - r.maxY, "w": r.width, "h": r.height])
                    }
                }
                progress(min(1, (t + 0.5) / duration))
            }
            return try JSONSerialization.data(withJSONObject: ["covers": masks])
        }
    }

    private static let pattern = try! NSRegularExpression(
        pattern: #"\b[\w.%+-]+@[\w.-]+\.[a-z]{2,}\b|(?:\+?\d[\s().-]*){9,19}|(?:password|passcode|secret|api[ _-]?key|token|authorization)\s*[:=]\s*\S+|\b(?=[a-z0-9_-]*\d)(?=[a-z0-9_-]*[a-z])[a-z0-9_-]{25,}\b|[•●]{4,}"#,
        options: .caseInsensitive)
    static func sensitive(_ text: String) -> Bool {
        pattern.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) != nil
    }
}
