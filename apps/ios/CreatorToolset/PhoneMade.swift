import AVFoundation
import CryptoKit
import Foundation
import UIKit

/// What the phone makes of a video itself and sends with its upload, so the server never reads the file for it
/// (`apps/captions/api/library/derived.ts` `Made`): the card picture, the quick fingerprint, and to a library that keeps
/// only proxies a 720p copy in place of the original, with the original's probe. The original stays on the phone.
enum PhoneMade {
    /// The original, read before any 720p copy took its place in the upload, kept with the upload so a retry sends the same.
    struct Original: Codable, Hashable {
        let quick: String
        let size: Int64
        let probe: Probe
        /// The upload's bytes are the 720p copy.
        var proxy: Bool
    }

    /// The server's `ProbeSummary` as far as AVFoundation reads it, plus the file's own ISO 6709 location, which the
    /// server turns into a country and drops.
    struct Probe: Codable, Hashable {
        var duration: Double
        var width: Int
        var height: Int
        var fps: Double
        var rotation: Int
        var format = "mov,mp4,m4a,3gp,3g2,mj2"
        var vcodec: String
        var pixFmt: String
        var acodec: String
        var capturedAt: Double?
        var location: String?

        var json: [String: Any] {
            var out: [String: Any] = ["duration": duration, "width": width, "height": height, "fps": fps, "rotation": rotation,
                                      "format": format, "vcodec": vcodec, "pixFmt": pixFmt, "acodec": acodec]
            if let capturedAt { out["capturedAt"] = capturedAt }
            if let location { out["location"] = location }
            return out
        }
    }

    /// SHA-256 over the size as decimal text, the first MiB, and the last MiB when the file is over 2 MiB: the server's
    /// and the Mac's quickPrint, byte for byte.
    static func quickPrint(_ url: URL) -> String? {
        let mib: UInt64 = 1 << 20
        guard let file = try? FileHandle(forReadingFrom: url), let size = try? file.seekToEnd() else { return nil }
        defer { try? file.close() }
        var hash = SHA256()
        hash.update(data: Data(String(size).utf8))
        do {
            try file.seek(toOffset: 0)
            hash.update(data: try file.read(upToCount: Int(mib)) ?? Data())
            if size > 2 * mib {
                try file.seek(toOffset: size - mib)
                hash.update(data: try file.read(upToCount: Int(mib)) ?? Data())
            }
        } catch { return nil }
        return hash.finalize().map { String(format: "%02x", $0) }.joined()
    }

    /// The probe of a video; nil for a file with no picture (a sound, a photo).
    static func probe(_ url: URL) async -> Probe? {
        let asset = AVURLAsset(url: url)
        guard let track = try? await asset.loadTracks(withMediaType: .video).first,
              let loaded = try? await track.load(.naturalSize, .preferredTransform, .nominalFrameRate, .formatDescriptions),
              let duration = try? await asset.load(.duration).seconds, duration.isFinite else { return nil }
        let (size, transform, fps, formats) = loaded
        let video = formats.first
        let audio = try? await asset.loadTracks(withMediaType: .audio).first?.load(.formatDescriptions).first
        let metadata = (try? await asset.load(.commonMetadata)) ?? []
        let location = try? await AVMetadataItem.metadataItems(from: metadata, filteredByIdentifier: .commonIdentifierLocation).first?.load(.stringValue)
        let created = try? await asset.load(.creationDate)?.load(.dateValue)
        return Probe(duration: (duration * 1000).rounded() / 1000,
                     width: Int(abs(size.width)), height: Int(abs(size.height)),
                     fps: (Double(fps) * 1000).rounded() / 1000,
                     rotation: rotation(transform),
                     vcodec: video.map { codec(CMFormatDescriptionGetMediaSubType($0)) } ?? "",
                     pixFmt: video.map(pixFmt) ?? "",
                     acodec: audio.map { codec(CMFormatDescriptionGetMediaSubType($0)) } ?? "",
                     capturedAt: created.map { ($0.timeIntervalSince1970 * 1000).rounded() },
                     location: location)
    }

    /// Clockwise quarter turns, as the server's probe reads the display matrix (an iPhone's portrait clip: 90).
    static func rotation(_ t: CGAffineTransform) -> Int {
        let degrees = Int((atan2(Double(t.b), Double(t.a)) * 180 / .pi / 90).rounded()) * 90
        return (degrees % 360 + 360) % 360
    }

