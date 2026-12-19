// Layered Animator relay worker (api/animator-relay.ts, device job "animator-cli"):
// Runs layered animation build, inspect, patch, preview, render, and desktop-editor open requests
// from a remote server (e.g. Cloud) on this Mac using the local animation CLI / desktop editor.
import Foundation

let animatorCliKind = "animator-cli"
let animatorAppKind = "animator-app"

struct AnimatorJob {
    let api: DeviceAPI
    let step: EditorJob
    let work: URL
    let installation: EffectCraftInstallation
    let ffmpegURL: URL?

    init(
        api: DeviceAPI,
        step: EditorJob,
        work: URL,
        installation: EffectCraftInstallation,
        ffmpegURL: URL? = nil
    ) {
        self.api = api
        self.step = step
        self.work = work
        self.installation = installation
        self.ffmpegURL = ffmpegURL ?? HelperCheckJob.ffmpeg ?? Self.findFfmpegInPath()
    }

    private enum JobError: LocalizedError {
        case message(String)
        var errorDescription: String? {
            if case let .message(s) = self { return s }
            return nil
        }
    }

    private struct ExecOutput {
        let code: Int32
        let stdout: String
        let stderr: String
        let durationMs: Int
    }

    private static let scriptTimeout: TimeInterval = 30
    private static let inspectTimeout: TimeInterval = 15
    private static let frameTimeout: TimeInterval = 30
    private static let renderTimeout: TimeInterval = 180
    private static let maxOutputBytes = 2 * 1024 * 1024

    static func sanitizeAnimId(_ raw: String?) -> String {
        let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-_"))
        let cleaned = (raw ?? "")
            .unicodeScalars
            .filter { allowed.contains($0) }
            .map(String.init)
            .joined()
        return cleaned.isEmpty ? "animation" : String(cleaned.prefix(64))
    }

    private static func findFfmpegInPath() -> URL? {
        let env = ProcessInfo.processInfo.environment["PATH"] ?? ""
        let candidates = env.split(separator: ":").map { "\($0)/ffmpeg" }
            + ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg"]
        for path in candidates where FileManager.default.isExecutableFile(atPath: path) {
            return URL(fileURLWithPath: path)
        }
        return nil
    }

    func run() -> (end: CardJob.End, more: Bool) {
        let base = "/api/devices/relay/job/\(animatorCliKind)/\(step.id)"
        guard let inputReply = try? api.get(base, tries: 2, timeout: 60) else {
            return fail(base, "This Mac could not fetch the animation task from the server.")
        }
        if inputReply.status == 404 || inputReply.status == 401 {
            return (.gone, false)
        }
        guard inputReply.status == 200,
              let input = (try? JSONSerialization.jsonObject(with: inputReply.data)) as? [String: Any] else {
            return fail(base, "This Mac received an unreadable animation task.")
        }

        let op = step.options["op"] ?? ""
        let animId = Self.sanitizeAnimId(step.options["animId"])
        let payload = (step.options["payload"].flatMap { try? JSONSerialization.jsonObject(with: Data($0.utf8)) } as? [String: Any]) ?? [:]

        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("ct-anim-\(step.id)-\(UUID().uuidString)", isDirectory: true)
        do {
            try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        } catch {
            return fail(base, "Could not prepare a temporary folder for the animation task.")
        }
        defer { try? FileManager.default.removeItem(at: tempDir) }

        do {
            let answer: [String: Any]
            switch op {
            case "build":
                answer = try runBuild(tempDir: tempDir, payload: payload, input: input)
            case "inspect":
                answer = try runInspect(tempDir: tempDir, payload: payload, input: input)
            case "patch":
                answer = try runPatch(tempDir: tempDir, payload: payload, input: input)
            case "preview":
                answer = try runPreview(tempDir: tempDir, payload: payload, input: input)
            case "render":
                answer = try runRender(base: base, tempDir: tempDir, payload: payload, input: input)
            case "open":
                answer = try runOpen(animId: animId, input: input)
            default:
                throw JobError.message("Unsupported animation operation: \(op)")
            }

            if let reply = try? api.call("POST", base, answer, tries: 3, timeout: 120) {
                if reply.status == 200 { return (.done, RelayRunner.editorWaits(reply.data)) }
                if reply.status == 404 || reply.status == 401 { return (.gone, false) }
            }
            return fail(base, "This Mac could not send the animation result back to the server.")
        } catch {
            return fail(base, error.localizedDescription)
        }
    }

