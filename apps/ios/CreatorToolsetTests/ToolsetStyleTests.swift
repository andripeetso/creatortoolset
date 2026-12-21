import SwiftUI
import XCTest
@testable import CreatorToolset

@MainActor
final class ToolsetStyleTests: XCTestCase {
    func testTextContrastInBothAppearances() throws {
        let accent = try XCTUnwrap(UIColor(named: "AccentColor"))
        for style in [UIUserInterfaceStyle.light, .dark] {
            let traits = UITraitCollection(userInterfaceStyle: style)
            for background in [ToolsetStyle.canvas, ToolsetStyle.surface, ToolsetStyle.wash] {
                for text in [accent, UIColor(ToolsetStyle.subtle)] {
                    let ink = luminance(text.resolvedColor(with: traits))
                    let paper = luminance(UIColor(background).resolvedColor(with: traits))
                    XCTAssertGreaterThanOrEqual((max(ink, paper) + 0.05) / (min(ink, paper) + 0.05), 4.5)
                }
            }
        }
    }

    func testProjectKindsHaveDistinctSymbolsAndAnUnknownKindHasAFallback() {
        func symbol(_ kind: String) -> String {
            WorkshopSession(id: "1", title: "First draft", status: .draft, kinds: [kind],
                            projectName: nil, updatedAt: nil, posted: nil).kindSymbol
        }
        let symbols = ["reel", "carousel", "ad", "youtube", "free"].map(symbol)
        XCTAssertEqual(Set(symbols).count, symbols.count)
        for name in symbols { XCTAssertNotNil(UIImage(systemName: name), name) }
        XCTAssertEqual(symbol("other"), symbol("free"))
    }

    private func luminance(_ color: UIColor) -> CGFloat {
        var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0
        XCTAssertTrue(color.getRed(&r, green: &g, blue: &b, alpha: nil))
        func linear(_ v: CGFloat) -> CGFloat {
            v <= 0.04045 ? v / 12.92 : pow((v + 0.055) / 1.055, 2.4)
        }
        return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b)
    }
}
