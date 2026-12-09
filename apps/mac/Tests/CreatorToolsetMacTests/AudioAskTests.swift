import XCTest
@testable import CreatorToolsetMac

final class AudioAskTests: XCTestCase {
    func testAnAnswerComesBack() {
        XCTAssertEqual(AudioAsk().read { 7 }, 7)
    }

    /// The freeze this guards: a read that never answers is given up on, later ones return at once, and once it
    /// answers the reads go through again.
    func testAStuckReadIsGivenUpOnUntilItAnswers() {
        let ask = AudioAsk()
        let answers = DispatchSemaphore(value: 0)
        XCTAssertNil(ask.read(timeout: 0.05) { answers.wait(); return 1 })

        let asked = Date()
        XCTAssertNil(ask.read(timeout: 5) { 2 })
        XCTAssertLessThan(Date().timeIntervalSince(asked), 1)

        answers.signal()
        var again: Int?
        let deadline = Date().addingTimeInterval(5)
        while again == nil, Date() < deadline {
            usleep(1000)
            again = ask.read { 3 }
        }
        XCTAssertEqual(again, 3)
    }
}
