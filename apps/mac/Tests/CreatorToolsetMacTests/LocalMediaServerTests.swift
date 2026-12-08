import Foundation
import XCTest
@testable import CreatorToolsetMac

final class LocalMediaServerTests: XCTestCase {
    private static func b64url(_ text: String) -> String {
        Data(text.utf8).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    func testLoopbackServerEnforcesTokenAndMediaGateAndServesByteRanges() async throws {
        let tmp = FileManager.default.temporaryDirectory.appendingPathComponent("local-http-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tmp) }
        let allowedDir = tmp.appendingPathComponent("allowed", isDirectory: true)
        let secretDir = tmp.appendingPathComponent("secret", isDirectory: true)
        try FileManager.default.createDirectory(at: allowedDir, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: secretDir, withIntermediateDirectories: true)

        let allowedVideo = allowedDir.appendingPathComponent("clip.mp4")
        let secretVideo = secretDir.appendingPathComponent("private.mp4")
        let payload = Data((0..<512).map { UInt8($0 & 0xff) })
        try payload.write(to: allowedVideo)
        try payload.write(to: secretVideo)

        let server = LocalMediaServer()
        defer { server.stop() }
        var grantedFolders = [allowedDir.path]
        let base = try XCTUnwrap(server.register(token: "test-token-123") { _ in
            (URL(string: "https://studio.example.com/review/a1"), grantedFolders, nil, nil)
        })
        // a second window on another server: its token reads only its own folders
        let otherBase = try XCTUnwrap(server.register(token: "other-window") { _ in
            (URL(string: "https://other.example.com/review/b2"), [secretDir.path], nil, nil)
        })
        let port = server.port
        XCTAssertGreaterThan(port, 0)

        // 1. Wrong capability token -> 403
        let badTokenURL = URL(string: "http://127.0.0.1:\(port)/wrong-token/media/\(Self.b64url(allowedVideo.path))")!
        let (_, badResp) = try await URLSession.shared.data(from: badTokenURL)
        XCTAssertEqual((badResp as? HTTPURLResponse)?.statusCode, 403)

        // 2. Ungranted folder -> 403
        let secretURL = URL(string: "\(base)/media/\(Self.b64url(secretVideo.path))")!
        let (_, secretResp) = try await URLSession.shared.data(from: secretURL)
        XCTAssertEqual((secretResp as? HTTPURLResponse)?.statusCode, 403)

        // 3. Granted folder + Range request -> 206 Partial Content + CORS headers
        let allowedURL = URL(string: "\(base)/media/\(Self.b64url(allowedVideo.path))")!
        var rangeReq = URLRequest(url: allowedURL)
        rangeReq.setValue("bytes=100-199", forHTTPHeaderField: "Range")
        let (slice, rangeResp) = try await URLSession.shared.data(for: rangeReq)
        let http = try XCTUnwrap(rangeResp as? HTTPURLResponse)
        XCTAssertEqual(http.statusCode, 206)
        XCTAssertEqual(http.value(forHTTPHeaderField: "Content-Range"), "bytes 100-199/512")
        XCTAssertEqual(http.value(forHTTPHeaderField: "Access-Control-Allow-Origin"), "*")
        XCTAssertEqual(http.value(forHTTPHeaderField: "Access-Control-Allow-Private-Network"), "true")
        XCTAssertEqual(slice, payload.subdata(in: 100..<200))

        // 4. Open-ended Range spans to EOF (unlike ctlocal:// 8 MB cap)
        var openReq = URLRequest(url: allowedURL)
        openReq.setValue("bytes=400-", forHTTPHeaderField: "Range")
        let (tail, openResp) = try await URLSession.shared.data(for: openReq)
        XCTAssertEqual((openResp as? HTTPURLResponse)?.statusCode, 206)
        XCTAssertEqual((openResp as? HTTPURLResponse)?.value(forHTTPHeaderField: "Content-Range"), "bytes 400-511/512")
        XCTAssertEqual(tail, payload.subdata(in: 400..<512))

        // 5. Each window's token is judged by its own folders
        let (_, crossResp) = try await URLSession.shared.data(from: URL(string: "\(otherBase)/media/\(Self.b64url(allowedVideo.path))")!)
        XCTAssertEqual((crossResp as? HTTPURLResponse)?.statusCode, 403)
        let (own, ownResp) = try await URLSession.shared.data(from: URL(string: "\(otherBase)/media/\(Self.b64url(secretVideo.path))")!)
        XCTAssertEqual((ownResp as? HTTPURLResponse)?.statusCode, 200)
        XCTAssertEqual(own, payload)
        server.unregister(token: "other-window")
        let (_, goneResp) = try await URLSession.shared.data(from: URL(string: "\(otherBase)/media/\(Self.b64url(secretVideo.path))")!)
        XCTAssertEqual((goneResp as? HTTPURLResponse)?.statusCode, 403)

        // 6. Revoking folder grant + invalidating cache immediately blocks subsequent reads
        grantedFolders = []
        server.invalidateCache()
        ProjectScheme.invalidateGateCache()
        let (_, revokedResp) = try await URLSession.shared.data(for: rangeReq)
        XCTAssertEqual((revokedResp as? HTTPURLResponse)?.statusCode, 403)
    }
}
