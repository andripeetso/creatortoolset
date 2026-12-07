// One card's pictures as the files the server takes (SPEC 6a): the frames as an H.264 .mp4 (opaque) or WebM VP9+alpha
// .webm (transparent) with no sound, and three stills (first, middle and last frame) as PNG, 540 px wide.
import AVFoundation
import AppKit
import Darwin

enum CardClipError: Error, Equatable {
    case writer(String)
    case timedOut
}

/// A bitmap of exactly width × height pixels, black, with `image` drawn over all of it (whatever the screen's scale made
/// the picture).
func onBlack(_ image: CGImage, width: Int, height: Int, data: UnsafeMutableRawPointer? = nil, bytesPerRow: Int = 0) -> CGContext? {
    guard let space = CGColorSpace(name: CGColorSpace.sRGB),
          let context = CGContext(data: data, width: width, height: height, bitsPerComponent: 8, bytesPerRow: bytesPerRow, space: space,
                                  bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue)
    else { return nil }
    let all = CGRect(x: 0, y: 0, width: width, height: height)
    context.setFillColor(CGColor(gray: 0, alpha: 1))
    context.fill(all)
    context.interpolationQuality = .high
    // The picture holds the page's own colour values but is labelled with the screen's colour space. Relabelled, not
    // converted, a colour the script wrote is the colour in the clip, on any screen.
    context.draw(image.copy(colorSpace: space) ?? image, in: all)
    return context
}

/// A bitmap of exactly width × height pixels, clear (alpha = 0), with `image` drawn over all of it.
func onClear(_ image: CGImage, width: Int, height: Int, data: UnsafeMutableRawPointer? = nil, bytesPerRow: Int = 0) -> CGContext? {
    guard let space = CGColorSpace(name: CGColorSpace.sRGB),
          let context = CGContext(data: data, width: width, height: height, bitsPerComponent: 8, bytesPerRow: bytesPerRow, space: space,
                                  bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue)
    else { return nil }
    let all = CGRect(x: 0, y: 0, width: width, height: height)
    context.clear(all)
    context.interpolationQuality = .high
    context.draw(image.copy(colorSpace: space) ?? image, in: all)
    return context
}

/// Converts a premultiplied 32-bit BGRA bitmap (`premultipliedFirst | byteOrder32Little`) into packed
/// `width × height × 4` straight-alpha BGRA bytes for FFmpeg `rawvideo -pix_fmt bgra`, avoiding dark fringing.
func unpremultiplyBGRA(_ pixels: UnsafeMutablePointer<UInt8>, width: Int, height: Int, bytesPerRow: Int) -> Data {
    guard width > 0, height > 0, bytesPerRow >= width * 4 else { return Data() }
    var out = Data(count: width * height * 4)
    out.withUnsafeMutableBytes { dstBuf in
        guard let dst = dstBuf.bindMemory(to: UInt8.self).baseAddress else { return }
        let packedRow = width * 4
        for y in 0..<height {
            let srcRow = pixels.advanced(by: y * bytesPerRow)
            let dstRow = dst.advanced(by: y * packedRow)
            var i = 0
            while i < packedRow {
                let a = srcRow[i + 3]
                if a == 0 {
                    dstRow[i] = 0
                    dstRow[i + 1] = 0
                    dstRow[i + 2] = 0
                    dstRow[i + 3] = 0
                } else if a == 255 {
                    dstRow[i] = srcRow[i]
                    dstRow[i + 1] = srcRow[i + 1]
                    dstRow[i + 2] = srcRow[i + 2]
                    dstRow[i + 3] = 255
                } else {
                    let ai = Int(a)
                    let half = ai >> 1
                    dstRow[i] = UInt8(min(255, (Int(srcRow[i]) * 255 + half) / ai))
                    dstRow[i + 1] = UInt8(min(255, (Int(srcRow[i + 1]) * 255 + half) / ai))
                    dstRow[i + 2] = UInt8(min(255, (Int(srcRow[i + 2]) * 255 + half) / ai))
                    dstRow[i + 3] = a
                }
                i += 4
            }
        }
    }
    return out
}

/// The frames of one card, written as they are drawn. Used from the main actor, in frame order.
@MainActor
final class CardClipWriter {
    private let writer: AVAssetWriter
    private let input: AVAssetWriterInput
    private let adaptor: AVAssetWriterInputPixelBufferAdaptor
    private let width: Int
    private let height: Int
    /// 1000 ticks a frame, so a rate like 29.97 keeps its length
    private let timescale: Int32

