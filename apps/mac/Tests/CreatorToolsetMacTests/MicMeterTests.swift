import XCTest
@testable import CreatorToolsetMac

final class MicMeterTests: XCTestCase {
    func testDecibelsMapOntoZeroToOne() {
        XCTAssertEqual(MicLevel.fromDecibels(-60), 0, accuracy: 0.0001)
        XCTAssertEqual(MicLevel.fromDecibels(-30), 0.5, accuracy: 0.0001)
        XCTAssertEqual(MicLevel.fromDecibels(0), 1, accuracy: 0.0001)
        // outside the scale is clamped
        XCTAssertEqual(MicLevel.fromDecibels(-90), 0, accuracy: 0.0001)
        XCTAssertEqual(MicLevel.fromDecibels(6), 1, accuracy: 0.0001)
    }

    func testRMSMapsThroughDecibels() {
        XCTAssertEqual(MicLevel.fromRMS(1), 1, accuracy: 0.0001)     // 0 dB
        XCTAssertEqual(MicLevel.fromRMS(0.0316), 0.5, accuracy: 0.01) // about -30 dB
        XCTAssertEqual(MicLevel.fromRMS(0), 0)                        // silence, no log of zero
    }

    func testMicTestPlanChecksPermissionAndFallsBackToDefault() {
        XCTAssertEqual(MicTest.plan(busy: true, status: .authorized, chosen: "ssl", fallback: "builtin"), .pause)
        XCTAssertEqual(MicTest.plan(busy: true, status: .notDetermined, chosen: "ssl", fallback: "builtin"), .pause)
        XCTAssertEqual(MicTest.plan(status: .notDetermined, chosen: "ssl", fallback: "builtin"), .ask)
        XCTAssertEqual(MicTest.plan(status: .denied, chosen: "ssl", fallback: "builtin"), .fail("Allow microphone access in System Settings."))
        XCTAssertEqual(MicTest.plan(status: .restricted, chosen: "ssl", fallback: "builtin"), .fail("Allow microphone access in System Settings."))
        XCTAssertEqual(MicTest.plan(status: .authorized, chosen: "ssl", fallback: "builtin"), .use("ssl"))
        // chosen mic unplugged: falls back to the system default input, same as dictation
        XCTAssertEqual(MicTest.plan(status: .authorized, chosen: nil, fallback: "builtin"), .use("builtin"))
        XCTAssertEqual(MicTest.plan(status: .authorized, chosen: String?.none, fallback: nil), .fail("No microphone found."))
    }
}
