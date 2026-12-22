import ImageIO
import Photos
import XCTest
@testable import CreatorToolset

/// The Upload tab's sums: which clips a chip lists, what the two buttons of the bar do, what the strip says, and the
/// badge each clip carries.
@MainActor
final class UploadTabTests: XCTestCase {
    private func upload(_ asset: String, _ state: UploadItem.State, size: Int64 = 100, sent: Int64 = 0,
                        finishedAt: Date? = nil, id: UUID = UUID()) -> UploadItem {
        var item = UploadItem(asset: asset, filename: "\(asset).MOV", isVideo: true, capturedAt: nil, server: "s", id: id,
                              state: state)
        item.size = size
        item.sent = sent
        item.finishedAt = finishedAt
        return item
    }

    private let roll = [
        PhoneClip(id: "new", favourite: true),
        PhoneClip(id: "waiting", badge: .waiting),
        PhoneClip(id: "sending", badge: .uploading(0.4)),
        PhoneClip(id: "failed", badge: .failed, favourite: true),
        PhoneClip(id: "there", badge: .uploaded, favourite: true),
        PhoneClip(id: "new2"),
    ]

    func testEachUploadStateShowsItsBadge() {
        func badge(_ state: UploadItem.State, sent: Int64 = 0) -> StatusBadge.Kind {
            StatusBadge.kind(for: upload("a", state), sent: sent, inLibrary: false)
        }
        // not sent from this phone: the check when the library has it, else nothing
        XCTAssertEqual(StatusBadge.kind(for: nil, sent: 0, inLibrary: false), StatusBadge.Kind.none)
        XCTAssertEqual(StatusBadge.kind(for: nil, sent: 0, inLibrary: true), .uploaded)
        XCTAssertEqual(badge(.picked), .waiting)
        XCTAssertEqual(badge(.preparing), .waiting)
        XCTAssertEqual(badge(.sending, sent: 40), .uploading(0.4))
        XCTAssertEqual(badge(.finishing), .uploading(1))
        XCTAssertEqual(badge(.confirming), .uploading(1))
        XCTAssertEqual(badge(.done), .uploaded)
        XCTAssertEqual(badge(.failed), .failed)
        // this phone's own upload says more than the library's name check
        XCTAssertEqual(StatusBadge.kind(for: upload("a", .failed), sent: 0, inLibrary: true), .failed)
    }

    func testNotUploadedListsEveryClipWithoutTheGreenCheck() {
        XCTAssertEqual(UploadSums.listed(roll, filter: .notUploaded).map(\.id), ["new", "waiting", "sending", "failed", "new2"])
        XCTAssertEqual(UploadSums.listed(roll, filter: .all).count, 6)
        XCTAssertEqual(UploadSums.listed(roll, filter: .favourites).map(\.id), ["new", "failed", "there"])
        XCTAssertEqual(UploadSums.listed(roll, filter: .album("x"), album: ["there", "new2", "gone"]).map(\.id), ["there", "new2"])
    }

    func testSelectAllPicksWhatCanStillBePicked() {
        let memo = RollMemo()
        _ = memo.clips("initial") { roll }
        XCTAssertEqual(memo.listing(filter: .all, album: nil, revision: 1, picked: []).action, .pick(["new", "new2"]))
        XCTAssertEqual(memo.listing(filter: .all, album: nil, revision: 1, picked: ["new", "new2"]).action, .clear)
        XCTAssertEqual(memo.listing(filter: .favourites, album: nil, revision: 1, picked: []).action, .pick(["new"]))
        _ = memo.clips("changed") { [] }
        XCTAssertNil(memo.listing(filter: .all, album: nil, revision: 2, picked: []).action)
        XCTAssertEqual(memo.listing(filter: .all, album: nil, revision: 2, picked: ["new"]).action, .clear)
    }

    func testAlbumSwitchHidesOldClipsAndSelectAllUntilPhotosAnswers() {
        let memo = RollMemo()
        _ = memo.clips("roll") { roll }
        let a = RollMemo.Album(id: "a", revision: 1, ids: ["new2"])
        let b = RollMemo.Album(id: "b", revision: 1, ids: ["new"])
        XCTAssertEqual(memo.listing(filter: .album("a"), album: a, revision: 1, picked: []).action, .pick(["new2"]))
        let loading = memo.listing(filter: .album("b"), album: a, revision: 1, picked: [])
        XCTAssertTrue(loading.loading)
        XCTAssertTrue(loading.clips.isEmpty)
        XCTAssertNil(loading.action)
        let ready = memo.listing(filter: .album("b"), album: b, revision: 1, picked: ["new2"])
        XCTAssertFalse(ready.loading)
        XCTAssertEqual(ready.action, .pick(["new"]))
        XCTAssertNil(memo.listing(filter: .album("b"), album: b, revision: 2, picked: []).action)
        let empty = RollMemo.Album(id: "b", revision: 2, ids: [])
        XCTAssertFalse(memo.listing(filter: .album("b"), album: empty, revision: 2, picked: []).loading)
    }

