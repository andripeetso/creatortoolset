import AppKit
import Carbon.HIToolbox
import XCTest
@testable import CreatorToolsetMac

final class RecordKeysTests: XCTestCase {
    private func press(_ mode: RecordKeys, _ code: Int, _ character: String? = nil,
                       _ flags: NSEvent.ModifierFlags = [], secure: Bool = false, repeated: Bool = false) -> KeyBadge? {
        mode.badge(code: UInt16(code), flags: flags, character: character, repeated: repeated, secure: secure, stop: .standard)
    }

    func testModesAndSpecialKeys() {
        XCTAssertNil(press(.off, kVK_ANSI_C, "c", .command))
        XCTAssertNil(press(.shortcuts, kVK_ANSI_A, "a", .shift))
        XCTAssertNil(press(.shortcuts, kVK_Space, " "))
        XCTAssertEqual(press(.shortcuts, kVK_ANSI_Z, "z", [.command, .shift]), KeyBadge(label: "⇧⌘Z", typing: false))
        XCTAssertEqual(press(.shortcuts, kVK_LeftArrow, nil, .option)?.label, "⌥←")
        XCTAssertNil(press(.shortcuts, kVK_ANSI_E, "e", .option))
        XCTAssertNil(press(.shortcuts, kVK_ANSI_2, "2", [.option, .shift]))
        XCTAssertEqual(press(.all, kVK_ANSI_E, "e", .option), KeyBadge(label: "⌥E", typing: true))
        XCTAssertEqual(press(.shortcuts, kVK_ANSI_E, "e", [.command, .option])?.label, "⌥⌘E")
        XCTAssertEqual(press(.shortcuts, kVK_F12)?.label, "F12")
        XCTAssertEqual(press(.shortcuts, kVK_Return)?.label, "↩")
        XCTAssertEqual(press(.all, kVK_ANSI_A, "a"), KeyBadge(label: "A", typing: true))
        XCTAssertEqual(press(.all, kVK_Space, " "), KeyBadge(label: "Space", typing: true))
    }

    func testSkipSecureInputRepeatStopAndComposedText() {
        XCTAssertNil(press(.all, kVK_ANSI_V, "v", .command, secure: true))
        XCTAssertNil(press(.all, kVK_Delete, repeated: true))
        XCTAssertNil(press(.all, kVK_ANSI_R, "r", [.option, .shift]))
        XCTAssertNil(press(.all, kVK_ANSI_A, "multiple characters"))
    }

    func testStandaloneModifiersDoNotDuplicateAChord() {
        var held = ModifierBadge()
        let shift = UInt16(kVK_Shift), command = UInt16(kVK_Command), caps = UInt16(kVK_CapsLock)
        XCTAssertNil(held.change(.shift, code: shift))
        XCTAssertEqual(held.change([], code: shift)?.label, "⇧")
        XCTAssertNil(held.change(.command, code: command))
        XCTAssertNil(held.change([.command, .shift], code: shift))
        held.used()
        XCTAssertNil(held.change(.command, code: shift))
        XCTAssertNil(held.change([], code: command))
        XCTAssertEqual(held.change(.capsLock, code: caps)?.label, "⇪ On")
        XCTAssertEqual(held.change([], code: caps)?.label, "⇪ Off")
    }

    func testOnlyTheFrontWindowOfTheCurrentAppCounts() {
        let rect = CGRect(x: -800, y: 0, width: 800, height: 600)
        let window = RecordedFocus(rect: rect, windowID: 12)
        let area = RecordedFocus(rect: rect, windowID: nil)
        func info(_ id: Int, _ bounds: CGRect) -> [String: Any] {
            [kCGWindowOwnerPID as String: NSNumber(value: 9), kCGWindowLayer as String: NSNumber(value: 0),
             kCGWindowNumber as String: NSNumber(value: id), kCGWindowBounds as String: bounds.dictionaryRepresentation]
        }
        let target = info(12, rect), other = info(13, rect.offsetBy(dx: 1000, dy: 0))
        for focus in [window, area] {
            XCTAssertTrue(focus.includes(pid: 9, windows: [target, other], typing: true))
            XCTAssertFalse(focus.includes(pid: 9, windows: [target, other], typing: true, protectedField: true))
            XCTAssertFalse(focus.includes(pid: 9, windows: [other, target], typing: true))
            XCTAssertFalse(focus.includes(pid: 10, windows: [target], typing: true))
        }
        let sliver = info(13, rect.offsetBy(dx: 799, dy: 0))
        XCTAssertFalse(area.includes(pid: 9, windows: [sliver], typing: true) { CGRect(x: 10, y: 5, width: 100, height: 20) })
        let partial = info(13, rect.offsetBy(dx: 400, dy: 0))
        XCTAssertFalse(area.includes(pid: 9, windows: [partial], typing: true))
        XCTAssertFalse(area.includes(pid: 9, windows: [partial], typing: true, protectedField: true) {
            CGRect(x: -100, y: 5, width: 100, height: 20)
        })
        XCTAssertFalse(area.includes(pid: 9, windows: [partial], typing: true) { CGRect(x: -99, y: 5, width: 100, height: 20) })
        XCTAssertTrue(area.includes(pid: 9, windows: [partial], typing: true) { CGRect(x: -100, y: 5, width: 100, height: 20) })
        XCTAssertTrue(area.includes(pid: 9, windows: [partial], typing: false))
    }

    func testShortcutsModeDoesNotReadOrdinaryCharacters() {
        func unwanted() -> String { XCTFail("Reading a typing key"); return "x" }
        XCTAssertNil(RecordKeys.shortcuts.badge(code: UInt16(kVK_ANSI_X), flags: [], character: unwanted(),
                                               repeated: false, secure: false, stop: nil))
        XCTAssertNil(RecordKeys.shortcuts.badge(code: UInt16(kVK_ANSI_E), flags: .option, character: unwanted(),
                                               repeated: false, secure: false, stop: nil))
    }

    func testLocalKeycapsStayOutOfTheOriginalPointerFile() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let project = try LocalProject.create(in: dir, at: Date())
        var events = ScreenEvents()
        events.clicks = [[0.1, 0.25, 0.75]]
        XCTAssertTrue(try project.writeEvents(events))
        XCTAssertEqual(project.listing["keys"] as? Bool, false)
        events.keys = [KeyBadge(t: 1.235, label: "⌘Z", typing: false)]
        XCTAssertTrue(try project.writeEvents(events))
        XCTAssertEqual(project.listing["keys"] as? Bool, true)
        XCTAssertEqual(try JSONDecoder().decode([KeyBadge].self, from: Data(contentsOf: project.keysURL)), events.keys)
        let shared = try JSONDecoder().decode(ScreenEvents.self, from: Data(contentsOf: project.eventsURL))
        XCTAssertNil(shared.keys)
        XCTAssertEqual(shared.clicks, events.clicks)
    }
}