    /// ffprobe's name for a codec the phone knows by its four-character code.
    static func codec(_ code: FourCharCode) -> String {
        let fourcc = String(bytes: [24, 16, 8, 0].map { UInt8((code >> $0) & 0xff) }, encoding: .ascii) ?? ""
        switch fourcc {
        case "avc1", "avc3": return "h264"
        case "hvc1", "hev1", "dvh1", "dvhe": return "hevc"
        case "av01": return "av1"
        case "vp09": return "vp9"
        case "ap4h", "ap4x", "apch", "apcn", "apcs", "apco": return "prores"
        case "aac ": return "aac"
        case "lpcm": return "pcm_s16le"
        case ".mp3": return "mp3"
        case "alac": return "alac"
        case "ac-3": return "ac3"
        case "ec-3": return "eac3"
        case "opus": return "opus"
        default: return fourcc.trimmingCharacters(in: .whitespaces).lowercased()
        }
    }

    /// 10-bit (an iPhone's HDR, ProRes) or 8-bit: only whether a browser plays it as it is turns on it.
    private static func pixFmt(_ format: CMFormatDescription) -> String {
        if codec(CMFormatDescriptionGetMediaSubType(format)) == "prores" { return "yuv422p10le" }
        let ext = CMFormatDescriptionGetExtensions(format) as? [String: Any] ?? [:]
        let bits = ext[kCMFormatDescriptionExtension_BitsPerComponent as String] as? Int ?? 8
        let transfer = ext[kCMFormatDescriptionExtension_TransferFunction as String] as? String
        let hdr = transfer == (kCMFormatDescriptionTransferFunction_ITU_R_2100_HLG as String)
            || transfer == (kCMFormatDescriptionTransferFunction_SMPTE_ST_2084_PQ as String)
        return bits > 8 || hdr ? "yuv420p10le" : "yuv420p"
    }

    /// The card picture: a still a tenth of the way in, turned upright, 480 wide (the server's own thumbnail), JPEG.
    static func cardPicture(_ url: URL, duration: Double) async -> Data? {
        let generator = AVAssetImageGenerator(asset: AVURLAsset(url: url))
        generator.appliesPreferredTrackTransform = true
        generator.maximumSize = CGSize(width: 480, height: 4096)
        for seconds in [duration * 0.1, 1, 0] where seconds <= duration {
            if let still = try? await generator.image(at: CMTime(seconds: seconds, preferredTimescale: 600)) {
                return UIImage(cgImage: still.image).jpegData(compressionQuality: 0.75)
            }
        }
        return nil
    }

    /// Target even dimensions for a 720p proxy: keeps the short side at `targetShortSide` (720) while preserving
    /// aspect ratio, even on wider-than-16:9 clips. Never upscales when the source short side is already <= `targetShortSide`.
    static func proxyDimensions(width: Int, height: Int, targetShortSide: Int = 720) -> (width: Int, height: Int) {
        let w = max(2, width)
        let h = max(2, height)
        func even(_ value: Double) -> Int {
            max(2, Int((value / 2.0).rounded()) * 2)
        }
        let short = min(w, h)
        if short <= targetShortSide {
            return (even(Double(w)), even(Double(h)))
        }
        let scale = Double(targetShortSide) / Double(short)
        let evenShort = even(Double(targetShortSide))
        if w <= h {
            return (evenShort, even(Double(h) * scale))
        } else {
            return (even(Double(w) * scale), evenShort)
        }
    }