    func testUploadCountsPickedAndAddedEarlierOnce() {
        let uploads = [upload("old1", .picked), upload("old2", .picked), upload("failed", .failed),
                       upload("sending", .sending), upload("there", .done)]
        let byAsset = Dictionary(uniqueKeysWithValues: uploads.map { ($0.assetId!, $0) })
        let badge: (String) -> StatusBadge.Kind = { StatusBadge.kind(for: byAsset[$0], sent: 0, inLibrary: $0 == "elsewhere") }
        let pending = UploadSums.pending(uploads)
        XCTAssertEqual(pending, 3)
        let fresh = UploadSums.fresh(["new", "new2"], badge: badge)
        XCTAssertEqual(fresh.sorted(), ["new", "new2"])
        XCTAssertEqual(pending + fresh.count, 5)
        let mixed = UploadSums.fresh(["new", "old1", "sending", "failed", "there", "elsewhere"], badge: badge)
        XCTAssertEqual(mixed.sorted(), ["new"])
        XCTAssertEqual(pending + mixed.count, 4)
    }

    /// A New edit's clips and another server's uploads are not counted or listed on this tab.
    func testTheTabLeavesNewEditClipsAndOtherServersAlone() {
        var editClip = UploadItem(id: UUID(), filename: "a.mp4", size: 10, server: "s", state: .failed)
        editClip.edit = UUID()
        let elsewhere = UploadItem(asset: "b", filename: "b.MOV", isVideo: true, capturedAt: nil, server: "other", state: .failed)
        let mine = upload("c", .failed)
        let tab = UploadSums.tab([editClip, elsewhere, mine], server: "s")
        XCTAssertEqual(tab.map(\.id), [mine.id])
        XCTAssertEqual(UploadSums.failed(tab), "1 needs a look")
    }

    func testStripSaysWhatIsOnItsWayAndWhatFailed() {
        let start = Date(timeIntervalSince1970: 1_000)
        let sent: (UploadItem) -> Int64 = { $0.sent }
        XCTAssertNil(UploadSums.sending([], since: nil, sent: sent))
        XCTAssertNil(UploadSums.sending([upload("a", .done), upload("b", .picked), upload("c", .failed)], since: nil, sent: sent))
        XCTAssertNil(UploadSums.failed([upload("a", .done), upload("b", .sending)]))

        var strip = UploadSums.sending([upload("a", .sending, sent: 50), upload("b", .preparing, size: 0)], since: start, sent: sent)
        XCTAssertEqual(strip?.text, "Uploading 2")
        XCTAssertEqual(strip?.progress ?? 0, 0.25, accuracy: 0.0001)

        let run = [
            upload("a", .sending, sent: 50), upload("b", .confirming),
            upload("c", .done, finishedAt: start.addingTimeInterval(5)),
            upload("d", .done, finishedAt: start.addingTimeInterval(9)),
            upload("e", .done, finishedAt: start),
            upload("old", .done, finishedAt: start.addingTimeInterval(-60)),
            upload("f", .failed),
        ]
        strip = UploadSums.sending(run, since: start, sent: sent)
        XCTAssertEqual(strip?.text, "Uploading 5 · 2 left")
        XCTAssertEqual(strip?.progress ?? 0, 4.5 / 5, accuracy: 0.0001)
        XCTAssertEqual(UploadSums.sending([upload("a", .sending)], since: start, sent: { _ in 250 })?.progress, 1)
        XCTAssertEqual(UploadSums.failed(run), "1 needs a look")
        XCTAssertEqual(UploadSums.failed([upload("a", .failed), upload("b", .failed)]), "2 need a look")
    }

    func testBytesGoingUpAreNotAChangeOfState() {
        var sending = upload("a", .sending, sent: 10)
        let waiting = upload("b", .preparing)
        let before = UploadSums.states([sending, waiting])
        // bytes, a note and a retry count: the roll is not walked again for these
        sending.sent = 90
        sending.note = "The connection dropped"
        sending.attempts = 2
        XCTAssertEqual(UploadSums.states([sending, waiting]), before)
        XCTAssertNotEqual(UploadSums.states([upload("a", .done, id: sending.id), waiting]), before)
        XCTAssertNotEqual(UploadSums.states([sending, waiting, upload("c", .picked)]), before)
    }