    private func fail(_ base: String, _ why: String) -> (end: CardJob.End, more: Bool) {
        let reply = try? api.call("POST", "\(base)/fail", ["error": why], tries: 3)
        return (.failed(why), reply.map { $0.status == 200 && RelayRunner.editorWaits($0.data) } ?? false)
    }

    // MARK: - Operations

    private func requireCLI() throws -> URL {
        guard let cli = installation.cliURL else {
            throw JobError.message("The layered animation engine is not installed on this Mac.")
        }
        return cli
    }

    private func decodeProject(from input: [String: Any], to url: URL) throws {
        guard let b64 = input["projectBase64"] as? String,
              let data = Data(base64Encoded: b64),
              !data.isEmpty else {
            throw JobError.message("Animation project has not been built yet.")
        }
        try data.write(to: url, options: .atomic)
    }

    private func runBuild(tempDir: URL, payload: [String: Any], input: [String: Any]) throws -> [String: Any] {
        let cli = try requireCLI()
        guard let script = input["script"] as? String, !script.isEmpty else {
            throw JobError.message("Missing animation script.")
        }
        let scriptURL = tempDir.appendingPathComponent("script.jsx")
        let projectURL = tempDir.appendingPathComponent("project.ecproj")
        try script.write(to: scriptURL, atomically: true, encoding: .utf8)

        var args = ["script", scriptURL.path]
        if payload["modifyExisting"] as? Bool == true,
           let b64 = input["projectBase64"] as? String,
           let data = Data(base64Encoded: b64),
           !data.isEmpty {
            try data.write(to: projectURL, options: .atomic)
            args.append(projectURL.path)
        }
        args.append(contentsOf: ["--save-as", projectURL.path, "--json"])

        let res = try runProcess(cli, args: args, cwd: tempDir, timeout: Self.scriptTimeout)
        let parsed = (try? JSONSerialization.jsonObject(with: Data(res.stdout.utf8))) as? [String: Any]
        if res.code != 0 || (parsed?["ok"] as? Bool) == false {
            let errObj = parsed?["error"] as? [String: Any]
            let line = errObj?["line"] as? Int
            let col = errObj?["column"] as? Int
            let loc = line.map { " (line \($0)\(col.map { ":\($0)" } ?? ""))" } ?? ""
            let msg = (errObj?["message"] as? String)
                ?? (!res.stderr.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? res.stderr.trimmingCharacters(in: .whitespacesAndNewlines) : nil)
                ?? (!res.stdout.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? res.stdout.trimmingCharacters(in: .whitespacesAndNewlines) : nil)
                ?? "Animation script execution failed"
            throw JobError.message("Animation script error\(loc): \(msg)")
        }

        let (info, _, _) = try inspectProject(cli: cli, projectURL: projectURL, cwd: tempDir, layers: nil, time: nil)
        let projectData = try Data(contentsOf: projectURL)
        return [
            "info": info,
            "output": (parsed?["output"] as? String) ?? "",
            "durationMs": res.durationMs,
            "projectBase64": projectData.base64EncodedString(),
        ]
    }

