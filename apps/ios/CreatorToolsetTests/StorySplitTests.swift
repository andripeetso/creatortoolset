import XCTest
@testable import CreatorToolset

/// The cases of apps/captions/src/lib/story-split.test.ts: the app must cut
/// where the website cuts.
final class StorySplitTests: XCTestCase {
    private let hz = StorySplit.hz

    private func loud(_ seconds: Int, _ level: Float = 0.9) -> [Float] {
        Array(repeating: level, count: seconds * hz)
    }

    private func clip(_ duration: Int, _ spots: [StorySplit.Spot], energy: [Float]? = nil) -> StorySplit.Analysis {
        StorySplit.Analysis(duration: Double(duration), energy: energy ?? loud(duration), spots: spots,
                            shots: 0, pauses: 0, bpm: nil)
    }

    private func fill(_ xs: inout [Float], _ value: Float, _ from: Int, _ to: Int) {
        for i in from..<min(to, xs.count) { xs[i] = value }
    }

    @MainActor
    private func openShortVideo() async throws -> StorySplitterModel {
        let url = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "tiny", withExtension: "mp4"))
        let model = StorySplitterModel()
        model.open { PickedVideo(url: url, name: url.lastPathComponent) }
        for _ in 0..<100 where model.loading || model.analysing != nil {
            try await Task.sleep(for: .milliseconds(50))
        }
        XCTAssertNil(model.error)
        XCTAssertNotNil(model.player)
        return model
    }

    @MainActor
    func testOpeningAShortVideoBuildsOnePlayableStory() async throws {
        let model = try await openShortVideo()
        XCTAssertEqual(model.stories.count, 1)
        let story = try XCTUnwrap(model.stories.first)
        model.seek(story.end / 2)
        XCTAssertTrue(model.isCurrent(story))
        model.seek(story.end)
        XCTAssertFalse(model.isCurrent(story))
    }

    @MainActor
    func testSavingFreezesCutsAndReportsTheExportedStories() async throws {
        let model = try await openShortVideo()
        let count = model.stories.count
        await model.save { files in
            XCTAssertEqual(model.saving?.total, count)
            XCTAssertEqual(files.count, count)
            XCTAssertTrue(files.allSatisfy { FileManager.default.fileExists(atPath: $0.path) })
            model.setTarget(35)
            model.open { nil }
            XCTAssertEqual(model.target, 20)
            XCTAssertEqual(model.stories.count, count)
            XCTAssertNotNil(model.player)
        }
        XCTAssertNil(model.error)
        XCTAssertNotNil(model.done)
        XCTAssertNil(model.saving)
        model.setTarget(35)
        XCTAssertEqual(model.target, 35)
        XCTAssertNil(model.done)
    }

    @MainActor
    func testPlayheadMovesAcrossCutsAndSeeksBack() {
        let cursor = StoryPlayhead()
        let cuts = [StorySplitterModel.Cut(t: 8, mine: true)]
        cursor.move(to: 7.9, cuts: cuts, duration: 12)
        XCTAssertEqual(cursor.index, 0)
        cursor.move(to: 8, cuts: cuts, duration: 12)
        XCTAssertEqual(cursor.index, 1)
        cursor.move(to: 12, cuts: cuts, duration: 12)
        XCTAssertNil(cursor.index)
        cursor.move(to: 9, cuts: [], duration: 12)
        XCTAssertEqual(cursor.index, 0)
        cursor.move(to: .nan, cuts: cuts, duration: 12)
        XCTAssertEqual(cursor.seconds, 9)
    }

    func testFindsHardCutsPausesAndABeat() {
        let frames = (0..<(30 * 30)).map { StorySplit.Frame(t: Double($0) / 30, diff: $0 == 300 ? 0.2 : 0.004) }
        // speech: short, irregular gaps between words, and one 0.6 s pause
        var db = [Float](repeating: -20, count: 30 * hz)
        var i = 0, seed = 7
        while i < db.count {
            fill(&db, -50, i, i + 8)
            seed = (seed * 48271) % 2_147_483_647
            i += 25 + seed % 40
        }
        fill(&db, -50, 20 * hz, 2060)
        let a = StorySplit.analyse(.init(duration: 30, frames: frames, db: db))
        XCTAssertEqual(a.spots.first { $0.why == .shot }?.t, 10)
        XCTAssertEqual(a.spots.first { $0.why == .pause }?.t ?? 0, 20.3, accuracy: 0.05)
        XCTAssertNil(a.bpm)

        var beat = [Float](repeating: -40, count: 30 * hz)
        for i in stride(from: 0, to: beat.count, by: 50) { fill(&beat, -10, i, i + 5) }
        XCTAssertEqual(StorySplit.analyse(.init(duration: 30, frames: frames, db: beat)).bpm, 120)
    }

    func testCutsAtTheBestSpotsNearTheTargetThroughTheOwnersCuts() {
        let a = clip(60, [
            .init(t: 19, score: 1, why: .pause),
            .init(t: 30, score: 0.8, why: .shot),
            .init(t: 41, score: 1, why: .pause),
        ])
        XCTAssertEqual(StorySplit.planCuts(a, target: 20), [19, 41])
        XCTAssertEqual(StorySplit.planCuts(a, target: 20, pinned: [30]), [19, 30, 41])
        XCTAssertEqual(StorySplit.planCuts(clip(25, []), target: 20), [])
        XCTAssertEqual(StorySplit.snapCut(a, 17.5), 19)
        XCTAssertEqual(StorySplit.snapCut(a, 25), 25) // nothing good within reach: stays where asked

        let long = StorySplit.planCuts(clip(200, [], energy: loud(200, 0)), target: 20)
        let bounds = [0] + long + [200]
        let lengths = zip(bounds.dropFirst(), bounds).map { $0 - $1 }
        XCTAssertLessThanOrEqual(lengths.max() ?? 0, 21)
        XCTAssertGreaterThanOrEqual(lengths.min() ?? 0, 19)
    }

    func testTracksDriftingTempoAndBridgesQuietBar() {
        let duration = 30
        var db = [Float](repeating: -40, count: duration * hz)
        var trueBeats: [Double] = []
        var t = 0.25
        var idx = 0
        while t < Double(duration) - 0.3 {
            trueBeats.append(t)
            let isQuietBar = idx >= 24 && idx < 28
            if !isQuietBar {
                let at = Int((t * Double(hz)).rounded())
                fill(&db, -10, at, at + 8)
            }
            let frac = t / Double(duration)
            let period = 0.5 + 0.036 * frac // 120 -> 112 BPM
            t += period
            idx += 1
        }
        let frames = (0..<(duration * 30)).map { StorySplit.Frame(t: Double($0) / 30, diff: 0.004) }
        let a = StorySplit.analyse(.init(duration: Double(duration), frames: frames, db: db))
        XCTAssertGreaterThanOrEqual(a.bpm ?? 0, 112)
        XCTAssertLessThanOrEqual(a.bpm ?? 999, 120)
        let beatSpots = a.spots.filter { $0.why == .beat }.map(\.t)
        let lateTrue = trueBeats.filter { $0 > 20 && $0 < Double(duration) - 0.5 }
        XCTAssertGreaterThanOrEqual(lateTrue.count, 14)
        let matched = lateTrue.filter { tb in beatSpots.contains { abs($0 - tb) <= 0.04 } }.count
        XCTAssertGreaterThanOrEqual(Double(matched) / Double(lateTrue.count), 0.85)
        let bridged = beatSpots.filter { $0 > 12.5 && $0 < 14.6 }
        XCTAssertGreaterThanOrEqual(bridged.count, 3)
    }
}