    /// Target bitrate for a card: 0.15 bits/pixel/frame capped so clips up to 300 s stay safely under the 200 MiB server limit.
    static func bitrate(width: Int, height: Int, fps: Double, seconds: Double) -> Int {
        let rawBitrate = Double(width * height) * fps * 0.15
        let maxBitrateForSize = (160.0 * 1024 * 1024 * 8) / max(1.0, seconds)
        return max(1, Int(min(rawBitrate, max(2_000_000, maxBitrateForSize))))
    }

    init(to url: URL, width: Int, height: Int, fps: Double, seconds: Double = 2.4) throws {
        self.width = width
        self.height = height
        timescale = Int32((fps * 1000).rounded())
        writer = try AVAssetWriter(outputURL: url, fileType: .mp4)
        writer.movieTimeScale = timescale   // or the length is rounded to the file's usual 1/600 s
        input = AVAssetWriterInput(mediaType: .video, outputSettings: [
            AVVideoCodecKey: AVVideoCodecType.h264,
            AVVideoWidthKey: width,
            AVVideoHeightKey: height,
            AVVideoColorPropertiesKey: [
                AVVideoColorPrimariesKey: AVVideoColorPrimaries_ITU_R_709_2,
                AVVideoTransferFunctionKey: AVVideoTransferFunction_ITU_R_709_2,
                AVVideoYCbCrMatrixKey: AVVideoYCbCrMatrix_ITU_R_709_2,
            ],
            AVVideoCompressionPropertiesKey: [
                // text and flat colour: 0.15 bit a pixel, capped by duration so 10–30 s / 60 fps / large cards stay under 40 MiB
                AVVideoAverageBitRateKey: Self.bitrate(width: width, height: height, fps: fps, seconds: seconds),
                AVVideoMaxKeyFrameIntervalKey: max(1, Int(fps.rounded())),
                // frames in the order they are shown, so a cut into the clip never waits for a later frame
                AVVideoAllowFrameReorderingKey: false,
                AVVideoProfileLevelKey: AVVideoProfileLevelH264HighAutoLevel,
            ] as [String: Any],
        ])
        input.expectsMediaDataInRealTime = false
        input.mediaTimeScale = timescale
        adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: [
            kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
            kCVPixelBufferWidthKey as String: width,
            kCVPixelBufferHeightKey as String: height,
        ])
        guard writer.canAdd(input) else { throw CardClipError.writer("this Mac can't make an H.264 clip of \(width) × \(height)") }
        writer.add(input)
        guard writer.startWriting() else { throw CardClipError.writer(writer.error?.localizedDescription ?? "the clip could not be started") }
        writer.startSession(atSourceTime: .zero)
    }

    private func time(_ frame: Int) -> CMTime { CMTime(value: Int64(frame) * 1000, timescale: timescale) }

    /// Adds frame `index`. The encoder works on its own threads and now and then is not ready for the next frame.
    func append(_ image: CGImage, index: Int) async throws {
        var waited = 0
        while !input.isReadyForMoreMediaData {
            guard writer.status == .writing, waited < 2500 else {
                throw CardClipError.writer(writer.error?.localizedDescription ?? "the encoder stopped taking frames")
            }
            try await Task.sleep(nanoseconds: 2_000_000)
            waited += 1
        }
        var made: CVPixelBuffer?
        if let pool = adaptor.pixelBufferPool { CVPixelBufferPoolCreatePixelBuffer(nil, pool, &made) }
        guard let buffer = made else { throw CardClipError.writer("no room for a frame") }
        CVPixelBufferLockBaseAddress(buffer, [])
        let drawn = onBlack(image, width: width, height: height, data: CVPixelBufferGetBaseAddress(buffer), bytesPerRow: CVPixelBufferGetBytesPerRow(buffer)) != nil
        CVPixelBufferUnlockBaseAddress(buffer, [])
        guard drawn, adaptor.append(buffer, withPresentationTime: time(index)) else {
            throw CardClipError.writer(writer.error?.localizedDescription ?? "a frame could not be written")
        }
    }

    /// Closes the file after `frames` frames: the last one is shown as long as the others.
    func finish(frames: Int) async throws {
        input.markAsFinished()
        writer.endSession(atSourceTime: time(frames))
        await writer.finishWriting()
        guard writer.status == .completed else { throw CardClipError.writer(writer.error?.localizedDescription ?? "the clip could not be finished") }
    }

    /// Gives up: nothing is left at the file's place.
    func cancel() async {
        if writer.status == .writing { writer.cancelWriting() }
        try? FileManager.default.removeItem(at: writer.outputURL)
    }
}

