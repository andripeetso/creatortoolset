import Foundation
import XCTest
@testable import CreatorToolsetMac

/// A pipe's read end left open after each run used up the app's files in 2.5 days (2026-12-19): History read as
/// empty and nothing was logged or saved.
final class PipeLeakTests: XCTestCase {
    private func openFiles() -> Int { (0..<8192).filter { fcntl(Int32($0), F_GETFD) != -1 }.count }

    func testRunResultClosesItsPipes() {
        _ = runResult("/bin/echo", ["warm"], seconds: 5)
        let before = openFiles()
        for _ in 0..<10 {
            XCTAssertEqual(runResult("/bin/echo", ["hi"], seconds: 5)?.text, "hi\n")
            _ = runResult("/bin/sh", ["-c", "echo oops >&2; exit 1"], seconds: 5)
        }
        XCTAssertLessThanOrEqual(openFiles(), before)
    }
}
