import XCTest
@testable import CreatorToolsetMac

final class AboutTests: XCTestCase {
    func testCopyDetailsIncludesBothBuildsAndOnlyTheVisibleMacDetails() {
        let details = AboutDetails(version: "1.2.3", build: "456", model: "Mac Studio (2023)", chip: "Apple M2 Max",
                                   memory: 32 << 30, os: .init(majorVersion: 15, minorVersion: 3, patchVersion: 1), osBuild: "24D70")
        XCTAssertEqual(details.copyText, """
        \(AboutDetails.appName) 1.2.3 (456)
        Model: Mac Studio (2023)
        Chip: Apple M2 Max
        Memory: 32 GB
        macOS: 15.3.1 (24D70)
        """)
    }

    func testMissingHardwareAndBuildNumbersLeaveNoEmptyRows() {
        let details = AboutDetails(version: "dev", build: nil, model: nil, chip: nil, memory: 8 << 30,
                                   os: .init(majorVersion: 14, minorVersion: 0, patchVersion: 0), osBuild: nil)
        XCTAssertEqual(details.copyText, "\(AboutDetails.appName) dev\nMemory: 8 GB\nmacOS: 14.0")
    }
}
