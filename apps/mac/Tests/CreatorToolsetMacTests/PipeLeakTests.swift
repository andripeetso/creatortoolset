import Foundation
import XCTest
@testable import CreatorToolsetMac

/// A pipe's read end left open after each run used up the app's files in 2.5 days (2026-12-19): History read as
/// empty and nothing was logged or saved.
final class PipeLeakTests: XCTestCase {
    /// Open pipes only: a file another test's leftover work opens meanwhile must not fail this one.
    private func openPipes() -> Int {
        (0..<8192).filter { fd in
            var info = stat()
            return fstat(Int32(fd), &info) == 0 && info.st_mode & S_IFMT == S_IFIFO
        }.count
    }

    func testRunResultClosesItsPipes() {
        _ = runResult("/bin/echo", ["warm"], seconds: 5)
        let before = openPipes()
        for _ in 0..<10 {
            XCTAssertEqual(runResult("/bin/echo", ["hi"], seconds: 5)?.text, "hi\n")
            _ = runResult("/bin/sh", ["-c", "echo oops >&2; exit 1"], seconds: 5)
        }
        XCTAssertLessThanOrEqual(openPipes(), before)
    }
}
