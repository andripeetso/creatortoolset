import AVFoundation
import AppKit
import XCTest
@testable import CreatorToolsetMac

/// A card's files: the clip is H.264 with every frame and no sound, at the card's own size, rate and length, and the
/// three stills are the first, middle and last frame at 540 px wide.
@MainActor
final class CardClipTests: XCTestCase {
    /// Red grows with t, so a frame says how far into the card it is.
    private let kit = """
    function kitFrame(t, card) {
      const stage = document.getElementById('stage');
      stage.style.background = 'rgb(' + Math.round(200 * t) + ',80,160)';
      stage.textContent = card.title;
    }
    """

    private func clipFile() -> URL {
        let dir = testFolder("card-clip")
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }
        return dir.appendingPathComponent("card.mp4")
    }

    private func card(kit: String? = nil, seconds: Double = 1, fps: Double = 12) -> KitCard {
        KitCard(kit: kit ?? self.kit, width: 320, height: 568, seconds: seconds, fps: fps, content: ["title": "Tiny Acrobatics"])
    }

    /// How many pictures the clip holds, counted by reading every one.
    private func frameCount(_ asset: AVURLAsset) async throws -> Int {
        let videos = try await asset.loadTracks(withMediaType: .video)
        let track = try XCTUnwrap(videos.first)
        let reader = try AVAssetReader(asset: asset)
        let output = AVAssetReaderTrackOutput(track: track, outputSettings: [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA])
        reader.add(output)
        XCTAssertTrue(reader.startReading())
        var count = 0
        while output.copyNextSampleBuffer() != nil { count += 1 }
        return count
    }

    func testACardBecomesAnH264ClipWithNoSoundAndThreeStills() async throws {
        let file = clipFile()
        let stills = try await drawCard(card(), clip: file, limit: KitRunner.cardLimit)

        let asset = AVURLAsset(url: file)
        let videos = try await asset.loadTracks(withMediaType: .video)
        XCTAssertEqual(videos.count, 1)
        let sound = try await asset.loadTracks(withMediaType: .audio)
        XCTAssertTrue(sound.isEmpty)
        let track = try XCTUnwrap(videos.first)
        let formats = try await track.load(.formatDescriptions)
        let format = try XCTUnwrap(formats.first)
        XCTAssertEqual(CMFormatDescriptionGetMediaSubType(format), kCMVideoCodecType_H264)
        let size = try await track.load(.naturalSize)
        XCTAssertEqual(size, CGSize(width: 320, height: 568))
        let rate = try await track.load(.nominalFrameRate)
        XCTAssertEqual(rate, 12, accuracy: 0.01)
        let length = try await asset.load(.duration).seconds
        XCTAssertEqual(length, 1, accuracy: 0.001)
        let frames = try await frameCount(asset)
        XCTAssertEqual(frames, 12)

        XCTAssertEqual(stills.count, 3)
        let reps = try stills.map { try XCTUnwrap(NSBitmapImageRep(data: $0)) }
        for rep in reps {
            XCTAssertEqual(rep.pixelsWide, 540)
            XCTAssertEqual(rep.pixelsHigh, 959)   // 568 × 540 / 320, rounded
        }
        // frames 0, 6 and 11 of 12: red is 200 × t
        let red = try reps.map { try XCTUnwrap($0.colorAt(x: 500, y: 900)).redComponent * 255 }
        XCTAssertEqual(red[0], 0, accuracy: 5)
        XCTAssertEqual(red[1], 100, accuracy: 5)
        XCTAssertEqual(red[2], 183, accuracy: 5)
    }

    func testAFractionalFrameRateKeepsItsLength() async throws {
        let file = clipFile()
        _ = try await drawCard(card(seconds: 1, fps: 29.97), clip: file, limit: KitRunner.cardLimit)
        let asset = AVURLAsset(url: file)
        let videos = try await asset.loadTracks(withMediaType: .video)
        let track = try XCTUnwrap(videos.first)
        let rate = try await track.load(.nominalFrameRate)
        XCTAssertEqual(rate, 29.97, accuracy: 0.01)
        let length = try await asset.load(.duration).seconds
        XCTAssertEqual(length, 30 / 29.97, accuracy: 0.001)
        let frames = try await frameCount(asset)
        XCTAssertEqual(frames, 30)
    }

    func testAClipCanBeAsLargeAsACameraFile() async throws {
        // the server sends the size of the edit's own footage, which can be 4K either way up
        for (width, height) in [(3840, 2160), (2160, 3840)] {
            let file = clipFile()
            let big = KitCard(kit: kit, width: width, height: height, seconds: 0.1, fps: 20, content: ["title": "Tiny Acrobatics"])
            let stills = try await drawCard(big, clip: file, limit: KitRunner.cardLimit)
            XCTAssertEqual(stills.count, 3)
            let videos = try await AVURLAsset(url: file).loadTracks(withMediaType: .video)
            let track = try XCTUnwrap(videos.first)
            let size = try await track.load(.naturalSize)
            XCTAssertEqual(size, CGSize(width: width, height: height))
            let still = try XCTUnwrap(NSBitmapImageRep(data: stills[0]))
            XCTAssertEqual(still.pixelsWide, 540)
        }
    }

    func testStillsAreTheFirstMiddleAndLastFrame() {
        XCTAssertEqual(CardStill.frames(of: 72), [0, 36, 71])
        XCTAssertEqual(CardStill.frames(of: 2), [0, 1, 1])
        XCTAssertEqual(CardStill.frames(of: 1), [0, 0, 0])
        XCTAssertEqual(CardStill.height(cardWidth: 1080, cardHeight: 1920), 960)
        XCTAssertEqual(CardStill.height(cardWidth: 1920, cardHeight: 1080), 304)
    }

    func testACardThatPaintsNothingFailsAndLeavesNoFile() async {
        let file = clipFile()
        do {
            _ = try await drawCard(card(kit: "function kitFrame() {}"), clip: file, limit: KitRunner.cardLimit)
            XCTFail("an empty stage is not a card")
        } catch {
            XCTAssertEqual(error as? KitRunnerError, .blank)
        }
        XCTAssertFalse(FileManager.default.fileExists(atPath: file.path))
        // black drawn on purpose in the middle of a card is still a card: only all three stills empty is nothing
        let late = "function kitFrame(t) { if (t > 0.4) document.getElementById('stage').style.background = '#fff' }"
        let stills = try? await drawCard(card(kit: late), clip: file, limit: KitRunner.cardLimit)
        XCTAssertEqual(stills?.count, 3)
    }

    func testACardThatThrowsLeavesNoFile() async {
        let file = clipFile()
        do {
            _ = try await drawCard(card(kit: "function kitFrame(t) { if (t > 0.5) throw new Error('no such font') }"), clip: file, limit: KitRunner.cardLimit)
            XCTFail("a script that throws is not a card")
        } catch {
            XCTAssertEqual(error as? KitRunnerError, .badCard("Error: no such font"))
        }
        XCTAssertFalse(FileManager.default.fileExists(atPath: file.path))
    }

    private static func findTestTool(_ name: String, envKey: String? = nil) -> URL? {
        var candidates: [String] = []
        if let envKey, let custom = ProcessInfo.processInfo.environment[envKey] { candidates.append(custom) }
        candidates += ["/opt/homebrew/bin/\(name)", "/usr/local/bin/\(name)"]
        return candidates.first { FileManager.default.isExecutableFile(atPath: $0) }.map { URL(fileURLWithPath: $0) }
    }

    private func webmClipFile() -> URL {
        let dir = testFolder("card-clip-alpha")
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }
        return dir.appendingPathComponent("card.webm")
    }

    func testUnpremultiplyBGRARemovesPremultiplicationAndPacksStride() {
        // 2x2 image with stride = 12 bytes (4 bytes of padding per row)
        var src: [UInt8] = [
            // row 0: (a=0 with stale RGB) | (a=255 opaque) | 4 pad bytes
            10, 20, 30, 0,   40, 80, 120, 255,   99, 99, 99, 99,
            // row 1: (a=128 premultiplied 64,128,0 -> straight ~128,255,0) | (a=64 premultiplied 32,64,16 -> straight 128,255,64) | 4 pad bytes
            64, 128, 0, 128,   32, 64, 16, 64,   88, 88, 88, 88,
        ]
        let out = src.withUnsafeMutableBufferPointer { buf in
            unpremultiplyBGRA(buf.baseAddress!, width: 2, height: 2, bytesPerRow: 12)
        }
        XCTAssertEqual(out.count, 16)
        let bytes = Array(out)
        // Pixel (0,0): a == 0 -> zeroed
        XCTAssertEqual(Array(bytes[0..<4]), [0, 0, 0, 0])
        // Pixel (1,0): a == 255 -> unchanged
        XCTAssertEqual(Array(bytes[4..<8]), [40, 80, 120, 255])
        // Pixel (0,1): a == 128 -> (64*255+64)/128 = 128, (128*255+64)/128 = 255, 0, 128
        XCTAssertEqual(Array(bytes[8..<12]), [128, 255, 0, 128])
        // Pixel (1,1): a == 64 -> (32*255+32)/64 = 128, (64*255+32)/64 = 255, (16*255+32)/64 = 64, 64
        XCTAssertEqual(Array(bytes[12..<16]), [128, 255, 64, 64])
    }

    func testTransparentStillPreservesAlphaAndAcceptsBlackArtworkOnClearStage() throws {
        let space = CGColorSpace(name: CGColorSpace.sRGB)!
        let info = CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue

        // Clear image with an opaque pure-black box in the lower half
        let ctx = try XCTUnwrap(CGContext(data: nil, width: 320, height: 180, bitsPerComponent: 8, bytesPerRow: 0, space: space, bitmapInfo: info))
        ctx.clear(CGRect(x: 0, y: 0, width: 320, height: 180))
        ctx.setFillColor(CGColor(red: 0, green: 0, blue: 0, alpha: 1))
        ctx.fill(CGRect(x: 40, y: 10, width: 240, height: 60)) // CG origin bottom-left -> lower third
        let blackOnClear = try XCTUnwrap(ctx.makeImage())

        let transparentStill = try CardStill.png(blackOnClear, cardWidth: 320, cardHeight: 180, transparent: true)
        XCTAssertFalse(transparentStill.blank, "opaque black artwork on a transparent stage must NOT be rejected as blank")

        // Decode PNG back into premultiplied RGBA to check alpha preservation
        let source = try XCTUnwrap(CGImageSourceCreateWithData(transparentStill.data as CFData, nil))
        let decoded = try XCTUnwrap(CGImageSourceCreateImageAtIndex(source, 0, nil))
        XCTAssertEqual(decoded.width, 540)
        XCTAssertEqual(decoded.height, 304)
        let check = try XCTUnwrap(onClear(decoded, width: decoded.width, height: decoded.height))
        let px = try XCTUnwrap(check.data).bindMemory(to: UInt8.self, capacity: check.bytesPerRow * decoded.height)
        // Top-left corner is transparent (alpha == 0)
        XCTAssertEqual(px[2 * check.bytesPerRow + 2 * 4 + 3], 0)
        // Lower center is opaque black (alpha == 255, RGB == 0)
        let lowerOffset = (decoded.height - 40) * check.bytesPerRow + (decoded.width / 2) * 4
        XCTAssertEqual(px[lowerOffset + 3], 255)
        XCTAssertEqual(px[lowerOffset], 0)
        XCTAssertEqual(px[lowerOffset + 1], 0)
        XCTAssertEqual(px[lowerOffset + 2], 0)

        // Same black-on-clear image treated as opaque IS blank (black on black)
        let opaqueStill = try CardStill.png(blackOnClear, cardWidth: 320, cardHeight: 180, transparent: false)
        XCTAssertTrue(opaqueStill.blank)

        // Completely clear image IS blank in transparent mode
        let emptyCtx = try XCTUnwrap(CGContext(data: nil, width: 320, height: 180, bitsPerComponent: 8, bytesPerRow: 0, space: space, bitmapInfo: info))
        emptyCtx.clear(CGRect(x: 0, y: 0, width: 320, height: 180))
        let emptyImg = try XCTUnwrap(emptyCtx.makeImage())
        let emptyStill = try CardStill.png(emptyImg, cardWidth: 320, cardHeight: 180, transparent: true)
        XCTAssertTrue(emptyStill.blank)
    }

    func testATransparentCardBecomesAWebMVP9AlphaClipAndTransparentStills() async throws {
        guard let ffmpeg = Self.findTestTool("ffmpeg", envKey: "FFMPEG_PATH") else {
            throw XCTSkip("no ffmpeg on this Mac")
        }
        let overlayKit = """
        function kitFrame(t, card) {
          const stage = document.getElementById('stage');
          stage.innerHTML =
            '<div style="position:absolute;left:20px;bottom:20px;width:280px;height:56px;background:#000;color:#fff;font:700 24px/56px -apple-system,sans-serif;text-align:center">' +
            card.title + '</div>';
        }
        """
        let file = webmClipFile()
        let overlay = KitCard(kit: overlayKit, width: 320, height: 180, seconds: 0.5, fps: 12, content: ["title": "Lower Third"], transparent: true)
        let stills = try await drawCard(overlay, clip: file, limit: KitRunner.cardLimit, ffmpeg: ffmpeg)

        let bytes = try Data(contentsOf: file)
        XCTAssertGreaterThan(bytes.count, 100)
        // WebM / Matroska EBML magic bytes
        XCTAssertEqual(Array(bytes.prefix(4)), [0x1A, 0x45, 0xDF, 0xA3])

        // 3 transparent stills, 540 x 304, clear top and opaque lower-third bar
        XCTAssertEqual(stills.count, 3)
        let stillSrc = try XCTUnwrap(CGImageSourceCreateWithData(stills[0] as CFData, nil))
        let stillImg = try XCTUnwrap(CGImageSourceCreateImageAtIndex(stillSrc, 0, nil))
        XCTAssertEqual(stillImg.width, 540)
        XCTAssertEqual(stillImg.height, 304)
        let stillCtx = try XCTUnwrap(onClear(stillImg, width: 540, height: 304))
        let stillPx = try XCTUnwrap(stillCtx.data).bindMemory(to: UInt8.self, capacity: stillCtx.bytesPerRow * 304)
        XCTAssertEqual(stillPx[10 * stillCtx.bytesPerRow + 10 * 4 + 3], 0, "top of transparent still must be clear")
        XCTAssertEqual(stillPx[250 * stillCtx.bytesPerRow + 270 * 4 + 3], 255, "lower-third bar in still must be opaque")

        // Verify VP9+alpha decode via ffmpeg (-c:v libvpx-vp9 preserves alpha)
        let decode = Process()
        decode.executableURL = ffmpeg
        decode.arguments = ["-v", "error", "-c:v", "libvpx-vp9", "-i", file.path, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgba", "-"]
        let outPipe = Pipe()
        decode.standardOutput = outPipe
        decode.standardError = FileHandle.nullDevice
        try decode.run()
        let frameRGBA = outPipe.fileHandleForReading.readDataToEndOfFile()
        decode.waitUntilExit()
        XCTAssertEqual(decode.terminationStatus, 0)
        XCTAssertEqual(frameRGBA.count, 320 * 180 * 4)
        // Top-left (10, 10) is transparent; lower-third (160, 140) is opaque
        let topIdx = (10 * 320 + 10) * 4 + 3
        let barIdx = (140 * 320 + 160) * 4 + 3
        let topAlpha = frameRGBA[topIdx]
        let barAlpha = frameRGBA[barIdx]
        XCTAssertLessThan(topAlpha, 8, "decoded VP9 WebM top must be transparent")
        XCTAssertGreaterThan(barAlpha, 245, "decoded VP9 WebM lower-third bar must be opaque")

        if let ffprobe = Self.findTestTool("ffprobe") {
            let probe = Process()
            probe.executableURL = ffprobe
            probe.arguments = ["-v", "error", "-show_entries", "stream=codec_name,codec_type,width,height", "-of", "json", file.path]
            let pipe = Pipe()
            probe.standardOutput = pipe
            probe.standardError = FileHandle.nullDevice
            try probe.run()
            let json = pipe.fileHandleForReading.readDataToEndOfFile()
            probe.waitUntilExit()
            XCTAssertEqual(probe.terminationStatus, 0)
            let parsed = try XCTUnwrap(try JSONSerialization.jsonObject(with: json) as? [String: Any])
            let streams = try XCTUnwrap(parsed["streams"] as? [[String: Any]])
            XCTAssertEqual(streams.count, 1, "video stream only, no audio")
            XCTAssertEqual(streams[0]["codec_name"] as? String, "vp9")
            XCTAssertEqual(streams[0]["width"] as? Int, 320)
            XCTAssertEqual(streams[0]["height"] as? Int, 180)
        }
    }

    func testTransparentBlankCardFailsAndLeavesNoFileOrStderrLog() async throws {
        guard let ffmpeg = Self.findTestTool("ffmpeg", envKey: "FFMPEG_PATH") else {
            throw XCTSkip("no ffmpeg on this Mac")
        }
        let file = webmClipFile()
        let dir = file.deletingLastPathComponent()
        let blankOverlay = KitCard(kit: "function kitFrame() {}", width: 320, height: 180, seconds: 0.25, fps: 4, content: [:], transparent: true)
        do {
            _ = try await drawCard(blankOverlay, clip: file, limit: KitRunner.cardLimit, ffmpeg: ffmpeg)
            XCTFail("an empty transparent stage is not a card")
        } catch {
            XCTAssertEqual(error as? KitRunnerError, .blank)
        }
        XCTAssertFalse(FileManager.default.fileExists(atPath: file.path))
        let leftovers = (try? FileManager.default.contentsOfDirectory(atPath: dir.path)) ?? []
        XCTAssertTrue(leftovers.isEmpty, "cancel() must remove output and temp stderr file, found \(leftovers)")
    }

    func testAlphaWriterFailsCleanlyWithoutFFmpeg() {
        let file = webmClipFile()
        XCTAssertThrowsError(try AlphaCardClipWriter(to: file, width: 320, height: 180, fps: 12, ffmpeg: URL(fileURLWithPath: "/nonexistent/ffmpeg"))) { error in
            guard case CardClipError.writer(let msg) = error else { return XCTFail("unexpected error \(error)") }
            XCTAssertTrue(msg.contains("ffmpeg"), msg)
        }
    }

    private func makeTestImage(width: Int, height: Int, red: CGFloat, green: CGFloat, blue: CGFloat, alpha: CGFloat) throws -> CGImage {
        let space = CGColorSpace(name: CGColorSpace.sRGB)!
        let info = CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue
        let ctx = try XCTUnwrap(CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0, space: space, bitmapInfo: info))
        ctx.clear(CGRect(x: 0, y: 0, width: width, height: height))
        let color = try XCTUnwrap(CGColor(colorSpace: space, components: [red, green, blue, alpha]))
        ctx.setFillColor(color)
        // Lower half (bottom-left CG origin -> lower half of output frame)
        ctx.fill(CGRect(x: 0, y: 0, width: width, height: height / 2))
        return try XCTUnwrap(ctx.makeImage())
    }

    private func makeExecutableScript(_ body: String, in dir: URL, name: String) throws -> URL {
        let url = dir.appendingPathComponent(name)
        try Data(body.utf8).write(to: url)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: url.path)
        return url
    }

    func testAlphaWriterOutputsBT709ColorTagsAndPreservesColors() async throws {
        guard let ffmpeg = Self.findTestTool("ffmpeg", envKey: "FFMPEG_PATH") else {
            throw XCTSkip("no ffmpeg on this Mac")
        }
        let file = webmClipFile()
        let img = try makeTestImage(width: 160, height: 120, red: 220.0 / 255.0, green: 50.0 / 255.0, blue: 90.0 / 255.0, alpha: 1.0)
        let writer = try AlphaCardClipWriter(to: file, width: 160, height: 120, fps: 12, seconds: 0.25, ffmpeg: ffmpeg, deadline: Date().addingTimeInterval(20))
        for i in 0..<3 {
            try await writer.append(img, index: i)
        }
        try await writer.finish(frames: 3)

        if let ffprobe = Self.findTestTool("ffprobe") {
            let probe = Process()
            probe.executableURL = ffprobe
            probe.arguments = ["-v", "error", "-show_entries", "stream=codec_name,color_space,color_transfer,color_primaries", "-of", "json", file.path]
            let pipe = Pipe()
            probe.standardOutput = pipe
            probe.standardError = FileHandle.nullDevice
            try probe.run()
            let json = pipe.fileHandleForReading.readDataToEndOfFile()
            probe.waitUntilExit()
            XCTAssertEqual(probe.terminationStatus, 0)
            let parsed = try XCTUnwrap(try JSONSerialization.jsonObject(with: json) as? [String: Any])
            let streams = try XCTUnwrap(parsed["streams"] as? [[String: Any]])
            XCTAssertEqual(streams.count, 1)
            XCTAssertEqual(streams[0]["codec_name"] as? String, "vp9")
            XCTAssertEqual(streams[0]["color_space"] as? String, "bt709")
            XCTAssertEqual(streams[0]["color_transfer"] as? String, "bt709")
            XCTAssertEqual(streams[0]["color_primaries"] as? String, "bt709")
        }

        // Decode with libvpx-vp9 and verify top half is transparent and bottom half preserves BT.709 straight RGBA color
        let decode = Process()
        decode.executableURL = ffmpeg
        decode.arguments = ["-v", "error", "-c:v", "libvpx-vp9", "-i", file.path, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgba", "-"]
        let outPipe = Pipe()
        decode.standardOutput = outPipe
        decode.standardError = FileHandle.nullDevice
        try decode.run()
        let rgba = outPipe.fileHandleForReading.readDataToEndOfFile()
        decode.waitUntilExit()
        XCTAssertEqual(decode.terminationStatus, 0)
        XCTAssertEqual(rgba.count, 160 * 120 * 4)

        let clearPx = (20 * 160 + 80) * 4
        XCTAssertLessThan(rgba[clearPx + 3], 8, "top half must stay transparent")

        let colorPx = (90 * 160 + 80) * 4
        XCTAssertEqual(Double(rgba[colorPx]), 220, accuracy: 18)
        XCTAssertEqual(Double(rgba[colorPx + 1]), 50, accuracy: 18)
        XCTAssertEqual(Double(rgba[colorPx + 2]), 90, accuracy: 18)
        XCTAssertGreaterThan(rgba[colorPx + 3], 245)
    }

    func testAlphaWriterCancelDuringActiveEncodeCleansUpWithoutBlocking() async throws {
        // 1. Active real ffmpeg encode cancelled mid-stream cleans up output and stderr without leaving files
        if let ffmpeg = Self.findTestTool("ffmpeg", envKey: "FFMPEG_PATH") {
            let file = webmClipFile()
            let dir = file.deletingLastPathComponent()
            let img = try makeTestImage(width: 160, height: 120, red: 0.2, green: 0.6, blue: 0.9, alpha: 1.0)
            let writer = try AlphaCardClipWriter(to: file, width: 160, height: 120, fps: 12, seconds: 1, ffmpeg: ffmpeg)
            try await writer.append(img, index: 0)
            await writer.cancel()
            XCTAssertFalse(FileManager.default.fileExists(atPath: file.path))
            let leftovers = (try? FileManager.default.contentsOfDirectory(atPath: dir.path)) ?? []
            XCTAssertTrue(leftovers.isEmpty, "cancel() must remove output and temp stderr log, found \(leftovers)")
        }

        // 2. Hung process ignoring SIGTERM is terminated via 2 s SIGKILL fallback off MainActor
        let scriptDir = testFolder("card-clip-script")
        addTeardownBlock { try? FileManager.default.removeItem(at: scriptDir) }
        let readyFlag = scriptDir.appendingPathComponent("ready")
        let stubborn = try makeExecutableScript(
            "#!/bin/sh\ntrap '' TERM\ntouch '\(readyFlag.path)'\nwhile true; do sleep 1; done\n",
            in: scriptDir,
            name: "stubborn-ffmpeg"
        )

        let file = webmClipFile()
        let dir = file.deletingLastPathComponent()
        let writer = try AlphaCardClipWriter(to: file, width: 32, height: 32, fps: 12, seconds: 1, ffmpeg: stubborn)
        let waitDeadline = Date().addingTimeInterval(2.0)
        while !FileManager.default.fileExists(atPath: readyFlag.path) && Date() < waitDeadline {
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        XCTAssertTrue(FileManager.default.fileExists(atPath: readyFlag.path), "stubborn helper did not install SIGTERM trap in time")

        let started = Date()
        await writer.cancel()
        let elapsed = Date().timeIntervalSince(started)
        XCTAssertGreaterThanOrEqual(elapsed, 1.8, "should wait grace period before SIGKILL")
        XCTAssertLessThan(elapsed, 6.0, "SIGKILL fallback must prevent indefinite hang")
        let leftovers = (try? FileManager.default.contentsOfDirectory(atPath: dir.path)) ?? []
        XCTAssertTrue(leftovers.isEmpty, "cancel() must remove temp files after SIGKILL, found \(leftovers)")
    }

    func testAlphaWriterMidWriteFailureAndWatchdogTimeoutCleanUpTempFiles() async throws {
        let scriptDir = testFolder("card-clip-fail-scripts")
        addTeardownBlock { try? FileManager.default.removeItem(at: scriptDir) }

        // 1. Mid-write non-zero exit propagates stderr error and cleans up temp files
        let crashing = try makeExecutableScript("#!/bin/sh\necho 'simulated encoder crash' >&2\nexit 1\n", in: scriptDir, name: "crash-ffmpeg")
        let crashFile = webmClipFile()
        let crashDir = crashFile.deletingLastPathComponent()
        // 512x512 BGRA = 1 MiB > macOS pipe buffer so write hits EPIPE once the child exits immediately
        let bigImg = try makeTestImage(width: 512, height: 512, red: 0.8, green: 0.2, blue: 0.2, alpha: 1.0)
        let crashWriter = try AlphaCardClipWriter(to: crashFile, width: 512, height: 512, fps: 12, seconds: 1, ffmpeg: crashing)
        do {
            try await crashWriter.append(bigImg, index: 0)
            try await crashWriter.finish(frames: 1)
            XCTFail("expected crashing encoder to fail")
        } catch let error as CardClipError {
            guard case .writer(let msg) = error else { return XCTFail("unexpected error \(error)") }
            XCTAssertTrue(msg.contains("simulated encoder crash"), "expected stderr detail, got: \(msg)")
        }
        let crashLeftovers = (try? FileManager.default.contentsOfDirectory(atPath: crashDir.path)) ?? []
        XCTAssertTrue(crashLeftovers.isEmpty, "mid-write failure must clean up temp files, found \(crashLeftovers)")

        // 2. Blocked append() times out via watchdog (even if child ignores SIGTERM) and cleans up temp files
        let hungAppend = try makeExecutableScript("#!/bin/sh\ntrap '' TERM\nwhile true; do sleep 1; done\n", in: scriptDir, name: "hung-append-ffmpeg")
        let timeoutFile = webmClipFile()
        let timeoutDir = timeoutFile.deletingLastPathComponent()
        let startedAppend = Date()
        let timeoutWriter = try AlphaCardClipWriter(
            to: timeoutFile,
            width: 512,
            height: 512,
            fps: 12,
            seconds: 1,
            ffmpeg: hungAppend,
            deadline: Date().addingTimeInterval(0.3)
        )
        do {
            try await timeoutWriter.append(bigImg, index: 0)
            XCTFail("expected blocked append to time out")
        } catch {
            XCTAssertEqual(error as? CardClipError, .timedOut)
        }
        XCTAssertLessThan(Date().timeIntervalSince(startedAppend), 6.0)
        let timeoutLeftovers = (try? FileManager.default.contentsOfDirectory(atPath: timeoutDir.path)) ?? []
        XCTAssertTrue(timeoutLeftovers.isEmpty, "timed-out append must clean up temp files, found \(timeoutLeftovers)")

        // 3. Hung finish() times out via watchdog and cleans up temp files
        let hungFinish = try makeExecutableScript("#!/bin/sh\ncat >/dev/null\nsleep 30\n", in: scriptDir, name: "hung-finish-ffmpeg")
        let finishFile = webmClipFile()
        let finishDir = finishFile.deletingLastPathComponent()
        let tinyImg = try makeTestImage(width: 16, height: 16, red: 0.4, green: 0.8, blue: 0.4, alpha: 1.0)
        let startedFinish = Date()
        let finishWriter = try AlphaCardClipWriter(
            to: finishFile,
            width: 16,
            height: 16,
            fps: 12,
            seconds: 1,
            ffmpeg: hungFinish,
            deadline: Date().addingTimeInterval(0.3),
            finishFlushFloor: 0.2
        )
        try await finishWriter.append(tinyImg, index: 0)
        do {
            try await finishWriter.finish(frames: 1)
            XCTFail("expected hung finish to time out")
        } catch {
            XCTAssertEqual(error as? CardClipError, .timedOut)
        }
        XCTAssertLessThan(Date().timeIntervalSince(startedFinish), 5.0)
        let finishLeftovers = (try? FileManager.default.contentsOfDirectory(atPath: finishDir.path)) ?? []
        XCTAssertTrue(finishLeftovers.isEmpty, "timed-out finish must clean up temp files, found \(finishLeftovers)")
    }
}
