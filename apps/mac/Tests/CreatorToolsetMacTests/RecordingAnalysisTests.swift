import XCTest
@testable import CreatorToolsetMac

final class RecordingAnalysisTests: XCTestCase {
    func testSensitiveLabelsAndOrdinaryLines() {
        XCTAssertTrue(RecordingAnalysis.sensitive("Password: ••••••••"))
        XCTAssertTrue(RecordingAnalysis.sensitive("person@example.invalid"))
        XCTAssertTrue(RecordingAnalysis.sensitive("0000 0000 0000 0000"))
        XCTAssertFalse(RecordingAnalysis.sensitive("Choose a password"))
        XCTAssertFalse(RecordingAnalysis.sensitive("Step 2 of 5"))
    }

    func testScrollBurstsPreserveDirectionWithoutRecordingOutsideTheFrame() {
        var events = ScreenEvents()
        events.scroll(at: 1, x: 0.2, y: 0.3, dx: 0, dy: 5)
        events.scroll(at: 1.05, x: 0.2, y: 0.3, dx: 0, dy: 4)
        events.scroll(at: 1.2, x: 0.2, y: 0.3, dx: 0, dy: -6)
        events.scroll(at: 2, x: 1.2, y: 0.3, dx: 0, dy: 4)
        XCTAssertEqual(events.scrolls, [[1, 0.2, 0.3, 0, 9], [1.2, 0.2, 0.3, 0, -6]])
    }
}