    private func runInspect(tempDir: URL, payload: [String: Any], input: [String: Any]) throws -> [String: Any] {
        let cli = try requireCLI()
        let projectURL = tempDir.appendingPathComponent("project.ecproj")
        try decodeProject(from: input, to: projectURL)

        let layers = (payload["layers"] as? [String])?.filter { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        let time = payload["time"] as? Double
        let (info, layerProps, diagnostics) = try inspectProject(cli: cli, projectURL: projectURL, cwd: tempDir, layers: layers, time: time)

        var ans: [String: Any] = ["info": info, "diagnostics": diagnostics]
        if let layerProps { ans["layerProps"] = layerProps }
        return ans
    }

    private func runPatch(tempDir: URL, payload: [String: Any], input: [String: Any]) throws -> [String: Any] {
        let cli = try requireCLI()
        let projectURL = tempDir.appendingPathComponent("project.ecproj")
        try decodeProject(from: input, to: projectURL)

        let started = Date()
        var applied: [String] = []

        if let commands = payload["commands"] as? [[String: Any]], !commands.isEmpty {
            let cmdURL = tempDir.appendingPathComponent(".patch-commands.json")
            let data = try JSONSerialization.data(withJSONObject: commands)
            try data.write(to: cmdURL, options: .atomic)
            let res = try runProcess(cli, args: ["run", "--commands", cmdURL.path, "--project", projectURL.path, "--save", "--json"], cwd: tempDir, timeout: Self.scriptTimeout)
            if res.code != 0 {
                let msg = (!res.stderr.isEmpty ? res.stderr : res.stdout).trimmingCharacters(in: .whitespacesAndNewlines)
                throw JobError.message("Animation command patch failed: \(String(msg.prefix(400)))")
            }
            applied.append("\(commands.count) command(s)")
        }

        if let edits = payload["edits"] as? [[String: Any]], !edits.isEmpty {
            for edit in edits {
                guard let layer = edit["layer"] as? String, let prop = edit["prop"] as? String else { continue }
                let valStr: String
                if let rawVal = edit["value"] {
                    if let s = rawVal as? String {
                        valStr = s
                    } else if rawVal is NSNull {
                        valStr = ""
                    } else if JSONSerialization.isValidJSONObject(rawVal),
                              let d = try? JSONSerialization.data(withJSONObject: rawVal),
                              let s = String(data: d, encoding: .utf8) {
                        valStr = s
                    } else if let b = rawVal as? NSNumber {
                        if CFGetTypeID(b) == CFBooleanGetTypeID() {
                            valStr = b.boolValue ? "true" : "false"
                        } else {
                            valStr = b.stringValue
                        }
                    } else {
                        valStr = "\(rawVal)"
                    }
                } else {
                    valStr = ""
                }
                var args = ["set", "-", layer, prop, valStr, "--project", projectURL.path, "--save", "--json"]
                if let t = edit["time"] as? Double, t.isFinite {
                    args.append(contentsOf: ["--time", "\(t)"])
                }
                if let expr = edit["expression"] as? String {
                    args.append(contentsOf: ["--expression", expr])
                }
                let res = try runProcess(cli, args: args, cwd: tempDir, timeout: Self.inspectTimeout)
                if res.code != 0 {
                    let msg = (!res.stderr.isEmpty ? res.stderr : res.stdout).trimmingCharacters(in: .whitespacesAndNewlines)
                    throw JobError.message("Failed to set \(layer) → \(prop): \(String(msg.prefix(300)))")
                }
                applied.append("\(layer).\(prop)")
            }
        }

        if let script = input["script"] as? String, !script.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            let patchURL = tempDir.appendingPathComponent(".patch.jsx")
            try script.write(to: patchURL, atomically: true, encoding: .utf8)
            let res = try runProcess(cli, args: ["script", patchURL.path, projectURL.path, "--save-as", projectURL.path, "--json"], cwd: tempDir, timeout: Self.scriptTimeout)
            let parsed = (try? JSONSerialization.jsonObject(with: Data(res.stdout.utf8))) as? [String: Any]
            if res.code != 0 || (parsed?["ok"] as? Bool) == false {
                let errObj = parsed?["error"] as? [String: Any]
                let loc = (errObj?["line"] as? Int).map { " (line \($0))" } ?? ""
                let msg = (errObj?["message"] as? String)
                    ?? (!res.stderr.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? res.stderr.trimmingCharacters(in: .whitespacesAndNewlines) : res.stdout.trimmingCharacters(in: .whitespacesAndNewlines))
                throw JobError.message("Animation patch script error\(loc): \(msg)")
            }
            applied.append("script patch")
        }

        let (info, _, _) = try inspectProject(cli: cli, projectURL: projectURL, cwd: tempDir, layers: nil, time: nil)
        let projectData = try Data(contentsOf: projectURL)
        return [
            "info": info,
            "applied": applied,
            "durationMs": Int(Date().timeIntervalSince(started) * 1000),
            "projectBase64": projectData.base64EncodedString(),
        ]
    }