    func testTheRollIsWalkedOnlyWhenSomethingItShowsChanged() {
        let memo = RollMemo()
        var walks = 0
        let walk: () -> [PhoneClip] = {
            walks += 1
            return [PhoneClip(id: "walk \(walks)")]
        }
        XCTAssertEqual(memo.clips("0 true", walk: walk).map(\.id), ["walk 1"])
        XCTAssertEqual(memo.clips("0 true", walk: walk).map(\.id), ["walk 1"])
        XCTAssertEqual(memo.clips("0 true", walk: walk).map(\.id), ["walk 1"])
        XCTAssertEqual(walks, 1)
        XCTAssertEqual(memo.clips("1 true", walk: walk).map(\.id), ["walk 2"])
        XCTAssertEqual(memo.clips("1 false", walk: walk).map(\.id), ["walk 3"])
        XCTAssertEqual(walks, 3)
    }

    /// How long the tab's sums take over a camera roll of 5,000 clips (printed; the limit is loose for a busy Mac).
    func testFiveThousandClipsAreListedInMilliseconds() {
        let ids = (0..<5_000).map { "asset-\($0)" }
        let uploads = (0..<500).map { n in upload(ids[n], n == 0 ? .failed : n < 3 ? .sending : .done, sent: 40) }
        let byAsset = Dictionary(uniqueKeysWithValues: uploads.map { ($0.assetId!, $0) })
        let inLibrary = Set(ids[500..<2_500])
        let badge: (String) -> StatusBadge.Kind = {
            StatusBadge.kind(for: byAsset[$0], sent: byAsset[$0]?.sent ?? 0, inLibrary: inLibrary.contains($0))
        }
        func median(_ work: () -> Void) -> Double {
            let runs: [Double] = (0..<21).map { _ in
                let began = CFAbsoluteTimeGetCurrent()
                work()
                return (CFAbsoluteTimeGetCurrent() - began) * 1000
            }
            return runs.sorted()[10]
        }
        var clips: [PhoneClip] = []
        let walk = median { clips = ids.enumerated().map { n, id in PhoneClip(id: id, badge: badge(id), favourite: n % 7 == 0, duration: 12) } }
        let selected = Set(ids)
        var picks = 0
        var count = 0
        let redraw = median {
            let shown = UploadSums.listed(clips, filter: .notUploaded)
            if case .pick(let open) = UploadSums.selectAll(available: shown.compactMap { $0.canPick ? $0.id : nil }, picked: []) { picks = open.count }
            count = UploadSums.fresh(selected, badge: badge).count
        }
        print(String(format: "UPLOAD-TAB-TIMING 5000 clips: walk %.2f ms, one redraw's sums %.2f ms", walk, redraw))
        XCTAssertEqual(UploadSums.listed(clips, filter: .notUploaded).count, 2_503)
        XCTAssertEqual(picks, 2_500)
        XCTAssertEqual(count, 2_500)
        XCTAssertLessThan(walk + redraw, 500)
    }

    /// Each server's uploads of the same clip are kept apart, and the newest one stands for it.
    func testUploadsAreFoundByClipPerServer() {
        let older = upload("a", .failed)
        let other = UploadItem(asset: "a", filename: "a.MOV", isVideo: true, capturedAt: nil, server: "t")
        let newer = upload("a", .done)
        let found = UploadStore.byAsset([older, other, newer])
        XCTAssertEqual(found[UploadStore.key(asset: "a", server: "s")]?.id, newer.id)
        XCTAssertEqual(found[UploadStore.key(asset: "a", server: "t")]?.id, other.id)
    }

    func testActivitySaysWhyAndWhen() {
        let now = Date(timeIntervalSince1970: 10_000)
        var item = upload("a", .sending, sent: 25)
        XCTAssertEqual(ActivityView.status(item, sent: 25, now: now), "Uploading · 25%")
        item.note = "The connection dropped"
        item.nextAttemptAt = now.addingTimeInterval(40)
        XCTAssertEqual(ActivityView.status(item, sent: 25, now: now), "The connection dropped · trying again in 40 s")
        item.nextAttemptAt = now.addingTimeInterval(130)
        XCTAssertEqual(ActivityView.status(item, sent: 25, now: now), "The connection dropped · trying again in 2 min")
        var failed = upload("a", .failed)
        failed.note = item.note
        failed.nextAttemptAt = item.nextAttemptAt
        XCTAssertEqual(ActivityView.status(failed, sent: 0, now: now), "Couldn't upload: The connection dropped")
        var there = upload("a", .done)
        there.note = item.note
        there.duplicate = true
        XCTAssertEqual(ActivityView.status(there, sent: 0, now: now), "Already in the library")
    }
}

