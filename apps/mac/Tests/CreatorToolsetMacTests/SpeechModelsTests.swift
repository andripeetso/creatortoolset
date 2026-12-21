import XCTest
@testable import CreatorToolsetMac

/// This Mac as one of the person's speech computers: transcript steps, the models it says it has, and dictation
/// through the server's engine.
final class SpeechModelsTests: XCTestCase {
    // MARK: the audio and the words

    func testTheServersWAVIsReadWhereverItsDataChunkIs() throws {
        let samples: [Float] = [0, 0.5, -0.5, 0.25]
        var wav = WAVWriter.data(samples: samples, sampleRate: 16000)
        // a LIST chunk (odd length, so padded) between fmt and data, as ffmpeg writes one
        let list = Data("LIST".utf8) + Data([3, 0, 0, 0]) + Data("abc".utf8) + Data([0])
        wav.insert(contentsOf: list, at: 36)
        let read = try WAVReader.samples(wav)
        XCTAssertEqual(read.count, 4)
        for (a, b) in zip(read, samples) { XCTAssertEqual(a, b, accuracy: 0.001) }
        XCTAssertThrowsError(try WAVReader.samples(WAVWriter.data(samples: samples, sampleRate: 44100)))
        XCTAssertThrowsError(try WAVReader.samples(Data("Tiny Acrobatics".utf8)))
    }

    func testWordsAreSentAsTheServerTakesThem() {
        let body = TranscribeJob.body([
            HeardWord(text: " Hello", start: -0.1, end: 0.4),
            HeardWord(text: "[MUSIC]", start: 0.4, end: 0.9),
            HeardWord(text: "there", start: 1.2, end: 1.0),
            HeardWord(text: "never", start: .nan, end: 2),
        ], language: "et")
        XCTAssertEqual(body["language"] as? String, "et")
        XCTAssertEqual(body["words"] as? NSArray, [
            ["text": "Hello", "start": 0.0, "end": 0.4],
            ["text": "there", "start": 1.2, "end": 1.2],
        ])
        XCTAssertNotNil(try? JSONSerialization.data(withJSONObject: body))
        XCTAssertTrue(TranscribeJob.body([], language: "<|et|>")["language"] is NSNull)
    }

    // MARK: the step, against a stand-in server