    private func runPreview(tempDir: URL, payload: [String: Any], input: [String: Any]) throws -> [String: Any] {
        let cli = try requireCLI()
        let projectURL = tempDir.appendingPathComponent("project.ecproj")
        try decodeProject(from: input, to: projectURL)

        var backdropURL: URL?
        if let b64 = input["backdropBase64"] as? String,
           let data = Data(base64Encoded: b64),
           !data.isEmpty {
            let url = tempDir.appendingPathComponent("backdrop.img")
            try data.write(to: url, options: .atomic)
            backdropURL = url
        }

        let times = (payload["times"] as? [NSNumber])?.map(\.doubleValue)
        let maxSide = (payload["maxSide"] as? NSNumber)?.intValue ?? 768
        let transparent = (payload["transparent"] as? Bool) ?? true

        return try generatePreview(
            cli: cli,
            projectURL: projectURL,
            cwd: tempDir,
            times: times,
            maxSide: maxSide,
            transparent: transparent,
            backdropURL: backdropURL
        )
    }

    private func runRender(base: String, tempDir: URL, payload: [String: Any], input: [String: Any]) throws -> [String: Any] {
        let cli = try requireCLI()
        let projectURL = tempDir.appendingPathComponent("project.ecproj")
        try decodeProject(from: input, to: projectURL)

        let mode = (payload["mode"] as? String) == "cutaway" ? "cutaway" : "overlay"
        let ext = mode == "overlay" ? "webm" : "mp4"
        let mime = mode == "overlay" ? "video/webm" : "video/mp4"
        let outURL = tempDir.appendingPathComponent("clip.\(ext)")

        let started = Date()
        let beatQueue = DispatchQueue(label: "com.creatortoolset.animator.beat")
        let beatTimer = DispatchSource.makeTimerSource(queue: beatQueue)
        beatTimer.schedule(deadline: .now() + 25, repeating: 25)
        beatTimer.setEventHandler { [api] in
            _ = try? api.call("POST", base, ["beat": true], tries: 1, timeout: 10)
        }
        beatTimer.resume()
        defer { beatTimer.cancel() }

        let args = mode == "overlay"
            ? ["render", projectURL.path, "--format", "webm", "--webm-codec", "vp9", "--channels", "rgba", "--gpu", "--out", outURL.path]
            : ["render", projectURL.path, "--format", "h264", "--channels", "rgb", "--gpu", "--out", outURL.path]

        let res = try runProcess(cli, args: args, cwd: tempDir, timeout: Self.renderTimeout)
        if res.code != 0 || !FileManager.default.fileExists(atPath: outURL.path) {
            let msg = (!res.stderr.isEmpty ? res.stderr : res.stdout).trimmingCharacters(in: .whitespacesAndNewlines)
            throw JobError.message("Animation render failed: \(String(msg.prefix(400)))")
        }

        let upload = try api.uploadFile("\(base)/file?name=clip.\(ext)", file: outURL, type: mime, timeout: 300)
        guard upload.status == 200 else {
            throw JobError.message("Could not upload rendered animation clip (HTTP \(upload.status)).")
        }

        let attrs = try FileManager.default.attributesOfItem(atPath: outURL.path)
        let bytes = (attrs[.size] as? NSNumber)?.intValue ?? 0

        let preview = try generatePreview(
            cli: cli,
            projectURL: projectURL,
            cwd: tempDir,
            times: nil,
            maxSide: 720,
            transparent: mode == "overlay",
            backdropURL: nil
        )

        var ans: [String: Any] = [
            "info": preview["info"] ?? [:],
            "stills": preview["stills"] ?? [:],
            "bytes": bytes,
            "durationMs": Int(Date().timeIntervalSince(started) * 1000),
        ]
        if let sheet = preview["sheetBase64"] as? String {
            ans["sheetBase64"] = sheet
        }
        return ans
    }