/// An upload changes state in one place (`UploadStore.move`) and only along `UploadItem.State.moves`.
@MainActor
final class UploadMovesTests: XCTestCase {
    private typealias State = UploadItem.State
    private let all: [State] = [.picked, .preparing, .sending, .finishing, .confirming, .done, .failed]
    private let engine = UploadEngine.shared

    /// In the phone's own queue, under a server no upload goes to; `tearDown` takes them out again.
    private var made: [UUID] = []
    private func queued(_ state: State) -> UUID {
        let id = UUID()
        engine.store.add(UploadItem(id: id, filename: "tinyacrobatics.mp4", size: 10, server: "upload-moves-test", state: state))
        made.append(id)
        return id
    }

    override func tearDown() async throws {
        for id in made { engine.store.remove(id) }
        made = []
    }

    /// Each way an upload goes today, state by state (who makes each move is written at `moves`).
    func testEveryWayAnUploadGoesIsMadeOfListedMoves() {
        let ways: [String: [State]] = [
            "Upload, in chunks or parts": [.picked, .preparing, .sending, .sending, .finishing, .done],
            "the server has fewer bytes than were sent": [.finishing, .sending, .finishing, .finishing, .done],
            "the server dropped the upload at finish": [.finishing, .sending, .sending, .finishing],
            "Try again": [.sending, .failed, .preparing, .failed, .preparing, .sending],
            "a New edit": [.picked, .sending, .finishing, .done],
            "a New edit's Try again": [.picked, .picked, .sending, .picked, .sending, .finishing, .picked, .sending,
                                       .failed, .picked, .sending, .finishing, .done, .picked],
            "catalog: the library has it already": [.picked, .preparing, .done],
            "catalog: the fast route": [.preparing, .sending, .sending, .finishing, .confirming, .done],
            "catalog: the library could not fetch it": [.finishing, .confirming, .sending, .sending, .finishing, .done],
            "catalog: the fast route no longer has it": [.sending, .confirming, .failed],
            "catalog: the library has it, found on a look": [.sending, .done],
            "catalog: the copy on the phone is gone": [.sending, .preparing, .sending, .finishing, .preparing, .failed],
            "catalog: the send's record is gone": [.confirming, .preparing],
            "catalog: finish asked again, then failed": [.finishing, .finishing, .failed],
            "catalog: signed out while the library fetches it": [.confirming, .failed],
        ]
        for (name, way) in ways {
            for (from, to) in zip(way, way.dropFirst()) {
                XCTAssertTrue(from.canMove(to: to), "\(name): \(from.rawValue) to \(to.rawValue)")
            }
        }
        XCTAssertTrue(all.allSatisfy { State.moves[$0] != nil })
    }

    /// Picked, done and failed are where an upload stops: Upload, Try again and a New edit's Start take it on from
    /// there, and nothing else does.
    func testOnlyThePersonTakesAnUploadOnFromWhereItStopped() {
        func from(_ state: State) -> Set<State> { Set(all.filter { state.canMove(to: $0) }) }
        XCTAssertEqual(from(.picked), [.picked, .preparing, .sending])
        XCTAssertEqual(from(.done), [.picked])
        XCTAssertEqual(from(.failed), [.preparing, .picked])
        // on its way, it never goes back to waiting for Upload by itself, and what is not prepared is not finishing
        XCTAssertEqual(from(.preparing), [.sending, .done, .failed])
        XCTAssertEqual(from(.confirming), [.sending, .preparing, .done, .failed])
    }

