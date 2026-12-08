import Foundation
import XCTest
@testable import CreatorToolsetMac

final class MacReportTests: XCTestCase {
    override func setUp() {
        super.setUp()
        resetShellPathCache()
    }

    override func tearDown() {
        resetShellPathCache()
        super.tearDown()
    }

    func testLoginShellPathCachesForOneMinuteAndFreshBypassesCache() {
        let t0 = Date(timeIntervalSince1970: 1_700_000_000)
        var calls = 0
        var nextValue: String? = "/usr/local/bin:/usr/bin"
        let read: () -> String? = {
            calls += 1
            return nextValue
        }

        // First call populates cache.
        XCTAssertEqual(loginShellPath(now: t0, fresh: false, read: read), "/usr/local/bin:/usr/bin")
        XCTAssertEqual(calls, 1)

        // Within 60s, default call reuses cached value without re-reading.
        nextValue = "/opt/homebrew/bin:/usr/bin"
        XCTAssertEqual(loginShellPath(now: t0.addingTimeInterval(30), fresh: false, read: read), "/usr/local/bin:/usr/bin")
        XCTAssertEqual(calls, 1)

        // fresh: true bypasses the 60s cache immediately and refreshes it.
        XCTAssertEqual(loginShellPath(now: t0.addingTimeInterval(35), fresh: true, read: read), "/opt/homebrew/bin:/usr/bin")
        XCTAssertEqual(calls, 2)

        // Subsequent non-fresh call within 60s sees the refreshed cached value.
        nextValue = "/custom/bin:/usr/bin"
        XCTAssertEqual(loginShellPath(now: t0.addingTimeInterval(40), fresh: false, read: read), "/opt/homebrew/bin:/usr/bin")
        XCTAssertEqual(calls, 2)

        // After 60s from the last refresh, cache expires and re-reads automatically.
        XCTAssertEqual(loginShellPath(now: t0.addingTimeInterval(96), fresh: false, read: read), "/custom/bin:/usr/bin")
        XCTAssertEqual(calls, 3)
    }
}
