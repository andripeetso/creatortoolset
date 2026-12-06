// EffectCraftBridge: discovers EffectCraft.app / effectcraft-cli on this Mac and opens `.ecproj`
// animations directly in EffectCraft for hand layer/keyframe editing alongside Creator Toolset.
import AppKit
import Foundation

struct EffectCraftInstallation: Equatable {
    let appURL: URL?
    let cliURL: URL?
    let appIsBundle: Bool

    var hasApp: Bool { appURL != nil }
    var hasCLI: Bool { cliURL != nil }
}

enum EffectCraftBridge {
    /// Locate installed EffectCraft desktop app and CLI binary on this Mac.
    static func discover(
        env: [String: String] = ProcessInfo.processInfo.environment,
        fileManager: FileManager = .default
    ) -> EffectCraftInstallation {
        let home = fileManager.homeDirectoryForCurrentUser.path
        let envApp = env["EFFECTCRAFT_APP"]?.trimmingCharacters(in: .whitespacesAndNewlines)
        let envCLI = env["EFFECTCRAFT_CLI"]?.trimmingCharacters(in: .whitespacesAndNewlines)

        var bundleCandidates: [String] = []
        if let envApp, envApp.hasSuffix(".app") { bundleCandidates.append(envApp) }
        bundleCandidates.append(contentsOf: [
            "/Applications/EffectCraft.app",
            "/Applications/Creator Toolset/EffectCraft.app",
            "\(home)/Applications/EffectCraft.app",
        ])

        var binCandidates: [String] = []
        if let envApp, !envApp.isEmpty, !envApp.hasSuffix(".app") { binCandidates.append(envApp) }
        binCandidates.append(contentsOf: [
            "/Volumes/WinningFriends/GitHub/artcraft/effectcraft/target/release/effectcraft",
            "/Volumes/WinningFriends/GitHub/artcraft/effectcraft/target/debug/effectcraft",
        ])

        var cliCandidates: [String] = []
        if let envCLI, !envCLI.isEmpty { cliCandidates.append(envCLI) }
        if let bundledCLI = Bundle.main.resourceURL?.appendingPathComponent("server/runtime/effectcraft-cli").path {
            cliCandidates.append(bundledCLI)
        }
        cliCandidates.append(contentsOf: [
            "/Applications/EffectCraft.app/Contents/MacOS/effectcraft-cli",
            "/Applications/Creator Toolset/EffectCraft.app/Contents/MacOS/effectcraft-cli",
            "\(home)/Applications/EffectCraft.app/Contents/MacOS/effectcraft-cli",
            "/opt/homebrew/bin/effectcraft-cli",
            "/usr/local/bin/effectcraft-cli",
            "\(home)/.local/bin/effectcraft-cli",
            "\(home)/.cargo/bin/effectcraft-cli",
            "/Volumes/WinningFriends/GitHub/artcraft/effectcraft/target/release/effectcraft-cli",
            "/Volumes/WinningFriends/GitHub/artcraft/effectcraft/target/debug/effectcraft-cli",
        ])

        let pathDirs = (env["PATH"] ?? "").split(separator: ":").map(String.init).filter { !$0.isEmpty }
        let findInPath: (String) -> String? = { name in
            pathDirs.map { "\($0)/\(name)" }.first { fileManager.isExecutableFile(atPath: $0) }
        }

        let foundBundle = bundleCandidates.first { fileManager.fileExists(atPath: $0) }
        let foundBin = foundBundle == nil
            ? (binCandidates.first { fileManager.isExecutableFile(atPath: $0) } ?? findInPath("effectcraft"))
            : nil
        let foundCLI = cliCandidates.first { fileManager.isExecutableFile(atPath: $0) } ?? findInPath("effectcraft-cli")

        return EffectCraftInstallation(
            appURL: (foundBundle ?? foundBin).map { URL(fileURLWithPath: $0) },
            cliURL: foundCLI.map { URL(fileURLWithPath: $0) },
            appIsBundle: foundBundle != nil
        )
    }

    enum OpenError: LocalizedError {
        case invalidProjectFile
        case notInstalled
        case launchFailed(String)

        var errorDescription: String? {
            switch self {
            case .invalidProjectFile: "Expected an existing animation project file."
            case .notInstalled: "The desktop animation editor is not installed on this Mac."
            case let .launchFailed(reason): "Could not launch the desktop animation editor: \(reason)"
            }
        }
    }

    /// Open a local `.ecproj` file in EffectCraft desktop GUI.
    static func openProject(at projectURL: URL, installation: EffectCraftInstallation = discover()) throws {
        guard projectURL.pathExtension.lowercased() == "ecproj",
              FileManager.default.fileExists(atPath: projectURL.path) else {
            throw OpenError.invalidProjectFile
        }
        guard let appURL = installation.appURL else {
            throw OpenError.notInstalled
        }
        if installation.appIsBundle {
            let config = NSWorkspace.OpenConfiguration()
            config.activates = true
            NSWorkspace.shared.open([projectURL], withApplicationAt: appURL, configuration: config) { _, _ in }
            return
        }
        let proc = Process()
        proc.executableURL = appURL
        proc.arguments = ["--project", projectURL.path]
        proc.currentDirectoryURL = projectURL.deletingLastPathComponent()
        do {
            try proc.run()
        } catch {
            throw OpenError.launchFailed(error.localizedDescription)
        }
    }
}