    /// A 720p H.264 copy (the short side 720, never upscaled; every sound track kept, in AAC) at `to`.
    static func proxy(_ url: URL, to: URL) async throws {
        try? FileManager.default.removeItem(at: to)
        let asset = AVURLAsset(url: url)
        if let videoTrack = try? await asset.loadTracks(withMediaType: .video).first,
           let (naturalSize, preferredTransform) = try? await videoTrack.load(.naturalSize, .preferredTransform) {
            let upright = CGRect(origin: .zero, size: naturalSize).applying(preferredTransform)
            let target = proxyDimensions(width: Int(abs(upright.width).rounded()), height: Int(abs(upright.height).rounded()))
            if max(target.width, target.height) > 1280 {
                try await exportCustomProxy(asset: asset, videoTrack: videoTrack, naturalSize: naturalSize, preferredTransform: preferredTransform, target: target, to: to)
                return
            }
        }
        guard let session = AVAssetExportSession(asset: asset, presetName: AVAssetExportPreset1280x720) else {
            throw NoCopy()
        }
        session.outputURL = to
        session.outputFileType = .mp4
        session.shouldOptimizeForNetworkUse = true
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                session.exportAsynchronously {
                    switch session.status {
                    case .completed: continuation.resume()
                    case .cancelled: continuation.resume(throwing: CancellationError())
                    default: continuation.resume(throwing: session.error ?? NoCopy())
                    }
                }
            }
        } onCancel: {
            session.cancelExport()
        }
    }

    /// Exports H.264 + AAC at exact `target` dimensions for wider-than-16:9 (or taller-than-9:16) clips where
    /// `AVAssetExportPreset1280x720` would shrink the short side below 720.
    private static func exportCustomProxy(
        asset: AVURLAsset,
        videoTrack: AVAssetTrack,
        naturalSize: CGSize,
        preferredTransform: CGAffineTransform,
        target: (width: Int, height: Int),
        to: URL
    ) async throws {
        let duration = try await asset.load(.duration)
        let nominalFps = (try? await videoTrack.load(.nominalFrameRate)) ?? 30
        let fps = max(1, Int32(nominalFps > 0 ? nominalFps.rounded() : 30))

        let rect = CGRect(origin: .zero, size: naturalSize).applying(preferredTransform)
        guard rect.width > 0, rect.height > 0 else { throw NoCopy() }
        let upright = preferredTransform.concatenating(CGAffineTransform(translationX: -rect.origin.x, y: -rect.origin.y))
        let scale = CGAffineTransform(scaleX: CGFloat(target.width) / rect.width, y: CGFloat(target.height) / rect.height)
        let transform = upright.concatenating(scale)

        let layer = AVMutableVideoCompositionLayerInstruction(assetTrack: videoTrack)
        layer.setTransform(transform, at: .zero)
        let instruction = AVMutableVideoCompositionInstruction()
        instruction.timeRange = CMTimeRange(start: .zero, duration: duration)
        instruction.layerInstructions = [layer]
        let composition = AVMutableVideoComposition()
        composition.renderSize = CGSize(width: target.width, height: target.height)
        composition.frameDuration = CMTime(value: 1, timescale: fps)
        composition.instructions = [instruction]

        let reader = try AVAssetReader(asset: asset)
        let writer = try AVAssetWriter(outputURL: to, fileType: .mp4)
        writer.shouldOptimizeForNetworkUse = true

        let videoOutput = AVAssetReaderVideoCompositionOutput(
            videoTracks: [videoTrack],
            videoSettings: [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA]
        )
        videoOutput.videoComposition = composition
        videoOutput.alwaysCopiesSampleData = false
        guard reader.canAdd(videoOutput) else { throw NoCopy() }
        reader.add(videoOutput)

        let videoInput = AVAssetWriterInput(mediaType: .video, outputSettings: [
            AVVideoCodecKey: AVVideoCodecType.h264,
            AVVideoWidthKey: target.width,
            AVVideoHeightKey: target.height,
        ])
        videoInput.expectsMediaDataInRealTime = false
        guard writer.canAdd(videoInput) else { throw NoCopy() }
        writer.add(videoInput)

        var stereoLayout = AudioChannelLayout()
        stereoLayout.mChannelLayoutTag = kAudioChannelLayoutTag_Stereo
        let stereoLayoutData = Data(bytes: &stereoLayout, count: MemoryLayout<AudioChannelLayout>.size)
        let audioReaderSettings: [String: Any] = [
            AVFormatIDKey: kAudioFormatLinearPCM,
            AVSampleRateKey: 44_100,
            AVNumberOfChannelsKey: 2,
            AVLinearPCMBitDepthKey: 16,
            AVLinearPCMIsFloatKey: false,
            AVLinearPCMIsBigEndianKey: false,
            AVLinearPCMIsNonInterleaved: false,
            AVChannelLayoutKey: stereoLayoutData,
        ]

        var audioPairs: [FeedPair] = []
        let audioTracks = (try? await asset.loadTracks(withMediaType: .audio)) ?? []
        for track in audioTracks {
            let audioOutput = AVAssetReaderTrackOutput(track: track, outputSettings: audioReaderSettings)
            audioOutput.alwaysCopiesSampleData = false
            let audioInput = AVAssetWriterInput(mediaType: .audio, outputSettings: [
                AVFormatIDKey: kAudioFormatMPEG4AAC,
                AVNumberOfChannelsKey: 2,
                AVSampleRateKey: 44_100,
                AVEncoderBitRateKey: 128_000,
            ])
            audioInput.expectsMediaDataInRealTime = false
            if reader.canAdd(audioOutput), writer.canAdd(audioInput) {
                reader.add(audioOutput)
                writer.add(audioInput)
                audioPairs.append(FeedPair(output: audioOutput, input: audioInput))
            }
        }

        let allPairs = [FeedPair(output: videoOutput, input: videoInput)] + audioPairs
        let feeding = ProxyFeeding(trackCount: allPairs.count)
        let context = FeedContext(reader: reader, writer: writer)
        var queues: [DispatchQueue] = []
        var finishes: [@Sendable () -> Void] = []

        do {
            try Task.checkCancellation()
            guard reader.startReading() else {
                throw reader.error ?? NoCopy()
            }
            guard writer.startWriting() else {
                throw writer.error ?? NoCopy()
            }
            writer.startSession(atSourceTime: .zero)

            for (index, pair) in allPairs.enumerated() {
                let queue = DispatchQueue(label: "PhoneMade.proxy.\(index)", qos: .userInitiated)
                queues.append(queue)
                let finish: @Sendable (Error?) -> Void = { error in
                    if !feeding.isTrackFinished(index), context.writer.status == .writing {
                        pair.input.markAsFinished()
                    }
                    feeding.finishTrack(index, error: error)
                }
                finishes.append { finish(nil) }
                pair.input.requestMediaDataWhenReady(on: queue) {
                    if feeding.isTrackFinished(index) {
                        return
                    }
                    if feeding.isStopped {
                        finish(nil)
                        return
                    }
                    while pair.input.isReadyForMoreMediaData {
                        if feeding.isStopped {
                            finish(nil)
                            return
                        }
                        guard let sample = pair.output.copyNextSampleBuffer() else {
                            if feeding.isStopped {
                                finish(nil)
                            } else if context.reader.status == .failed {
                                finish(context.reader.error ?? NoCopy())
                            } else if context.writer.status == .writing {
                                finish(nil)
                            } else {
                                finish(context.writer.error ?? NoCopy())
                            }
                            return
                        }
                        if feeding.isStopped {
                            finish(nil)
                            return
                        }
                        if !pair.input.append(sample) {
                            finish(context.writer.error ?? NoCopy())
                            return
                        }
                    }
                }
            }

            await withTaskCancellationHandler {
                await feeding.wait()
            } onCancel: {
                feeding.stop(CancellationError())
            }

            if let error = feeding.failure {
                throw error
            }
            if Task.isCancelled {
                throw CancellationError()
            }
            if reader.status == .failed {
                throw reader.error ?? NoCopy()
            }
            guard writer.status == .writing else {
                throw writer.error ?? NoCopy()
            }
            await writer.finishWriting()
            if Task.isCancelled {
                throw CancellationError()
            }
            if writer.status != .completed {
                throw writer.error ?? NoCopy()
            }
        } catch {
            feeding.stop(error)
            for (index, queue) in queues.enumerated() {
                let stopInput = index < finishes.count ? finishes[index] : nil
                await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
                    queue.async {
                        stopInput?()
                        continuation.resume()
                    }
                }
            }
            if reader.status == .reading {
                reader.cancelReading()
            }
            if writer.status == .writing {
                writer.cancelWriting()
            }
            try? FileManager.default.removeItem(at: to)
            throw error
        }
    }

    private struct FeedPair: @unchecked Sendable {
        let output: AVAssetReaderOutput
        let input: AVAssetWriterInput
    }

    private struct FeedContext: @unchecked Sendable {
        let reader: AVAssetReader
        let writer: AVAssetWriter
    }

    /// Coordinates track feeding across serial queues so cancellation wakes the waiter immediately without touching
    /// `AVAssetReader` or `AVAssetWriter` from `onCancel`.
    private final class ProxyFeeding: @unchecked Sendable {
        private let lock = NSLock()
        private var remaining: Int
        private var finishedTracks: [Bool]
        private var error: Error?
        private var waiter: CheckedContinuation<Void, Never>?

        init(trackCount: Int) {
            self.remaining = trackCount
            self.finishedTracks = Array(repeating: false, count: trackCount)
        }

        var failure: Error? { lock.withLock { error } }
        var isStopped: Bool { lock.withLock { error != nil } }

        func isTrackFinished(_ index: Int) -> Bool {
            lock.withLock { finishedTracks[index] }
        }

        func stop(_ failed: Error) {
            let continuation: CheckedContinuation<Void, Never>? = lock.withLock {
                if error == nil { error = failed }
                let pending = waiter
                waiter = nil
                return pending
            }
            continuation?.resume()
        }

        func finishTrack(_ index: Int, error failed: Error? = nil) {
            let continuation: CheckedContinuation<Void, Never>? = lock.withLock {
                if let failed, error == nil { error = failed }
                if !finishedTracks[index] {
                    finishedTracks[index] = true
                    remaining -= 1
                }
                guard remaining == 0 || error != nil else { return nil }
                let pending = waiter
                waiter = nil
                return pending
            }
            continuation?.resume()
        }

        func wait() async {
            await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
                let shouldResumeImmediately: Bool = lock.withLock {
                    if remaining == 0 || error != nil { return true }
                    waiter = continuation
                    return false
                }
                if shouldResumeImmediately {
                    continuation.resume()
                }
            }
        }
    }

    struct NoCopy: Error {}
}
