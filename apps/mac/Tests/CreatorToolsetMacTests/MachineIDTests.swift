import CreatorToolsetShared
import Foundation
import XCTest
@testable import CreatorToolsetMac

/// The machine id survives a Keychain read that fails: a new one then would make the server see a new computer.
final class MachineIDTests: XCTestCase {
    private func defaults() -> UserDefaults {
        let name = "MachineIDTests.\(UUID().uuidString)"
        let d = UserDefaults(suiteName: name)!
        addTeardownBlock { d.removePersistentDomain(forName: name) }
        return d
    }

    func testKeychainIdIsKeptAndCopied() {
        let d = defaults()
        XCTAssertEqual(MachineID.resolve(defaults: d, keychain: .found(Data("abc-123".utf8))) { _ in XCTFail("no write") }, "abc-123")
        XCTAssertEqual(MachineID.resolve(defaults: d, keychain: .failed(errSecInteractionNotAllowed)) { _ in XCTFail("no write") }, "abc-123")
    }

    func testFailedReadNeverOverwritesKeychain() {
        let d = defaults()
        let id = MachineID.resolve(defaults: d, keychain: .failed(errSecAuthFailed)) { _ in XCTFail("a failed read must not overwrite") }
        XCTAssertEqual(MachineID.resolve(defaults: d, keychain: .failed(errSecAuthFailed)) { _ in }, id)
    }

    func testNoneMakesOneAndSavesIt() {
        var saved: String?
        let id = MachineID.resolve(defaults: defaults(), keychain: .notFound) { saved = $0 }
        XCTAssertEqual(saved, id)
    }
}