/// The frames of one transparent overlay card, encoded as WebM VP9+alpha (`yuva420p`) via FFmpeg.
/// Used from the main actor, in frame order; pipe writes and process waits run off the main actor.
@MainActor
final class AlphaCardClipWriter {
    /// Production FFmpeg binary bundled with the Mac app. Tests pass an explicit `ffmpeg:` override.
    static var defaultFFmpeg: URL? { HelperCheckJob.ffmpeg }

    private static let termGraceSeconds: TimeInterval = 2.0

    private final class Control: @unchecked Sendable {
        private let lock = NSLock()
        private let stdinHandle: FileHandle
        private var stdinClosed = false
        private var timedOut = false
        private var reaped = false

        init(stdinHandle: FileHandle) {
            self.stdinHandle = stdinHandle
        }

        var isStdinClosed: Bool {
            lock.lock()
            defer { lock.unlock() }
            return stdinClosed
        }

        var isTimedOut: Bool {
            lock.lock()
            defer { lock.unlock() }
            return timedOut
        }

        func markTimedOut() {
            lock.lock()
            timedOut = true
            lock.unlock()
        }

        func markReaped() {
            lock.lock()
            reaped = true
            lock.unlock()
        }

        func closeStdin() {
            lock.lock()
            let shouldClose = !stdinClosed
            stdinClosed = true
            lock.unlock()
            if shouldClose {
                try? stdinHandle.close()
            }
        }

        func sendKillIfRunning(_ proc: Process) {
            lock.lock()
            let shouldKill = !reaped && proc.isRunning
            let pid = shouldKill ? proc.processIdentifier : 0
            lock.unlock()
            if pid > 0 { kill(pid, SIGKILL) }
        }
    }

    private final class Watchdog: @unchecked Sendable {
        private let lock = NSLock()
        private var disarmed = false
        private var fired = false
        private let timer: DispatchSourceTimer

        init(after timeout: TimeInterval, onFire: @escaping @Sendable () -> Void) {
            let t = DispatchSource.makeTimerSource(queue: DispatchQueue.global(qos: .userInitiated))
            self.timer = t
            t.schedule(deadline: .now() + max(0.05, timeout))
            t.setEventHandler { [weak self] in
                guard let self else { return }
                self.lock.lock()
                let shouldFire = !self.disarmed
                if shouldFire { self.fired = true }
                self.disarmed = true
                self.lock.unlock()
                if shouldFire { onFire() }
            }
            t.resume()
        }

        /// Disarms the timer and returns `true` if the watchdog had already fired.
        @discardableResult
        func disarm() -> Bool {
            lock.lock()
            disarmed = true
            let didFire = fired
            lock.unlock()
            timer.cancel()
            return didFire
        }
    }

    private let process: Process
    private let stdinPipe: Pipe
    private let control: Control
    private let outputURL: URL
    private let stderrURL: URL
    private let width: Int
    private let height: Int
    private let deadline: Date?
    private let finishFlushFloor: TimeInterval

