import AppKit
import ApplicationServices
import Carbon.HIToolbox

/// A choice on the recorder's own toolbar, before the countdown. There is no listener while the toolbar is open.
enum RecordKeys: String, CaseIterable {
    case off = "Off", shortcuts = "Shortcuts", all = "All keys"

    static func requestAccess() {
        guard !AXIsProcessTrusted() else { return }
        _ = AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary)
    }

    /// One visible keycap per physical press. Use the keyboard layout's key name, never composed text,
    /// pasted contents, or the contents of the focused field. A shortcut includes its modifiers.
    func badge(code: UInt16, flags: NSEvent.ModifierFlags, character: @autoclosure () -> String?, repeated: Bool,
               secure: Bool, stop: Shortcut?) -> KeyBadge? {
        guard self != .off, !secure, !repeated else { return nil }
        let special = Shortcut.named[Int(code)]
        let typing = flags.intersection([.command, .control, .option]).isEmpty && (special == nil || Int(code) == kVK_Space)
        guard !typing || self == .all else { return nil }
        let key = special ?? character().flatMap { text in
            text.count == 1 && !text.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) || $0.properties.generalCategory == .privateUse })
                ? text.uppercased() : nil
        }
        guard let key else { return nil }
        let shortcut = Shortcut.from(keyCode: code, flags: flags, characters: key)
        if let shortcut, let stop, shortcut.keyCode == stop.keyCode && shortcut.carbonModifiers == stop.carbonModifiers { return nil }
        let label = shortcut?.display ?? ((flags.contains(.shift) ? "⇧" : "") + key)
        return KeyBadge(label: label, typing: typing)
    }
}

/// Local overlay only. Times are on the screen movie's clock, including its pauses.
struct KeyBadge: Codable, Equatable {
    var t: Double = 0
    let label: String
    let typing: Bool
}

/// A modifier by itself is a key too. Wait for release so ⌘ then C produces just one ⌘C badge.
struct ModifierBadge {
    private var held: NSEvent.ModifierFlags = []
    private var chord: NSEvent.ModifierFlags = []

    mutating func used() { chord = [] }

    mutating func change(_ flags: NSEvent.ModifierFlags, code: UInt16) -> KeyBadge? {
        if Int(code) == kVK_CapsLock {
            used()
            return KeyBadge(label: flags.contains(.capsLock) ? "⇪ On" : "⇪ Off", typing: false)
        }
        let next = flags.intersection([.control, .option, .shift, .command, .function])
        if held.isEmpty || !chord.isEmpty { chord.formUnion(next) }
        held = next
        guard next.isEmpty, !chord.isEmpty else { return nil }
        defer { chord = [] }
        let names: [(NSEvent.ModifierFlags, String)] = [(.function, "fn"), (.control, "⌃"), (.option, "⌥"), (.shift, "⇧"), (.command, "⌘")]
        return KeyBadge(label: names.compactMap { chord.contains($0.0) ? $0.1 : nil }.joined(), typing: false)
    }
}

/// Check the front window on each press. Even two windows of the same app can be on different screens.
struct RecordedFocus {
    let rect: CGRect
    let windowID: CGWindowID?

    @MainActor func containsFrontWindow() -> Bool {
        guard let pid = NSWorkspace.shared.frontmostApplication?.processIdentifier else { return false }
        guard let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { return false }
        return includes(pid: pid, windows: windows)
    }

    func includes(pid: pid_t, windows: [[String: Any]]) -> Bool {
        guard let front = windows.first(where: {
            ($0[kCGWindowOwnerPID as String] as? pid_t) == pid && ($0[kCGWindowLayer as String] as? Int) == 0
        }) else { return false }
        if let windowID { return front[kCGWindowNumber as String] as? CGWindowID == windowID }
        guard let bounds = front[kCGWindowBounds as String] as? NSDictionary,
              let frame = CGRect(dictionaryRepresentation: bounds) else { return false }
        return rect.intersects(frame)
    }
}
