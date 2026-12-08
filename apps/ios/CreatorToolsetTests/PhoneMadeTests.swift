import AVFoundation
import UIKit
import XCTest
@testable import CreatorToolset

/// What the phone makes of a video itself for its upload (`PhoneMade`, the server's derived.ts `Made`).
@MainActor
final class PhoneMadeTests: XCTestCase {
    private var tiny: URL { Bundle(for: Self.self).url(forResource: "tiny", withExtension: "mp4")! }

    private func scratch(_ name: String) -> URL {
        FileManager.default.temporaryDirectory.appendingPathComponent("phone-made-\(UUID().uuidString)-\(name)")
    }

    /// The vectors come from the server's algorithm (size as text, first MiB, last MiB over 2 MiB), computed outside Swift.
    func testQuickFingerprintIsTheServersAndTheMacs() throws {
        XCTAssertEqual(PhoneMade.quickPrint(tiny), "69746c7c57529092cdd962a27c45c16b44ae32d7d77b1a633523cb65b618f568")
        let big = scratch("big")
        defer { try? FileManager.default.removeItem(at: big) }
        try Data((0..<(3 << 20) + 5).map { UInt8($0 % 251) }).write(to: big)
        XCTAssertEqual(PhoneMade.quickPrint(big), "0ee8b30d373feef377f5e6a638c1126998e0722ce74d8457e1bc8884724e6ff1")
        XCTAssertNil(PhoneMade.quickPrint(scratch("missing")))
    }

    func testRotationAndCodecsReadAsTheServersProbe() {
        XCTAssertEqual(PhoneMade.rotation(.identity), 0)
        XCTAssertEqual(PhoneMade.rotation(CGAffineTransform(a: 0, b: 1, c: -1, d: 0, tx: 1080, ty: 0)), 90) // an iPhone's portrait clip
        XCTAssertEqual(PhoneMade.rotation(CGAffineTransform(a: -1, b: 0, c: 0, d: -1, tx: 0, ty: 0)), 180)
        XCTAssertEqual(PhoneMade.rotation(CGAffineTransform(a: 0, b: -1, c: 1, d: 0, tx: 0, ty: 0)), 270)
        XCTAssertEqual(PhoneMade.codec(kCMVideoCodecType_HEVC), "hevc")
        XCTAssertEqual(PhoneMade.codec(kCMVideoCodecType_H264), "h264")
        XCTAssertEqual(PhoneMade.codec(kCMVideoCodecType_AppleProRes422), "prores")
        XCTAssertEqual(PhoneMade.codec(kAudioFormatMPEG4AAC), "aac")
    }

    func testProbeAndCardPictureOfAVideo() async throws {
        let probeRead = await PhoneMade.probe(tiny)
        let probe = try XCTUnwrap(probeRead)
        XCTAssertEqual(probe.vcodec, "h264")
        XCTAssertEqual(probe.pixFmt, "yuv420p")
        XCTAssertEqual([probe.width, probe.height], [1080, 1920])
        XCTAssertGreaterThan(probe.duration, 0)
        XCTAssertTrue(probe.format.contains("mp4"))

        let pictureRead = await PhoneMade.cardPicture(tiny, duration: probe.duration)
        let picture = try XCTUnwrap(pictureRead)
        XCTAssertEqual(Array(picture.prefix(2)), [0xFF, 0xD8])
        XCTAssertEqual(UIImage(data: picture)?.cgImage?.width, 480)

        let notVideo = scratch("note.txt")
        defer { try? FileManager.default.removeItem(at: notVideo) }
        try Data("not a video".utf8).write(to: notVideo)
        let none = await PhoneMade.probe(notVideo)
        XCTAssertNil(none)
    }

