import SwiftUI

/// Camera roll, catalog and library use the same gutters, including in landscape.
struct MediaGrid<Content: View>: View {
    @ViewBuilder var content: () -> Content

    var body: some View {
        LazyVGrid(columns: [GridItem(.adaptive(minimum: 102), spacing: 8)], spacing: 8, content: content)
            .padding(.horizontal, 16)
    }
}

/// At larger sizes, give the title its full line and move the status underneath it.
struct ToolRow<Content: View>: View {
    @Environment(\.dynamicTypeSize) private var size
    @ViewBuilder var content: () -> Content

    var body: some View {
        let layout = size.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 8))
                                             : AnyLayout(HStackLayout(spacing: 12))
        layout { content() }
    }
}

struct ToolIcon: View {
    let symbol: String
    var size: CGFloat = 42

    var body: some View {
        Image(systemName: symbol)
            .font(.system(size: size * 0.47, weight: .semibold))
            .symbolRenderingMode(.monochrome)
            .foregroundStyle(Color("AccentColor"))
            .frame(width: size, height: size)
            .background(ToolsetStyle.wash, in: RoundedRectangle(cornerRadius: size * 0.33))
            .accessibilityHidden(true)
    }
}

struct ToolHeading: View {
    let title: String
    var count: Int?

    var body: some View {
        HStack(spacing: 8) {
            Text(title).font(.headline).foregroundStyle(Color.primary)
            if let count {
                Text(count, format: .number)
                    .font(.caption.weight(.bold).monospacedDigit())
                    .foregroundStyle(Color("AccentColor"))
                    .padding(.horizontal, 8).padding(.vertical, 3)
                    .background(Color("AccentColor").opacity(0.11), in: Capsule())
            }
        }
        .textCase(nil)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }
}

/// Used where the next step needs explaining, before there is any content.
struct ToolIntro: View {
    let symbol: String
    let title: String
    var detail: String?

    var body: some View {
        VStack(spacing: 10) {
            ToolIcon(symbol: symbol, size: 76).padding(.bottom, 6)
            Text(title).font(.title2.bold()).accessibilityAddTraits(.isHeader)
            if let detail { Text(detail).font(.callout).foregroundStyle(ToolsetStyle.subtle) }
        }
        .multilineTextAlignment(.center)
        .frame(maxWidth: 350)
        .padding(.horizontal)
        .padding(.vertical, 20)
    }
}

extension View {
    func toolsetToolbarAction() -> some View {
        buttonStyle(.borderedProminent)
            .tint(Color("AccentColor"))
            .font(.subheadline.weight(.semibold))
    }

    /// Filters share one selected state and keep a full-size touch target.
    func toolsetFilter(selected: Bool) -> some View {
        font(.footnote.weight(.semibold))
            .padding(.horizontal, 14)
            .padding(.vertical, 8)
            .foregroundStyle(selected ? Color.white : ToolsetStyle.subtle)
            .background(selected ? AnyShapeStyle(ToolsetStyle.action) : AnyShapeStyle(ToolsetStyle.surface), in: Capsule())
            .overlay { Capsule().strokeBorder(selected ? Color.clear : ToolsetStyle.line).allowsHitTesting(false) }
            .frame(minHeight: 44)
            .contentShape(Rectangle())
            .accessibilityAddTraits(selected ? .isSelected : [])
    }

    func mediaOverlay() -> some View {
        font(.caption2.monospacedDigit().bold())
            .foregroundStyle(.white)
            .padding(.horizontal, 6).padding(.vertical, 4)
            .background(.black.opacity(0.60), in: Capsule())
            .padding(6)
    }
}
