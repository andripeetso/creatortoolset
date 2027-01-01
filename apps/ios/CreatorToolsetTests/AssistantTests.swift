import XCTest
import AVFoundation
@testable import CreatorToolset

/// The assistant's conversation on the phone: what the server sends, the messages that wait to
/// go, and what a message carries (pictures as JPEG, a video in parts).
@MainActor
final class AssistantTests: XCTestCase {
    // GET /api/assistant on the test server, as it came (fixtures/assistant.json)
    static let seeded = #"""
    {"id":"3441cbd5-c2c7-4ca9-b10f-1cddb2cad321","provider":"claude","aiName":"Claude Code","tools":true,"messages":[{"id":"bb056e37-c4f1-48a8-8e3a-6c9fcd13a9d5","role":"user","text":"What is waiting on me today?","at":1794417177718},{"id":"7b6b90b7-eb4d-4cc4-8983-7266f4d54c39","role":"assistant","text":"Three things:\n\n1. [Tummy time: 3 mistakes](/editor/3215990a-fd60-4077-8306-9a2762ab6b67): the first cut is in [Review](/review/ef173602-861d-44e0-8529-894f2a06243e?v=1), and the B-roll pass starts when you say go.\n2. [Hanging basics](/editor/6d98665b-4da2-4399-86c1-b36af2a3efab): the look sheet for the graphics is ready.\n3. [Sleep routine reel](/review/9f3d4416-935a-4045-9880-cfc5e24614c4?v=2): you asked for changes on version 2.\n\nThe script for [Rolling cues](/workshop/sessions/ebf45a58-9c10-4998-afd9-9352446def64) is ready to film. Here is the first cut:","at":1794417237719,"status":"done","steps":["Looking at the AI Editor's edits","Opening the edit","Looking through Review","Looking through the Workshop","Showing the video"],"work":[{"id":"edit:3215990a-fd60-4077-8306-9a2762ab6b67:broll","kind":"edit","title":"Tummy time: 3 mistakes","href":"/editor/3215990a-fd60-4077-8306-9a2762ab6b67","status":"running","detail":"Waiting for your go: B-roll"},{"id":"workshop:ebf45a58-9c10-4998-afd9-9352446def64","kind":"workshop","title":"Rolling cues","href":"/workshop/sessions/ebf45a58-9c10-4998-afd9-9352446def64","status":"done","detail":"The writer is done"},{"id":"edit:6dbc7127-98b7-401a-8f21-e2f99650fde0:analyze","kind":"edit","title":"Crawling myths reshoot","href":"/editor/6dbc7127-98b7-401a-8f21-e2f99650fde0","status":"failed","detail":"No voice recording in the folder"}],"media":[{"id":"review:ef173602-861d-44e0-8529-894f2a06243e:1","kind":"video","title":"V1A-1","src":"/api/review/assets/ef173602-861d-44e0-8529-894f2a06243e/v/1/play","poster":"/api/review/assets/ef173602-861d-44e0-8529-894f2a06243e/v/1/thumb","href":"/review/ef173602-861d-44e0-8529-894f2a06243e?v=1","duration":10}],"choices":["Looks good, carry on","Show me the look sheet"]},{"id":"c236d892-7d47-4c5e-85a9-b53f64024320","role":"note","text":"Deepgram key saved (…4f2a)","at":1794418017720},{"id":"e3fcb729-9c81-47f4-873d-faf3c9b101d2","role":"user","text":"Here is today's shoot, a clip from my phone and the look I want.","at":1794418317721,"images":[{"id":"d6731db3-dda7-474c-992f-53cdc5d1b033","name":"Look reference.png"}],"files":[{"id":"64dc61bf-cc06-4836-b252-79001234b711","name":"Phone clip.mp4"}],"folders":["/Users/tiny/Movies/Shoot 12 crawling"]},{"id":"ad072428-4c86-4584-84a8-2bb3046f6605","role":"assistant","text":"Got all three. The folder has 14 clips and one recording. Say the word and I start the edit with your usual setup.","at":1794418377722,"status":"done","steps":["Reading files","Looking at the AI Editor's edits"],"choices":["Start with my usual setup","Change the setup"]},{"id":"91d0a035-2631-40a4-8693-813c972c776c","role":"user","text":"Sum up yesterday's comments: what do people ask most?","at":1794418617723,"task":{"id":"task-daily-comments","name":"Daily comments"}},{"id":"db45300d-d902-40db-8bb7-0c623e52f696","role":"assistant","text":"Most asked yesterday: **when to start tummy time** (11 comments) and **how long per day** (7).","at":1794418677724,"status":"done","steps":["Reading the comments"]},{"id":"b0d5a7e6-4e8a-44aa-83aa-be476d33d1fc","role":"user","text":"Clear out the old renders on my Mac, keep this week's.","at":1794418857725,"quote":"Exports: 41 GB","pasted":["render-list.txt"]},{"id":"e5d113b3-8af3-4578-88b0-17d6038ef0c0","role":"assistant","text":"I listed the folder. Three renders are older than a week (11.2 GB). Deleting them needs your OK:","at":1794418917727,"status":"done","steps":["Reading files","Running a command"],"approvals":[{"id":"49c96110-9d2f-4f67-9e3e-fef7e77d48a1","tool":"Bash","summary":"Run a command: List the exports folder","detail":"ls -la ~/Movies/Exports","at":1794418917726,"status":"allowed"},{"id":"cdbac339-d47a-425e-8ed7-baed97c011de","tool":"Bash","summary":"Run a command: Delete three renders older than a week","detail":"rm ~/Movies/Exports/tummy-v1.mov ~/Movies/Exports/tummy-v2.mov ~/Movies/Exports/hanging-test.mov","at":1794419217718,"status":"waiting"}]}],"past":[{"id":"541e87e9-a17c-4521-a0e6-c598dd85bc72","title":"Write three hooks for a reel about carrying positions.","at":1794325677729,"count":2},{"id":"ea83ec28-66dc-4ad0-9792-e8bb687a5cf9","title":"Monday numbers","at":1794160137732,"count":3}],"pending":null,"navigate":null}
    """#

    // the same with no AI connected (fixtures/assistant-none.json, its messages cut to the first)
    static let none = #"""
    {"id":"3441cbd5-c2c7-4ca9-b10f-1cddb2cad321","provider":"none","aiName":"","tools":false,"messages":[{"id":"bb056e37-c4f1-48a8-8e3a-6c9fcd13a9d5","role":"user","text":"What is waiting on me today?","at":1794417177718}],"past":[{"id":"541e87e9-a17c-4521-a0e6-c598dd85bc72","title":"Write three hooks for a reel about carrying positions.","at":1794325677729,"count":2},{"id":"ea83ec28-66dc-4ad0-9792-e8bb687a5cf9","title":"Monday numbers","at":1794160137732,"count":3}],"pending":null,"navigate":null}
    """#

    private func view(_ json: String) throws -> AssistantView {
        try JSONDecoder().decode(AssistantView.self, from: Data(json.utf8))
    }

    func testOpeningKeepsItsSourceTimes() throws {
        let data = #"{"id":"first","title":"Jump","src":"/api/library/media/take/play","href":"/library","opening":{"start":2.25,"end":4.5}}"#
        let clip = try JSONDecoder().decode(AssistantMedia.self, from: Data(data.utf8))
        XCTAssertEqual(clip.opening?.start, 2.25)
        XCTAssertEqual(clip.opening?.end, 4.5)
        XCTAssertNil(clip.cut)
    }

    func testOpeningBoundsSurviveDeferredLoadAndRenewal() {
        let opening = AssistantMedia.Opening(start: 2.25, end: 4.5)
        for (resume, expected) in [(0.0, 2.25), (3.0, 3.0), (5.0, 2.25)] {
            let item = AVPlayerItem(asset: AVMutableComposition())
            let time = opening.configure(item, resume: CMTime(seconds: resume, preferredTimescale: 600))
            XCTAssertEqual(time.seconds, expected)
            XCTAssertEqual(item.reversePlaybackEndTime.seconds, 2.25)
            XCTAssertEqual(item.forwardPlaybackEndTime.seconds, 4.5)
        }
    }

    func testTheServersConversationReads() throws {
        let view = try view(Self.seeded)
        XCTAssertTrue(view.connected)
        XCTAssertNil(view.thinking)
        XCTAssertNil(view.navigate)
        XCTAssertEqual(view.messages.map(\.role), ["user", "assistant", "note", "user", "assistant", "user", "assistant", "user", "assistant"])
        XCTAssertEqual(view.past.map(\.count), [2, 3])

        let reply = view.messages[1]
        XCTAssertEqual(reply.status, "done")
        XCTAssertEqual(reply.steps?.count, 5)
        XCTAssertEqual(reply.work?.map(\.status), ["running", "done", "failed"])
        XCTAssertEqual(reply.work?.first?.detail, "Waiting for your go: B-roll")
        XCTAssertEqual(reply.media?.first?.src.hasSuffix("/v/1/play"), true)
        XCTAssertEqual(reply.media?.first?.duration, 10)
        XCTAssertEqual(reply.choices, ["Looks good, carry on", "Show me the look sheet"])

        // what a message of his can carry: a picture, a video, a folder on the Mac
        let shoot = view.messages[3]
        XCTAssertEqual(shoot.images?.map(\.name), ["Look reference.png"])
        XCTAssertEqual(shoot.files?.map(\.name), ["Phone clip.mp4"])
        XCTAssertEqual(shoot.folders, ["/Users/tiny/Movies/Shoot 12 crawling"])
        XCTAssertNil(shoot.status)
        // a scheduled task's run
        XCTAssertEqual(view.messages[5].task?.name, "Daily comments")

        let asked = view.messages[7]
        XCTAssertEqual(asked.quote, "Exports: 41 GB")
        XCTAssertEqual(asked.pasted, ["render-list.txt"])
        XCTAssertEqual(view.messages[8].approvals?.map(\.status), ["allowed", "waiting"])
        XCTAssertEqual(view.messages[8].approvals?.last?.detail.hasPrefix("rm ~/Movies/Exports/"), true)
    }

    func testAYesNoQuestionReads() throws {
        // HAND-MADE to the contract on the server's branch (contracts/assistant.ts, AssistantConfirm): no server
        // answer with `confirms` is captured yet. The last one is cut short on purpose.
        let view = try view(#"""
        {"id":"c1","provider":"claude","aiName":"Claude Code","tools":true,"pending":null,"navigate":null,"past":[],
         "messages":[{"id":"m2","role":"assistant","text":"Two of them never run any more:","at":1794158378251,"status":"done",
          "confirms":[
           {"id":"q1","question":"Delete the scheduled task “Monday comments”?","at":1794158378300,"status":"waiting"},
           {"id":"q2","question":"Send the reel to the client?","at":1794158378400,"status":"failed","result":"The share link is switched off for this video."},
           {"id":"q3","status":"later-word"}]}]}
        """#)
        let confirms = try XCTUnwrap(view.messages.first?.confirms)
        XCTAssertEqual(confirms.map(\.status), ["waiting", "failed", "later-word"])
        XCTAssertEqual(confirms[0].question, "Delete the scheduled task “Monday comments”?")
        XCTAssertNil(confirms[0].result)
        XCTAssertEqual(confirms[1].result, "The share link is switched off for this video.")
        // a question with fields missing does not take the conversation with it
        XCTAssertEqual(confirms[2].question, "")
        XCTAssertEqual(view.messages.count, 1)
        // an older server sends none
        XCTAssertNil(try self.view(Self.seeded).messages[8].confirms)
    }

    func testPersonalSkillReview() throws {
        let card = try JSONDecoder().decode(AssistantConfirm.self, from: Data(#"""
        {"id":"q1","question":"Update your personal skill?","status":"waiting",
         "skill":{"scope":"Tiny Acrobatics","reason":"Show the result","quotes":["Show the landing","Start at the end"],"suggested":true,
                  "before":{"when":"Opening","body":"Start at takeoff"},"draft":{"when":"Opening","body":"Start with the landing"}}}
        """#.utf8))
        XCTAssertTrue(try XCTUnwrap(card.skill).suggested)
        XCTAssertEqual(card.skill?.before?.body, "Start at takeoff")
        XCTAssertEqual(card.skill?.draft.body, "Start with the landing")
        XCTAssertNil(card.skill?.saved)
    }

    func testSkillEditCanBeRetriedAfterFailedSave() async {
        var draft = AssistantConfirm.Skill.Instructions(when: String(repeating: "a", count: 160), body: String(repeating: "b", count: 20_000))
        XCTAssertNil(draft.whenError)
        XCTAssertNil(draft.bodyError)
        draft.when += "a"
        draft.body += "b"
        XCTAssertNotNil(draft.whenError)
        XCTAssertNotNil(draft.bodyError)
        draft.when = "Opening"
        draft.body = "Keep this rewrite"
        var attempts = [String]()
        let model = AssistantModel()
        model.server = { AssistantServer(queue: nil, call: { @MainActor _, method, json in
            if method == "POST" {
                let skill = (json as? [String: Any])?["skill"] as? [String: String]
                attempts.append(skill?["body"] ?? "")
                if attempts.count == 1 { throw ToolsetAPI.Failure(status: 0, message: "Disconnected") }
            }
            return Data(AssistantTests.seeded.utf8)
        }) }
        let failure = await model.answer(confirm: "q1", yes: true, skill: draft)
        XCTAssertNotNil(failure)
        let retry = await model.answer(confirm: "q1", yes: true, skill: draft)
        XCTAssertNil(retry)
        XCTAssertEqual(attempts, [draft.body, draft.body])
    }

    func testNoAIConnectedReads() throws {
        let view = try view(Self.none)
        XCTAssertFalse(view.connected)
        XCTAssertEqual(view.aiName, "")
        XCTAssertEqual(view.messages.first?.text, "What is waiting on me today?")
    }

    // MARK: The queue

    private func scratch() -> URL {
        FileManager.default.temporaryDirectory.appendingPathComponent("outbox-\(UUID().uuidString).json")
    }

    func testChangingAccountsSavesAndReplacesTheDraft() {
        let first = scratch(), second = scratch()
        defer { for url in [first, second] { try? FileManager.default.removeItem(at: url) } }
        let draft = AssistantDraft()
        draft.keep(at: first)
        draft.putBack(.init(text: "one", images: [.init(name: "one.jpg", jpeg: Data([1]))]))
        draft.keep(at: nil)
        draft.keep(at: second)
        XCTAssertTrue(draft.isEmpty)
        draft.text = "two"
        draft.keep(at: first)
        XCTAssertEqual(draft.text, "one")
        XCTAssertEqual(draft.pictures.count, 1)
        draft.keep(at: second)
        XCTAssertEqual(draft.text, "two")
        XCTAssertTrue(draft.pictures.isEmpty)
    }

    func testRouteQueuesMergeOnceWithPhotos() {
        let a = scratch(), b = scratch(), destination = scratch()
        defer {
            for file in [a, b, destination] {
                try? FileManager.default.removeItem(at: file)
                try? FileManager.default.removeItem(at: AssistantOutbox.picturesDir(for: file))
            }
        }
        let outbox = AssistantOutbox()
        let first = QueuedMessage(text: "one", images: [.init(name: "one.jpg", jpeg: Data([1]))])
        outbox.open(a)
        outbox.add(first)
        outbox.open(b)
        outbox.add(first)
        outbox.add(.init(text: "two"))
        outbox.open(destination, migrating: [a, b])
        outbox.open(nil)
        outbox.open(destination, migrating: [a, b])
        XCTAssertEqual(outbox.items.map(\.text), ["one", "two"])
        XCTAssertEqual(outbox.items.first, first)
    }

    func testDraftMigrationKeepsDifferentDraftsSeparateAndRestoresEachOnce() throws {
        let a = scratch(), b = scratch(), destination = scratch()
        defer { for file in [a, b, destination] { try? FileManager.default.removeItem(at: file) } }
        let first = QueuedMessage(text: "one", images: [.init(name: "one.jpg", jpeg: Data([1]))])
        let second = QueuedMessage(text: "two")
        try JSONEncoder().encode(first).write(to: a)
        try JSONEncoder().encode(second).write(to: b)
        let draft = AssistantDraft()
        draft.keep(at: destination, migrating: [a, b])
        XCTAssertEqual(draft.text, "one")
        XCTAssertNotNil(draft.notice)
        XCTAssertTrue(FileManager.default.fileExists(atPath: b.path))
        draft.keep(at: nil)
        try JSONEncoder().encode(first).write(to: a) // an earlier copy interrupted before removal
        draft.keep(at: destination, migrating: [a, b])
        XCTAssertEqual(draft.text, "one")
        XCTAssertEqual(draft.pictures.count, 1)
        XCTAssertFalse(FileManager.default.fileExists(atPath: a.path))
        _ = draft.take()
        draft.keep(at: nil)
        draft.keep(at: destination, migrating: [a, b])
        XCTAssertEqual(draft.text, "two")
    }

    func testFailedQueueWriteDoesNotOfferImportedMessagesForSending() async throws {
        let fm = FileManager.default
        let a = scratch(), folder = scratch(), file = folder.appendingPathComponent("queue.json")
        defer { for url in [a, folder] { try? fm.removeItem(at: url) } }
        try JSONEncoder().encode([QueuedMessage(text: "one")]).write(to: a)
        try fm.createDirectory(at: folder, withIntermediateDirectories: true)
        try fm.setAttributes([.posixPermissions: 0o500], ofItemAtPath: folder.path)
        let box = AssistantOutbox()
        box.open(file, migrating: [a])
        XCTAssertFalse(box.waiting)
        XCTAssertNotNil(box.recoveryNotice)
        XCTAssertTrue(fm.fileExists(atPath: a.path))
        try fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: folder.path)
        box.open(file, migrating: [a])
        XCTAssertEqual(box.items.map(\.text), ["one"])
        await box.drain { _ in .sent }
        box.open(nil)
        box.open(file, migrating: [a])
        XCTAssertTrue(box.items.isEmpty)
    }

    func testOldQueueLeftAfterSendingDoesNotSendTwice() async throws {
        let fm = FileManager.default
        let folder = scratch(), file = scratch(), a = folder.appendingPathComponent("old.json")
        try fm.createDirectory(at: folder, withIntermediateDirectories: true)
        defer {
            try? fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: folder.path)
            for url in [folder, file] { try? fm.removeItem(at: url) }
        }
        try JSONEncoder().encode([QueuedMessage(text: "one")]).write(to: a)
        try fm.setAttributes([.posixPermissions: 0o500], ofItemAtPath: folder.path)
        let box = AssistantOutbox()
        box.open(file, migrating: [a])
        XCTAssertTrue(fm.fileExists(atPath: a.path))
        XCTAssertTrue(box.waiting)
        await box.drain { _ in .sent }
        try fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: folder.path)
        let again = AssistantOutbox()
        again.open(file, migrating: [a])
        XCTAssertTrue(again.items.isEmpty)
        XCTAssertFalse(fm.fileExists(atPath: a.path))
    }

    func testMissingPhotoDefersMigrationUntilTheOriginalCanBeRead() throws {
        let fm = FileManager.default
        let a = scratch(), file = scratch()
        defer {
            for url in [a, file] {
                try? fm.removeItem(at: url)
                try? fm.removeItem(at: AssistantOutbox.picturesDir(for: url))
            }
        }
        let photo = AssistantOutbox.picturesDir(for: a).appendingPathComponent("one.jpg")
        let message = QueuedMessage(text: "one", images: [.init(id: "one", name: "one.jpg", jpeg: Data([1]))])
        let box = AssistantOutbox()
        box.open(a)
        box.add(message)
        try fm.removeItem(at: photo)
        box.open(file, migrating: [a])
        XCTAssertFalse(box.waiting)
        XCTAssertNotNil(box.recoveryNotice)
        XCTAssertTrue(fm.fileExists(atPath: a.path))
        try Data([1]).write(to: photo)
        box.open(file, migrating: [a])
        XCTAssertEqual(box.items, [message])
        XCTAssertNil(box.recoveryNotice)
        XCTAssertFalse(fm.fileExists(atPath: a.path))

        // A later write must also preserve an unreadable photo in the current queue.
        let current = AssistantOutbox.picturesDir(for: file).appendingPathComponent("one.jpg")
        try fm.removeItem(at: current)
        box.open(nil)
        box.open(file)
        XCTAssertFalse(box.waiting)
        box.add(QueuedMessage(text: "two"))
        try Data([1]).write(to: current)
        box.open(nil)
        box.open(file)
        XCTAssertEqual(box.items.map(\.text), ["one", "two"])
        XCTAssertEqual(box.items.first, message)
    }

    func testMalformedConversationKeepsTheLastGoodHistory() async {
        let model = AssistantModel()
        XCTAssertTrue(model.take(Data(Self.none.utf8)))
        let before = model.view
        for bad in [#"{}"#, #"{"messages":[]}"#, #"{"messages":{},"past":[]}"#, #"{"messages":[],"past":[null]}"#] {
            model.server = { AssistantServer(queue: nil, call: { _, _, _ in Data(bad.utf8) }) }
            await model.load()
            XCTAssertTrue(model.loadFailed)
            XCTAssertEqual(model.view, before)
        }
        XCTAssertTrue(model.take(Data(#"{"messages":[],"past":[]}"#.utf8)))
        XCTAssertEqual(model.view?.past, [])
    }

    func testAssistantReadFailureIsDistinctFromAnEmptyConversation() async {
        let model = AssistantModel()
        model.server = { AssistantServer(queue: nil, call: { _, _, _ in throw URLError(.timedOut) }) }
        await model.load()
        XCTAssertTrue(model.loadFailed)
        XCTAssertNil(model.view)
        XCTAssertTrue(model.take(Data(#"{"messages":[],"past":[]}"#.utf8)))
        XCTAssertFalse(model.loadFailed)
    }

    func testQueuedMessagesGoOldestFirstAndLeaveWhenSent() async {
        let outbox = AssistantOutbox()
        outbox.open(scratch())
        ["one", "two", "three"].forEach { outbox.add(QueuedMessage(text: $0)) }
        var sent: [String] = []
        for _ in 0..<5 {
            await outbox.drain { message in
                sent.append(message.text)
                return .sent
            }
        }
        XCTAssertEqual(sent, ["one", "two", "three"])
        XCTAssertTrue(outbox.items.isEmpty)
        XCTAssertFalse(outbox.waiting)
    }

    func testTheQueueSurvivesTheAppClosing() async {
        let file = scratch()
        let before = AssistantOutbox()
        before.open(file)
        before.add(QueuedMessage(text: "one", images: [.init(name: "Photo 1.jpg", jpeg: Data([0xFF, 0xD8, 0xFF]))]))
        before.add(QueuedMessage(text: "two", files: [.init(id: "f1", name: "Clip.mov")], quote: "a line"))

        let after = AssistantOutbox()
        after.open(file)
        XCTAssertEqual(after.items, before.items)
        XCTAssertEqual(after.items.first?.images.first?.jpeg, Data([0xFF, 0xD8, 0xFF]))
        XCTAssertEqual(after.items.last?.files.first?.name, "Clip.mov")

        // sent: gone from the disk too
        await after.drain { _ in .sent }
        let again = AssistantOutbox()
        again.open(file)
        XCTAssertEqual(again.items.map(\.text), ["two"])
        // no account: nothing is queued
        again.open(nil)
        XCTAssertTrue(again.items.isEmpty)
    }

    func testQueuedPicturesLiveInSidecarFilesMigrateLegacyInlineAndCleanUpOnRemove() async throws {
        let fm = FileManager.default
        let file = scratch()
        let dir = AssistantOutbox.picturesDir(for: file)
        defer {
            try? fm.removeItem(at: file)
            try? fm.removeItem(at: dir)
        }
        let pic1Bytes = Data(repeating: 0xAB, count: 4096)
        let pic2Bytes = Data(repeating: 0xCD, count: 2048)
        let pic1 = QueuedMessage.Picture(id: "pic-1", name: "Photo 1.jpg", jpeg: pic1Bytes)
        let pic2 = QueuedMessage.Picture(id: "pic-2", name: "Photo 2.jpg", jpeg: pic2Bytes)
        let m1 = QueuedMessage(text: "first", images: [pic1])
        let m2 = QueuedMessage(text: "second", images: [pic2])

        let outbox = AssistantOutbox()
        outbox.open(file)
        outbox.add(m1)
        outbox.add(m2)

        // JSON holds only the sidecar filename, not inline base64 picture bytes
        let jsonData = try Data(contentsOf: file)
        XCTAssertLessThan(jsonData.count, 1024)
        XCTAssertEqual(try Data(contentsOf: dir.appendingPathComponent("pic-1.jpg")), pic1Bytes)
        XCTAssertEqual(try Data(contentsOf: dir.appendingPathComponent("pic-2.jpg")), pic2Bytes)

        // Reloading restores full picture bytes transparently
        let reloaded = AssistantOutbox()
        reloaded.open(file)
        XCTAssertEqual(reloaded.items, [m1, m2])

        // Removing the first message cleans up only its sidecar file
        reloaded.remove(m1.id)
        XCTAssertFalse(fm.fileExists(atPath: dir.appendingPathComponent("pic-1.jpg").path))
        XCTAssertTrue(fm.fileExists(atPath: dir.appendingPathComponent("pic-2.jpg").path))

        // Sending the last message removes both the JSON and the sidecar folder
        await reloaded.drain { _ in .sent }
        XCTAssertFalse(fm.fileExists(atPath: file.path))
        XCTAssertFalse(fm.fileExists(atPath: dir.path))

        // Legacy inline JSON (encoded directly as [QueuedMessage]) still loads transparently
        let legacyBytes = Data([0xFF, 0xD8, 0xFF, 0xE0, 0x01, 0x02])
        let legacyMsg = QueuedMessage(text: "legacy", images: [.init(id: "leg-1", name: "Old.jpg", jpeg: legacyBytes)])
        try JSONEncoder().encode([legacyMsg]).write(to: file, options: .atomic)
        let migrated = AssistantOutbox()
        migrated.open(file)
        XCTAssertEqual(migrated.items, [legacyMsg])
        // Next save migrates the inline payload to a sidecar file
        migrated.retry(legacyMsg.id)
        XCTAssertEqual(try Data(contentsOf: dir.appendingPathComponent("leg-1.jpg")), legacyBytes)
    }

    func testOneMessageGoesAtATime() async {
        final class Seen {
            var sent: [String] = []
            var release: CheckedContinuation<Void, Never>?
        }
        let seen = Seen()
        let outbox = AssistantOutbox()
        outbox.add(QueuedMessage(text: "one"))
        outbox.add(QueuedMessage(text: "two"))
        let first = Task { @MainActor in
            await outbox.drain { message in
                seen.sent.append(message.text)
                await withCheckedContinuation { seen.release = $0 }
                return .sent
            }
        }
        while seen.release == nil { await Task.yield() }
        XCTAssertEqual(outbox.sending, outbox.items.first?.id)
        // the first is still on its way: a second try sends nothing
        await outbox.drain { message in
            seen.sent.append(message.text)
            return .sent
        }
        XCTAssertEqual(seen.sent, ["one"])
        seen.release?.resume()
        _ = await first.value
        XCTAssertNil(outbox.sending)
        XCTAssertEqual(outbox.items.map(\.text), ["two"])
    }

    func testAMessageThatCantGoYetStaysAndARefusedOneIsMarked() async {
        let outbox = AssistantOutbox()
        outbox.add(QueuedMessage(text: "one"))
        outbox.add(QueuedMessage(text: "two"))
        // no connection, or a reply still being written
        await outbox.drain { _ in .later }
        XCTAssertEqual(outbox.items.map(\.text), ["one", "two"])
        XCTAssertTrue(outbox.waiting)
        // the server will never take it: it stays, marked, and the next one goes
        await outbox.drain { _ in .refused("Photo 1.jpg is too big: send pictures under 8 MB.") }
        XCTAssertEqual(outbox.items.first?.failed, "Photo 1.jpg is too big: send pictures under 8 MB.")
        var sent: [String] = []
        await outbox.drain { message in
            sent.append(message.text)
            return .sent
        }
        XCTAssertEqual(sent, ["two"])
        XCTAssertFalse(outbox.waiting)
        // Try again puts it back in line
        outbox.retry(outbox.items[0].id)
        XCTAssertTrue(outbox.waiting)
    }

    func testAMessageTakenBackKeepsWhatIsInTheBox() {
        let draft = AssistantDraft()
        draft.putBack(QueuedMessage(text: "one", images: [.init(name: "Photo 1.jpg", jpeg: Data([1]))], files: [.init(id: "f1", name: "Clip.mov")]))
        XCTAssertEqual(draft.text, "one")
        draft.putBack(QueuedMessage(text: "two"))
        XCTAssertEqual(draft.text, "one\n\ntwo")
        // what it carried is ready to go again, the video without uploading twice
        let again = draft.take()
        XCTAssertEqual(again?.images.count, 1)
        XCTAssertEqual(again?.files, [.init(id: "f1", name: "Clip.mov")])
        XCTAssertTrue(draft.isEmpty)
    }

    func testALostAnswerIsNotSentTwice() throws {
        let messages = try view(Self.seeded).messages
        let hello = QueuedMessage(text: "Clear out the old renders on my Mac, keep this week's.")
        // tried when the note was the last message: the conversation now holds it after that
        XCTAssertTrue(AssistantModel.landed(hello, after: messages[2].id, in: messages))
        // tried after the last reply: it is not there yet
        XCTAssertFalse(AssistantModel.landed(hello, after: messages[8].id, in: messages))
        // the same words with a picture are another message
        let shoot = QueuedMessage(text: messages[3].text)
        XCTAssertFalse(AssistantModel.landed(shoot, after: messages[2].id, in: messages))
        // another chat is open by now
        XCTAssertFalse(AssistantModel.landed(hello, after: "gone", in: messages))
    }

    func testWhatAMessageSends() {
        let message = QueuedMessage(text: "Caption this", images: [.init(name: "Photo 1.jpg", jpeg: Data([0xFF, 0xD8, 0xFF, 0xE0]))],
                                    files: [.init(id: "f1", name: "Clip.mov")], quote: "a line")
        let body = AssistantModel.body(message, timezone: "Europe/Tallinn")
        XCTAssertEqual(body["text"] as? String, "Caption this")
        XCTAssertEqual(body["files"] as? [String], ["f1"])
        let image = (body["images"] as? [[String: String]])?.first
        XCTAssertEqual(image?["type"], "image/jpeg")
        XCTAssertEqual(image?["data"], "/9j/4A==")
        let context = body["context"] as? [String: String]
        XCTAssertEqual(context, ["path": "/m", "title": "iPhone app", "timezone": "Europe/Tallinn", "selection": "a line"])
        // words only: no empty lists
        let plain = AssistantModel.body(QueuedMessage(text: "Hello"), timezone: "Europe/Tallinn")
        XCTAssertNil(plain["images"])
        XCTAssertNil(plain["files"])
        XCTAssertNil(plain["again"])
        let retried = AssistantModel.body(QueuedMessage(text: "Hello", quote: "a line"), again: true, timezone: "Europe/Tallinn")
        XCTAssertEqual(retried["again"] as? Bool, true)
        XCTAssertEqual((retried["context"] as? [String: String])?["selection"], "a line")
        XCTAssertTrue(JSONSerialization.isValidJSONObject(body))
    }

    // MARK: Videos that go up while the message waits

    /// What the stand-in post saw, in order: each message's words and the file ids its body names.
    private final class Posted {
        var texts: [String] = []
        var files: [[String]] = []

        func post(_ message: QueuedMessage) -> AssistantOutbox.Outcome {
            texts.append(message.text)
            files.append(AssistantModel.body(message, timezone: "UTC")["files"] as? [String] ?? [])
            return .sent
        }
    }

    private final class Gate {
        var waiting: CheckedContinuation<Void, Never>?
        func pass() async { await withCheckedContinuation { waiting = $0 } }
        func open() {
            waiting?.resume()
            waiting = nil
        }
    }

    private func up(_ name: String, _ copy: String) -> QueuedMessage.Video { .init(name: name, copy: copy) }

    func testAMessageWaitsForItsVideoAndTheNextWaitsBehindIt() async {
        let gate = Gate()
        let posted = Posted()
        let file = scratch()
        let outbox = AssistantOutbox()
        outbox.open(file)
        outbox.serverWaits = false   // a server that takes a message only once its videos are up
        outbox.add(QueuedMessage(text: "Put this clip in Review", videos: [up("Clip.mov", "c1")]))
        outbox.add(QueuedMessage(text: "and write its post description"))
        // its video is not up: nothing goes, the plain one behind it included
        let tried = await outbox.drain { posted.post($0) }
        XCTAssertNil(tried)
        var moved = 0
        outbox.upload(.init(begin: { _ in "f1" }, send: { video, _, progress in
            XCTAssertEqual(video.file, "f1")
            progress(0.42)
            await gate.pass()
            return "f1"
        }), moved: { moved += 1 })
        while gate.waiting == nil { await Task.yield() }
        // the server's id is kept on disk from the moment it is given; how far it got is not
        let reread = AssistantOutbox()
        reread.open(file)
        XCTAssertEqual(reread.items.first?.videos?.first?.file, "f1")
        while outbox.progress.isEmpty { await Task.yield() }
        XCTAssertEqual(outbox.progress.values.first, 0.42)
        let held = await outbox.drain { posted.post($0) }
        XCTAssertNil(held)
        // a second call while it goes up starts nothing new
        outbox.upload(.init(begin: { _ in XCTFail("begun twice"); return "" }, send: { _, _, _ in XCTFail("two at once"); return "" }),
                      moved: {})
        gate.open()
        await outbox.settled()
        XCTAssertEqual(moved, 2)   // its id, then the video up
        XCTAssertEqual(outbox.items[0].files, [.init(id: "f1", name: "Clip.mov")])
        XCTAssertNil(outbox.items[0].videos)
        XCTAssertTrue(outbox.progress.isEmpty)
        await outbox.drain { posted.post($0) }
        await outbox.drain { posted.post($0) }
        XCTAssertEqual(posted.texts, ["Put this clip in Review", "and write its post description"])
        XCTAssertEqual(posted.files, [["f1"], []])
    }

    func testVideosGoUpInTheOrderTheMessagesWereSent() async {
        let outbox = AssistantOutbox()
        outbox.add(QueuedMessage(text: "one", videos: [up("A.mov", "a"), up("B.mov", "b")]))
        outbox.add(QueuedMessage(text: "two"))
        outbox.add(QueuedMessage(text: "three", videos: [up("C.mov", "c")]))
        var begun: [String] = []
        var sent: [String] = []
        outbox.upload(.init(begin: { video in
            begun.append(video.name)
            return "id-" + video.copy
        }, send: { video, _, _ in
            sent.append(video.name)
            return video.file ?? ""
        }), moved: {})
        await outbox.settled()
        XCTAssertEqual(begun, ["A.mov", "B.mov", "C.mov"])
        XCTAssertEqual(sent, ["A.mov", "B.mov", "C.mov"])
        XCTAssertEqual(outbox.items.map { $0.files.map(\.id) }, [["id-a", "id-b"], [], ["id-c"]])
    }

    func testNoConnectionKeepsTheMessageWaiting() async {
        let posted = Posted()
        let outbox = AssistantOutbox()
        outbox.serverWaits = false
        outbox.add(QueuedMessage(text: "one", videos: [up("Clip.mov", "c1")]))
        outbox.add(QueuedMessage(text: "two"))
        let offline = { (status: Int) in ToolsetAPI.Failure(status: status, message: "No connection to Creator Toolset") }
        // no answer to its first call, a server restarting, then a connection that drops while the parts go
        outbox.upload(.init(begin: { _ in throw offline(0) }, send: { _, _, _ in "" }), moved: {})
        await outbox.settled()
        outbox.upload(.init(begin: { _ in throw offline(503) }, send: { _, _, _ in "" }), moved: {})
        await outbox.settled()
        outbox.upload(.init(begin: { _ in "f1" }, send: { _, _, _ in throw offline(0) }), moved: {})
        await outbox.settled()
        // nothing said, nothing overtakes it: the next read of the chat starts it again, from its upload
        XCTAssertNil(outbox.items[0].failed)
        XCTAssertEqual(outbox.items[0].videos?.first?.file, "f1")
        let tried = await outbox.drain { posted.post($0) }
        XCTAssertNil(tried)
        XCTAssertEqual(outbox.items.count, 2)
    }

    func testAFailedUploadIsMarkedAndTheMessagesBehindItGo() async {
        let posted = Posted()
        let outbox = AssistantOutbox()
        outbox.open(scratch())
        outbox.serverWaits = false
        outbox.add(QueuedMessage(text: "one", videos: [up("Clip.mov", "c1")]))
        outbox.add(QueuedMessage(text: "two"))
        var moved = 0
        outbox.upload(.init(begin: { _ in "f1" }, send: { _, _, _ in throw ToolsetAPI.Failure(status: 400, message: "Part refused") }),
                      moved: { moved += 1 })
        await outbox.settled()
        // marked Not sent, with the reason, and out of the way
        XCTAssertEqual(outbox.items[0].failed, "Part refused")
        XCTAssertEqual(moved, 2)
        XCTAssertEqual(outbox.shown.map(\.text), ["one", "two"])
        await outbox.drain { posted.post($0) }
        XCTAssertEqual(posted.texts, ["two"])
        // a Not sent message's videos wait for Try again
        outbox.upload(.init(begin: { _ in XCTFail("without Try again"); return "" }, send: { _, _, _ in XCTFail("without Try again"); return "" }),
                      moved: {})
        await outbox.settled()
        // Try again: back in line, the video carries on from its upload and the message goes with it
        outbox.retry(outbox.items[0].id)
        outbox.upload(.init(begin: { _ in XCTFail("begun again"); return "" }, send: { video, _, _ in video.file ?? "" }), moved: {})
        await outbox.settled()
        await outbox.drain { posted.post($0) }
        XCTAssertEqual(posted.texts, ["two", "one"])
        XCTAssertEqual(posted.files.last, ["f1"])
    }

    func testAServerThatKeepsFailingThePartsDoesNotHoldTheLineForEver() async {
        let posted = Posted()
        let outbox = AssistantOutbox()
        outbox.add(QueuedMessage(text: "one", videos: [up("Clip.mov", "c1")]))
        outbox.add(QueuedMessage(text: "two"))
        let full = ToolsetAPI.Failure(status: 500, message: "ENOSPC: no space left on device")
        // a server error while the video gets further each time: it keeps waiting
        for step in 1...6 {
            outbox.upload(.init(begin: { _ in "f1" }, send: { _, _, progress in
                progress(Double(step) / 10)
                try await Task.sleep(for: .milliseconds(20))
                throw full
            }), moved: {})
            await outbox.settled()
        }
        XCTAssertNil(outbox.items[0].failed)
        // no further, a few times in a row: Not sent, with the server's words, and the next one goes
        for _ in 1..<AssistantOutbox.maxStalls {
            outbox.upload(.init(begin: { _ in "f1" }, send: { _, _, _ in throw full }), moved: {})
            await outbox.settled()
        }
        XCTAssertEqual(outbox.items[0].failed, "ENOSPC: no space left on device")
        await outbox.drain { posted.post($0) }
        XCTAssertEqual(posted.texts, ["two"])
        // no answer at all is never counted: that is no connection
        let offline = AssistantOutbox()
        offline.add(QueuedMessage(text: "one", videos: [up("Clip.mov", "c1")]))
        for _ in 1...(2 * AssistantOutbox.maxStalls) {
            offline.upload(.init(begin: { _ in throw ToolsetAPI.Failure(status: 0, message: "No connection") }, send: { _, _, _ in "" }),
                           moved: {})
            await offline.settled()
        }
        XCTAssertNil(offline.items[0].failed)
    }

    func testWhatWaitsAndWhatFails() throws {
        XCTAssertTrue(AssistantUpload.waits(ToolsetAPI.Failure(status: 0, message: "No connection to Creator Toolset")))
        XCTAssertTrue(AssistantUpload.waits(ToolsetAPI.Failure(status: 502, message: "HTTP 502")))
        // a part whose answer came late (the server is still joining the file) carries on from the parts it has
        XCTAssertTrue(AssistantUpload.waits(ToolsetAPI.Failure(status: 408, message: "No answer from the server")))
        // a refusal, a copy that is gone: Not sent
        XCTAssertFalse(AssistantUpload.waits(ToolsetAPI.Failure(status: 400, message: "Part refused")))
        XCTAssertFalse(AssistantUpload.waits(ToolsetAPI.Failure(status: 401, message: "Sign in again")))
        XCTAssertFalse(AssistantUpload.waits(AssistantUpload.Unreadable(name: "Clip.mov")))
        XCTAssertFalse(AssistantUpload.waits(CocoaError(.fileReadNoSuchFile)))
    }

    func testAVideoThatCanNoLongerBeReadIsNotSentAndAsksNothingOfTheServer() async throws {
        // a server nobody answers at: a request would come back as "no connection", which waits
        let api = API(server: URL(string: "http://127.0.0.1:9")!, cookie: nil, username: "tiny")
        let gone = up("Clip.mov", "gone-\(UUID().uuidString)")
        XCTAssertFalse(gone.readable)
        do {
            _ = try await AssistantUpload.send(gone.url, name: gone.name, resuming: "f1", api: api, begun: { _ in }, progress: { _ in })
            XCTFail("sent")
        } catch {
            XCTAssertTrue(error is AssistantUpload.Unreadable)
            XCTAssertEqual(error.localizedDescription, "Clip.mov can no longer be read: take it back and add it again")
        }
    }

    func testAQueueReadFromDiskCarriesOnWhereItStopped() async {
        let file = scratch()
        let before = AssistantOutbox()
        before.open(file)
        before.add(QueuedMessage(text: "one", videos: [up("Clip.mov", "c1")]))
        before.add(QueuedMessage(text: "two"))
        // the server gave the upload its id, then the connection dropped and the app was closed
        before.upload(.init(begin: { _ in "f9" }, send: { _, _, _ in throw ToolsetAPI.Failure(status: 0, message: "The upload stopped") }),
                      moved: {})
        await before.settled()

        let after = AssistantOutbox()
        after.open(file)
        after.serverWaits = false
        XCTAssertEqual(after.items.map(\.text), ["one", "two"])
        var resumed: String?
        after.upload(.init(begin: { _ in XCTFail("started again"); return "" }, send: { video, _, _ in
            resumed = video.file
            return "f9"
        }), moved: {})
        await after.settled()
        // it carries on with the same upload, not from the start
        XCTAssertEqual(resumed, "f9")
        let posted = Posted()
        await after.drain { posted.post($0) }
        await after.drain { posted.post($0) }
        XCTAssertEqual(posted.texts, ["one", "two"])
        XCTAssertEqual(posted.files, [["f9"], []])
    }

    func testAQueueSavedByTheOlderAppStillReads() throws {
        // what the app wrote before videos could wait (JSONEncoder of the old QueuedMessage)
        let file = scratch()
        try Data(#"[{"id":"q1","text":"two","images":[],"files":[{"id":"f1","name":"Clip.mov"}],"quote":"a line"}]"#.utf8).write(to: file)
        let outbox = AssistantOutbox()
        outbox.open(file)
        XCTAssertEqual(outbox.items.map(\.text), ["two"])
        XCTAssertEqual(outbox.items.first?.files, [.init(id: "f1", name: "Clip.mov")])
        XCTAssertNil(outbox.items.first?.videos)
        XCTAssertTrue(AssistantOutbox.ready(outbox.items[0], serverWaits: false))
        XCTAssertTrue(AssistantOutbox.ready(outbox.items[0], serverWaits: true))
    }

    func testATakenBackMessageStopsItsUploadAndTheBoxKeepsItsVideo() async throws {
        // a real copy, as Photos leaves it, and one iOS has cleared away
        let kept = up("Clip.mov", "test-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: kept.url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data([1, 2, 3]).write(to: kept.url)
        defer { kept.discard() }
        let gone = up("Old.mov", "gone-\(UUID().uuidString)")

        let outbox = AssistantOutbox()
        outbox.add(QueuedMessage(text: "Put this in Review", videos: [kept, gone]))
        var started = false
        outbox.upload(.init(begin: { $0.name == "Clip.mov" ? "f1" : "f2" }, send: { _, _, _ in
            started = true
            try await Task.sleep(for: .seconds(60))
            return "f1"
        }), moved: {})
        while !started { await Task.yield() }
        let message = outbox.items[0]
        outbox.remove(message.id)
        // no box holds it here: at the next look its upload stops
        outbox.upload(.init(begin: { _ in "" }, send: { _, _, _ in "" }), moved: {})
        await outbox.settled()
        XCTAssertTrue(outbox.items.isEmpty)
        XCTAssertTrue(kept.readable)   // the box takes it back: its copy stays

        let draft = AssistantDraft()
        draft.putBack(message)
        XCTAssertEqual(draft.text, "Put this in Review")
        // the video carries on from its upload when it goes again; the one that can't be read is left out, and said
        XCTAssertEqual(draft.videos.map(\.name), ["Clip.mov"])
        XCTAssertEqual(draft.videos.first?.file, "f1")
        XCTAssertEqual(draft.notice, "A video could not be read")
        let again = try XCTUnwrap(draft.take())
        XCTAssertEqual(again.videos?.map(\.file), ["f1"])
        XCTAssertFalse(AssistantOutbox.ready(again, serverWaits: false))
        XCTAssertTrue(AssistantOutbox.ready(again, serverWaits: true))
    }

    func testSendEmptiesTheBoxWhileItsVideosHaveYetToGoUp() {
        let draft = AssistantDraft()
        draft.pretend(pictures: [], videos: [up("IMG_2041.MOV", "c1")])
        draft.text = "Caption this"
        let message = draft.take()
        XCTAssertEqual(message?.videos?.map(\.name), ["IMG_2041.MOV"])
        XCTAssertEqual(message?.files, [])
        XCTAssertTrue(draft.isEmpty)
        XCTAssertTrue(draft.videos.isEmpty)
    }

    // MARK: A server that waits for the videos itself (SEND-NOW.md)

    func testAServerThatWaitsTakesTheMessageOnceItsVideoHasAnIdAndTheNextAtOnce() async {
        let named = Gate()
        let parts = Gate()
        let posted = Posted()
        let outbox = AssistantOutbox()
        outbox.open(scratch())
        XCTAssertFalse(outbox.serverWaits)   // not known until the server says so
        outbox.serverWaits = true
        outbox.add(QueuedMessage(text: "Put this clip in Review", videos: [up("Clip.mov", "c1")]))
        outbox.add(QueuedMessage(text: "and write its post description"))
        // the server takes the message when it is answered as if it came from it
        let send = { (message: QueuedMessage) -> AssistantOutbox.Outcome in
            if !AssistantOutbox.ready(message, serverWaits: false) { outbox.carry(message.id, reply: "r1") }
            return posted.post(message)
        }
        outbox.upload(.init(begin: { _ in
            await named.pass()
            return "f1"
        }, send: { _, _, progress in
            progress(0.5)
            await parts.pass()
            return "f1"
        }), moved: {})
        while named.waiting == nil { await Task.yield() }
        // no id for its video yet: it holds the line
        let early = await outbox.drain(send: send)
        XCTAssertNil(early)
        named.open()
        while parts.waiting == nil { await Task.yield() }
        // it goes with the id while its video goes up, and the next one goes straight after it
        await outbox.drain(send: send)
        await outbox.drain(send: send)
        XCTAssertEqual(posted.texts, ["Put this clip in Review", "and write its post description"])
        XCTAssertEqual(posted.files, [["f1"], []])
        // it stays only for its video, out of the feed: the conversation shows it
        XCTAssertEqual(outbox.items.map(\.reply), ["r1"])
        XCTAssertTrue(outbox.shown.isEmpty)
        while outbox.carried["f1"] != 0.5 { await Task.yield() }
        XCTAssertTrue(outbox.waiting)   // the chat is read again meanwhile: a stopped upload starts again on it
        let more = await outbox.drain(send: send)
        XCTAssertNil(more)
        // its last video up: nothing is left of it here
        parts.open()
        await outbox.settled()
        XCTAssertTrue(outbox.items.isEmpty)
    }

    func testAFailedVideoOfAMessageTheServerTookComesBackAsNotSent() async throws {
        let outbox = AssistantOutbox()
        outbox.add(QueuedMessage(text: "one", videos: [up("Clip.mov", "c1")], reply: "r1"))
        outbox.add(QueuedMessage(text: "two", videos: [up("Other.mov", "c2")], reply: "r2"))
        XCTAssertTrue(outbox.shown.isEmpty)
        outbox.upload(.init(begin: { _ in "f" }, send: { video, _, _ in
            if video.name == "Clip.mov" { throw AssistantUpload.Unreadable(name: "Clip.mov") }
            return "f"
        }), moved: {})
        await outbox.settled()
        // its reply is still held on the server: it shows, Not sent, until the phone has stopped that reply
        XCTAssertEqual(outbox.shown.map(\.text), ["one"])
        XCTAssertEqual(outbox.items[0].failed, "Clip.mov can no longer be read: take it back and add it again")
        outbox.detach(outbox.items[0].id)
        XCTAssertNil(outbox.items[0].reply)
        // the one after it went on and is done here
        XCTAssertEqual(outbox.items.map(\.text), ["one"])
        // a reply he stopped himself: the video goes up no more
        outbox.add(QueuedMessage(text: "three", videos: [up("Third.mov", "c3")], reply: "r3"))
        outbox.drop(outbox.items[1].id)
        XCTAssertEqual(outbox.items.map(\.text), ["one"])
    }

    func testAWaitingReplyAndItsVideosRead() throws {
        // GET /api/assistant on the test server while the phone's video went up and two more messages had been
        // sent (its earlier messages and earlier chats cut): the video's message, its held reply, the two behind it
        let view = try view(#"""
        {"id":"3441cbd5-c2c7-4ca9-b10f-1cddb2cad321","provider":"claude","aiName":"Claude Code","tools":true,"messages":[{"id":"1c67357d-ad25-499d-80d1-650730470e78","role":"user","text":"One with a clip","at":1794448591618,"files":[{"id":"46a70c3e-cc07-4ee9-86f1-0d6321e4f373","name":"Tiny clip A.mp4","uploading":true}]},{"id":"294c7820-b888-4028-a7ba-c511b911c298","role":"assistant","text":"","at":1794448591619,"status":"thinking","wait":{"for":"videos","videos":1,"text":"Waiting for a video to upload"}},{"id":"70254445-cad4-45a8-9455-852a22777529","role":"user","text":"Two","at":1794448591807},{"id":"9c402a25-2a27-44e6-810b-5bf0b20ea024","role":"assistant","text":"","at":1794448591808,"status":"thinking","wait":{"for":"reply","text":"Waiting for the reply before it"}},{"id":"1270f08a-cc76-44af-b01e-ff0ecd8a5fe3","role":"user","text":"Three","at":1794448591993},{"id":"299c8ee6-c18f-446c-b7d8-81bb704f8a1f","role":"assistant","text":"","at":1794448591994,"status":"thinking","wait":{"for":"reply","text":"Waiting for the reply before it"}}],"past":[],"pending":null,"navigate":null,"sendNow":true}
        """#)
        XCTAssertEqual(view.messages[0].files?.map(\.uploading), [true])
        XCTAssertEqual(view.messages.compactMap(\.wait?.text),
                       ["Waiting for a video to upload", "Waiting for the reply before it", "Waiting for the reply before it"])
        // none is being written: the working line is about the first that waits, and counts nothing
        XCTAssertEqual(view.thinking?.id, "294c7820-b888-4028-a7ba-c511b911c298")
        XCTAssertTrue(view.sendNow)
        // an older server sends none of it: the phone holds a message until its videos are up
        let older = try self.view(Self.seeded)
        XCTAssertFalse(older.sendNow)
        XCTAssertNil(older.messages[3].files?.first?.uploading)
        XCTAssertNil(older.messages[1].wait)
        // a video still going up is named by the id the server gave it
        let body = AssistantModel.body(QueuedMessage(text: "Caption this", files: [.init(id: "f2", name: "Pier.mov")],
                                                     videos: [.init(name: "Beach.mov", copy: "c1", file: "f1")]))
        XCTAssertEqual(body["files"] as? [String], ["f2", "f1"])
        // its videos go on up after the reply: a server that knows it starts the reply at once
        XCTAssertEqual(body["later"] as? Bool, true)
        XCTAssertNil(AssistantModel.body(QueuedMessage(text: "Done", files: [.init(id: "f2", name: "Pier.mov")]))["later"])
        XCTAssertFalse(older.videosLater)
    }

    // MARK: The model against a server that waits (the stand-in answers as the test server did: SEND-NOW.md)

    /// A server stood in for the real one. It keeps the chat and answers each call with the whole view, in
    /// the shapes captured from the test server: a message whose video is not in yet has `uploading`, its
    /// reply a `wait`, a reply behind another waits for it, and a stopped waiting reply ends as "*Stopped.*".
    @MainActor private final class Stand {
        var messages: [[String: Any]] = []
        /// What each `POST /turn` carried.
        var turns: [[String: Any]] = []
        /// The reply each `POST /stop` named.
        var stops: [String] = []
        /// Uploads begun and not all in yet.
        var missing: Set<String> = []
        /// The server starts a reply at once and its videos go on up after it (`videosLater`).
        var later = false

        var view: Data {
            try! JSONSerialization.data(withJSONObject: [
                "id": "3441cbd5-c2c7-4ca9-b10f-1cddb2cad321", "provider": "claude", "aiName": "Claude Code", "tools": true,
                "messages": messages, "past": [], "sendNow": true, "videosLater": later,
            ] as [String: Any])
        }

        /// A message and its reply, as the server files them: "u1" and "r1", "u2" and "r2"…
        func take(_ text: String, files: [String] = []) {
            let n = messages.count / 2 + 1
            var user: [String: Any] = ["id": "u\(n)", "role": "user", "text": text, "at": 1794444151905 + n]
            if !files.isEmpty {
                user["files"] = files.map { id -> [String: Any] in
                    missing.contains(id) ? ["id": id, "name": "Clip.mov", "uploading": true] : ["id": id, "name": "Clip.mov"]
                }
            }
            messages += [user, ["id": "r\(n)", "role": "assistant", "text": "", "at": 1794444151906 + n, "status": "thinking"]]
            settle()
        }

        /// The last part of a video landed: the server joins it and its reply may start.
        func arrived(_ file: String) {
            missing.remove(file)
            for index in messages.indices {
                guard var files = messages[index]["files"] as? [[String: Any]] else { continue }
                for at in files.indices where files[at]["id"] as? String == file { files[at]["uploading"] = nil }
                messages[index]["files"] = files
            }
            settle()
        }

        /// Who waits for what: the first open reply for its videos (or nothing: it is being written), the rest for it.
        private func settle() {
            var first = true
            for index in messages.indices where messages[index]["status"] as? String == "thinking" {
                let videos = (messages[index - 1]["files"] as? [[String: Any]] ?? []).filter { $0["uploading"] != nil }.count
                if !first {
                    messages[index]["wait"] = ["for": "reply", "text": "Waiting for the reply before it"]
                } else if videos > 0 {
                    messages[index]["wait"] = ["for": "videos", "videos": videos, "text": "Waiting for a video to upload"]
                } else {
                    messages[index]["wait"] = nil
                }
                first = false
            }
        }

        func call(_ path: String, _ method: String, _ json: Any?) throws -> Data {
            let body = json as? [String: Any] ?? [:]
            switch (method, path) {
            case ("POST", "/api/assistant/turn"):
                turns.append(body)
                if body["again"] as? Bool == true {
                    let n = messages.count + 1
                    messages.append(["id": "r\(n)", "role": "assistant", "text": "", "at": 1794444151906 + n, "started": 1794444151906 + n, "status": "thinking"])
                    settle()
                } else {
                    take(body["text"] as? String ?? "", files: body["files"] as? [String] ?? [])
                }
            case ("POST", "/api/assistant/stop"):
                let named = body["reply"] as? String
                guard let index = messages.firstIndex(where: {
                    $0["status"] as? String == "thinking" && (named == nil || $0["id"] as? String == named)
                }) else { throw ToolsetAPI.Failure(status: 404, message: "Nothing is running") }
                stops.append(named ?? "")
                messages[index]["status"] = "done"
                messages[index]["text"] = "*Stopped.*"
                messages[index]["wait"] = nil
                settle()
            default:
                break
            }
            return view
        }

        /// The model's way to it. A video gets the id "f-<its copy>"; `send` says how its parts go.
        func server(queue: URL? = nil,
                    send: @escaping @MainActor (QueuedMessage.Video) async throws -> Void = { _ in }) -> AssistantServer {
            AssistantServer(queue: queue, call: { @MainActor [self] path, method, json in
                try call(path, method, json)
            }, uploader: .init(begin: { @MainActor [self] video in
                missing.insert("f-" + video.copy)
                return "f-" + video.copy
            }, send: { @MainActor [self] video, _, _ in
                try await send(video)
                arrived(video.file ?? "")
                return video.file ?? ""
            }))
        }
    }

    private func until(_ what: String, _ done: () -> Bool) async {
        for _ in 0..<500 where !done() { try? await Task.sleep(for: .milliseconds(10)) }
        XCTAssertTrue(done(), what)
    }

    func testTheModelSendsAMessageWhileItsVideoGoesUpAndTheNextOnesStraightAfter() async {
        let stand = Stand()
        let parts = Gate()
        let model = AssistantModel()
        model.server = { stand.server(send: { _ in await parts.pass() }) }
        await model.load()
        model.send(QueuedMessage(text: "One with a clip", videos: [up("Clip.mov", "c1")]))
        model.send(QueuedMessage(text: "Two"))
        model.send(QueuedMessage(text: "Three"))
        await until("all three went") { stand.turns.count == 3 && model.view?.messages.count == 6 && model.outbox.items.count == 1 }
        // in the order sent, the first naming its video by the id the server gave it, and that video still going up
        XCTAssertEqual(stand.turns.map { $0["text"] as? String }, ["One with a clip", "Two", "Three"])
        XCTAssertEqual(stand.turns.map { $0["files"] as? [String] ?? [] }, [["f-c1"], [], []])
        XCTAssertNotNil(parts.waiting)
        // the conversation shows them, each reply with what it waits for; nothing is drawn twice
        XCTAssertTrue(model.outbox.shown.isEmpty)
        XCTAssertEqual(model.view?.messages.compactMap(\.wait?.text),
                       ["Waiting for a video to upload", "Waiting for the reply before it", "Waiting for the reply before it"])
        XCTAssertEqual(model.view?.messages[0].files?.first?.uploading, true)
        // the first stays on the phone only for its video, under its reply's id
        XCTAssertEqual(model.outbox.items.map(\.reply), ["r1"])
        // the working line is about the first one that waits, until one is being written
        XCTAssertEqual(model.view?.thinking?.id, "r1")
        // the last part lands: its reply starts, and nothing of it is left on the phone
        parts.open()
        await until("the video is up") { model.outbox.items.isEmpty }
        await model.load()
        XCTAssertNil(model.view?.messages[0].files?.first?.uploading)
        XCTAssertNil(model.view?.messages[1].wait)
        XCTAssertEqual(model.view?.thinking?.id, "r1")
        XCTAssertEqual(stand.turns.count, 3)
    }

    func testAnAnswerThatComesAfterTheConversationWasLeftIsNotShown() async {
        let stand = Stand()
        stand.take("Hello")
        let gate = Gate()
        let model = AssistantModel()
        model.server = { AssistantServer(queue: nil, call: { @MainActor _, _, _ in
            await gate.pass()
            return stand.view
        }) }
        let read = Task { await model.load() }
        await until("the read is out") { gate.waiting != nil }
        model.reset()   // signed out, or another computer picked
        gate.open()
        await read.value
        XCTAssertNil(model.view)
        XCTAssertNil(model.error)
    }

    func testAMessageTheServerAlreadyTookIsNotSentAgain() async {
        // the app was closed while the video went up: the message is in the chat, its reply waits
        let stand = Stand()
        stand.missing = ["f-c1"]
        stand.take("One with a clip", files: ["f-c1"])
        let file = scratch()
        let before = AssistantOutbox()
        before.open(file)
        before.add(QueuedMessage(text: "One with a clip", videos: [.init(name: "Clip.mov", copy: "c1", file: "f-c1")], reply: "r1"))
        var resumed: [String?] = []
        let model = AssistantModel()
        model.server = { stand.server(queue: file, send: { resumed.append($0.file) }) }
        await model.load()
        await until("the video is up") { model.outbox.items.isEmpty }
        // it carried on with the same upload, and nothing was sent a second time
        XCTAssertEqual(resumed, ["f-c1"])
        XCTAssertTrue(stand.turns.isEmpty)

        // the answer to a send was lost on the way: the message is in the chat, the phone still holds it as unsent
        let lost = Stand()
        lost.missing = ["f-c2"]
        lost.take("Two with a clip", files: ["f-c2"])
        let parts = Gate()
        let again = AssistantModel()
        again.server = { lost.server(send: { _ in await parts.pass() }) }
        again.outbox.add(QueuedMessage(text: "Two with a clip", videos: [.init(name: "Clip.mov", copy: "c2", file: "f-c2")], triedAfter: ""))
        await again.load()
        await until("it is known as taken") { again.outbox.items.first?.reply == "r1" }
        XCTAssertTrue(lost.turns.isEmpty)
        XCTAssertTrue(again.outbox.shown.isEmpty)
        parts.open()
        await until("its video is up") { again.outbox.items.isEmpty }

        // its reply ended meanwhile (stopped on the computer): its video goes up no more
        let ended = Stand()
        ended.missing = ["f-c3"]
        ended.take("Three with a clip", files: ["f-c3"])
        _ = try? ended.call("/api/assistant/stop", "POST", ["reply": "r1"])
        let third = AssistantModel()
        third.server = { ended.server(send: { _ in XCTFail("went up for a reply that ended") }) }
        third.outbox.add(QueuedMessage(text: "Three with a clip", videos: [.init(name: "Clip.mov", copy: "c3", file: "f-c3")], reply: "r1"))
        await third.load()
        XCTAssertTrue(third.outbox.items.isEmpty)
        XCTAssertTrue(ended.turns.isEmpty)

        // on a server that starts the reply at once, the reply ending is no reason to stop: the video goes on up,
        // and the message leaves once it is in
        let started = Stand()
        started.later = true
        started.missing = ["f-c4"]
        started.take("Four with a clip", files: ["f-c4"])
        _ = try? started.call("/api/assistant/stop", "POST", ["reply": "r1"])
        let four = Gate()
        var sent: [String] = []
        let fourth = AssistantModel()
        fourth.server = { started.server(send: { video in
            await four.pass()
            sent.append(video.file ?? "")
        }) }
        fourth.outbox.add(QueuedMessage(text: "Four with a clip", videos: [.init(name: "Clip.mov", copy: "c4", file: "f-c4")], reply: "r1"))
        await fourth.load()
        await until("its video goes up after the reply ended") { four.waiting != nil }
        XCTAssertEqual(fourth.outbox.items.count, 1)
        four.open()
        await until("its video is up") { fourth.outbox.items.isEmpty }
        XCTAssertEqual(sent, ["f-c4"])
        XCTAssertTrue(started.turns.isEmpty)
    }

    func testTheCrossStopsAWaitingReplyByItsIdAndTheNextOneGoesOn() async {
        let stand = Stand()
        let parts = Gate()
        var cancelled = false
        let model = AssistantModel()
        model.server = { stand.server(send: { _ in
            await parts.pass()
            cancelled = Task.isCancelled
            try Task.checkCancellation()
        }) }
        await model.load()
        model.send(QueuedMessage(text: "One with a clip", videos: [up("Clip.mov", "c1")]))
        model.send(QueuedMessage(text: "Two"))
        await until("both went") { stand.turns.count == 2 && parts.waiting != nil }
        await model.stop(reply: "r1")
        // that reply, by its id; his message stays in the chat and its video goes up no more
        XCTAssertEqual(stand.stops, ["r1"])
        XCTAssertEqual(model.view?.messages.map(\.text), ["One with a clip", "*Stopped.*", "Two", ""])
        XCTAssertEqual(model.view?.messages[1].status, "done")
        XCTAssertTrue(model.outbox.items.isEmpty)
        parts.open()
        await until("its upload was stopped") { cancelled }
        // the one behind it is being written now
        XCTAssertEqual(model.view?.thinking?.id, "r2")
        XCTAssertNil(model.view?.thinking?.wait)
        // a reply that has ended already: nothing to say
        await model.stop(reply: "r1")
        XCTAssertNil(model.error)
    }

    func testAVideoThatFailsStopsItsHeldReplyAndTheMessageComesBackAsNotSent() async {
        let stand = Stand()
        let parts = Gate()
        let model = AssistantModel()
        model.server = { stand.server(send: { _ in
            await parts.pass()
            throw AssistantUpload.Unreadable(name: "Clip.mov")
        }) }
        await model.load()
        model.send(QueuedMessage(text: "One with a clip", videos: [up("Clip.mov", "c1")]))
        model.send(QueuedMessage(text: "Two"))
        await until("both went") { stand.turns.count == 2 && parts.waiting != nil }
        parts.open()
        await until("its reply was stopped") { stand.stops == ["r1"] && model.outbox.items.first?.reply == nil }
        // the phone's again, marked, with Try again; the one behind it went on
        XCTAssertEqual(model.outbox.shown.map(\.text), ["One with a clip"])
        XCTAssertEqual(model.outbox.items.first?.failed, "Clip.mov can no longer be read: take it back and add it again")
        XCTAssertEqual(model.view?.messages.map(\.text), ["One with a clip", "*Stopped.*", "Two", ""])
        XCTAssertNil(model.view?.thinking?.wait)
    }

    func testTryAgainResendsInPlaceWithoutRepeatingThePrompt() async {
        let stand = Stand()
        stand.messages = [
            ["id": "u1", "role": "user", "text": "Do a fresh edit", "at": 1794444151900],
            ["id": "r1", "role": "assistant", "text": "Claude took over 20 minutes", "at": 1794444151901, "status": "error", "steps": ["Checked files"]],
        ]
        let gate = Gate()
        let model = AssistantModel()
        model.server = {
            AssistantServer(queue: nil, call: { @MainActor path, method, json in
                if method == "POST", path == "/api/assistant/turn" { await gate.pass() }
                return try stand.call(path, method, json)
            })
        }
        await model.load()
        guard let asked = model.view?.retryQuestion(at: 1) else { return XCTFail("expected retryable question") }
        XCTAssertEqual(asked.id, "u1")

        let first = Task { await model.retry(asked: asked) }
        await until("retry is in flight") { gate.waiting != nil && model.retrying }
        // nothing added to outbox (no duplicate user bubble), and a second tap while in flight is ignored
        XCTAssertTrue(model.outbox.items.isEmpty)
        await model.retry(asked: asked)
        gate.open()
        await first.value

        XCTAssertFalse(model.retrying)
        XCTAssertTrue(model.outbox.items.isEmpty)
        XCTAssertEqual(stand.turns.count, 1)
        XCTAssertEqual(stand.turns[0]["again"] as? Bool, true)
        XCTAssertEqual(stand.turns[0]["text"] as? String, "Do a fresh edit")
        XCTAssertEqual(model.view?.messages.map(\.role), ["user", "assistant", "assistant"])
        XCTAssertEqual(model.view?.thinking?.started, 1794444151909)

        // if the retried reply also fails, retryQuestion still walks back to u1, but never past a done reply
        stand.messages[2]["status"] = "error"
        await model.load()
        XCTAssertEqual(model.view?.retryQuestion(at: 2)?.id, "u1")
        stand.messages[1]["status"] = "done"
        await model.load()
        XCTAssertNil(model.view?.retryQuestion(at: 2))
    }

    // MARK: A video goes up from the moment it is picked

    func testAPickedVideoWaitsInTheBoxUntilSend() async {
        // owner, 2026-11-12: a picked video must not upload from the message box; Send makes the message, then it goes up
        let stand = Stand()
        var begun = 0
        let model = AssistantModel()
        model.server = { stand.server(send: { _ in begun += 1 }) }
        await model.load()
        model.draft.pretend(pictures: [], videos: [up("Clip.mov", "c1"), up("Other.mov", "c2")])
        for _ in 0..<50 { await Task.yield() }
        await model.outbox.settled()
        XCTAssertEqual(model.draft.videos.map(\.file), [nil, nil])
        XCTAssertEqual(begun, 0)
        XCTAssertTrue(stand.missing.isEmpty)
        // taken off before Send: nothing of it ever went
        model.draft.remove(video: model.draft.videos[1].id)
        // Send: the message goes, then its video goes up
        model.draft.text = "One with a clip"
        model.send(model.draft.take()!)
        await until("it went and its video is up") { stand.turns.count == 1 && model.outbox.items.isEmpty }
        XCTAssertEqual(stand.turns[0]["files"] as? [String], ["f-c1"])
        XCTAssertEqual(begun, 1)
    }

    func testTheBoxIsThereAgainAfterTheAppClosed() async throws {
        // owner, 2026-11-12: what is in the box persists when he leaves, closes the app and comes back
        let queue = scratch()
        let kept = up("Clip.mov", "test-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: kept.url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data([1, 2, 3]).write(to: kept.url)
        defer { kept.discard() }
        let stand = Stand()
        func opened() async -> AssistantModel {
            let model = AssistantModel()
            model.server = { stand.server(queue: queue) }
            await model.load()
            return model
        }
        let before = await opened()
        before.draft.text = "Make a reel"
        before.draft.pretend(pictures: [], videos: [kept, .coming()])
        try await Task.sleep(for: .milliseconds(600))
        // the app closed: the words and the video are back, the one still coming from Photos never came
        let after = await opened()
        XCTAssertEqual(after.draft.text, "Make a reel")
        XCTAssertEqual(after.draft.videos.map(\.name), ["Clip.mov"])
        XCTAssertTrue(stand.missing.isEmpty)   // nothing of it went up meanwhile
        // sent: nothing is kept of the box any more
        _ = after.draft.take()
        try await Task.sleep(for: .milliseconds(600))
        let again = await opened()
        XCTAssertTrue(again.draft.isEmpty)
    }

    func testSendDoesNotWaitForPhotosToHandAVideoOver() async throws {
        let stand = Stand()
        let model = AssistantModel()
        model.server = { stand.server() }
        await model.load()
        // picked, and Photos is still handing it over (a big video, one in iCloud): Send empties the box all the same
        let coming = model.draft.expect()
        XCTAssertEqual(model.draft.videos.map(\.pending), [true])
        model.draft.text = "One with a clip"
        let message = try XCTUnwrap(model.draft.take())
        XCTAssertTrue(model.draft.isEmpty)
        model.send(message)
        model.send(QueuedMessage(text: "Two"))
        // it waits on the phone for its video, and the one behind it waits too
        for _ in 0..<20 { await Task.yield() }
        XCTAssertTrue(stand.turns.isEmpty)
        XCTAssertEqual(model.outbox.shown.map(\.text), ["One with a clip", "Two"])
        // Photos hands it over: it gets its name, goes up, and the message goes
        let picked = AssistantPickedVideo(url: AssistantPickedVideo.folder.appendingPathComponent("test-\(UUID().uuidString)/IMG_2041.MOV"))
        model.draft.handed(coming, picked)
        await until("both went") { stand.turns.count == 2 }
        XCTAssertEqual(stand.turns.map { $0["text"] as? String }, ["One with a clip", "Two"])
        XCTAssertEqual((stand.turns[0]["files"] as? [String])?.count, 1)
        await until("the video is up") { model.outbox.items.isEmpty }

        // one Photos could not hand over: the message is marked, without it, and the next one goes
        let lost = model.draft.expect()
        model.draft.text = "Three with a clip"
        model.send(try XCTUnwrap(model.draft.take()))
        model.send(QueuedMessage(text: "Four"))
        model.draft.handed(lost, nil)
        await until("the next went") { stand.turns.count == 3 && model.outbox.items.count == 1 }
        XCTAssertEqual(stand.turns[2]["text"] as? String, "Four")
        XCTAssertEqual(model.outbox.items.map(\.failed), ["A video could not be read: add it again"])
        XCTAssertNil(model.outbox.items[0].videos)
        // still in the box when Photos gives up: it leaves the box, which says so
        let boxed = model.draft.expect()
        model.draft.handed(boxed, nil)
        XCTAssertTrue(model.draft.videos.isEmpty)
        XCTAssertEqual(model.draft.notice, "A video could not be read")
    }

    func testAVideoStillComingFromPhotosWhenTheAppClosedIsSaidSo() throws {
        let file = scratch()
        let before = AssistantOutbox()
        before.open(file)
        before.add(QueuedMessage(text: "one", videos: [.coming(), .init(name: "Clip.mov", copy: "c1", file: "f1")]))
        before.add(QueuedMessage(text: "two"))
        // no hand-over is running after a restart: the message says so instead of waiting for ever
        let after = AssistantOutbox()
        after.open(file)
        XCTAssertEqual(after.items[0].failed, "A video was still coming from Photos when the app closed: add it again")
        XCTAssertEqual(after.items[0].videos?.map(\.name), ["Clip.mov"])
        XCTAssertNil(after.items[1].failed)
        // a queue saved before videos could be coming reads as it did
        XCTAssertEqual(AssistantOutbox.afterRestart(after.items[1]), after.items[1])
    }

    // MARK: Parts that iOS sends by itself

    func testAPartIsKnownToIOSByItsUploadAndNumber() {
        let part = AssistantTransfers.Part(upload: "1a810b3f-6b22-47b4-8f68-784209dd6dd3", number: 12)
        XCTAssertEqual(part.name, "1a810b3f-6b22-47b4-8f68-784209dd6dd3-12")
        XCTAssertEqual(AssistantTransfers.Part(name: part.name), part)
        XCTAssertEqual(part.file.lastPathComponent, part.name)
        XCTAssertTrue(part.file.path.contains("/Caches/assistant-parts/"))
        // a task that is not one of these
        XCTAssertNil(AssistantTransfers.Part(name: nil))
        XCTAssertNil(AssistantTransfers.Part(name: "something else"))
        XCTAssertNil(AssistantTransfers.Part(name: "-3"))
    }

    func testWhatAFinishedPartCameTo() {
        func came(_ status: Int, _ error: Error? = nil, _ answer: String = "", unanswered: Bool = false) -> Error? {
            AssistantTransfers.failure(status: status, error: error, answer: Data(answer.utf8), unanswered: unanswered)
        }
        // POST …/parts/1 on the test server: taken
        XCTAssertNil(came(200, nil, #"{"ok":true,"partNumber":1,"size":40}"#))
        // a part sent after the server joined the file, as the test server answered it: the sender then asks for the whole
        let late = came(409, nil, #"{"error":"No upload in progress"}"#) as? ToolsetAPI.Failure
        XCTAssertEqual(late?.status, 409)
        XCTAssertEqual(late?.message, "No upload in progress")
        // a busy server is tried again, and waits; no connection only waits
        XCTAssertEqual((came(503) as? ToolsetAPI.Failure)?.message, "Upload failed (HTTP 503)")
        XCTAssertTrue(AssistantUpload.waits(came(503)!))
        XCTAssertTrue(AssistantUpload.waits(came(0, URLError(.networkConnectionLost))!))
        // all of it sent and not answered in time: the server may still be joining the file, so it waits and asks again
        XCTAssertTrue(AssistantUpload.waits(came(0, URLError(.cancelled), unanswered: true)!))
        XCTAssertEqual(came(0, URLError(.timedOut))?.localizedDescription, "No answer from the server")
        // ended because the video was taken off: nothing to say
        XCTAssertTrue(came(0, URLError(.cancelled)) is CancellationError)
    }

    func testLeavingTheAppHandsIOSTheVideosThatHaveBegun() async {
        final class Seen { var handed: [[String]] = [] }
        let seen = Seen()
        let parts = Gate()
        let outbox = AssistantOutbox()
        outbox.add(QueuedMessage(text: "one", videos: [up("A.mov", "a"), up("B.mov", "b")]))
        outbox.add(QueuedMessage(text: "two", videos: [up("C.mov", "c")], failed: "No answer from the server"))
        outbox.add(QueuedMessage(text: "three", videos: [up("D.mov", "d")]))
        // nothing has gone up yet: nothing to hand over
        outbox.leave()
        outbox.upload(.init(begin: { video in
            if video.name == "D.mov" { throw ToolsetAPI.Failure(status: 0, message: "No connection") }
            return "id-" + video.copy
        }, send: { video, _, _ in
            await parts.pass()
            return video.file ?? ""
        }, handOver: { @MainActor videos in seen.handed.append(videos.compactMap(\.file)) }), moved: {})
        while parts.waiting == nil || outbox.items[0].videos?.allSatisfy({ $0.file != nil }) != true { await Task.yield() }
        outbox.leave()
        while seen.handed.isEmpty { await Task.yield() }
        // the ones with the server's id, oldest first: not a Not sent message's, not one that has no id yet
        XCTAssertEqual(seen.handed, [["id-a", "id-b"]])
        parts.open()
        while parts.waiting == nil { await Task.yield() }
        parts.open()
        await outbox.settled()
    }

    // MARK: What goes with a message

    func testAPhonePhotoBecomesASmallJPEG() throws {
        // a 12 MP photo, upright as the camera holds it, in the camera's own format when the simulator can write it
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let size = CGSize(width: 3024, height: 4032)
        let photo = UIGraphicsImageRenderer(size: size, format: format).image { context in
            for band in 0..<16 {
                UIColor(hue: CGFloat(band) / 16, saturation: 0.8, brightness: 0.9, alpha: 1).setFill()
                context.fill(CGRect(x: 0, y: CGFloat(band) * 252, width: size.width, height: 252))
            }
        }
        let original = try XCTUnwrap(photo.heicData() ?? photo.pngData())
        let jpeg = try XCTUnwrap(AssistantPicture.jpeg(from: original))
        XCTAssertEqual(Array(jpeg.prefix(3)), [0xFF, 0xD8, 0xFF])
        XCTAssertLessThan(jpeg.count, 8 * 1024 * 1024)
        let pixels = try XCTUnwrap(UIImage(data: jpeg)?.cgImage)
        XCTAssertEqual(max(pixels.width, pixels.height), 2000)
        XCTAssertEqual(min(pixels.width, pixels.height), 1500)
        XCTAssertGreaterThan(pixels.height, pixels.width)
        // a small picture is not blown up, and something that is no picture is refused
        let small = UIGraphicsImageRenderer(size: CGSize(width: 320, height: 200), format: format).image { _ in }
        let kept = try XCTUnwrap(AssistantPicture.jpeg(from: try XCTUnwrap(small.pngData())).flatMap(UIImage.init(data:))?.cgImage)
        XCTAssertEqual([kept.width, kept.height], [320, 200])
        XCTAssertNil(AssistantPicture.jpeg(from: Data("not a picture".utf8)))
    }

    func testAVideoIsCutIntoParts() throws {
        // POST /api/assistant/files on the test server (fixtures/assistant-file-start.json): the server names the part size
        struct Started: Decodable {
            let id: String
            let partSize: Int
        }
        let part = try JSONDecoder().decode(Started.self, from: Data(#"{"id":"1a810b3f-6b22-47b4-8f68-784209dd6dd3","partSize":16777216}"#.utf8)).partSize
        XCTAssertEqual(part, 16 * 1024 * 1024)
        // the 206 kB clip uploaded there: one part, the whole file
        XCTAssertEqual(AssistantUpload.partCount(total: 206_330, partSize: part), 1)
        XCTAssertEqual(AssistantUpload.partLength(1, total: 206_330, partSize: part), 206_330)
        // 40 MB: two full parts and the rest
        let total = 40 * 1024 * 1024
        XCTAssertEqual(AssistantUpload.partCount(total: total, partSize: part), 3)
        XCTAssertEqual((1...3).map { AssistantUpload.partLength($0, total: total, partSize: part) }, [part, part, 8 * 1024 * 1024])
        // exactly two parts: no empty third
        XCTAssertEqual(AssistantUpload.partCount(total: 2 * part, partSize: part), 2)
        XCTAssertEqual(AssistantUpload.partLength(2, total: 2 * part, partSize: part), part)
        // smaller than a part, and one byte over
        XCTAssertEqual(AssistantUpload.partCount(total: 70_000, partSize: part), 1)
        XCTAssertEqual(AssistantUpload.partLength(1, total: 70_000, partSize: part), 70_000)
        XCTAssertEqual(AssistantUpload.partCount(total: part + 1, partSize: part), 2)
        XCTAssertEqual(AssistantUpload.partLength(2, total: part + 1, partSize: part), 1)
        // the parts add up to the file, whatever its size
        for total in [1, part - 1, part, 3 * part + 12_345] {
            let count = AssistantUpload.partCount(total: total, partSize: part)
            XCTAssertEqual((1...count).reduce(0) { $0 + AssistantUpload.partLength($1, total: total, partSize: part) }, total)
        }
        XCTAssertEqual(AssistantUpload.partCount(total: 0, partSize: part), 0)
    }

    // the server's ActionNeeded (contracts/library.ts) on a reply: each kind, an unknown one, and a broken one
    private func action(_ json: String) throws -> AssistantAction? {
        try JSONDecoder().decode(AssistantMessage.self, from: Data(#"{"id":"a1","role":"assistant","text":"First this.","at":1,"status":"done","action":\#(json)}"#.utf8)).action
    }

    func testAnActionIsDecodedForEachKind() throws {
        let setup = try XCTUnwrap(action(#"{"kind":"setup","workspace":"ws_p","workspaceName":"Tiny Acrobatics","owner":true,"href":"/library?setup=1"}"#))
        XCTAssertEqual(setup.card?.title, "Set up Tiny Acrobatics's Media Library on your computer")
        XCTAssertNil(setup.card?.line)
        XCTAssertEqual(setup.card?.page, "/library?setup=1")

        let member = try XCTUnwrap(action(#"{"kind":"setup","workspace":"ws_p","workspaceName":"Tiny Acrobatics","owner":false,"href":"/library?setup=1"}"#))
        XCTAssertEqual(member.card?.title, "This Media Library isn't set up yet: the workspace's owner sets it up.")
        XCTAssertNil(member.card?.line)
        XCTAssertNil(member.card?.page)   // nothing to press

        let downloads = try XCTUnwrap(action(#"{"kind":"downloads","libraryId":"lib_1","workspace":"ws_p"}"#))
        XCTAssertEqual(downloads.card?.title, "Turn on Automatic downloads on your computer")
        XCTAssertEqual(downloads.card?.page, "/settings/library")

        let projects = try XCTUnwrap(action(#"{"kind":"projects","workspace":"ws_p","workspaceName":"Tiny Acrobatics","device":"dev_1","path":"/Users/tiny/Creator Toolset/Tiny Acrobatics/Project files"}"#))
        XCTAssertEqual(projects.card?.title, "Project files folder for Tiny Acrobatics")
        XCTAssertEqual(projects.card?.line, "Choose where Tiny Acrobatics's project files go, on the computer doing the edit: Settings → Folders. Suggested: /Users/tiny/Creator Toolset/Tiny Acrobatics/Project files")
        XCTAssertEqual(projects.card?.page, "/settings/folders")
    }

    func testAnUnknownOrBrokenActionNeverStopsTheMessage() throws {
        let later = try XCTUnwrap(action(#"{"kind":"pick-folder","folders":[1,2],"extra":{"a":true}}"#))
        XCTAssertEqual(later.kind, "pick-folder")
        XCTAssertNil(later.card)
        XCTAssertNil(try action(#"null"#))
        XCTAssertNil(try XCTUnwrap(action(#""setup""#)).card)
        // a field of the wrong type is dropped, the rest stays
        let odd = try XCTUnwrap(action(#"{"kind":"setup","workspaceName":7,"owner":"yes"}"#))
        XCTAssertEqual(odd.card?.title, "Set up this workspace's Media Library on your computer")
        XCTAssertEqual(odd.card?.page, "/settings/library")
    }

    // MARK: Upload rebind, bounded concurrent parts, and background handover

    func testRestartAndRebindRebindsHeldIdBeforeCommittingNewId() async throws {
        var events: [String] = []
        // Fresh upload (no previous id): skips rebind and commits new id
        let fresh = try await AssistantUpload.restartAndRebind(
            from: nil,
            begin: {
                events.append("begin")
                return .init(id: "f-fresh", partSize: 1024)
            },
            rebind: { old, new in
                events.append("rebind:\(old)->\(new)")
            },
            begun: { id in
                events.append("begun:\(id)")
            }
        )
        XCTAssertEqual(fresh.id, "f-fresh")
        XCTAssertEqual(events, ["begin", "begun:f-fresh"])

        // Restart after server lost the old upload id: rebinds before committing new id
        events.removeAll()
        let rebound = try await AssistantUpload.restartAndRebind(
            from: "f-old",
            begin: {
                events.append("begin")
                return .init(id: "f-new", partSize: 2048)
            },
            rebind: { old, new in
                events.append("rebind:\(old)->\(new)")
            },
            begun: { id in
                events.append("begun:\(id)")
            }
        )
        XCTAssertEqual(rebound.id, "f-new")
        XCTAssertEqual(events, ["begin", "rebind:f-old->f-new", "begun:f-new"])

        // Older server without /rebind (404): falls back gracefully and commits new id
        events.removeAll()
        let legacy = try await AssistantUpload.restartAndRebind(
            from: "f-old",
            begin: { .init(id: "f-legacy", partSize: 1024) },
            rebind: { _, _ in throw ToolsetAPI.Failure(status: 404, message: "Not Found") },
            begun: { events.append("begun:\($0)") }
        )
        XCTAssertEqual(legacy.id, "f-legacy")
        XCTAssertEqual(events, ["begun:f-legacy"])

        // Transient error during rebind (503): throws before begun so old id is preserved for retry
        events.removeAll()
        do {
            _ = try await AssistantUpload.restartAndRebind(
                from: "f-old",
                begin: { .init(id: "f-lost", partSize: 1024) },
                rebind: { _, _ in throw ToolsetAPI.Failure(status: 503, message: "Restarting") },
                begun: { events.append("begun:\($0)") }
            )
            XCTFail("expected transient rebind failure to throw")
        } catch let failure as ToolsetAPI.Failure {
            XCTAssertEqual(failure.status, 503)
            XCTAssertTrue(events.isEmpty)
        }
    }

    func testUploadPartsCapsConcurrencyReportsMonotonicProgressAndStopsOn409() async throws {
        final class Tracker: @unchecked Sendable {
            private let lock = NSLock()
            private(set) var active = 0
            private(set) var peak = 0
            private(set) var completed: [Int] = []
            private(set) var fractions: [Double] = []

            func enter() {
                lock.lock()
                active += 1
                peak = max(peak, active)
                lock.unlock()
            }

            func exit(_ part: Int) {
                lock.lock()
                active -= 1
                completed.append(part)
                lock.unlock()
            }

            func record(_ fraction: Double) {
                lock.lock()
                fractions.append(fraction)
                lock.unlock()
            }
        }

        let tracker = Tracker()
        let partSize = 100
        let total = 800
        try await AssistantUpload.uploadParts(
            Array(1...8),
            total: total,
            partSize: partSize,
            alreadyDone: 0,
            concurrency: AssistantUpload.maxConcurrentParts,
            progress: { tracker.record($0) }
        ) { part, sent in
            tracker.enter()
            sent(50)
            try await Task.sleep(for: .milliseconds(20))
            sent(100)
            tracker.exit(part)
        }
        XCTAssertEqual(AssistantUpload.maxConcurrentParts, 3)
        XCTAssertGreaterThan(tracker.peak, 1)
        XCTAssertLessThanOrEqual(tracker.peak, 3)
        XCTAssertEqual(Set(tracker.completed), Set(1...8))
        XCTAssertEqual(tracker.fractions.last ?? 0, 1.0, accuracy: 0.0001)
        for i in 1..<tracker.fractions.count {
            XCTAssertGreaterThanOrEqual(tracker.fractions[i], tracker.fractions[i - 1])
        }

        // 409 short-circuits cleanly without throwing and stops remaining queued parts
        let started409 = Tracker()
        try await AssistantUpload.uploadParts(
            Array(1...6),
            total: 600,
            partSize: 100,
            alreadyDone: 0,
            concurrency: 2,
            progress: { _ in }
        ) { part, _ in
            started409.enter()
            defer { started409.exit(part) }
            if part == 1 {
                throw ToolsetAPI.Failure(status: 409, message: "No upload in progress")
            }
            try await Task.sleep(for: .milliseconds(50))
        }
        XCTAssertLessThan(started409.completed.count, 6)
    }

    func testLeavingPreallocatesUnbegunVideosAndWaitsForPendingPhotosExport() async {
        final class Seen {
            var begun: [String] = []
            var handed: [[String]] = []
        }
        let seen = Seen()
        let sendGate = Gate()
        let outbox = AssistantOutbox()
        outbox.pendingExportWait = .seconds(2)

        // Message 1 has a ready video with no upload id yet; Message 2 has a pending Photos export
        let pendingVideo = QueuedMessage.Video.coming()
        outbox.add(QueuedMessage(text: "one", videos: [up("Ready.mov", "r1")]))
        outbox.add(QueuedMessage(text: "two", videos: [pendingVideo]))

        // Wire uploader where begin works immediately, while foreground send pauses on gate
        outbox.upload(.init(begin: { video in
            seen.begun.append(video.copy)
            return "id-" + video.copy
        }, send: { video, _, _ in
            await sendGate.pass()
            return video.file ?? ""
        }, handOver: { @MainActor videos in
            seen.handed.append(videos.compactMap(\.file))
        }), moved: {})

        // Even before foreground finishes, leave() pre-allocates Ready.mov and waits for pendingVideo
        outbox.leave()
        while seen.handed.isEmpty { await Task.yield() }
        XCTAssertEqual(seen.handed[0], ["id-r1"])

        // Now Photos finishes exporting the pending video while in the background task window
        let exported = AssistantPickedVideo(url: AssistantPickedVideo.folder.appendingPathComponent("test-bg/Exported.MOV"))
        outbox.handed(pendingVideo.id, exported)
        await outbox.leaveSettled()

        // The newly exported video was allocated and handed to iOS too
        XCTAssertEqual(seen.handed, [["id-r1"], ["id-test-bg"]])
        // Ready.mov was not allocated twice despite foreground + leave running concurrently
        XCTAssertEqual(seen.begun.filter { $0 == "r1" }.count, 1)

        // Clean up the foreground upload task (both videos pass through sendGate)
        for _ in 0..<2 {
            while sendGate.waiting == nil { await Task.yield() }
            sendGate.open()
        }
        await outbox.settled()
    }

    func testRapidLeaveCoalescesWithoutCancellingInFlightPreallocation() async {
        final class Seen {
            var beginCalls = 0
            var beginCancelled = false
            var handed: [[String]] = []
        }
        let seen = Seen()
        let beginGate = Gate()
        let sendGate = Gate()
        let outbox = AssistantOutbox()
        outbox.add(QueuedMessage(text: "Tiny Acrobatics reel", videos: [up("Reel.mov", "r1")]))

        outbox.upload(.init(begin: { video in
            seen.beginCalls += 1
            await beginGate.pass()
            if Task.isCancelled { seen.beginCancelled = true }
            return "id-" + video.copy
        }, send: { video, _, _ in
            await sendGate.pass()
            return video.file ?? ""
        }, handOver: { @MainActor videos in
            seen.handed.append(videos.compactMap(\.file))
        }), moved: {})

        // Simulate willResignActive followed ~50ms later by didEnterBackground while begin() is still in flight
        outbox.leave()
        while beginGate.waiting == nil { await Task.yield() }
        try? await Task.sleep(for: .milliseconds(50))
        outbox.leave()

        XCTAssertFalse(seen.beginCancelled)
        beginGate.open()
        await outbox.leaveSettled()

        XCTAssertFalse(seen.beginCancelled)
        XCTAssertEqual(seen.beginCalls, 1)
        XCTAssertEqual(seen.handed.last, ["id-r1"])

        while sendGate.waiting == nil { await Task.yield() }
        sendGate.open()
        await outbox.settled()
    }

    func testDeliverDistinguishesAlreadyAssembledFromSweptUploadOn409() async throws {
        // Case 1: 409 during uploadParts because the last part already assembled the file (complete succeeds).
        var events: [String] = []
        let assembledId = try await AssistantUpload.deliver(
            total: 200,
            resuming: "f-assembled",
            parts: { id in
                events.append("parts:\(id)")
                return .init(partSize: 100, parts: [1])
            },
            begin: {
                events.append("begin")
                return .init(id: "f-unexpected", partSize: 100)
            },
            rebind: { old, new in
                events.append("rebind:\(old)->\(new)")
            },
            uploadPart: { id, _, n, _ in
                events.append("part:\(id):\(n)")
                throw ToolsetAPI.Failure(status: 409, message: "No upload in progress")
            },
            complete: { id in
                events.append("complete:\(id)")
            },
            cancelTransfers: { id in
                events.append("cancel:\(id)")
            },
            begun: { id in
                events.append("begun:\(id)")
            },
            progress: { _ in }
        )
        XCTAssertEqual(assembledId, "f-assembled")
        XCTAssertEqual(events, ["parts:f-assembled", "part:f-assembled:2", "complete:f-assembled"])

        // Case 2: 409 during uploadParts because server sweep() deleted an idle >1h parts/ directory (complete also 409s).
        events.removeAll()
        let sweptId = try await AssistantUpload.deliver(
            total: 200,
            resuming: "f-swept",
            parts: { id in
                events.append("parts:\(id)")
                return .init(partSize: 100, parts: [1])
            },
            begin: {
                events.append("begin")
                return .init(id: "f-restarted", partSize: 100)
            },
            rebind: { old, new in
                events.append("rebind:\(old)->\(new)")
            },
            uploadPart: { id, _, n, sent in
                events.append("part:\(id):\(n)")
                if id == "f-swept" {
                    throw ToolsetAPI.Failure(status: 409, message: "No upload in progress")
                }
                sent(100)
            },
            complete: { id in
                events.append("complete:\(id)")
                if id == "f-swept" {
                    throw ToolsetAPI.Failure(status: 409, message: "No upload in progress")
                }
            },
            cancelTransfers: { id in
                events.append("cancel:\(id)")
            },
            begun: { id in
                events.append("begun:\(id)")
            },
            progress: { _ in }
        )
        XCTAssertEqual(sweptId, "f-restarted")
        XCTAssertEqual(events.prefix(6), [
            "parts:f-swept",
            "part:f-swept:2",
            "complete:f-swept",
            "cancel:f-swept",
            "begin",
            "rebind:f-swept->f-restarted",
        ])
        XCTAssertEqual(events[6], "begun:f-restarted")
        XCTAssertEqual(Set(events[7...8]), Set(["part:f-restarted:1", "part:f-restarted:2"]))
        XCTAssertEqual(events.last, "complete:f-restarted")
    }
}