    func testTheCopyIs720p() async throws {
        let out = scratch("720p.mp4")
        defer { try? FileManager.default.removeItem(at: out) }
        try await PhoneMade.proxy(tiny, to: out)
        let probeRead = await PhoneMade.probe(out)
        let probe = try XCTUnwrap(probeRead)
        XCTAssertEqual(probe.vcodec, "h264")
        XCTAssertEqual(min(probe.width, probe.height), 720)
    }

    /// To a library that keeps only proxies the upload's bytes become the copy, and the start carries the original's
    /// fingerprint, size and probe; to any other library the original goes, with its fingerprint and picture.
    func testWhatTheUploadStartSends() async throws {
        let engine = UploadEngine.shared
        let heavy = scratch("heavy.mov")
        defer { try? FileManager.default.removeItem(at: heavy) }
        try await writeNoise(to: heavy)
        let size = Int64(try Data(contentsOf: heavy).count)
        func added(_ name: String) throws -> UUID {
            let id = UUID()
            try? FileManager.default.removeItem(at: AppFiles.upload(id))
            try FileManager.default.copyItem(at: heavy, to: AppFiles.upload(id))
            engine.store.add(UploadItem(id: id, filename: name, size: size, server: "phone-made-test"))
            return id
        }

        let kept = try added("Roll.MOV")
        defer { engine.store.remove(kept) }
        let all = await engine.made(kept, proxies: false)
        XCTAssertEqual(all["quick"] as? String, PhoneMade.quickPrint(heavy))
        XCTAssertNotNil(all["thumb"] as? String)
        XCTAssertNil(all["proxy"])
        XCTAssertEqual(engine.store.item(kept)?.size, size)

        let copied = try added("Cartwheel.MOV")
        defer { engine.store.remove(copied) }
        let proxies = await engine.made(copied, proxies: true)
        let proxy = try XCTUnwrap(proxies["proxy"] as? [String: Any])
        XCTAssertEqual(proxy["size"] as? Int64, size)
        XCTAssertEqual((proxy["probe"] as? [String: Any])?["width"] as? Int, 1080)
        XCTAssertEqual(proxies["quick"] as? String, PhoneMade.quickPrint(heavy)) // the original's, not the copy's
        let item = try XCTUnwrap(engine.store.item(copied))
        XCTAssertEqual(item.filename, "Cartwheel.mp4")
        let onDisk = try XCTUnwrap(FileManager.default.attributesOfItem(atPath: AppFiles.upload(copied).path)[.size] as? Int64)
        XCTAssertEqual(item.size, onDisk)
        // the proof: the SHA-256 of the bytes this upload sends (the copy), lowercase hex
        let proof = try XCTUnwrap(proxy["sha256"] as? String)
        let sent = try await Exporter.sha256(of: AppFiles.upload(copied))
        let heavyPrint = try await Exporter.sha256(of: heavy)
        XCTAssertEqual(proof, sent)
        XCTAssertNotNil(proof.wholeMatch(of: /[0-9a-f]{64}/))
        XCTAssertNotEqual(proof, heavyPrint)
        // asked again (a retry), it sends the same and makes no second copy
        let again = await engine.made(copied, proxies: true)
        XCTAssertEqual((again["proxy"] as? [String: Any])?["size"] as? Int64, size)
        XCTAssertEqual(engine.store.item(copied)?.size, onDisk)
    }
    func testProxyDimensionsPreserveShortSideAndAspectRatio() {
        // 16:9 landscape and 9:16 portrait fit 1280x720 exactly
        let landscape = PhoneMade.proxyDimensions(width: 1920, height: 1080)
        XCTAssertEqual(landscape.width, 1280)
        XCTAssertEqual(landscape.height, 720)
        let portrait = PhoneMade.proxyDimensions(width: 1080, height: 1920)
        XCTAssertEqual(portrait.width, 720)
        XCTAssertEqual(portrait.height, 1280)

        // Ultrawide 21:9 (2560x1080): short side stays 720, long side exceeds 1280 (even)
        let ultrawide = PhoneMade.proxyDimensions(width: 2560, height: 1080)
        XCTAssertEqual(ultrawide.height, 720)
        XCTAssertEqual(ultrawide.width, 1706)
        XCTAssertEqual(ultrawide.width % 2, 0)
        XCTAssertEqual(ultrawide.height % 2, 0)

        // Tall screen recording (1080x2400): short side stays 720, height becomes 1600
        let tall = PhoneMade.proxyDimensions(width: 1080, height: 2400)
        XCTAssertEqual(tall.width, 720)
        XCTAssertEqual(tall.height, 1600)

        // Square 1080x1080 -> 720x720
        let square = PhoneMade.proxyDimensions(width: 1080, height: 1080)
        XCTAssertEqual(square.width, 720)
        XCTAssertEqual(square.height, 720)

        // Already <= 720p: never upscaled (rounded to even)
        let small = PhoneMade.proxyDimensions(width: 640, height: 360)
        XCTAssertEqual(small.width, 640)
        XCTAssertEqual(small.height, 360)
    }