    init(
        to url: URL,
        width: Int,
        height: Int,
        fps: Double,
        seconds: Double = 2.4,
        ffmpeg: URL? = nil,
        deadline: Date? = nil,
        finishFlushFloor: TimeInterval = 15
    ) throws {
        guard let bin = ffmpeg ?? Self.defaultFFmpeg, FileManager.default.isExecutableFile(atPath: bin.path) else {
            throw CardClipError.writer("ffmpeg is not available on this Mac for transparent cards")
        }
        self.outputURL = url
        self.width = width
        self.height = height
        self.deadline = deadline
        self.finishFlushFloor = max(0, finishFlushFloor)

        let fm = FileManager.default
        let dir = url.deletingLastPathComponent()
        try? fm.createDirectory(at: dir, withIntermediateDirectories: true)
        stderrURL = dir.appendingPathComponent(".\(url.lastPathComponent).\(UUID().uuidString).stderr")
        guard fm.createFile(atPath: stderrURL.path, contents: nil),
              let stderrHandle = try? FileHandle(forWritingTo: stderrURL) else {
            try? fm.removeItem(at: stderrURL)
            throw CardClipError.writer("could not prepare encoder log file")
        }
        defer { try? stderrHandle.close() }

        stdinPipe = Pipe()
        _ = fcntl(stdinPipe.fileHandleForWriting.fileDescriptor, F_SETNOSIGPIPE, 1)
        control = Control(stdinHandle: stdinPipe.fileHandleForWriting)

        let maxBps = CardClipWriter.bitrate(width: width, height: height, fps: fps, seconds: seconds)
        process = Process()
        process.executableURL = bin
        process.arguments = [
            "-y",
            "-f", "rawvideo",
            "-pix_fmt", "bgra",
            "-s", "\(width)x\(height)",
            "-r", String(format: "%.6f", fps),
            "-i", "pipe:0",
            "-vf", "scale=out_color_matrix=bt709,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709",
            "-c:v", "libvpx-vp9",
            "-pix_fmt", "yuva420p",
            "-color_primaries", "bt709",
            "-color_trc", "bt709",
            "-colorspace", "bt709",
            "-auto-alt-ref", "0",
            "-crf", "30",
            "-b:v", "\(maxBps)",
            "-deadline", "realtime",
            "-cpu-used", "6",
            "-row-mt", "1",
            "-an",
            "-f", "webm",
            url.path,
        ]
        process.standardInput = stdinPipe
        process.standardOutput = FileHandle.nullDevice
        process.standardError = stderrHandle

        do {
            try process.run()
        } catch {
            control.closeStdin()
            try? fm.removeItem(at: stderrURL)
            throw CardClipError.writer("ffmpeg could not be started: \(error.localizedDescription)")
        }
        // Close parent's read end of stdin pipe so EOF propagates cleanly when we close the write end.
        try? stdinPipe.fileHandleForReading.close()
    }

    private func armWatchdog(after timeout: TimeInterval) -> Watchdog {
        let proc = process
        let ctrl = control
        let grace = Self.termGraceSeconds
        return Watchdog(after: timeout) {
            ctrl.markTimedOut()
            ctrl.closeStdin()
            if proc.isRunning {
                proc.terminate()
                DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + grace) {
                    ctrl.sendKillIfRunning(proc)
                }
            }
        }
    }

    private func terminateOffMain() async {
        control.closeStdin()
        let proc = process
        let ctrl = control
        let grace = Self.termGraceSeconds
        await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
            DispatchQueue.global(qos: .userInitiated).async {
                if proc.isRunning {
                    proc.terminate()
                    let limit = Date().addingTimeInterval(grace)
                    while proc.isRunning && Date() < limit {
                        Thread.sleep(forTimeInterval: 0.02)
                    }
                    ctrl.sendKillIfRunning(proc)
                }
                proc.waitUntilExit()
                ctrl.markReaped()
                cont.resume()
            }
        }
    }

    private func readStderrTail() -> String {
        guard let data = try? Data(contentsOf: stderrURL), !data.isEmpty else { return "" }
        let text = String(decoding: data, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
        return String(text.suffix(300))
    }

    private func removeTempFiles() {
        try? FileManager.default.removeItem(at: outputURL)
        try? FileManager.default.removeItem(at: stderrURL)
    }

    /// Adds frame `index` as straight-alpha BGRA to FFmpeg's stdin without blocking the main actor.
    func append(_ image: CGImage, index: Int) async throws {
        guard !control.isStdinClosed else {
            throw control.isTimedOut ? CardClipError.timedOut : CardClipError.writer("the encoder stopped taking frames")
        }
        if let deadline, deadline.timeIntervalSinceNow <= 0 {
            control.markTimedOut()
            await cancel()
            throw CardClipError.timedOut
        }
        guard let context = onClear(image, width: width, height: height), let bytes = context.data else {
            throw CardClipError.writer("a frame could not be drawn")
        }
        let pixels = bytes.bindMemory(to: UInt8.self, capacity: context.bytesPerRow * height)
        let raw = unpremultiplyBGRA(pixels, width: width, height: height, bytesPerRow: context.bytesPerRow)
        let handle = stdinPipe.fileHandleForWriting
        let watchdog = deadline.map { armWatchdog(after: max(0.05, $0.timeIntervalSinceNow)) }
        do {
            try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
                DispatchQueue.global(qos: .userInitiated).async {
                    do {
                        try handle.write(contentsOf: raw)
                        cont.resume()
                    } catch {
                        cont.resume(throwing: error)
                    }
                }
            }
            let didFire = watchdog?.disarm() ?? false
            if didFire || control.isTimedOut {
                await terminateOffMain()
                removeTempFiles()
                throw CardClipError.timedOut
            }
        } catch let clipError as CardClipError {
            throw clipError
        } catch {
            let didFire = watchdog?.disarm() ?? false
            await terminateOffMain()
            let tail = readStderrTail()
            removeTempFiles()
            if didFire || control.isTimedOut {
                throw CardClipError.timedOut
            }
            throw CardClipError.writer(tail.isEmpty ? "a frame could not be written: \(error.localizedDescription)" : tail)
        }
    }

    /// Closes stdin, waits for FFmpeg off the main actor, and checks exit status and non-empty output.
    func finish(frames: Int) async throws {
        control.closeStdin()
        let proc = process
        let ctrl = control
        let watchdog: Watchdog? = deadline.map { deadline in
            let remaining = deadline.timeIntervalSinceNow
            let flushTimeout = max(0.05, min(60, max(finishFlushFloor, remaining)))
            return armWatchdog(after: flushTimeout)
        }
        await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
            DispatchQueue.global(qos: .userInitiated).async {
                proc.waitUntilExit()
                ctrl.markReaped()
                cont.resume()
            }
        }
        let didFire = watchdog?.disarm() ?? false
        let tail = readStderrTail()
        try? FileManager.default.removeItem(at: stderrURL)
        if didFire || control.isTimedOut {
            try? FileManager.default.removeItem(at: outputURL)
            throw CardClipError.timedOut
        }
        guard proc.terminationStatus == 0 else {
            try? FileManager.default.removeItem(at: outputURL)
            let msg = tail.isEmpty ? "ffmpeg exited with status \(proc.terminationStatus)" : tail
            throw CardClipError.writer(msg)
        }
        let size = (try? outputURL.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
        guard size > 0 else {
            try? FileManager.default.removeItem(at: outputURL)
            throw CardClipError.writer(tail.isEmpty ? "the clip was empty" : tail)
        }
    }

    /// Closes stdin, sends SIGTERM with a 2 s SIGKILL fallback off the main actor, and deletes output and stderr log.
    func cancel() async {
        await terminateOffMain()
        removeTempFiles()
    }
}

