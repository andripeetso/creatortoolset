import ActivityKit
import SwiftUI
import WidgetKit

@main
struct UploadWidget: Widget {
    private let accent = Color(red: 0.75, green: 0.68, blue: 1)
    private let icon = Image(systemName: "icloud.and.arrow.up.fill")

    var body: some WidgetConfiguration {
        ActivityConfiguration(for: UploadActivity.self) { context in
            VStack(spacing: 12) {
                HStack(spacing: 12) {
                    icon.font(.title2).foregroundStyle(accent)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(context.state.phase.rawValue).font(.headline)
                        Text(context.isStale ? "Last reported · \(context.state.count)" : context.state.count)
                            .font(.subheadline).foregroundStyle(.secondary)
                    }
                    Spacer(minLength: 0)
                    Text("\(context.state.percent)%").font(.title2.bold()).monospacedDigit()
                }
                ProgressView(value: Double(context.state.percent), total: 100).tint(accent)
            }
            .padding()
            .foregroundStyle(.white)
            .activityBackgroundTint(Color(red: 0.1, green: 0.09, blue: 0.16))
            .activitySystemActionForegroundColor(.white)
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    Label(context.state.phase.rawValue, systemImage: "icloud.and.arrow.up.fill").font(.subheadline)
                }
                DynamicIslandExpandedRegion(.trailing) {
                    Text("\(context.state.percent)%").monospacedDigit().foregroundStyle(accent)
                }
                DynamicIslandExpandedRegion(.bottom) {
                    ProgressView(value: Double(context.state.percent), total: 100) {
                        Text(context.state.count).font(.caption)
                    }.tint(accent)
                }
            } compactLeading: {
                icon.foregroundStyle(accent)
            } compactTrailing: {
                Text("\(context.state.percent)%").font(.caption).monospacedDigit()
            } minimal: {
                icon.foregroundStyle(accent)
            }
        }
    }
}
