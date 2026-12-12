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

    /// Option can type symbols and accents. Identify those presses without reading the character.
    static func isTyping(code: UInt16, flags: NSEvent.ModifierFlags) -> Bool {
        flags.isDisjoint(with: [.command, .control]) && (Int(code) == kVK_Space || Shortcut.named[Int(code)] == nil)
    }

    /// One visible keycap per physical press. Use the keyboard layout's key name, never composed text,
    /// pasted contents, or the contents of the focused field. A shortcut includes its modifiers.
    func badge(code: UInt16, flags: NSEvent.ModifierFlags, character: @autoclosure () -> String?, repeated: Bool,
               secure: Bool, stop: Shortcut?) -> KeyBadge? {
        guard self != .off, !secure, !repeated else { return nil }
        let typing = Self.isTyping(code: code, flags: flags)
        guard !typing || self == .all else { return nil }
        let key = Shortcut.named[Int(code)] ?? character().flatMap { text in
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

    @MainActor func containsFrontWindow(typing: Bool) -> Bool {
        guard let pid = NSWorkspace.shared.frontmostApplication?.processIdentifier else { return false }
        guard let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { return false }
        // A protected field can be in a fully visible window too. Check before either geometry shortcut.
        let focus = typing ? FocusSnapshot.capture() : nil
        return includes(pid: pid, windows: windows, typing: typing, protectedField: focus?.isSecure == true) {
            guard let field = focus?.element?.ref else { return nil }
            var owner: pid_t = 0
            guard AXUIElementGetPid(field, &owner) == .success, owner == pid else { return nil }
            var position: CFTypeRef?, size: CFTypeRef?
            guard AXUIElementCopyAttributeValue(field, kAXPositionAttribute as CFString, &position) == .success,
                  AXUIElementCopyAttributeValue(field, kAXSizeAttribute as CFString, &size) == .success,
                  let position, CFGetTypeID(position) == AXValueGetTypeID(),
                  let size, CFGetTypeID(size) == AXValueGetTypeID() else { return nil }
            var origin = CGPoint.zero, extent = CGSize.zero
            guard AXValueGetValue(position as! AXValue, .cgPoint, &origin),
                  AXValueGetValue(size as! AXValue, .cgSize, &extent) else { return nil }
            return CGRect(origin: origin, size: extent)
        }
    }

    func includes(pid: pid_t, windows: [[String: Any]], typing: Bool, protectedField: Bool = false,
                  focusedFrame: () -> CGRect? = { nil }) -> Bool {
        guard !protectedField else { return false }
        guard let front = windows.first(where: {
            ($0[kCGWindowOwnerPID as String] as? pid_t) == pid && ($0[kCGWindowLayer as String] as? Int) == 0
        }) else { return false }
        if let windowID { return front[kCGWindowNumber as String] as? CGWindowID == windowID }
        guard let bounds = front[kCGWindowBounds as String] as? NSDictionary,
              let frame = CGRect(dictionaryRepresentation: bounds), rect.intersects(frame) else { return false }
        // A window can straddle the crop or two displays. Only include typing we can place inside the picture.
        if !typing || rect.contains(frame) { return true }
        guard let field = focusedFrame(), !field.isEmpty else { return false }
        return rect.contains(field)
    }
}