    private func runOpen(animId: String, input: [String: Any]) throws -> [String: Any] {
        guard installation.hasApp else {
            throw JobError.message("The desktop animation editor is not installed on this Mac.")
        }
        let dir = work.appendingPathComponent("animator/\(animId)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let destURL = dir.appendingPathComponent("project.ecproj")
        try decodeProject(from: input, to: destURL)
        try EffectCraftBridge.openProject(at: destURL, installation: installation)
        return [
            "launched": true,
            "watching": false,
            "message": "Opened in the desktop editor on your Mac. Remote Live Link sync is not active yet — export or upload changes from your Mac if you edit remotely.",
        ]
    }

    // MARK: - Helpers

    private func inspectProject(
        cli: URL,
        projectURL: URL,
        cwd: URL,
        layers: [String]?,
        time: Double?
    ) throws -> (info: [String: Any], layerProps: [[String: Any]]?, diagnostics: [String]) {
        let res = try runProcess(cli, args: ["info", "--project", projectURL.path, "--json"], cwd: cwd, timeout: Self.inspectTimeout)
        if res.code != 0 {
            let msg = (!res.stderr.isEmpty ? res.stderr : res.stdout).trimmingCharacters(in: .whitespacesAndNewlines)
            throw JobError.message("Animation inspect failed: \(String(msg.prefix(400)))")
        }
        let raw = ((try? JSONSerialization.jsonObject(with: Data(res.stdout.utf8))) as? [String: Any]) ?? [:]
        let ac = raw["activeComp"] as? [String: Any]
        let rawLayers = (ac?["layers"] as? [[String: Any]]) ?? []
        let mappedLayers: [[String: Any]] = rawLayers.enumerated().map { idx, l in
            let switches = l["switches"] as? [String: Any]
            return [
                "id": (l["id"] as? Int) ?? (idx + 1),
                "index": (l["index"] as? Int) ?? (idx + 1),
                "name": (l["name"] as? String) ?? "Layer \(idx + 1)",
                "type": (l["type"] as? String) ?? "layer",
                "in": (l["in"] as? Double) ?? Double((l["in"] as? Int) ?? 0),
                "out": (l["out"] as? Double) ?? Double((l["out"] as? Int) ?? 3),
                "parent": l["parent"] ?? NSNull(),
                "threeD": (switches?["three_d"] as? Bool) == true,
                "enabled": (switches?["video"] as? Bool) != false,
            ]
        }

        let width = (ac?["width"] as? NSNumber)?.doubleValue ?? 1080
        let height = (ac?["height"] as? NSNumber)?.doubleValue ?? 1920
        let fps = (ac?["frameRate"] as? NSNumber)?.doubleValue ?? 30
        let duration = (ac?["duration"] as? NSNumber)?.doubleValue ?? 3

        var info: [String: Any] = [
            "compName": (ac?["name"] as? String) ?? "Comp 1",
            "width": width,
            "height": height,
            "fps": fps,
            "duration": duration,
            "layers": mappedLayers,
            "raw": raw,
        ]
        if let v = raw["version"] as? String { info["version"] = v }

        var diagnostics: [String] = []
        if mappedLayers.isEmpty {
            diagnostics.append("Active composition has 0 layers.")
        }

        var layerProps: [[String: Any]]?
        if let wanted = layers?.prefix(12), !wanted.isEmpty {
            var collected: [[String: Any]] = []
            for ref in wanted {
                var args = ["props", "-", ref, "--flat", "--project", projectURL.path, "--json"]
                if let time, time.isFinite {
                    args.append(contentsOf: ["--time", "\(time)"])
                }
                let pr = try runProcess(cli, args: args, cwd: cwd, timeout: Self.inspectTimeout)
                if pr.code == 0,
                   let parsed = (try? JSONSerialization.jsonObject(with: Data(pr.stdout.utf8))) as? [String: Any] {
                    let props = (parsed["properties"] as? [[String: Any]]) ?? []
                    var entry: [String: Any] = ["layer": ref, "properties": props]
                    let layerName = parsed["name"] as? String
                    if let layerName { entry["name"] = layerName }
                    collected.append(entry)

                    if let posProp = props.first(where: { ($0["path"] as? String) == "transform/position" }),
                       let vals = posProp["value"] as? [NSNumber],
                       vals.count >= 2 {
                        let px = vals[0].doubleValue
                        let py = vals[1].doubleValue
                        let label = layerName ?? ref
                        if px < 0 || px > width || py < 0 || py > height {
                            diagnostics.append("Layer \"\(label)\" position [\(Int(px.rounded())), \(Int(py.rounded()))] is outside \(Int(width))×\(Int(height)) canvas.")
                        } else if height > width && (py > height * 0.82 || px > width * 0.86) {
                            diagnostics.append("Layer \"\(label)\" at [\(Int(px.rounded())), \(Int(py.rounded()))] sits near 9:16 social UI chrome (bottom 18% / right 14%).")
                        }
                    }
                } else {
                    let msg = (!pr.stderr.isEmpty ? pr.stderr : pr.stdout).trimmingCharacters(in: .whitespacesAndNewlines)
                    diagnostics.append("Could not read properties of layer \"\(ref)\": \(String(msg.prefix(200)))")
                }
            }
            layerProps = collected
        }

        return (info, layerProps, diagnostics)
    }

    private func generatePreview(
        cli: URL,
        projectURL: URL,
        cwd: URL,
        times: [Double]?,
        maxSide: Int,
        transparent: Bool,
        backdropURL: URL?
    ) throws -> [String: Any] {
        let started = Date()
        let (info, _, _) = try inspectProject(cli: cli, projectURL: projectURL, cwd: cwd, layers: nil, time: nil)
        let width = (info["width"] as? NSNumber)?.doubleValue ?? 1080
        let height = (info["height"] as? NSNumber)?.doubleValue ?? 1920
        let dur = max(0.1, (info["duration"] as? NSNumber)?.doubleValue ?? 3)

        let clampedMaxSide = max(320, min(1080, maxSide))
        let validTimes = (times ?? []).filter { $0.isFinite && $0 >= 0 }.prefix(6)
        let rawTimes: [Double] = validTimes.isEmpty
            ? [
                (dur * 0.15 * 100).rounded() / 100,
                (dur * 0.50 * 100).rounded() / 100,
                (dur * 0.85 * 100).rounded() / 100,
            ]
            : Array(validTimes)
        let sampleTimes = rawTimes.map { max(0, min(dur, $0)) }

        let previewDir = cwd.appendingPathComponent("preview", isDirectory: true)
        try FileManager.default.createDirectory(at: previewDir, withIntermediateDirectories: true)

        let scale = Double(clampedMaxSide) / max(width, height)
        let outW = max(64, Int(((width * scale) / 2.0).rounded()) * 2)
        let outH = max(64, Int(((height * scale) / 2.0).rounded()) * 2)

        var frames: [[String: Any]] = []
        var pngURLs: [URL] = []
        var jpgURLs: [URL] = []

        for (i, t) in sampleTimes.enumerated() {
            let pngURL = previewDir.appendingPathComponent("frame_\(i).png")
            let jpgURL = previewDir.appendingPathComponent("frame_\(i).jpg")
            var args = ["render-frame", projectURL.path, "--time", "\(t)", "--max-side", "\(clampedMaxSide)", "--out", pngURL.path, "--gpu"]
            if transparent { args.append("--transparent") }
            let res = try runProcess(cli, args: args, cwd: cwd, timeout: Self.frameTimeout)
            if res.code != 0 || !FileManager.default.fileExists(atPath: pngURL.path) {
                let msg = (!res.stderr.isEmpty ? res.stderr : res.stdout).trimmingCharacters(in: .whitespacesAndNewlines)
                throw JobError.message("Animation preview frame at \(t)s failed: \(String(msg.prefix(300)))")
            }
            pngURLs.append(pngURL)
            let composited = compositeOverBackdrop(overlayPNG: pngURL, outJPEG: jpgURL, cwd: cwd, width: outW, height: outH, backdropURL: backdropURL)
            if composited { jpgURLs.append(jpgURL) }
            let imgData = try Data(contentsOf: composited ? jpgURL : pngURL)
            frames.append([
                "time": t,
                "label": String(format: "t=%.2fs", t),
                "jpegBase64": imgData.base64EncodedString(),
            ])
        }

        var stills: [String: String] = [:]
        if !pngURLs.isEmpty {
            let keys = ["first", "middle", "last"]
            let picks = [0, pngURLs.count / 2, pngURLs.count - 1]
            for (key, idx) in zip(keys, picks) {
                if let data = try? Data(contentsOf: pngURLs[idx]), !data.isEmpty {
                    stills[key] = data.base64EncodedString()
                }
            }
        }

        var sheetBase64: String?
        if !jpgURLs.isEmpty {
            let sheetURL = previewDir.appendingPathComponent("sheet.jpg")
            if buildContactSheet(jpegs: jpgURLs, sheetOut: sheetURL, cwd: cwd),
               let data = try? Data(contentsOf: sheetURL),
               !data.isEmpty {
                sheetBase64 = data.base64EncodedString()
            }
        }

        var result: [String: Any] = [
            "info": info,
            "frames": frames,
            "stills": stills,
            "durationMs": Int(Date().timeIntervalSince(started) * 1000),
        ]
        if let sheetBase64 { result["sheetBase64"] = sheetBase64 }
        return result
    }

    private func compositeOverBackdrop(
        overlayPNG: URL,
        outJPEG: URL,
        cwd: URL,
        width: Int,
        height: Int,
        backdropURL: URL?
    ) -> Bool {
        guard let ffmpeg = ffmpegURL else { return false }
        let safeW = max(64, min(1280, (width / 2) * 2))
        let safeH = max(64, min(1280, (height / 2) * 2))
        let args: [String]
        if let backdropURL, FileManager.default.fileExists(atPath: backdropURL.path) {
            args = [
                "-y", "-v", "error",
                "-i", backdropURL.path,
                "-i", overlayPNG.path,
                "-filter_complex", "[0:v]scale=\(safeW):\(safeH):force_original_aspect_ratio=increase,crop=\(safeW):\(safeH)[bg];[1:v]scale=\(safeW):\(safeH)[ov];[bg][ov]overlay=0:0",
                "-frames:v", "1", "-q:v", "3", outJPEG.path,
            ]
        } else {
            args = [
                "-y", "-v", "error",
                "-f", "lavfi",
                "-i", "color=c=#181A22:s=\(safeW)x\(safeH):d=1,geq=r='if(mod(floor(X/24)+floor(Y/24),2),28,20)':g='if(mod(floor(X/24)+floor(Y/24),2),31,23)':b='if(mod(floor(X/24)+floor(Y/24),2),40,30)'",
                "-i", overlayPNG.path,
                "-filter_complex", "[1:v]scale=\(safeW):\(safeH)[ov];[0:v][ov]overlay=0:0",
                "-frames:v", "1", "-q:v", "3", outJPEG.path,
            ]
        }
        guard let res = try? runProcess(ffmpeg, args: args, cwd: cwd, timeout: 15) else { return false }
        return res.code == 0 && FileManager.default.fileExists(atPath: outJPEG.path)
    }

    private func buildContactSheet(jpegs: [URL], sheetOut: URL, cwd: URL) -> Bool {
        guard !jpegs.isEmpty else { return false }
        if jpegs.count == 1 {
            return (try? FileManager.default.copyItem(at: jpegs[0], to: sheetOut)) != nil
        }
        guard let ffmpeg = ffmpegURL else {
            let mid = jpegs[jpegs.count / 2]
            return (try? FileManager.default.copyItem(at: mid, to: sheetOut)) != nil
        }
        let cols = min(jpegs.count, 3)
        var args = ["-y", "-v", "error"]
        for p in jpegs { args.append(contentsOf: ["-i", p.path]) }
        let inputs = (0..<jpegs.count).map { "[\($0):v]" }.joined()
        let layout = (0..<jpegs.count).map { i -> String in
            let c = i % cols
            let r = i / cols
            let x = c == 0 ? "0" : (0..<c).map { "w\($0)" }.joined(separator: "+")
            let y = r == 0 ? "0" : (0..<r).map { "h\($0 * cols)" }.joined(separator: "+")
            return "\(x)_\(y)"
        }.joined(separator: "|")
        args.append(contentsOf: ["-filter_complex", "\(inputs)xstack=inputs=\(jpegs.count):layout=\(layout):fill=0x111318[out]", "-map", "[out]", "-frames:v", "1", "-q:v", "3", sheetOut.path])
        if let res = try? runProcess(ffmpeg, args: args, cwd: cwd, timeout: 15),
           res.code == 0,
           FileManager.default.fileExists(atPath: sheetOut.path) {
            return true
        }
        let mid = jpegs[jpegs.count / 2]
        try? FileManager.default.removeItem(at: sheetOut)
        return (try? FileManager.default.copyItem(at: mid, to: sheetOut)) != nil
    }

    private func runProcess(_ executable: URL, args: [String], cwd: URL, timeout: TimeInterval) throws -> ExecOutput {
        let started = Date()
        let proc = Process()
        proc.executableURL = executable
        proc.arguments = args
        proc.currentDirectoryURL = cwd
        var env = ProcessInfo.processInfo.environment
        env["RUST_BACKTRACE"] = "0"
        proc.environment = env

        let outPipe = Pipe()
        let errPipe = Pipe()
        proc.standardInput = FileHandle.nullDevice
        proc.standardOutput = outPipe
        proc.standardError = errPipe

        try proc.run()

        let readGroup = DispatchGroup()
        let boxLock = NSLock()
        var outData = Data()
        var errData = Data()

        readGroup.enter()
        DispatchQueue.global(qos: .utility).async {
            let data = Self.drainPipe(outPipe.fileHandleForReading, limit: Self.maxOutputBytes)
            boxLock.lock()
            outData = data
            boxLock.unlock()
            readGroup.leave()
        }
        readGroup.enter()
        DispatchQueue.global(qos: .utility).async {
            let data = Self.drainPipe(errPipe.fileHandleForReading, limit: Self.maxOutputBytes)
            boxLock.lock()
            errData = data
            boxLock.unlock()
            readGroup.leave()
        }

        let exited = DispatchSemaphore(value: 0)
        DispatchQueue.global(qos: .utility).async {
            proc.waitUntilExit()
            exited.signal()
        }

        if exited.wait(timeout: .now() + timeout) == .timedOut {
            proc.terminate()
            let pid = proc.processIdentifier
            if pid > 0 { kill(pid, SIGKILL) }
            _ = exited.wait(timeout: .now() + 2)
            _ = readGroup.wait(timeout: .now() + 2)
            throw JobError.message("Animation render timed out after \(Int(timeout))s")
        }

        _ = readGroup.wait(timeout: .now() + 5)
        boxLock.lock()
        let stdout = String(decoding: outData, as: UTF8.self)
        let stderr = String(decoding: errData, as: UTF8.self)
        boxLock.unlock()

        return ExecOutput(
            code: proc.terminationStatus,
            stdout: stdout,
            stderr: stderr,
            durationMs: Int(Date().timeIntervalSince(started) * 1000)
        )
    }

    /// Drain a pipe handle all the way to EOF so a verbose child never blocks on a full OS pipe buffer,
    /// while capping the in-memory copy to `limit` bytes.
    static func drainPipe(_ handle: FileHandle, limit: Int) -> Data {
        var captured = Data()
        while true {
            let chunk = handle.readData(ofLength: 65_536)
            if chunk.isEmpty { break }
            if captured.count < limit {
                let remaining = limit - captured.count
                captured.append(chunk.prefix(remaining))
            }
        }
        try? handle.close()  // macOS leaves a pipe's read end open after the run: close it, or every run leaks one
        return captured
    }
}
