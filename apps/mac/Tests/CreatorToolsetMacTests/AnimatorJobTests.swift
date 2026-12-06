import Foundation
import XCTest
@testable import CreatorToolsetMac

final class AnimatorJobTests: XCTestCase {
    private let token = "ctd_animator-test"

    private func temp(_ label: String = "animator-job") -> URL {
        let dir = testFolder(label)
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }
        return dir
    }

    func testDiscoverHonorsEnvAndPathAndScrubsErrorCopy() throws {
        let binDir = temp("anim-bin")
        let fakeCLI = binDir.appendingPathComponent("effectcraft-cli")
        try "#!/bin/sh\nexit 0\n".write(to: fakeCLI, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: fakeCLI.path)

        let fromEnv = EffectCraftBridge.discover(env: ["EFFECTCRAFT_CLI": fakeCLI.path])
        XCTAssertEqual(fromEnv.cliURL?.path, fakeCLI.path)
        XCTAssertTrue(fromEnv.hasCLI)

        // Error descriptions never leak third-party branding or file extensions
        for err in [
            EffectCraftBridge.OpenError.invalidProjectFile,
            EffectCraftBridge.OpenError.notInstalled,
            EffectCraftBridge.OpenError.launchFailed("boom"),
        ] {
            let desc = err.errorDescription ?? ""
            XCTAssertFalse(desc.localizedCaseInsensitiveContains("effectcraft"), desc)
            XCTAssertFalse(desc.localizedCaseInsensitiveContains(".ecproj"), desc)
        }
    }

    func testRelayAdvertisesAnimatorKindsOnlyWhenInstalled() {
        let work = temp("relay-kinds")
        let site = FakeSite()

        let withoutAnim = RelayRunner(
            base: site.url,
            token: token,
            work: work,
            onStatus: { _ in },
            onRevoked: {}
        )
        let defaultKinds = withoutAnim.editorKinds() ?? []
        XCTAssertFalse(defaultKinds.contains(animatorCliKind))
        XCTAssertFalse(defaultKinds.contains(animatorAppKind))

        let cliOnly = RelayRunner(
            base: site.url,
            token: token,
            work: work,
            animator: { EffectCraftInstallation(appURL: nil, cliURL: URL(fileURLWithPath: "/tmp/cli"), appIsBundle: false) },
            onStatus: { _ in },
            onRevoked: {}
        )
        let cliKinds = cliOnly.editorKinds() ?? []
        XCTAssertTrue(cliKinds.contains(animatorCliKind))
        XCTAssertFalse(cliKinds.contains(animatorAppKind))

        let both = RelayRunner(
            base: site.url,
            token: token,
            work: work,
            animator: {
                EffectCraftInstallation(
                    appURL: URL(fileURLWithPath: "/Applications/EffectCraft.app"),
                    cliURL: URL(fileURLWithPath: "/tmp/cli"),
                    appIsBundle: true
                )
            },
            onStatus: { _ in },
            onRevoked: {}
        )
        let bothKinds = both.editorKinds() ?? []
        XCTAssertTrue(bothKinds.contains(animatorCliKind))
        XCTAssertTrue(bothKinds.contains(animatorAppKind))
    }

    func testSanitizeAnimIdStripsTraversalCharacters() {
        XCTAssertEqual(AnimatorJob.sanitizeAnimId("../evil/../../id_1-2"), "evilid_1-2")
        XCTAssertEqual(AnimatorJob.sanitizeAnimId("///"), "animation")
        XCTAssertEqual(AnimatorJob.sanitizeAnimId(nil), "animation")
    }

    func testAnimatorJobRunsBuildAgainstFakeSite() throws {
        let dir = temp("anim-run")
        let stubCLI = dir.appendingPathComponent("stub-cli")
        let script = """
        #!/bin/sh
        if [ "$1" = "script" ]; then
          out=""
          while [ $# -gt 0 ]; do
            if [ "$1" = "--save-as" ]; then shift; out="$1"; fi
            shift
          done
          printf 'FAKE_PROJ' > "$out"
          printf '{"ok":true,"output":"built"}'
          exit 0
        fi
        if [ "$1" = "info" ]; then
          printf '{"version":"1.0","activeComp":{"name":"LowerThird","width":1080,"height":1920,"frameRate":30,"duration":2.5,"layers":[{"id":1,"index":1,"name":"Title","type":"text","in":0,"out":2.5}]}}'
          exit 0
        fi
        exit 1
        """
        try script.write(to: stubCLI, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: stubCLI.path)

        var postedAnswer: [String: Any]?
        let site = FakeSite()
        site.answer = { req in
            if req.method == "GET", req.path == "/api/devices/relay/job/animator-cli/42" {
                return (200, #"{"script":"// test script"}"#)
            }
            if req.method == "POST", req.path == "/api/devices/relay/job/animator-cli/42" {
                postedAnswer = (try? JSONSerialization.jsonObject(with: req.body)) as? [String: Any]
                return (200, #"{"ok":true}"#)
            }
            return (404, #"{"error":"unexpected"}"#)
        }

        let step = EditorJob(
            id: 42,
            kind: animatorCliKind,
            options: ["op": "build", "animId": "a1", "payload": #"{"modifyExisting":false}"#]
        )
        let inst = EffectCraftInstallation(appURL: nil, cliURL: stubCLI, appIsBundle: false)
        let job = AnimatorJob(api: DeviceAPI(base: site.url, token: token), step: step, work: dir, installation: inst)
        let result = job.run()

        guard case .done = result.end else {
            return XCTFail("Expected .done, got \(result.end)")
        }
        XCTAssertEqual(postedAnswer?["output"] as? String, "built")
        let info = postedAnswer?["info"] as? [String: Any]
        XCTAssertEqual(info?["compName"] as? String, "LowerThird")
        let projB64 = postedAnswer?["projectBase64"] as? String ?? ""
        XCTAssertEqual(String(decoding: Data(base64Encoded: projB64) ?? Data(), as: UTF8.self), "FAKE_PROJ")
    }

    func testAnimatorJobRendersCutawayAndOverlay() throws {
        let dir = temp("anim-render")
        let stubCLI = dir.appendingPathComponent("stub-cli")
        let script = """
        #!/bin/sh
        cmd="$1"; shift
        if [ "$cmd" = "render" ]; then
          fmt=""
          out=""
          while [ $# -gt 0 ]; do
            case "$1" in
              --format) shift; fmt="$1" ;;
              --out) shift; out="$1" ;;
            esac
            shift
          done
          if [ "$fmt" = "h264" ]; then
            printf '\\000\\000\\000\\030ftypmp42\\000\\000\\000\\000' > "$out"
          elif [ "$fmt" = "webm" ]; then
            printf '\\032\\105\\337\\243\\237\\102\\206\\201' > "$out"
          else
            exit 2
          fi
          exit 0
        fi
        if [ "$cmd" = "info" ]; then
          printf '{"version":"1.0","activeComp":{"name":"Card","width":1080,"height":1920,"frameRate":30,"duration":2.0,"layers":[]}}'
          exit 0
        fi
        if [ "$cmd" = "render-frame" ]; then
          out=""
          while [ $# -gt 0 ]; do
            if [ "$1" = "--out" ]; then shift; out="$1"; fi
            shift
          done
          printf '\\211PNG\\015\\012\\032\\012' > "$out"
          exit 0
        fi
        exit 1
        """
        try script.write(to: stubCLI, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: stubCLI.path)

        let projB64 = Data("PROJ".utf8).base64EncodedString()
        let inst = EffectCraftInstallation(appURL: nil, cliURL: stubCLI, appIsBundle: false)

        for (jobId, mode, expectedPath, expectedMime, expectedMagic) in [
            (71, "cutaway", "/api/devices/relay/job/animator-cli/71/file?name=clip.mp4", "video/mp4", Data([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70])),
            (72, "overlay", "/api/devices/relay/job/animator-cli/72/file?name=clip.webm", "video/webm", Data([0x1a, 0x45, 0xdf, 0xa3])),
        ] {
            var uploadedPath: String?
            var uploadedType: String?
            var uploadedBody: Data?
            var postedAnswer: [String: Any]?

            let site = FakeSite()
            site.answer = { req in
                if req.method == "GET", req.path == "/api/devices/relay/job/animator-cli/\(jobId)" {
                    return (200, #"{"projectBase64":"\#(projB64)"}"#)
                }
                if req.method == "POST", req.path.hasPrefix("/api/devices/relay/job/animator-cli/\(jobId)/file") {
                    uploadedPath = req.path
                    uploadedType = req.headers["content-type"]
                    uploadedBody = req.body
                    return (200, #"{"ok":true}"#)
                }
                if req.method == "POST", req.path == "/api/devices/relay/job/animator-cli/\(jobId)" {
                    postedAnswer = (try? JSONSerialization.jsonObject(with: req.body)) as? [String: Any]
                    return (200, #"{"ok":true}"#)
                }
                return (404, #"{"error":"unexpected"}"#)
            }

            let step = EditorJob(
                id: jobId,
                kind: animatorCliKind,
                options: ["op": "render", "animId": "a-\(mode)", "payload": #"{"mode":"\#(mode)"}"#]
            )
            let job = AnimatorJob(api: DeviceAPI(base: site.url, token: token), step: step, work: dir, installation: inst)
            let result = job.run()
            guard case .done = result.end else {
                return XCTFail("Expected .done for \(mode), got \(result.end)")
            }
            XCTAssertEqual(uploadedPath, expectedPath)
            XCTAssertEqual(uploadedType, expectedMime)
            XCTAssertEqual(uploadedBody?.prefix(expectedMagic.count), expectedMagic)
            XCTAssertNotNil(postedAnswer?["info"])
            XCTAssertGreaterThan(postedAnswer?["bytes"] as? Int ?? 0, 0)
        }
    }

    func testAnimatorJobPatchesAndDrainsVerboseOutput() throws {
        let dir = temp("anim-patch")
        let stubCLI = dir.appendingPathComponent("stub-cli")
        // `set` writes >2.5 MB to stderr (larger than maxOutputBytes = 2 MB) to prove runProcess drains pipes to EOF without deadlocking.
        let script = """
        #!/bin/sh
        cmd="$1"; shift
        if [ "$cmd" = "set" ]; then
          proj=""
          while [ $# -gt 0 ]; do
            if [ "$1" = "--project" ]; then shift; proj="$1"; fi
            shift
          done
          dd if=/dev/zero bs=65536 count=42 2>/dev/null | tr '\\0' 'x' >&2
          printf 'PATCHED_PROJ' > "$proj"
          printf '{"ok":true}'
          exit 0
        fi
        if [ "$cmd" = "info" ]; then
          printf '{"version":"1.0","activeComp":{"name":"Patched","width":1080,"height":1920,"frameRate":30,"duration":2.0,"layers":[]}}'
          exit 0
        fi
        exit 1
        """
        try script.write(to: stubCLI, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: stubCLI.path)

        let projB64 = Data("ORIG_PROJ".utf8).base64EncodedString()
        var postedAnswer: [String: Any]?
        let site = FakeSite()
        site.answer = { req in
            if req.method == "GET", req.path == "/api/devices/relay/job/animator-cli/81" {
                return (200, #"{"projectBase64":"\#(projB64)"}"#)
            }
            if req.method == "POST", req.path == "/api/devices/relay/job/animator-cli/81" {
                postedAnswer = (try? JSONSerialization.jsonObject(with: req.body)) as? [String: Any]
                return (200, #"{"ok":true}"#)
            }
            return (404, #"{"error":"unexpected"}"#)
        }

        let step = EditorJob(
            id: 81,
            kind: animatorCliKind,
            options: [
                "op": "patch",
                "animId": "p1",
                "payload": #"{"edits":[{"layer":"Title","prop":"Opacity","value":80}]}"#,
            ]
        )
        let inst = EffectCraftInstallation(appURL: nil, cliURL: stubCLI, appIsBundle: false)
        let job = AnimatorJob(api: DeviceAPI(base: site.url, token: token), step: step, work: dir, installation: inst)
        let result = job.run()

        guard case .done = result.end else {
            return XCTFail("Expected .done, got \(result.end)")
        }
        XCTAssertEqual(postedAnswer?["applied"] as? [String], ["Title.Opacity"])
        let outB64 = postedAnswer?["projectBase64"] as? String ?? ""
        XCTAssertEqual(String(decoding: Data(base64Encoded: outB64) ?? Data(), as: UTF8.self), "PATCHED_PROJ")
    }

    func testAnimatorJobPreviewFallsBackWhenTimesAllNegative() throws {
        let dir = temp("anim-preview-neg")
        let stubCLI = dir.appendingPathComponent("stub-cli")
        let script = """
        #!/bin/sh
        cmd="$1"; shift
        if [ "$cmd" = "info" ]; then
          printf '{"version":"1.0","activeComp":{"name":"Card","width":1080,"height":1920,"frameRate":30,"duration":2.0,"layers":[]}}'
          exit 0
        fi
        if [ "$cmd" = "render-frame" ]; then
          out=""
          while [ $# -gt 0 ]; do
            if [ "$1" = "--out" ]; then shift; out="$1"; fi
            shift
          done
          printf '\\211PNG\\015\\012\\032\\012' > "$out"
          exit 0
        fi
        exit 1
        """
        try script.write(to: stubCLI, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: stubCLI.path)

        let projB64 = Data("PROJ".utf8).base64EncodedString()
        var postedAnswer: [String: Any]?
        let site = FakeSite()
        site.answer = { req in
            if req.method == "GET", req.path == "/api/devices/relay/job/animator-cli/91" {
                return (200, #"{"projectBase64":"\#(projB64)"}"#)
            }
            if req.method == "POST", req.path == "/api/devices/relay/job/animator-cli/91" {
                postedAnswer = (try? JSONSerialization.jsonObject(with: req.body)) as? [String: Any]
                return (200, #"{"ok":true}"#)
            }
            return (404, #"{"error":"unexpected"}"#)
        }

        let step = EditorJob(
            id: 91,
            kind: animatorCliKind,
            options: ["op": "preview", "animId": "neg1", "payload": #"{"times":[-1,-0.5],"maxSide":640,"transparent":true}"#]
        )
        let inst = EffectCraftInstallation(appURL: nil, cliURL: stubCLI, appIsBundle: false)
        let job = AnimatorJob(api: DeviceAPI(base: site.url, token: token), step: step, work: dir, installation: inst)
        let result = job.run()

        guard case .done = result.end else {
            return XCTFail("Expected .done, got \(result.end)")
        }
        let frames = postedAnswer?["frames"] as? [[String: Any]] ?? []
        XCTAssertEqual(frames.count, 3)
        let stills = postedAnswer?["stills"] as? [String: String] ?? [:]
        XCTAssertEqual(stills.count, 3)
    }
}