enum CardStill {
    /// SPEC 6a: a still is 540 px wide, as tall as the card's shape makes it.
    static let width = 540

    /// Which frames the three stills are: the first, the middle and the last.
    static func frames(of count: Int) -> [Int] { [0, count / 2, max(0, count - 1)] }

    static func height(cardWidth: Int, cardHeight: Int) -> Int {
        max(1, Int((Double(cardHeight) * Double(width) / Double(max(cardWidth, 1))).rounded()))
    }

    /// The frame as a PNG `width` px wide, and whether it is nothing but the empty stage (black when opaque,
    /// alpha == 0 when transparent so black artwork on a clear background is never rejected as blank).
    static func png(_ image: CGImage, cardWidth: Int, cardHeight: Int, transparent: Bool = false) throws -> (data: Data, blank: Bool) {
        let h = height(cardWidth: cardWidth, cardHeight: cardHeight)
        let rendered = transparent ? onClear(image, width: width, height: h) : onBlack(image, width: width, height: h)
        guard let context = rendered, let small = context.makeImage(), let bytes = context.data,
              let data = NSBitmapImageRep(cgImage: small).representation(using: .png, properties: [:])
        else { throw CardClipError.writer("a still could not be made") }
        let pixels = bytes.bindMemory(to: UInt8.self, capacity: context.bytesPerRow * h)
        var blank = true
        if transparent {
            // BGRA premultiplied: non-empty when any pixel has alpha above a trace
            scanAlpha: for y in 0..<h {
                let row = y * context.bytesPerRow
                for x in 0..<width where pixels[row + x * 4 + 3] > 8 {
                    blank = false
                    break scanAlpha
                }
            }
        } else {
            // BGRA, opaque: the stage is empty when no colour byte is above a trace (the encoder's rounding, not a picture)
            scan: for y in 0..<h {
                let row = y * context.bytesPerRow
                for x in 0..<width where pixels[row + x * 4] > 8 || pixels[row + x * 4 + 1] > 8 || pixels[row + x * 4 + 2] > 8 {
                    blank = false
                    break scan
                }
            }
        }
        return (data, blank)
    }
}
