import AppKit
import XCTest
@testable import CreatorToolsetMac

// AppWebView.backdropColor (TitleBar.swift): keeps the window background matched to the page's active theme-color so
// unpainted scroll tiles never flash dark behind a Light Mode page (or light behind Dark Mode).
final class TitleBarTests: XCTestCase {
    @MainActor
    func testBackdropColorPrefersOpaquePageThemeColorOverSystemAppearance() throws {
        let light = NSColor(srgbRed: 0xfa / 255, green: 0xfa / 255, blue: 0xfa / 255, alpha: 1)
        let resolved = try XCTUnwrap(AppWebView.backdropColor(themeColor: light).usingColorSpace(.sRGB))
        XCTAssertEqual(resolved.redComponent, 0xfa / 255, accuracy: 0.005)
        XCTAssertEqual(resolved.greenComponent, 0xfa / 255, accuracy: 0.005)
        XCTAssertEqual(resolved.blueComponent, 0xfa / 255, accuracy: 0.005)
    }

    @MainActor
    func testBackdropColorFallsBackToSystemAppearanceWhenMissingOrTransparent() throws {
        for input in [nil, NSColor.clear, NSColor(srgbRed: 1, green: 1, blue: 1, alpha: 0.2)] as [NSColor?] {
            let color = AppWebView.backdropColor(themeColor: input)
            var darkRed: CGFloat = -1
            NSAppearance(named: .darkAqua)!.performAsCurrentDrawingAppearance {
                darkRed = color.usingColorSpace(.sRGB)?.redComponent ?? -1
            }
            var lightRed: CGFloat = -1
            NSAppearance(named: .aqua)!.performAsCurrentDrawingAppearance {
                lightRed = color.usingColorSpace(.sRGB)?.redComponent ?? -1
            }
            XCTAssertEqual(darkRed, 0x0b / 255, accuracy: 0.005)
            XCTAssertEqual(lightRed, 0xfa / 255, accuracy: 0.005)
        }
    }

    @MainActor
    func testShouldDrawBackgroundOnlyDisablesWhenEditorSlotIsVisible() {
        XCTAssertTrue(AppWebView.shouldDrawBackground(editorOpen: false, editorVisible: false))
        XCTAssertTrue(AppWebView.shouldDrawBackground(editorOpen: false, editorVisible: true))
        XCTAssertTrue(AppWebView.shouldDrawBackground(editorOpen: true, editorVisible: false))
        XCTAssertFalse(AppWebView.shouldDrawBackground(editorOpen: true, editorVisible: true))
    }
}