    private func runner(_ site: FakeSite, speech: SpeechLink) -> RelayRunner {
        let dir = testFolder("speech")
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }
        return RelayRunner(base: site.url, token: "ctd_test-token", work: dir.appendingPathComponent("relay"), home: dir, speech: speech, onStatus: { _ in }, onRevoked: {})
    }

    private func offMain(_ work: @escaping () -> Void) async {
        await withCheckedContinuation { c in DispatchQueue.global().async { work(); c.resume() } }
    }

    private final class Seen: @unchecked Sendable {
        var wanted: [[String]] = []
        var heard: [(String, [String], Int, Bool)] = []
    }

    private func link(_ seen: Seen, words: [HeardWord] = [HeardWord(text: "Hi", start: 0.1, end: 0.3)], fail: String? = nil) -> SpeechLink {
        SpeechLink(
            claim: { ["models": ["whisper-base.en"], "getting": [], "asked": ["whisper-base.en"]] },
            answered: { _, wanted in seen.wanted.append(wanted); return false },
            transcribe: { model, languages, samples, soon in
                seen.heard.append((model, languages, samples.count, soon))
                if let fail { throw TranscribeRefused(why: fail) }
                return (words, "en")
            })
    }

    func testATranscriptIsClaimedWithTheModelsHeardAndItsWordsSent() async throws {
        let site = FakeSite()
        let wav = WAVWriter.data(samples: [Float](repeating: 0.1, count: 1600), sampleRate: 16000)
        site.answer = { request in
            if request.path.hasSuffix("/editor/claim") {
                return (200, #"{"job":{"id":5,"kind":"transcribe","editId":"","variant":"","model":"whisper-base.en","languages":["en"]},"models":["whisper-base.en"]}"#)
            }
            return (200, #"{"ok":true}"#)
        }
        site.bytes = { $0.method == "GET" && $0.path == "/api/devices/relay/transcribe/5" ? wav : nil }
        let seen = Seen()
        let runner = runner(site, speech: link(seen))
        XCTAssertEqual(runner.editorKinds(now: 0), ["cards-draw", "cutout", "split", "faceblur-intake", "folder-list", "folder-import", "folder-browse", "helper-check", "copy", "lookaway", "transcribe"])
        let step = try XCTUnwrap(runner.claimStep(now: 1000))
        XCTAssertEqual(step, EditorJob(id: 5, kind: "transcribe", model: "whisper-base.en", languages: ["en"]))
        let claim = try XCTUnwrap(JSONSerialization.jsonObject(with: site.requests[0].body) as? NSDictionary)
        XCTAssertEqual(claim, ["kinds": ["cards-draw", "cutout", "split", "faceblur-intake", "folder-list", "folder-import", "folder-browse", "helper-check", "copy", "lookaway", "transcribe"], "models": ["whisper-base.en"], "getting": [], "asked": ["whisper-base.en"]])
        XCTAssertEqual(seen.wanted, [["whisper-base.en"]])
        await offMain { runner.runSteps(step) }
        XCTAssertEqual(site.requests.map { "\($0.method) \($0.path)" },
                       ["POST /api/devices/relay/editor/claim", "GET /api/devices/relay/transcribe/5", "POST /api/devices/relay/transcribe/5"])
        XCTAssertEqual(seen.heard.first?.0, "whisper-base.en")
        XCTAssertEqual(seen.heard.first?.1, ["en"])
        XCTAssertEqual(seen.heard.first?.2, 1600)
        XCTAssertEqual(seen.heard.first?.3, false)   // a library transcript: its own model, loaded for it
        let sent = try XCTUnwrap(JSONSerialization.jsonObject(with: site.requests[2].body) as? NSDictionary)
        XCTAssertEqual(sent, ["words": [["text": "Hi", "start": 0.1, "end": 0.3]], "language": "en"])
    }

    func testAMicRecordingIsMarkedSoonSoOnlyALoadedModelHearsIt() async throws {
        let data = Data(#"{"job":{"id":9,"kind":"transcribe","editId":"","variant":"","model":"whisper-large-v3-turbo","languages":[],"soon":true}}"#.utf8)
        XCTAssertEqual(EditorJob(claim: data), EditorJob(id: 9, kind: "transcribe", model: "whisper-large-v3-turbo", languages: [], soon: true))
        // a model this Mac has but has not loaded: refused at once, so the server goes on another way within its wait.
        // Off the main thread, as the relay runs it (it waits there for dictation's answer from the main actor).
        let start = Date()
        let result = await Task.detached { Result { try SpeechModels.transcript(model: "whisper-base.en", languages: [], samples: [0.1, 0.2], soon: true) } }.value
        guard case .failure(let error) = result else { return XCTFail("heard with no loaded model") }
        XCTAssertTrue(error is TranscribeRefused, "\(error)")
        XCTAssertLessThan(Date().timeIntervalSince(start), 2)
    }

    func testATranscriptThatCannotBeMadeOrIsRefusedIsFailedNeverLeftWaiting() async throws {
        for (fail, postStatus, why) in [("This Mac does not have Whisper Small.", 200, "This Mac does not have Whisper Small."),
                                         (nil, 400, "The server refused the words (HTTP 400).")] {
            let site = FakeSite()
            let wav = WAVWriter.data(samples: [0.1, 0.2], sampleRate: 16000)
            site.answer = { request in
                if request.path.hasSuffix("/editor/claim") { return (200, #"{"job":{"id":5,"kind":"transcribe","model":"whisper-small"}}"#) }
                if request.method == "POST", request.path == "/api/devices/relay/transcribe/5" { return (postStatus, #"{"error":"no"}"#) }
                return (200, #"{"ok":true}"#)
            }
            site.bytes = { $0.method == "GET" ? wav : nil }
            let runner = runner(site, speech: link(Seen(), fail: fail))
            let step = try XCTUnwrap(runner.claimStep(now: 1000))
            await offMain { runner.runSteps(step) }
            let last = try XCTUnwrap(site.requests.last)
            XCTAssertEqual(last.path, "/api/devices/relay/transcribe/5/fail")
            XCTAssertEqual((try? JSONSerialization.jsonObject(with: last.body)) as? NSDictionary, ["error": why])
        }
    }

    func testAClaimOfItsOwnSaysWhatItHasAndLeavesTheHintsAlone() throws {
        let site = FakeSite()
        site.answer = { _ in (200, #"{"job":null,"models":["whisper-large-v3-turbo"]}"#) }
        let seen = Seen()
        let runner = runner(site, speech: link(seen))
        XCTAssertNil(runner.claimStep(now: 1000, hinted: false))
        XCTAssertEqual(seen.wanted, [["whisper-large-v3-turbo"]])
        XCTAssertNotNil(runner.editorKinds(now: 1001), "a claim of its own never quiets the poll")
        // an older server says nothing of models: nothing here is touched
        site.answer = { _ in (200, #"{"job":null}"#) }
        XCTAssertNil(runner.claimStep(now: 1000, hinted: false))
        XCTAssertEqual(seen.wanted.count, 1)
    }

    // MARK: the earlier app's folder

    func testAModelInTheEarlierAppsFolderIsSetAsideNeverDeletedAndComesBackWithNoDownload() throws {
        let earlier = testFolder("earlier")
        defer { try? FileManager.default.removeItem(at: earlier) }
        let variant = "openai_whisper-tiny-test"
        let folder = ModelFiles.folder(variant, in: earlier)
        for name in ["AudioEncoder.mlmodelc", "TextDecoder.mlmodelc", "MelSpectrogram.mlmodelc"] {
            try FileManager.default.createDirectory(at: folder.appendingPathComponent(name), withIntermediateDirectories: true)
        }
        defer { _ = SpeechModels.restore(variant, earlier: earlier) }
        SpeechModels.setAside(variant, earlier: earlier)
        XCTAssertTrue(SpeechModels.isSetAside(variant))
        XCTAssertTrue(ModelFiles.isComplete(folder), "its files stay")
        XCTAssertTrue(SpeechModels.restore(variant, earlier: earlier))
        XCTAssertFalse(SpeechModels.isSetAside(variant))
        XCTAssertFalse(SpeechModels.restore(variant, earlier: earlier), "only one set aside comes back")
    }

    // MARK: what the owner wants on this Mac

    // 33: every signed-in server's wishes count; a model goes only when none of them wants it
    func testAModelGoesOnlyWhenNoSignedInServerWantsIt() {
        let held = ["whisper-small", "whisper-base.en"]
        let signedIn: (String) -> Bool = { $0 != "gone.example.com" }
        var wants = ["a.example.com": ["whisper-small"], "b.example.com": ["whisper-base.en"]]
        var p = SpeechModels.plan(wanted: SpeechModels.union(wants, signedIn: signedIn), held: held, downloading: nil, queue: [], failed: [:], now: Date())
        XCTAssertEqual(p.remove, [])
        wants["a.example.com"] = []
        p = SpeechModels.plan(wanted: SpeechModels.union(wants, signedIn: signedIn), held: held, downloading: nil, queue: [], failed: [:], now: Date())
        XCTAssertEqual(p.remove, ["whisper-small"])
        // a server this Mac left keeps nothing
        wants["gone.example.com"] = ["whisper-small"]
        XCTAssertEqual(SpeechModels.union(wants, signedIn: signedIn), ["whisper-base.en"])
    }

    func testTheOwnersWishesAreDoneOneDownloadAtATimeAndAFailedOneWaits() {
        let now = Date()
        let at = Date(timeIntervalSince1970: 0)
        // wanted and missing: queued; here and not wanted: removed; one downloading is left alone
        var p = SpeechModels.plan(wanted: ["whisper-small", "whisper-base.en"], held: ["whisper-large-v3-turbo", "whisper-base.en"],
                                  downloading: nil, queue: [], failed: [:], now: now)
        XCTAssertEqual(p.remove, ["whisper-large-v3-turbo"])
        XCTAssertEqual(p.queue, ["whisper-small"])
        p = SpeechModels.plan(wanted: [], held: ["whisper-small"], downloading: "whisper-small", queue: ["whisper-base.en"], failed: ["whisper-small.en": at], now: now)
        XCTAssertEqual(p.remove, [], "a download in progress is not removed under itself")
        XCTAssertEqual(p.queue, [], "a wish taken back leaves the queue")
        XCTAssertTrue(p.failed.isEmpty)
        // a failed download is tried again only after `retry`; ids this Mac doesn't run are left alone
        let failed = ["whisper-small": now.addingTimeInterval(-60)]
        p = SpeechModels.plan(wanted: ["whisper-small", "whisper-large-v3"], held: [], downloading: nil, queue: [], failed: failed, now: now)
        XCTAssertEqual(p.queue, [])
        XCTAssertEqual(p.failed, failed)
        p = SpeechModels.plan(wanted: ["whisper-small"], held: [], downloading: nil, queue: [], failed: failed, now: now.addingTimeInterval(SpeechModels.retry))
        XCTAssertEqual(p.queue, ["whisper-small"])
        XCTAssertTrue(p.failed.isEmpty)
    }

    // MARK: the earlier dictation app

    private final class Pasted: Delivering {
        var texts: [String] = []
        func deliver(_ text: String, focusAtStart: FocusSnapshot?) throws { texts.append(text) }
    }

    @MainActor
    func testNothingIsPastedWhileTheEarlierAppIsOpen() {
        let pasted = Pasted()
        var open = true
        let delivery = UnlessEarlierApp(pasted, running: { open })
        XCTAssertThrowsError(try delivery.deliver("hi", focusAtStart: nil)) { XCTAssertTrue($0 is EarlierAppOpen) }
        open = false
        XCTAssertNoThrow(try delivery.deliver("hi", focusAtStart: nil))
        XCTAssertEqual(pasted.texts, ["hi"])
    }

    func testWhileTheEarlierDictationAppRunsNothingHereListens() throws {
        XCTAssertTrue(EarlierDictationApp.listens(on: true, earlierRunning: false))
        XCTAssertFalse(EarlierDictationApp.listens(on: true, earlierRunning: true), "no keys, nothing pasted")
        XCTAssertFalse(EarlierDictationApp.listens(on: false, earlierRunning: false))
        XCTAssertTrue(EarlierDictationApp.running(among: ["com.apple.finder", nil, EarlierDictationApp.bundleID]))
        XCTAssertFalse(EarlierDictationApp.running(among: ["com.apple.finder", nil]))
        // the id is the app's own, where it is installed
        let plist = URL(fileURLWithPath: "/Applications/Parrot.app/Contents/Info.plist")
        guard let info = NSDictionary(contentsOf: plist) else { throw XCTSkip("the earlier app isn't installed here") }
        XCTAssertEqual(info["CFBundleIdentifier"] as? String, EarlierDictationApp.bundleID)
    }

    // MARK: dictation through the server

    func testTheServersAnswerIsTheWordsOrWhatToSay() throws {
        XCTAssertEqual(try ServerTranscriber.transcript(status: 200, data: Data(#"{"text":" Hi there ","language":"en","engine":"deepgram"}"#.utf8)), Transcript(text: "Hi there", source: "Deepgram"))
        let needs = Data(#"{"error":"Needs an OpenAI key","code":"NEEDS_KEY"}"#.utf8)
        XCTAssertThrowsError(try ServerTranscriber.transcript(status: 402, data: needs)) {
            XCTAssertEqual($0 as? ServerDictationError, ServerDictationError(userMessage: "Needs an OpenAI key"))
        }
        let odd = Data(#"{"error":"Add your Deepgram (or OpenAI) key in Settings → API keys","code":"NEEDS_KEY"}"#.utf8)
        XCTAssertThrowsError(try ServerTranscriber.transcript(status: 402, data: odd)) {
            XCTAssertEqual(($0 as? ServerDictationError)?.userMessage, "Needs a Deepgram key")
        }
        XCTAssertThrowsError(try ServerTranscriber.transcript(status: 502, data: Data("<html>".utf8))) {
            XCTAssertEqual(($0 as? ServerDictationError)?.userMessage, "Your server couldn't write it down (HTTP 502)")
        }
        // the wait is the recording's own length, with a floor for a short one
        XCTAssertEqual(ServerTranscriber.timeout(seconds: 1), 10)
        XCTAssertEqual(ServerTranscriber.timeout(seconds: 20), 20)
    }

    func testAFailedServerDictationSaysWhyAndThatItIsInHistory() {
        let failed = TranscriptionFailed(underlying: ServerDictationError(userMessage: "Needs a Deepgram key"), saved: URL(fileURLWithPath: "/x.wav"))
        XCTAssertEqual(failed.userMessage, "Needs a Deepgram key · saved in History")
        XCTAssertEqual(TranscriptionFailed(underlying: CocoaError(.fileNoSuchFile), saved: nil).userMessage, "Transcription failed")
    }

    func testOnlyAModelCoreMLCannotReadIsDownloadedAgain() {
        // what a broken copy threw on a person's Mac: "Error in reading the MIL network."
        XCTAssertTrue(WhisperKitTranscriber.isUnreadable(NSError(domain: "com.apple.CoreML", code: 3)))
        XCTAssertFalse(WhisperKitTranscriber.isUnreadable(NSError(domain: "com.apple.CoreML", code: 0)))
        XCTAssertFalse(WhisperKitTranscriber.isUnreadable(URLError(.timedOut)))
        // once per model for the whole run, however many transcribers ask
        let variant = "test-\(UUID())"
        XCTAssertTrue(WhisperKitTranscriber.mayRedownload(variant))
        XCTAssertFalse(WhisperKitTranscriber.mayRedownload(variant))
    }

    func testTheEngineIsKeptOnThisMac() {
        let d = UserDefaults(suiteName: "speech-models-test")!
        defer { d.removePersistentDomain(forName: "speech-models-test") }
        XCTAssertEqual(DictationPrefs.load(d).engine, .thisMac)
        var p = DictationPrefs.load(d)
        p.engine = .server
        p.save(d)
        XCTAssertEqual(DictationPrefs.load(d).engine, .server)
    }

    /// The real model on a real recording, by hand only: `SPEECH_LIVE_WAV=<a 16 kHz wav over 30 s> swift test --filter
    /// SpeechModelsTests`. Needs Whisper Base (English) already on this Mac; it never downloads one.
    func testWordTimesRunOnAcrossWindows() throws {
        guard let path = ProcessInfo.processInfo.environment["SPEECH_LIVE_WAV"] else { throw XCTSkip("by hand only") }
        let samples = try AudioFileLoader.load(url: URL(fileURLWithPath: path))
        XCTAssertGreaterThan(samples.count, 16000 * 31)
        let heard = try SpeechModels.transcript(model: "whisper-base.en", languages: [], samples: samples)
        let words = try XCTUnwrap(heard.words as [HeardWord]?)
        XCTAssertGreaterThan(words.last?.start ?? 0, 30, "times count from the recording's start, past the first window")
        XCTAssertEqual(words.map(\.start), words.map(\.start).sorted())
    }

    // MARK: immediate download cancellation (Marker 4)

    func testCancellingAWishPlansImmediateDownloadCancellationUnlessKept() {
        let now = Date()
        // withdrawn wish cancels the active download right away
        var p = SpeechModels.plan(wanted: [], held: [], downloading: "whisper-small", queue: [], failed: [:], now: now)
        XCTAssertEqual(p.cancel, "whisper-small")
        XCTAssertEqual(p.remove, [])
        // still wanted: never cancelled
        p = SpeechModels.plan(wanted: ["whisper-small"], held: [], downloading: "whisper-small", queue: [], failed: [:], now: now)
        XCTAssertNil(p.cancel)
        // protected by keep (setup page or asked locally): never cancelled
        p = SpeechModels.plan(wanted: [], held: [], downloading: "whisper-small", queue: [], failed: [:], now: now, keep: ["whisper-small"])
        XCTAssertNil(p.cancel)
    }

    @MainActor
    func testWithdrawingServerWishCancelsActiveDownloadAndCleansPartialFiles() async throws {
        let dir = testFolder("cancel-download")
        let host = "cancel-test-\(UUID().uuidString).example.com"
        let dictation = Dictation.shared
        let models = SpeechModels.shared
        let prevBase = dictation.modelBase
        let prevOnDisk = dictation.isModelOnDisk
        let prevDownload = dictation.downloadModel
        let prevSignedIn = models.signedIn
        let prevWants = UserDefaults.standard.dictionary(forKey: "dictation.wants")
        defer {
            dictation.cancelDownload("whisper-small", why: "test teardown")
            dictation.modelBase = prevBase
            dictation.isModelOnDisk = prevOnDisk
            dictation.downloadModel = prevDownload
            models.signedIn = prevSignedIn
            if let prevWants { UserDefaults.standard.set(prevWants, forKey: "dictation.wants") }
            else { UserDefaults.standard.removeObject(forKey: "dictation.wants") }
            try? FileManager.default.removeItem(at: dir)
        }

        let started = expectation(description: "download started")
        let cancelled = expectation(description: "download task cancelled")
        dictation.modelBase = dir
        dictation.isModelOnDisk = { _ in false }
        dictation.downloadModel = { model, base, _ in
            let partialDir = ModelFiles.folder(model.whisperKitID!, in: base)
            try FileManager.default.createDirectory(at: partialDir, withIntermediateDirectories: true)
            try Data("partial".utf8).write(to: partialDir.appendingPathComponent("AudioEncoder.mlmodelc"))
            started.fulfill()
            do {
                try await Task.sleep(for: .seconds(30))
            } catch is CancellationError {
                cancelled.fulfill()
                throw CancellationError()
            }
        }
        models.signedIn = { $0 == host }

        // Start download via server wish
        _ = models.want(["whisper-small"], from: host)
        await fulfillment(of: [started], timeout: 3)
        XCTAssertEqual(dictation.download?.id, "whisper-small")
        let partialFolder = ModelFiles.folder("openai_whisper-small", in: dir)
        XCTAssertTrue(FileManager.default.fileExists(atPath: partialFolder.path))

        // Withdraw server wish -> active download cancelled immediately and partial files removed
        let changed = models.want([], from: host)
        XCTAssertTrue(changed)
        XCTAssertNil(dictation.download)
        await fulfillment(of: [cancelled], timeout: 3)
        XCTAssertFalse(FileManager.default.fileExists(atPath: partialFolder.path))
    }

    // MARK: dedicated TranscribeJob heartbeat (Marker 5)

    func testTranscribeJobSendsDedicatedHeartbeatAndStopsOnLostLease() async {
        let wav = WAVWriter.data(samples: [Float](repeating: 0.1, count: 1600), sampleRate: 16000)

        // 1. Happy path: beats run while transcribing and job completes
        let okSite = FakeSite()
        okSite.answer = { _ in (200, #"{"ok":true}"#) }
        okSite.bytes = { $0.method == "GET" && $0.path == "/api/devices/relay/transcribe/11" ? wav : nil }
        let slowSpeech = SpeechLink(
            claim: { [:] },
            answered: { _, _ in false },
            transcribe: { _, _, _, _ in
                Thread.sleep(forTimeInterval: 0.18)
                return ([HeardWord(text: "Done", start: 0.0, end: 0.2)], "en")
            }
        )
        let okJob = TranscribeJob(
            api: DeviceAPI(base: okSite.url, token: "ctd_test"),
            step: EditorJob(id: 11, kind: transcribeKind, model: "whisper-base.en"),
            speech: slowSpeech,
            ffmpeg: nil,
            beatEvery: 0.05
        )
        let okResult = await Task.detached { okJob.run() }.value
        XCTAssertEqual(okResult.end, .done)
        let beats = okSite.requests.filter { $0.method == "POST" && $0.path == "/api/devices/relay/transcribe/11/beat" }
        XCTAssertGreaterThanOrEqual(beats.count, 2, "expected dedicated heartbeat calls while transcribing")

        // 2. Lost lease (beat returns ok: false): job returns .gone and does not POST words
        let lostSite = FakeSite()
        lostSite.answer = { req in
            if req.path.hasSuffix("/beat") { return (200, #"{"ok":false}"#) }
            return (200, #"{"ok":true}"#)
        }
        lostSite.bytes = { $0.method == "GET" && $0.path == "/api/devices/relay/transcribe/12" ? wav : nil }
        let lostJob = TranscribeJob(
            api: DeviceAPI(base: lostSite.url, token: "ctd_test"),
            step: EditorJob(id: 12, kind: transcribeKind, model: "whisper-base.en"),
            speech: slowSpeech,
            ffmpeg: nil,
            beatEvery: 0.04
        )
        let lostResult = await Task.detached { lostJob.run() }.value
        XCTAssertEqual(lostResult.end, .gone)
        XCTAssertFalse(lostSite.requests.contains { $0.method == "POST" && $0.path == "/api/devices/relay/transcribe/12" })
    }

    func testTranscribeJobHeartbeatFallsBackToEditorBeatOn404() async {
        let wav = WAVWriter.data(samples: [Float](repeating: 0.1, count: 1600), sampleRate: 16000)
        let site = FakeSite()
        site.answer = { req in
            if req.path == "/api/devices/relay/transcribe/13/beat" { return (404, #"{"error":"not found"}"#) }
            if req.path == TranscribeJob.fallbackBeatPath { return (200, #"{"ok":false}"#) }
            return (200, #"{"ok":true}"#)
        }
        site.bytes = { $0.method == "GET" && $0.path == "/api/devices/relay/transcribe/13" ? wav : nil }
        let speech = SpeechLink(
            claim: { [:] },
            answered: { _, _ in false },
            transcribe: { _, _, _, _ in
                Thread.sleep(forTimeInterval: 0.18)
                return ([HeardWord(text: "Hi", start: 0.0, end: 0.2)], "en")
            }
        )
        let job = TranscribeJob(
            api: DeviceAPI(base: site.url, token: "ctd_test"),
            step: EditorJob(id: 13, kind: transcribeKind, model: "whisper-base.en"),
            speech: speech,
            ffmpeg: nil,
            beatEvery: 0.05
        )
        let result = await Task.detached { job.run() }.value
        XCTAssertEqual(result.end, .done)
        let directBeats = site.requests.filter { $0.path == "/api/devices/relay/transcribe/13/beat" }
        let fallbackBeats = site.requests.filter { $0.path == TranscribeJob.fallbackBeatPath }
        XCTAssertEqual(directBeats.count, 1, "only probes /transcribe/:id/beat once before switching to fallback")
        XCTAssertGreaterThanOrEqual(fallbackBeats.count, 2, "keeps beating via fallback path without losing lease")
    }

    // MARK: memory-pressure-aware pipeline sharing (Marker 6)

    func testShouldSharePipelineDecidesByPressurePhysicalAndAvailableMemory() {
        let gib: UInt64 = 1_073_741_824
        XCTAssertTrue(SpeechModels.shouldSharePipeline(modelSizeMB: 145, physicalMemoryBytes: 64 * gib, availableMemoryBytes: 40 * gib, underMemoryPressure: true))
        XCTAssertTrue(SpeechModels.shouldSharePipeline(modelSizeMB: 145, physicalMemoryBytes: 8 * gib, availableMemoryBytes: 4 * gib, underMemoryPressure: false))
        XCTAssertTrue(SpeechModels.shouldSharePipeline(modelSizeMB: 626, physicalMemoryBytes: 16 * gib, availableMemoryBytes: 10 * gib, underMemoryPressure: false))
        XCTAssertFalse(SpeechModels.shouldSharePipeline(modelSizeMB: 145, physicalMemoryBytes: 16 * gib, availableMemoryBytes: 8 * gib, underMemoryPressure: false))
        XCTAssertFalse(SpeechModels.shouldSharePipeline(modelSizeMB: 1620, physicalMemoryBytes: 32 * gib, availableMemoryBytes: 16 * gib, underMemoryPressure: false))
        XCTAssertTrue(SpeechModels.shouldSharePipeline(modelSizeMB: 1620, physicalMemoryBytes: 32 * gib, availableMemoryBytes: 4 * gib, underMemoryPressure: false))
    }

    private actor MockWordTranscriber: WordTranscriber {
        let modelID: String
        nonisolated let onDisk = true
        var events: [String] = []
        var chunkCount = 0
        var chunkLanguages: [[String]] = []
        var unloaded = false
        private let delayNs: UInt64
        private let onFirstChunk: (@Sendable () -> Void)?

        init(modelID: String, delayMs: UInt64 = 0, onFirstChunk: (@Sendable () -> Void)? = nil) {
            self.modelID = modelID
            self.delayNs = delayMs * 1_000_000
            self.onFirstChunk = onFirstChunk
        }

        func loaded() async -> Bool { !unloaded }
        func load() async throws {}
        func unload() async { unloaded = true }

        func transcribe(_ audio: [Float], context: TranscriptionContext) async throws -> Transcript {
            events.append("dictation")
            return Transcript(text: "dictated", timings: TranscriberTimings())
        }

        func words(_ audio: [Float], languages: [String]) async throws -> (words: [HeardWord], language: String?) {
            chunkCount += 1
            let n = chunkCount
            chunkLanguages.append(languages)
            events.append("chunk-\(n)")
            if n == 1 { onFirstChunk?() }
            if delayNs > 0 { try? await Task.sleep(nanoseconds: delayNs) }
            let dur = Double(audio.count) / 16_000.0
            return ([HeardWord(text: "w\(n)", start: 0.1, end: min(dur, 0.2))], "en")
        }
    }

    func testSharedPipelineSplitsAtQuietBoundariesOffsetsTimestampsAndYieldsForDictation() async throws {
        // 3 seconds of loud audio with a clear quiet gap around 1.05 s and 2.05 s
        var samples = [Float](repeating: 0.5, count: 48_000)
        for i in 16_600..<17_400 { samples[i] = 0.0 }
        for i in 32_600..<33_400 { samples[i] = 0.0 }

        let cut = SpeechModels.splitPoint(in: samples, near: 16_000, search: 2_000, window: 400)
        XCTAssertTrue((16_600...17_400).contains(cut), "splitPoint \(cut) should land in the quiet gap")

        let dictationSignal = DispatchSemaphore(value: 0)
        let warm = MockWordTranscriber(modelID: "whisper-small", delayMs: 25, onFirstChunk: { dictationSignal.signal() })
        let dedicatedCreated = LockedFlag()
        let model = try XCTUnwrap(ModelRegistry.find("whisper-small"))

        let dictationTask = Task {
            dictationSignal.wait()
            return try await warm.transcribe([0.1, 0.2], context: TranscriptionContext())
        }

        let result = try await SpeechModels.runTranscript(
            model: model,
            languages: ["en", "et"],
            samples: samples,
            soon: false,
            chunkSamples: 16_000,
            shouldShare: true,
            loadedTranscriber: { warm },
            makeDedicated: {
                dedicatedCreated.set()
                return MockWordTranscriber(modelID: "whisper-small")
            }
        )
        _ = try await dictationTask.value

        XCTAssertFalse(dedicatedCreated.value, "should reuse dictation's loaded pipeline instead of loading a second copy")
        let warmUnloaded = await warm.unloaded
        XCTAssertFalse(warmUnloaded, "must never unload dictation's shared transcriber")
        XCTAssertEqual(result.language, "en")
        XCTAssertEqual(result.words.count, 3)
        XCTAssertGreaterThan(result.words[1].start, 1.0, "second chunk word timestamps must be offset by chunk start time")
        XCTAssertGreaterThan(result.words[2].start, 2.0, "third chunk word timestamps must be offset by chunk start time")
        let langs = await warm.chunkLanguages
        XCTAssertEqual(langs[0], ["en", "et"])
        XCTAssertEqual(langs[1], ["en"], "subsequent chunks reuse the detected language")
        let events = await warm.events
        XCTAssertTrue(events.contains("dictation"))
        XCTAssertLessThan(events.firstIndex(of: "dictation") ?? Int.max, events.lastIndex(of: "chunk-3") ?? -1,
                          "dictation should interleave between chunks instead of waiting for the full audio")
    }

    func testDedicatedPipelineIsAllocatedWhenHeadroomAllowsAndUnloadedOnMemoryPressure() async throws {
        let model = try XCTUnwrap(ModelRegistry.find("whisper-base.en"))
        let monitor = MemoryPressureMonitor(startSystemSource: false)
        let warm = MockWordTranscriber(modelID: model.id)
        let pressureFired = DispatchSemaphore(value: 0)
        let dedicated = MockWordTranscriber(modelID: model.id, delayMs: 50, onFirstChunk: { pressureFired.signal() })

        let trigger = Task.detached {
            pressureFired.wait()
            monitor.handle(underPressure: true)
        }

        let result = try await SpeechModels.runTranscript(
            model: model,
            languages: ["en"],
            samples: [Float](repeating: 0.1, count: 1600),
            soon: false,
            pressureMonitor: monitor,
            shouldShare: false,
            loadedTranscriber: { warm },
            makeDedicated: { dedicated }
        )
        await trigger.value

        XCTAssertEqual(result.words.count, 1)
        let warmChunks = await warm.chunkCount
        XCTAssertEqual(warmChunks, 0, "dedicated path does not touch dictation's transcriber")
        let dedicatedUnloaded = await dedicated.unloaded
        XCTAssertTrue(dedicatedUnloaded, "dedicated transcriber is unloaded on pressure and completion")
    }

    /// A copy cached under the old name by a build that didn't check sizes is not served when the size is unknown (the
    /// refused download throws instead), and a proxy the server refuses leaves no `.part` behind.
    func testAnUnsizedOldCopyIsNotTrustedAndARefusedProxyLeavesNoPart() async throws {
        let dir = testFolder("speech-proxy-stale")
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }
        let proxies = dir.appendingPathComponent("proxies", isDirectory: true)
        try FileManager.default.createDirectory(at: proxies, withIntermediateDirectories: true)
        let speech = SpeechLink(claim: { [:] }, answered: { _, _ in false }, transcribe: { _, _, _, _ in ([], nil) })
        let stale = proxies.appendingPathComponent("v_stale.mp4")
        try Data(repeating: 1, count: 100).write(to: stale)
        let site = FakeSite()
        site.answer = { _ in (401, "") }
        let job = TranscribeJob(
            api: DeviceAPI(base: site.url, token: "ctd_test"),
            step: EditorJob(id: 25, kind: transcribeKind, options: ["version": "v_stale", "proxy": "0"]),
            speech: speech,
            proxies: proxies,
            granted: [dir.path]
        )
        XCTAssertThrowsError(try job.ownCopy("/api/devices/relay/transcribe/25"))
        XCTAssertFalse(FileManager.default.fileExists(atPath: proxies.appendingPathComponent("v_stale.mp4.part").path))
    }

    /// A verified proxy download leaves one trusted file per version: a size-unknown one drops the old unverified
    /// `version.mp4` (LookAwayJob reads that name here), and a size-known one drops the `.unsized.mp4` of the version.
    func testVerifiedProxyDownloadLeavesOneTrustedFilePerVersion() throws {
        let dir = testFolder("speech-proxy-one-file")
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }
        let proxies = dir.appendingPathComponent("proxies", isDirectory: true)
        try FileManager.default.createDirectory(at: proxies, withIntermediateDirectories: true)
        let payload = Data((0..<2048).map { UInt8(($0 * 5) & 0xFF) })
        let speech = SpeechLink(claim: { [:] }, answered: { _, _ in false }, transcribe: { _, _, _, _ in ([], nil) })
        let site = FakeSite()
        site.answer = { _ in (200, "") }
        site.bytes = { _ in payload }
        let old = proxies.appendingPathComponent("v_one.mp4")
        try Data(payload[..<100]).write(to: old)   // truncated, cached before sizes were checked
        let unsized = TranscribeJob(
            api: DeviceAPI(base: site.url, token: "ctd_test"),
            step: EditorJob(id: 30, kind: transcribeKind, options: ["version": "v_one", "proxy": "0"]),
            speech: speech, proxies: proxies, granted: [dir.path]
        )
        let url = try XCTUnwrap(unsized.ownCopy("/api/devices/relay/transcribe/30"))
        XCTAssertEqual(url.lastPathComponent, "v_one.unsized.mp4")
        XCTAssertEqual(try Data(contentsOf: url), payload)
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: proxies.path).filter { $0.hasPrefix("v_one") }, ["v_one.unsized.mp4"])

        let sized = TranscribeJob(
            api: DeviceAPI(base: site.url, token: "ctd_test"),
            step: EditorJob(id: 31, kind: transcribeKind, options: ["version": "v_one", "proxy": String(payload.count)]),
            speech: speech, proxies: proxies, granted: [dir.path]
        )
        let sizedURL = try XCTUnwrap(sized.ownCopy("/api/devices/relay/transcribe/31"))
        XCTAssertEqual(sizedURL.lastPathComponent, "v_one.mp4")
        XCTAssertEqual(try Data(contentsOf: sizedURL), payload)
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: proxies.path).filter { $0.hasPrefix("v_one") }, ["v_one.mp4"])
    }

    func testProxyCacheRejectsZeroByteFilesInvalid206ContentRangeAndTruncatedBodiesAndCancelsTranscript() async throws {
        let dir = testFolder("speech-proxy-guards")
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }
        let proxies = dir.appendingPathComponent("proxies", isDirectory: true)
        try FileManager.default.createDirectory(at: proxies, withIntermediateDirectories: true)

        let payload = Data((0..<2048).map { UInt8(($0 * 7) & 0xFF) })
        let speech = SpeechLink(claim: { [:] }, answered: { _, _ in false }, transcribe: { _, _, _, _ in ([], nil) })

        // 1. A 0-byte cached proxy file when expected size is unknown (`proxy: "0"`) is evicted and re-downloaded.
        let zeroCached = proxies.appendingPathComponent("v_zero.mp4")
        try Data().write(to: zeroCached)
        let goodSite = FakeSite()
        goodSite.answer = { _ in (200, "") }
        goodSite.bytes = { _ in payload }
        let zeroJob = TranscribeJob(
            api: DeviceAPI(base: goodSite.url, token: "ctd_test"),
            step: EditorJob(id: 21, kind: transcribeKind, options: ["version": "v_zero", "proxy": "0"]),
            speech: speech,
            proxies: proxies,
            granted: [dir.path]
        )
        let refreshedURL = try XCTUnwrap(zeroJob.ownCopy("/api/devices/relay/transcribe/21"))
        XCTAssertEqual(try Data(contentsOf: refreshedURL), payload)
        XCTAssertEqual(goodSite.requests.count, 1)

        // 2. HTTP 206 with missing or mismatched Content-Range discards .part and retries from byte 0 without Range;
        //    if a 206 still lacks a valid Content-Range at offset 0, the download fails rather than caching corrupt bytes.
        let mismatchRetrySite = FakeSite()
        mismatchRetrySite.answer = { req in
            req.headers["range"] != nil ? (206, "") : (200, "")
        }
        mismatchRetrySite.responseHeaders = { req in
            req.headers["range"] != nil ? ["Content-Range": "bytes 0-\(payload.count - 1)/\(payload.count)"] : [:]
        }
        mismatchRetrySite.bytes = { _ in payload }
        try Data(payload[..<512]).write(to: proxies.appendingPathComponent("v_mismatch_retry.mp4.part"))
        let retryJob = TranscribeJob(
            api: DeviceAPI(base: mismatchRetrySite.url, token: "ctd_test"),
            step: EditorJob(id: 22, kind: transcribeKind, options: ["version": "v_mismatch_retry", "proxy": String(payload.count)]),
            speech: speech,
            proxies: proxies,
            granted: [dir.path]
        )
        let retriedURL = try XCTUnwrap(retryJob.ownCopy("/api/devices/relay/transcribe/22"))
        XCTAssertEqual(try Data(contentsOf: retriedURL), payload)
        XCTAssertEqual(mismatchRetrySite.requests.count, 2)
        XCTAssertNotNil(mismatchRetrySite.requests.first?.headers["range"])
        XCTAssertNil(mismatchRetrySite.requests.last?.headers["range"])

        let alwaysBad206 = FakeSite()
        alwaysBad206.answer = { _ in (206, "") }
        alwaysBad206.bytes = { _ in Data(payload[..<512]) }
        let bad206Job = TranscribeJob(
            api: DeviceAPI(base: alwaysBad206.url, token: "ctd_test"),
            step: EditorJob(id: 23, kind: transcribeKind, options: ["version": "v_bad206", "proxy": "0"]),
            speech: speech,
            proxies: proxies,
            granted: [dir.path]
        )
        XCTAssertThrowsError(try bad206Job.ownCopy("/api/devices/relay/transcribe/23"))
        XCTAssertFalse(FileManager.default.fileExists(atPath: proxies.appendingPathComponent("v_bad206.mp4").path))

        // 3. Unknown proxy size (`proxy: "0"`) rejects truncated responses shorter than Content-Length.
        let truncSite = FakeSite()
        truncSite.answer = { _ in (200, "") }
        truncSite.responseHeaders = { _ in ["Content-Length": "\(payload.count)"] }
        truncSite.bytes = { _ in Data(payload[..<400]) }
        let truncJob = TranscribeJob(
            api: DeviceAPI(base: truncSite.url, token: "ctd_test"),
            step: EditorJob(id: 24, kind: transcribeKind, options: ["version": "v_trunc", "proxy": "0"]),
            speech: speech,
            proxies: proxies,
            granted: [dir.path]
        )
        XCTAssertThrowsError(try truncJob.ownCopy("/api/devices/relay/transcribe/24"))
        XCTAssertFalse(FileManager.default.fileExists(atPath: proxies.appendingPathComponent("v_trunc.mp4").path))

        // 4. `runCancellableTranscript` cancels an in-flight detached transcription task as soon as `halt()` turns true.
        let halted = LockedFlag()
        let entered = DispatchSemaphore(value: 0)
        let toggler = Task.detached {
            entered.wait()
            try? await Task.sleep(for: .milliseconds(30))
            halted.set()
        }
        do {
            _ = try await SpeechModels.runCancellableTranscript(halt: { halted.value }) {
                entered.signal()
                try await Task.sleep(for: .seconds(10))
                return ([HeardWord(text: "late", start: 0, end: 1)], "en")
            }
            XCTFail("expected CancellationError")
        } catch is CancellationError {
            // expected
        }
        await toggler.value
    }
}

private final class LockedFlag: @unchecked Sendable {
    private let lock = NSLock()
    private var _value = false
    var value: Bool { lock.lock(); defer { lock.unlock() }; return _value }
    func set() { lock.lock(); _value = true; lock.unlock() }
}

/// The setup page's download leaves no wish behind unless the person pressed Get Started (CT WHIP's ruling, 11-13).
final class SetupPageWishTests: XCTestCase {
    @MainActor
    func testAPageStoppedDownloadIsNotTriedAgainByAClaimOrATimer() {
        let models = SpeechModels.shared
        // a download that failed on its own is reported as getting and tried again after `retry`
        models.finished("whisper-small", ok: false)
        XCTAssertTrue((models.claim()["getting"] as? [String] ?? []).contains("whisper-small"))
        // one the page stopped (Not now) is not: no getting, no retry, no wish of its own in the claim
        models.stopped("whisper-small")
        let claim = models.claim()
        XCTAssertFalse((claim["getting"] as? [String] ?? []).contains("whisper-small"))
        XCTAssertFalse((claim["asked"] as? [String] ?? []).contains("whisper-small"))
        // and with no wish from the server, nothing queues it, now or later
        let later = SpeechModels.plan(wanted: [], held: [], downloading: nil, queue: [], failed: [:], now: Date().addingTimeInterval(3600))
        XCTAssertEqual(later.queue, [])
    }

    func testAModelThePageBringsBackWithNoDownloadIsItsOwnLikeADownload() {
        // set aside earlier (Remove on the earlier app's copy), back on disk when the page prepared it: the page's own
        XCTAssertEqual(SetupDownload.pagesModel(download: nil, wasHere: false, isHere: true, model: "whisper-large-v3-turbo"),
                       "whisper-large-v3-turbo")
        XCTAssertEqual(SetupDownload.pagesModel(download: "parakeet-tdt-0.6b-v3", wasHere: false, isHere: false, model: "parakeet-tdt-0.6b-v3"),
                       "parakeet-tdt-0.6b-v3")
        // here before the page opened (loaded only), or still missing with no download: nothing of the page's
        XCTAssertNil(SetupDownload.pagesModel(download: nil, wasHere: true, isHere: true, model: "whisper-large-v3-turbo"))
        XCTAssertNil(SetupDownload.pagesModel(download: nil, wasHere: false, isHere: false, model: "whisper-large-v3-turbo"))
        // so it is kept while the page is open, asked for at Get Started, and Not now stops nothing (it is no download)
        var page = SetupDownload()
        page.opened()
        page.prepared(before: nil, after: "whisper-large-v3-turbo")
        XCTAssertEqual(page.wish, "whisper-large-v3-turbo")
        let open = SpeechModels.plan(wanted: [], held: ["whisper-large-v3-turbo"], downloading: nil, queue: [], failed: [:], now: Date(),
                                     keep: ["whisper-large-v3-turbo"])
        XCTAssertEqual(open.remove, [])
        XCTAssertNil(page.closed(gotStarted: false, running: nil))
    }

    func testGetStartedKeepsThePagesDownloadAsAWishAndNotNowDoesNot() {
        var page = SetupDownload()
        page.opened()
        page.prepared(before: nil, after: "whisper-large-v3-turbo")
        XCTAssertEqual(page.wish, "whisper-large-v3-turbo")   // Get Started asks for it
        _ = page.closed(gotStarted: false, running: "whisper-large-v3-turbo")
        XCTAssertNil(page.wish)                                // Not now: nothing to ask
        // the page's model, finished but not asked yet, and one asked here the server has not heard: not removed
        let p = SpeechModels.plan(wanted: [], held: ["whisper-large-v3-turbo", "parakeet-tdt-0.6b-v3"], downloading: nil, queue: [],
                                  failed: [:], now: Date(), keep: ["whisper-large-v3-turbo"])
        XCTAssertEqual(p.remove, ["parakeet-tdt-0.6b-v3"])
    }
}

/// A Media Library file's sound for a transcript, cut on this Mac from its own copy (the server decodes none).
final class TranscriptSoundTests: XCTestCase {
    /// A 2 s clip with a picture and two sound tracks, the second with more channels (ffmpeg's own pick).
    private func clip(_ ffmpeg: URL, in dir: URL) throws -> URL {
        let out = dir.appendingPathComponent("tiny-flip.mp4")
        _ = try LookSheets.run(ffmpeg, ["-f", "lavfi", "-i", "testsrc2=duration=2:size=320x240:rate=25", "-f", "lavfi", "-i", "sine=frequency=440:duration=2",
                                        "-f", "lavfi", "-i", "sine=frequency=880:duration=2", "-filter_complex", "[2:a]pan=stereo|c0=c0|c1=c0[st]",
                                        "-map", "0:v", "-map", "1:a", "-map", "[st]", "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-shortest", "-y", out.path])
        return out
    }

    func testTheSoundIsCutHereAsTheServerCutsIt() throws {
        let ffmpeg = try XCTUnwrap(LibraryLookTests.ffmpeg, "no ffmpeg on this Mac")
        let dir = testFolder("speech-cut")
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }
        let src = try clip(ffmpeg, in: dir)
        // the server's cut (api/library/transcribe.ts soundArgs, a WAV) read as this Mac reads the server's audio
        let wav = dir.appendingPathComponent("server.wav")
        _ = try LookSheets.run(ffmpeg, ["-i", src.path, "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", "-y", wav.path])
        let server = try WAVReader.samples(Data(contentsOf: wav))
        let here = try TranscribeJob.cut(ffmpeg: ffmpeg, src)
        XCTAssertEqual(here.count, server.count)
        XCTAssertEqual(here, server)
        XCTAssertGreaterThan(here.count, 30000)
    }

    func testALibraryTranscriptReadsThisMacsCopyThenTheCachedProxyNeverTheServersAudio() throws {
        let ffmpeg = try XCTUnwrap(LibraryLookTests.ffmpeg, "no ffmpeg on this Mac")
        let dir = testFolder("speech-own")
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }
        let src = try clip(ffmpeg, in: dir)
        let bytes = try XCTUnwrap(TranscribeJob.size(src.path))
        let proxy = try Data(contentsOf: src)   // the server's proxy, here the same file
        let site = FakeSite()
        site.answer = { _ in (200, #"{"ok":true}"#) }
        site.bytes = { $0.method == "GET" && $0.path == "/api/devices/relay/transcribe/7/proxy" ? proxy : nil }
        let api = DeviceAPI(base: site.url, token: "ctd_test")
        let proxies = dir.appendingPathComponent("relay/work/proxies")
        nonisolated(unsafe) var heard: [Int] = []
        let speech = SpeechLink(claim: { [:] }, answered: { _, _ in false }, transcribe: { _, _, samples, _ in
            heard.append(samples.count)
            return ([HeardWord(text: "Hi", start: 0.1, end: 0.3)], "en")
        })
        func run(_ options: [String: String]) -> CardJob.End {
            TranscribeJob(api: api, step: EditorJob(id: 7, kind: transcribeKind, model: "whisper-base.en", options: options), speech: speech,
                          proxies: proxies, ffmpeg: ffmpeg, granted: [dir.path]).run().end
        }
        // the file itself, where the server says it is on this Mac
        var end = run(["version": "v_tiny", "path": src.path, "bytes": String(bytes), "proxy": String(proxy.count)])
        XCTAssertEqual(end, .done)
        XCTAssertEqual(site.requests.map { "\($0.method) \($0.path)" }, ["POST /api/devices/relay/transcribe/7"])
        XCTAssertEqual(heard.last, try TranscribeJob.cut(ffmpeg: ffmpeg, src).count)
        // not here (another size): the server's proxy, downloaded into the worker's cache
        end = run(["version": "v_tiny", "path": src.path, "bytes": "1", "proxy": String(proxy.count)])
        XCTAssertEqual(end, .done)
        XCTAssertEqual(site.requests.dropFirst().map { "\($0.method) \($0.path)" }, ["GET /api/devices/relay/transcribe/7/proxy", "POST /api/devices/relay/transcribe/7"])
        XCTAssertEqual(TranscribeJob.size(proxies.appendingPathComponent("v_tiny.mp4").path), Int64(proxy.count))
        // the cached proxy next time: nothing downloaded again
        end = run(["version": "v_tiny", "proxy": String(proxy.count)])
        XCTAssertEqual(end, .done)
        XCTAssertEqual(site.requests.dropFirst(3).map { "\($0.method) \($0.path)" }, ["POST /api/devices/relay/transcribe/7"])
        XCTAssertFalse(site.requests.contains { $0.method == "GET" && $0.path == "/api/devices/relay/transcribe/7" }, "the server's audio is never asked for")
        // a file named with no copy here and no proxy on the server: the server's audio, as before
        XCTAssertNil(try TranscribeJob(api: api, step: EditorJob(id: 7, kind: transcribeKind, options: ["version": "v_gone"]), speech: speech,
                                       proxies: proxies, ffmpeg: ffmpeg, granted: [dir.path]).ownCopy("/api/devices/relay/transcribe/7"))
    }

    func testLocalMovedFileIsFoundByFingerprintOnlyInsideGrantedFolders() throws {
        let dir = testFolder("speech-fp")
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }
        let granted = dir.appendingPathComponent("Granted", isDirectory: true)
        let movedDir = granted.appendingPathComponent("Archive/2026", isDirectory: true)
        let ungranted = dir.appendingPathComponent("Ungranted", isDirectory: true)
        try FileManager.default.createDirectory(at: movedDir, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: ungranted, withIntermediateDirectories: true)

        let payload = Data("unique-moved-clip-bytes-0123456789".utf8)
        let movedFile = movedDir.appendingPathComponent("clip.mp4")
        let secretFile = ungranted.appendingPathComponent("secret.mp4")
        try payload.write(to: movedFile)
        try payload.write(to: secretFile)
        let expectedQuick = try XCTUnwrap(Imports.quickPrint(movedFile.path))

        nonisolated(unsafe) var fingerprinted: [String] = []
        let matched = TranscribeJob.findLocalByFingerprint(
            quick: expectedQuick,
            bytes: Int64(payload.count),
            hintPath: granted.appendingPathComponent("OldFolder/clip.mp4").path,
            granted: [granted.path],
            quickPrint: { path in
                fingerprinted.append(path)
                return Imports.quickPrint(path)
            }
        )
        XCTAssertEqual(matched?.resolvingSymlinksInPath().path, movedFile.resolvingSymlinksInPath().path)
        XCTAssertFalse(fingerprinted.contains { $0.contains("Ungranted") }, "ungranted folder must never be fingerprinted")

        // When the matching file exists only outside granted folders, nothing is matched or read.
        try FileManager.default.removeItem(at: movedFile)
        fingerprinted = []
        let missing = TranscribeJob.findLocalByFingerprint(
            quick: expectedQuick,
            bytes: Int64(payload.count),
            hintPath: ungranted.appendingPathComponent("secret.mp4").path,
            granted: [granted.path],
            quickPrint: { path in
                fingerprinted.append(path)
                return Imports.quickPrint(path)
            }
        )
        XCTAssertNil(missing)
        XCTAssertTrue(fingerprinted.isEmpty)
    }

    func testProxyDownloadResumesWithRangeFallsBackOn200AndPreservesPartOnCancel() throws {
        let dir = testFolder("speech-range")
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }
        let proxies = dir.appendingPathComponent("proxies", isDirectory: true)
        try FileManager.default.createDirectory(at: proxies, withIntermediateDirectories: true)

        let fullPayload = Data((0..<4096).map { UInt8($0 & 0xFF) })
        let half = fullPayload.count / 2
        let speech = SpeechLink(claim: { [:] }, answered: { _, _ in false }, transcribe: { _, _, _, _ in ([], nil) })

        // 1. Pre-existing .part file resumes via HTTP Range and 206 Partial Content with matching Content-Range.
        let resumeSite = FakeSite()
        resumeSite.answer = { req in
            if req.headers["range"] == "bytes=\(half)-" { return (206, "") }
            return (200, "")
        }
        resumeSite.responseHeaders = { req in
            if req.headers["range"] == "bytes=\(half)-" {
                return ["Content-Range": "bytes \(half)-\(fullPayload.count - 1)/\(fullPayload.count)"]
            }
            return [:]
        }
        resumeSite.bytes = { req in
            if req.headers["range"] == "bytes=\(half)-" { return Data(fullPayload[half...]) }
            return fullPayload
        }
        let resumePart = proxies.appendingPathComponent("v_resume.mp4.part")
        try Data(fullPayload[..<half]).write(to: resumePart)
        let resumeJob = TranscribeJob(
            api: DeviceAPI(base: resumeSite.url, token: "ctd_test"),
            step: EditorJob(id: 9, kind: transcribeKind, options: ["version": "v_resume", "proxy": String(fullPayload.count)]),
            speech: speech,
            proxies: proxies,
            granted: [dir.path]
        )
        let resumedURL = try XCTUnwrap(resumeJob.ownCopy("/api/devices/relay/transcribe/9"))
        XCTAssertEqual(try Data(contentsOf: resumedURL), fullPayload)
        XCTAssertEqual(resumeSite.requests.first?.headers["range"], "bytes=\(half)-")

        // 2. Server ignores Range and answers 200 OK with full body: truncates stale .part and writes cleanly.
        let resetSite = FakeSite()
        resetSite.answer = { _ in (200, "") }
        resetSite.bytes = { _ in fullPayload }
        let resetPart = proxies.appendingPathComponent("v_reset.mp4.part")
        try Data("stale-partial-prefix".utf8).write(to: resetPart)
        let resetJob = TranscribeJob(
            api: DeviceAPI(base: resetSite.url, token: "ctd_test"),
            step: EditorJob(id: 10, kind: transcribeKind, options: ["version": "v_reset", "proxy": String(fullPayload.count)]),
            speech: speech,
            proxies: proxies,
            granted: [dir.path]
        )
        let resetURL = try XCTUnwrap(resetJob.ownCopy("/api/devices/relay/transcribe/10"))
        XCTAssertEqual(try Data(contentsOf: resetURL), fullPayload)

        // 3. Cancellation aborts cleanly as .gone while keeping .part on disk for the next resume.
        let cancelPart = proxies.appendingPathComponent("v_cancel.mp4.part")
        let partialBytes = Data(fullPayload[..<512])
        try partialBytes.write(to: cancelPart)
        let cancelJob = TranscribeJob(
            api: DeviceAPI(base: resetSite.url, token: "ctd_test"),
            step: EditorJob(id: 11, kind: transcribeKind, options: ["version": "v_cancel", "proxy": String(fullPayload.count)]),
            speech: speech,
            proxies: proxies,
            granted: [dir.path],
            stopped: { true }
        )
        XCTAssertEqual(cancelJob.run().end, .gone)
        XCTAssertEqual(try Data(contentsOf: cancelPart), partialBytes, "cancelled download must preserve .part for resume")
    }
}
