import IOKit
import SwiftUI

/// The same short list is shown and copied. No computer name, account, server or file paths.
struct AboutDetails {
    static let appName = Bundle.main.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String
        ?? Bundle.main.object(forInfoDictionaryKey: "CFBundleName") as? String ?? "Creator Toolset"
    static let current = AboutDetails(
        version: appVersion, build: Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String,
        model: productName() ?? macSystemString("hw.model"), chip: macSystemString("machdep.cpu.brand_string"),
        memory: ProcessInfo.processInfo.physicalMemory, os: ProcessInfo.processInfo.operatingSystemVersion,
        osBuild: macSystemString("kern.osversion")
    )

    let version: String
    let rows: [(label: String, value: String)]

    init(version: String, build: String?, model: String?, chip: String?, memory: UInt64,
         os: OperatingSystemVersion, osBuild: String?) {
        self.version = version + (build.map { " (\($0))" } ?? "")
        var rows: [(String, String)] = []
        if let model { rows.append(("Model", model)) }
        if let chip { rows.append(("Chip", chip)) }
        rows.append(("Memory", "\(memory / 1_073_741_824) GB"))
        let patch = os.patchVersion == 0 ? "" : ".\(os.patchVersion)"
        let system = "\(os.majorVersion).\(os.minorVersion)\(patch)" + (osBuild.map { " (\($0))" } ?? "")
        rows.append(("macOS", system))
        self.rows = rows
    }

    var copyText: String {
        (["\(Self.appName) \(version)"] + rows.map { "\($0.label): \($0.value)" }).joined(separator: "\n")
    }

    /// Apple silicon supplies a readable model name and year in the device tree.
    private static func productName() -> String? {
        let product = IORegistryEntryFromPath(kIOMainPortDefault, "IODeviceTree:/product")
        guard product != 0 else { return nil }
        defer { IOObjectRelease(product) }
        guard let data = IORegistryEntryCreateCFProperty(product, "product-name" as CFString, kCFAllocatorDefault, 0)?
            .takeRetainedValue() as? Data,
              let name = String(data: data.prefix { $0 != 0 }, encoding: .utf8), !name.isEmpty else { return nil }
        return name
    }
}

struct AboutView: View {
    @Environment(\.dismiss) private var dismiss
    @State private var copied = false
    private let details = AboutDetails.current
    private let repository = releaseRepository(feed: Bundle.main.object(forInfoDictionaryKey: "SUFeedURL") as? String)

    var body: some View {
        VStack(spacing: 16) {
            VStack(spacing: 4) {
                Image(nsImage: NSApp.applicationIconImage)
                    .resizable().frame(width: 80, height: 80).accessibilityHidden(true)
                Text(AboutDetails.appName).font(.title2.bold())
                Text("Version \(details.version)").foregroundStyle(.secondary).textSelection(.enabled)
            }

            Grid(alignment: .leading, horizontalSpacing: 12, verticalSpacing: 6) {
                ForEach(details.rows, id: \.label) { row in
                    GridRow {
                        Text(row.label).foregroundStyle(.secondary).gridColumnAlignment(.trailing)
                        Text(row.value).textSelection(.enabled)
                    }
                    .accessibilityElement(children: .combine)
                }
            }
            .padding(14)
            .frame(maxWidth: .infinity)
            .background(.quaternary.opacity(0.5), in: RoundedRectangle(cornerRadius: 10))

            HStack(spacing: 10) {
                Button {
                    NSPasteboard.general.clearContents()
                    copied = NSPasteboard.general.setString(details.copyText, forType: .string)
                } label: {
                    Label(copied ? "Copied" : "Copy Details", systemImage: copied ? "checkmark" : "doc.on.doc")
                        .frame(minWidth: 100)
                }
                .task(id: copied) {
                    guard copied else { return }
                    try? await Task.sleep(for: .seconds(2))
                    copied = false
                }
                if let updater = UpdateWhenIdle.shared.updater {
                    UpdateMenuItem { updater.checkForUpdates() }
                }
            }

            VStack(spacing: 6) {
                if let repository {
                    HStack(spacing: 16) {
                        Link("Release Notes", destination: repository.appending(path: "releases/tag/v\(appVersion)"))
                        Link("Source Code", destination: repository.appending(path: "tree/v\(appVersion)"))
                        Link("License", destination: repository.appending(path: "blob/v\(appVersion)/LICENSE"))
                    }
                }
                Text("© 2026 Creator Toolset contributors").foregroundStyle(.secondary)
            }
            .font(.caption)
        }
        .frame(width: 320)
        .padding(.horizontal, 24)
        .padding(.bottom, 22)
        .padding(.top, 12)
        .onExitCommand { dismiss() }
    }
}