    func testUltrawideProxyKeepsShortSideAt720p() async throws {
        let wide = scratch("ultrawide.mov")
        let out = scratch("ultrawide-720p.mp4")
        defer {
            try? FileManager.default.removeItem(at: wide)
            try? FileManager.default.removeItem(at: out)
        }
        try await writeNoise(to: wide, width: 2560, height: 1080, frames: 6, bitrate: 10_000_000)
        try await PhoneMade.proxy(wide, to: out)
        let probeRead = await PhoneMade.probe(out)
        let probe = try XCTUnwrap(probeRead)
        XCTAssertEqual(probe.vcodec, "h264")
        XCTAssertEqual(min(probe.width, probe.height), 720)
        XCTAssertEqual(max(probe.width, probe.height), 1706)
    }
}

/// Synthetic H.264 noise clip: defaults to a second of 1080x1920 at 40 Mbit/s (heavier than its 720p copy).
private func writeNoise(to url: URL, width: Int = 1080, height: Int = 1920, frames: Int = 30, bitrate: Int = 40_000_000) async throws {
    let writer = try AVAssetWriter(outputURL: url, fileType: .mov)
    let input = AVAssetWriterInput(mediaType: .video, outputSettings: [
        AVVideoCodecKey: AVVideoCodecType.h264, AVVideoWidthKey: width, AVVideoHeightKey: height,
        AVVideoCompressionPropertiesKey: [AVVideoAverageBitRateKey: bitrate],
    ])
    let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: [
        kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA, kCVPixelBufferWidthKey as String: width, kCVPixelBufferHeightKey as String: height,
    ])
    writer.add(input)
    writer.startWriting()
    writer.startSession(atSourceTime: .zero)
    var seed: UInt64 = 1
    for frame in 0..<frames {
        while !input.isReadyForMoreMediaData { try await Task.sleep(for: .milliseconds(5)) }
        var buffer: CVPixelBuffer?
        CVPixelBufferPoolCreatePixelBuffer(nil, adaptor.pixelBufferPool!, &buffer)
        let pixels = try XCTUnwrap(buffer)
        CVPixelBufferLockBaseAddress(pixels, [])
        let words = CVPixelBufferGetBytesPerRow(pixels) * height / 8
        let base = CVPixelBufferGetBaseAddress(pixels)!.bindMemory(to: UInt64.self, capacity: words)
        for i in 0..<words {
            seed = seed &* 6364136223846793005 &+ 1442695040888963407
            base[i] = seed
        }
        CVPixelBufferUnlockBaseAddress(pixels, [])
        adaptor.append(pixels, withPresentationTime: CMTime(value: CMTimeValue(frame), timescale: 30))
    }
    input.markAsFinished()
    await writer.finishWriting()
    XCTAssertEqual(writer.status, .completed, writer.error?.localizedDescription ?? "")
}
