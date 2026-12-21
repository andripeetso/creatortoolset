import SwiftUI

/// Shared by the app and the Share extension. Filled actions keep white text in both appearances.
enum ToolsetStyle {
    static let violet = Color(red: 0.36, green: 0.24, blue: 0.84)
    static let action = LinearGradient(
        colors: [Color(red: 0.42, green: 0.23, blue: 0.87), Color(red: 0.31, green: 0.29, blue: 0.84)],
        startPoint: .leading, endPoint: .trailing
    )
    static let surface = adaptive(0xFFFFFF, 0x201F2C)
    static let canvas = adaptive(0xF7F7FC, 0x101017)
    static let wash = adaptive(0xEBE9FF, 0x242042)
    static let subtle = adaptive(0x5E5B70, 0xC0BDCF)
    static let line = Color.primary.opacity(0.075)
    static let corner: CGFloat = 20
    static let thumbnail: CGFloat = 13

    private static func adaptive(_ light: Int, _ dark: Int) -> Color {
        Color(uiColor: UIColor { traits in
            let rgb = traits.userInterfaceStyle == .dark ? dark : light
            return UIColor(red: CGFloat(rgb >> 16) / 255, green: CGFloat((rgb >> 8) & 255) / 255,
                           blue: CGFloat(rgb & 255) / 255, alpha: 1)
        })
    }
}

extension View {
    /// Put the tint behind the scrolling surface, so the content moves and the light stays at the top.
    func toolsetPage() -> some View {
        scrollContentBackground(.hidden)
            .background {
                LinearGradient(colors: [ToolsetStyle.wash, ToolsetStyle.canvas], startPoint: .top, endPoint: .center)
                    .ignoresSafeArea()
            }
    }

    func toolsetCard(radius: CGFloat = ToolsetStyle.corner) -> some View {
        let shape = RoundedRectangle(cornerRadius: radius)
        return background(ToolsetStyle.surface, in: shape)
            .overlay { shape.strokeBorder(ToolsetStyle.line).allowsHitTesting(false) }
            .contentShape(shape)
    }
}

/// A primary action with room for a title, an optional symbol and a progress indicator.
struct ToolsetActionStyle: ButtonStyle {
    @Environment(\.isEnabled) private var enabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.headline)
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
            .frame(maxWidth: .infinity, minHeight: 52)
            .foregroundStyle(.white)
            .tint(.white)
            .background(ToolsetStyle.action, in: RoundedRectangle(cornerRadius: 17))
            .opacity(enabled ? (configuration.isPressed ? 0.78 : 1) : 0.48)
    }
}