    /// The finish request's answer says the file is in the library; a look at the queue that began before it came
    /// then goes on with what it read. It found no copy on the phone (deleted once the file is in the library) and
    /// turned the clip to "Couldn't upload: The copy on the phone is gone".
    func testAClipInTheLibraryStaysUploadedWhenAStepFromBeforeComesBack() throws {
        let id = queued(.finishing)
        let answer = HTTPURLResponse(url: URL(string: "http://127.0.0.1/finish")!, statusCode: 200, httpVersion: nil, headerFields: nil)
        engine.transferFinished(TransferStep(itemId: id, kind: .finish), response: answer, body: Data(#"{"assetId":"a1"}"#.utf8), error: nil)
        let landed = try XCTUnwrap(engine.store.item(id))
        XCTAssertEqual(landed.state, .done)

        engine.fail(id, "The copy on the phone is gone: pick the file again")
        engine.perform(.startOver("The server dropped the upload: sending it again"), id)
        engine.perform(.signedOut, id)
        engine.perform(.failed("The server answered 500"), id)
        engine.landed(id, duplicate: true)
        XCTAssertEqual(engine.store.item(id), landed)
        XCTAssertEqual(ActivityView.status(landed, sent: 0), "Uploaded")
    }

    /// A clip that failed is the person's to try again: a late step neither sends it nor marks it uploaded.
    func testAFailedClipWaitsForTryAgain() {
        let id = queued(.sending)
        engine.fail(id, "The server answered 413")
        engine.perform(.startOver("The upload link expired: sending it again"), id)
        engine.landed(id, duplicate: false)
        XCTAssertEqual(engine.store.item(id)?.state, .failed)
        XCTAssertEqual(engine.store.item(id)?.note, "The server answered 413")
        engine.retry(id)
        XCTAssertEqual(engine.store.item(id)?.state, .preparing)
    }

    /// A move that is not listed changes nothing, not what goes with it either, and the rest of the queue moves on.
    func testARefusedMoveChangesNothingAndTheQueueCarriesOn() {
        let done = queued(.done), waiting = queued(.picked)
        XCTAssertFalse(engine.store.move(done, to: .sending) { $0.note = "late" })
        XCTAssertFalse(engine.store.move(waiting, to: .done) { $0.note = "late" })
        XCTAssertEqual(engine.store.item(done)?.state, .done)
        XCTAssertNil(engine.store.item(done)?.note)
        XCTAssertEqual(engine.store.item(waiting)?.state, .picked)
        XCTAssertTrue(engine.store.move(waiting, to: .preparing) { $0.note = "Starting…" })
        XCTAssertEqual(engine.store.item(waiting)?.note, "Starting…")
        // removed meanwhile: nothing to move
        engine.store.remove(waiting)
        XCTAssertFalse(engine.store.move(waiting, to: .sending))
    }

    /// A step that began before the clip stopped comes back with "try again later": it wrote its note over
    /// "Couldn't upload: …" and set a next try on a clip that waits for the person. Both routes.
    func testALateTryAgainLaterLeavesAClipThatStoppedAsItIs() {
        let failed = queued(.sending), there = queued(.done), waiting = queued(.picked)
        engine.fail(failed, "The server answered 413")
        let before = [failed, there, waiting].map { engine.store.item($0) }
        for id in [failed, there, waiting] {
            engine.perform(.retryLater("The network connection was lost"), id)
            engine.catalogRetryLater(id, "The network connection was lost")
        }
        XCTAssertEqual([failed, there, waiting].map { engine.store.item($0) }, before)
        XCTAssertEqual(engine.store.item(failed).map { ActivityView.status($0, sent: 0) }, "Couldn't upload: The server answered 413")

        // a clip on its way waits and tries again, as before
        let library = queued(.sending), catalog = queued(.finishing)
        engine.perform(.retryLater("Offline"), library)
        engine.catalogRetryLater(catalog, "Offline")
        for id in [library, catalog] {
            XCTAssertEqual(engine.store.item(id)?.note, "Offline")
            XCTAssertEqual(engine.store.item(id)?.attempts, 1)
            XCTAssertNotNil(engine.store.item(id)?.nextAttemptAt)
        }
    }
}

/// One clip, one transfer: the app's own record of the transfers on their way (`Transfers.onTheWay`).
@MainActor
final class OneTransferAClipTests: XCTestCase {
    /// Takes every request and never answers: a transfer stays on its way until it is cancelled.
    private final class NeverAnswers: URLProtocol {
        override class func canInit(with request: URLRequest) -> Bool { true }
        override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
        override func startLoading() {}
        override func stopLoading() {}
    }

    private var transfers: Transfers!
    private let body = FileManager.default.temporaryDirectory.appendingPathComponent("one-transfer-\(UUID().uuidString)")
    private let request: URLRequest = {
        var request = URLRequest(url: URL(string: "http://127.0.0.1/upload")!)
        request.httpMethod = "PATCH"
        return request
    }()

    override func setUp() async throws {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [NeverAnswers.self]
        transfers = Transfers(configuration: config)
        try Data("tinyacrobatics".utf8).write(to: body)
    }

    override func tearDown() async throws {
        transfers.session.invalidateAndCancel()
        try? FileManager.default.removeItem(at: body)
    }

    private func start(_ clip: UUID, _ kind: TransferStep.Kind, offset: Int64 = 0) -> Bool {
        transfers.start(request, file: body, step: TransferStep(itemId: clip, kind: kind, offset: offset))
    }

    /// Until `done`, for as long as an answer of the session takes to come.
    private func wait(_ what: String, _ done: () -> Bool) async throws {
        for _ in 0 ..< 250 where !done() { try await Task.sleep(for: .milliseconds(20)) }
        XCTAssertTrue(done(), what)
    }

    /// A look at the queue asked iOS which clips had a transfer running and waited for the answer; the clip's
    /// finished chunk started the next one meanwhile, and the look then started it too.
    func testAClipWithATransferOnItsWayGetsNoSecondOne() async throws {
        let clip = UUID(), other = UUID()
        XCTAssertTrue(start(clip, .patch))
        XCTAssertFalse(start(clip, .patch, offset: 32 << 20))
        XCTAssertFalse(start(clip, .finish))
        XCTAssertTrue(start(other, .patch), "another clip's goes beside it")
        let made = await transfers.session.allTasks
        XCTAssertEqual(made.compactMap { TransferStep(encoded: $0.taskDescription)?.itemId }.sorted { $0.uuidString < $1.uuidString },
                       [clip, other].sorted { $0.uuidString < $1.uuidString }, "nothing was made for a refused start")
    }

    /// A New edit's Try again cancels the clip's transfer and sends it again at once; the cancelled one ends later.
    func testACancelledTransferEndingLaterLeavesTheNewOneOnRecord() async throws {
        let clip = UUID(), other = UUID()
        XCTAssertTrue(start(clip, .patch))
        XCTAssertTrue(start(other, .patch))
        let cancelled = try XCTUnwrap(transfers.onTheWay[clip])
        await transfers.cancel(itemId: clip)
        XCTAssertNil(transfers.onTheWay[clip], "off the record at once")
        XCTAssertTrue(start(clip, .patch), "cancel, then start")
        let new = try XCTUnwrap(transfers.onTheWay[clip])
        XCTAssertNotEqual(new.taskIdentifier, cancelled.taskIdentifier)

        // a transfer that ends takes its own entry off: the other clip's, ended after the cancelled one
        transfers.onTheWay[other]?.cancel()
        try await wait("an ended transfer leaves the record") { transfers.onTheWay[other] == nil && cancelled.state == .completed }
        XCTAssertEqual(transfers.onTheWay[clip]?.taskIdentifier, new.taskIdentifier, "the cancelled one's end left the new one")
        XCTAssertFalse(start(clip, .finish), "which is still the clip's one transfer")
        XCTAssertTrue(start(other, .patch), "a clip whose transfer ended gets its next")

        new.cancel()
        try await wait("the new one's own end takes it off") { transfers.onTheWay[clip] == nil }
    }

    /// A step's body file was written before the refusal was known: a refused start of the same step and part had
    /// already rewritten the file the transfer on its way is sending. Every start that writes one asks first.
    func testARefusedStartLeavesTheBodyFileOfTheTransferOnItsWay() throws {
        let server = Server(url: URL(string: "https://one-transfer.example.test/")!, username: "sam")
        Servers.shared.add(server, cookie: nil)
        defer { Servers.shared.remove(server.id) }
        let engine = UploadEngine(transfers: transfers)
        let starts: [(kind: TransferStep.Kind, part: Int, again: (UUID) -> Void)] = [
            (.patch, 0, { engine.startPatch($0, from: 4) }),
            (.part, 2, { engine.startPart($0, 2) }),
            (.finish, 0, { engine.startFinish($0) }),
            (.relayPatch, 0, { engine.startRelayPatch($0, from: 4) }),
            (.relayComplete, 0, { engine.startRelayComplete($0) }),
            (.catalogPatch, 0, { engine.startCatalogPatch($0, from: 4) }),
            (.catalogComplete, 0, { engine.startCatalogComplete($0) }),
        ]
        for start in starts {
            // a clip that every route could send a step of
            let id = UUID()
            var item = UploadItem(id: id, filename: "tinyacrobatics.mp4", size: 10, server: server.id, state: .sending)
            item.uploadId = "u1"
            item.direct = UploadItem.Direct(partSize: 4, urls: Array(repeating: server.url, count: 3))
            item.catalog = CatalogSend(relay: RelaySession(ingestId: "i1", videoId: "v1", libraryId: "l1", signature: "s", expiresAt: 0,
                                                           uploadURL: server.url), ingestId: "i1")
            engine.store.add(item)
            defer {
                engine.store.remove(id)
                AppFiles.removeSlices(of: id)
            }
            try Data("0123456789".utf8).write(to: AppFiles.upload(id))
            // its transfer on its way, sending the file a second start of the same step and part would write
            let step = TransferStep(itemId: id, kind: start.kind, part: start.part)
            let sending = AppFiles.slice(step)
            try Data("on its way".utf8).write(to: sending)
            XCTAssertTrue(transfers.start(request, file: sending, step: step))
            let before = engine.store.item(id)

            start.again(id)
            XCTAssertEqual(try Data(contentsOf: sending), Data("on its way".utf8), "\(start.kind.rawValue): the body file being sent")
            XCTAssertEqual(engine.store.item(id), before, "\(start.kind.rawValue): the clip")
            XCTAssertEqual(transfers.onTheWay[id]?.taskDescription, step.encoded, "\(start.kind.rawValue): its one transfer")
        }
    }
}

/// The queue saved by an older build still reads, New edit clips included.
final class UploadQueueTests: XCTestCase {
    func testAQueueSavedBeforeTheCameraRollStillReads() throws {
        // what the build before this one wrote (UploadItem's fields then)
        let old = #"""
        [{"id":"0E2E6E9A-3C1B-4C55-9D8A-1D1B4E7C2F01","filename":"take.mp4","size":1000,"server":"http://127.0.0.1:43190",
          "state":"sending","sent":512,"uploadId":"u1","chunkSize":33554432,"duplicate":false,"attempts":0,
          "edit":"7A1C0C7E-1B2D-4E3F-8A9B-0C1D2E3F4A5B"},
         {"id":"0E2E6E9A-3C1B-4C55-9D8A-1D1B4E7C2F02","filename":"a.mov","size":10,"server":"s","state":"done","sent":10,
          "duplicate":true,"attempts":0}]
        """#
        let items = try JSONDecoder().decode([UploadItem].self, from: Data(old.utf8))
        XCTAssertEqual(items.count, 2)
        XCTAssertEqual(items[0].uploadId, "u1")
        XCTAssertNotNil(items[0].edit)
        XCTAssertNil(items[0].route)
        XCTAssertNil(items[0].assetId)
        XCTAssertTrue(items[0].isWorking)
        XCTAssertTrue(items[1].duplicate)
        // and what this build writes reads back
        var clip = UploadItem(asset: "A/L0/001", filename: "IMG_1.MOV", isVideo: true, capturedAt: Date(timeIntervalSince1970: 5), server: "s")
        clip.route = .catalog
        clip.catalog = CatalogSend(ingestId: "i", chunkSize: 5, direct: true)
        let again = try JSONDecoder().decode(UploadItem.self, from: JSONEncoder().encode(clip))
        XCTAssertEqual(again, clip)
    }
}

final class PhotosTests: XCTestCase {
    private var folder: URL!

    override func setUpWithError() throws {
        folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: folder)
    }

    func testFingerprintIsTheFilesSha256() async throws {
        let file = folder.appendingPathComponent("abc.bin")
        try Data("abc".utf8).write(to: file)
        let sha = try await Exporter.sha256(of: file)
        XCTAssertEqual(sha, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
    }

    func testScreenshotsAreNeverCameraPhotos() {
        XCTAssertEqual(CameraOrigin.quick(subtypes: .photoScreenshot, isBurst: false, fileType: "public.png"), false)
        XCTAssertEqual(CameraOrigin.quick(subtypes: .photoScreenshot, isBurst: false, fileType: "public.heic"), false)
    }

    func testOnlyACameraMakesLiveHdrPortraitBurstOrHeicPhotos() {
        XCTAssertEqual(CameraOrigin.quick(subtypes: .photoLive, isBurst: false, fileType: "public.jpeg"), true)
        XCTAssertEqual(CameraOrigin.quick(subtypes: .photoDepthEffect, isBurst: false, fileType: nil), true)
        XCTAssertEqual(CameraOrigin.quick(subtypes: [], isBurst: true, fileType: "public.jpeg"), true)
        XCTAssertEqual(CameraOrigin.quick(subtypes: [], isBurst: false, fileType: "public.heic"), true)
        XCTAssertEqual(CameraOrigin.quick(subtypes: [], isBurst: false, fileType: "com.adobe.raw-image"), true)
        // a plain JPEG or PNG could be a picture saved from a chat: only its metadata can tell
        XCTAssertNil(CameraOrigin.quick(subtypes: [], isBurst: false, fileType: "public.jpeg"))
        XCTAssertNil(CameraOrigin.quick(subtypes: [], isBurst: false, fileType: "public.png"))
    }

    func testCameraMetadataNeedsAMaker() {
        XCTAssertTrue(CameraOrigin.namesACamera([kCGImagePropertyTIFFDictionary: [kCGImagePropertyTIFFMake: "Apple"]]))
        XCTAssertFalse(CameraOrigin.namesACamera([kCGImagePropertyTIFFDictionary: [kCGImagePropertyTIFFMake: "  "]]))
        XCTAssertFalse(CameraOrigin.namesACamera([:]))
    }

    func testOnlyMediaFrom2023OnIsListed() {
        let predicate = PhotoLibrary.fetchOptions().predicate!
        let calendar = Calendar(identifier: .gregorian)
        XCTAssertFalse(predicate.evaluate(with: ["creationDate": calendar.date(from: DateComponents(year: 2022, month: 12, day: 31, hour: 23, minute: 59))!]))
        XCTAssertTrue(predicate.evaluate(with: ["creationDate": calendar.date(from: DateComponents(year: 2023, month: 1, day: 1))!]))
        XCTAssertTrue(predicate.evaluate(with: ["creationDate": Date()]))
    }

    @MainActor
    func testUploadedCheckAsksAgainOnceADayNotEveryVisit() {
        let now = Date()
        typealias Mark = LibraryIndex.Mark
        XCTAssertTrue(LibraryIndex.needsCheck(nil, now: now))
        XCTAssertFalse(LibraryIndex.needsCheck(Mark(name: "IMG_1.HEIC", size: 1, inLibrary: false, checkedAt: now.addingTimeInterval(-3600)), now: now))
        XCTAssertTrue(LibraryIndex.needsCheck(Mark(name: "IMG_1.HEIC", size: 1, inLibrary: false, checkedAt: now.addingTimeInterval(-25 * 3600)), now: now))
        XCTAssertFalse(LibraryIndex.needsCheck(Mark(name: "IMG_1.HEIC", size: 1, inLibrary: true, checkedAt: .distantPast), now: now))
    }

    /// A clip in one server's library is not in another's.
    @MainActor
    func testInTheLibraryIsPerServer() {
        let index = LibraryIndex(url: folder.appendingPathComponent("index.json"))
        index.markInLibrary(["a"], server: "s")
        XCTAssertTrue(index.isInLibrary("a", server: "s"))
        XCTAssertFalse(index.isInLibrary("a", server: "t"))
        XCTAssertFalse(index.isInLibrary("a", server: nil))
        index.markInLibrary(["b"], server: "t")
        index.flush()
        LibraryIndex.disk.sync {}
        let reloaded = LibraryIndex(url: folder.appendingPathComponent("index.json"))
        XCTAssertTrue(reloaded.isInLibrary("a", server: "s"))
        XCTAssertTrue(reloaded.isInLibrary("b", server: "t"))
    }

    @MainActor
    func testLibraryIndexPersistsTheLastSnapshotOfABurst() async throws {
        let url = folder.appendingPathComponent("burst.json")
        let index = LibraryIndex(url: url)
        for n in 0..<100 { index.markInLibrary(["clip-\(n)"], server: "s") }
        LibraryIndex.disk.sync {}
        XCTAssertFalse(FileManager.default.fileExists(atPath: url.path))
        for _ in 0..<50 where !FileManager.default.fileExists(atPath: url.path) {
            try await Task.sleep(for: .milliseconds(50))
        }
        let reloaded = LibraryIndex(url: url)
        XCTAssertEqual(reloaded.marks["s"]?.count, 100)
    }

    @MainActor
    func testICloudOnlyPhotosAreRetriedADayLaterNotEveryVisit() {
        let now = Date()
        typealias Mark = PhotoLibrary.CameraMark
        XCTAssertFalse(Mark(camera: nil, checkedAt: now.addingTimeInterval(-3600)).needsCheck(now: now))
        XCTAssertTrue(Mark(camera: nil, checkedAt: now.addingTimeInterval(-25 * 3600)).needsCheck(now: now))
        XCTAssertFalse(Mark(camera: false, checkedAt: .distantPast).needsCheck(now: now))
        XCTAssertFalse(Mark(camera: true, checkedAt: .distantPast).needsCheck(now: now))
    }
}
