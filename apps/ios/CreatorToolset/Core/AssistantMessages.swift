import AVKit
import NaturalLanguage
import SwiftUI
import UserNotifications

// What the assistant's feed is made of: his message with what he sent along, a reply with what
// it did, its cards, its videos and what it asks to do on the Mac, and a message that waits to go.

/// What he wrote, with its pictures, files and the text he asked about.
struct AssistantUserMessage: View {
    let message: AssistantMessage

    var body: some View {
        VStack(alignment: .trailing, spacing: 6) {
            if let task = message.task {
                Text("Scheduled task · \(task.name)").font(.caption).foregroundStyle(.secondary)
            }
            if let quote = message.quote, !quote.isEmpty {
                Text(quote)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .lineLimit(3)
                    .multilineTextAlignment(.trailing)
                    .padding(.trailing, 10)
                    .overlay(alignment: .trailing) { Capsule().fill(Color(.systemGray3)).frame(width: 2) }
                    .padding(.leading, 48)
            }
            if let images = message.images, !images.isEmpty {
                // three to a row: six pictures never run off the screen
                VStack(alignment: .trailing, spacing: 6) {
                    ForEach(Array(stride(from: 0, to: images.count, by: 3)), id: \.self) { start in
                        HStack(spacing: 6) {
                            ForEach(images[start..<min(start + 3, images.count)]) { image in
                                ToolsetImage(path: "/api/assistant/images/\(image.id)", maxPixels: 300, api: AssistantModel.shared.chatAPI)
                                    .frame(width: 84, height: 84)
                                    .clipShape(RoundedRectangle(cornerRadius: 12))
                                    .accessibilityLabel(image.name)
                            }
                        }
                    }
                }
            }
            // owner, 2026-11-12: no upload progress in the chat, so nobody waits for it; the project shows it
            ForEach(message.files ?? []) { chip($0.name, "film") }
            ForEach(message.adds ?? []) { AssistantAddChip(add: $0) }
            ForEach(message.pasted ?? [], id: \.self) { chip($0, "doc.text") }
            ForEach(message.folders ?? [], id: \.self) { chip(($0 as NSString).lastPathComponent, "folder") }
            if !message.text.isEmpty { UserBubble(text: message.text) }
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
        // its Media Library adds that are in the library: how far each is, read from the library's intake
        .task(id: (message.adds ?? []).compactMap(\.assetId)) {
            for (library, adds) in Dictionary(grouping: message.adds ?? [], by: \.libraryId) {
                IntakeWatch.shared.watch(adds.compactMap(\.assetId), library: library, api: AssistantModel.shared.chatAPI)
            }
        }
    }

    private func chip(_ name: String, _ symbol: String) -> some View {
        Label(name, systemImage: symbol)
            .font(.footnote)
            .lineLimit(1)
            .padding(.horizontal, 10)
            .frame(height: 30)
            .background(ToolsetStyle.wash, in: RoundedRectangle(cornerRadius: 10))
            .padding(.leading, 48)
    }
}

/// A reply: what it is doing while it thinks, what it did once done, its words, then its cards,
/// videos and what it asks, and at the end of the chat the buttons that answer it.
struct AssistantReply: View {
    let message: AssistantMessage
    /// Sends the question again in place: only on a failed reply at the end of the chat.
    var retry: (() -> Void)?
    var retrying = false
    /// Sends one of the offered answers: only on the newest reply.
    var choose: ((String) -> Void)?
    /// Ends this reply before it starts: only on one that waits for its videos or its turn.
    var stop: (() -> Void)?

    var body: some View {
        let steps = message.steps ?? []
        VStack(alignment: .leading, spacing: 10) {
            if message.status == "thinking" {
                HStack(spacing: 8) {
                    // nothing turns on a reply that has not started
                    if message.wait == nil { ProgressView().controlSize(.small).tint(.secondary) }
                    Text(message.wait?.text ?? steps.last ?? "Thinking").font(.footnote)
                        .foregroundStyle(message.wait?.failed == nil ? Color.secondary : .red)
                    // a file of the message stopped: asked for again, the reply goes on by itself
                    if let failed = message.wait?.failed {
                        Button("Retry") {
                            Task {
                                guard let api = AssistantModel.shared.chatAPI else { return }
                                try? await Intake.retry(part: failed.part, library: failed.libraryId, asset: failed.assetId, version: failed.versionId, api: api)
                                await AssistantModel.shared.load()
                            }
                        }
                        .font(.footnote.weight(.semibold))
                    }
                    if let stop {
                        Button(action: stop) {
                            Image(systemName: "xmark.circle.fill")
                                .font(.system(size: 18))
                                .foregroundStyle(.secondary)
                                .frame(width: 36, height: 44)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        // a full-size target that does not make the line taller than its words
                        .padding(.vertical, -12)
                        .accessibilityLabel("Stop this reply")
                    }
                }
            } else if steps.count == 1 {
                StepsFold(title: steps[0], steps: [])
            } else if !steps.isEmpty {
                StepsFold(title: "\(steps.count) steps", steps: steps)
            }
            if message.status == "error" {
                Text(message.text.isEmpty ? "That didn't work." : message.text)
                    .font(.callout)
                    .foregroundStyle(.red)
                    .frame(maxWidth: .infinity, alignment: .leading)
            } else if !message.text.isEmpty {
                MarkdownText(text: message.text)
                if message.status == "done" { ReadAloudButton(id: message.id, text: message.text) }
            }
            ForEach(message.work ?? []) { AssistantWorkCard(work: $0) }
            ForEach(message.images ?? []) { image in
                ToolsetImage(path: "/api/assistant/images/\(image.id)", maxPixels: 2048, contentMode: .fit, api: AssistantModel.shared.chatAPI)
                    .frame(maxWidth: .infinity)
                    .frame(height: 300)
                    .clipShape(RoundedRectangle(cornerRadius: 12))
                    .accessibilityLabel(image.name)
            }
            ForEach(message.media ?? []) { AssistantVideoCard(media: $0) }
            // the ones still waiting sit over the message box (AssistantChatView.bottomBar); answered, they come back here
            ForEach((message.approvals ?? []).filter { $0.status != "waiting" }) { AssistantApprovalCard(approval: $0) }
            ForEach((message.confirms ?? []).filter { $0.status != "waiting" }) { AssistantConfirmCard(confirm: $0) }
            if let action = message.action { AssistantActionCard(action: action) }
            if let retry {
                WideButton(title: "Try again", systemImage: "arrow.clockwise", kind: .plain, busy: retrying, action: retry)
            }
            if let choose {
                ForEach(message.choices ?? [], id: \.self) { choice in
                    WideButton(title: choice, kind: .plain) { choose(choice) }
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        // the file it named as failed is asked for again (here, or on a computer): its line is read again
        .onChange(of: message.wait?.failed) { before, _ in
            guard let before else { return }
            IntakeWatch.shared.watch([before.assetId], library: before.libraryId, api: AssistantModel.shared.chatAPI)
        }
    }
}

/// One thing a reply started or opened: a tap opens it.
struct AssistantWorkCard: View {
    let work: AssistantWork

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            card
            if work.kind == "edit", work.status == "running" { LeaveItNote() }
        }
    }

    private var card: some View {
        Button {
            AppNavigator.shared.open(href: work.href)
        } label: {
            HStack(spacing: 12) {
                ToolIcon(symbol: Self.symbol(work.kind), size: 36)
                VStack(alignment: .leading, spacing: 2) {
                    Text(work.title).font(.subheadline.weight(.semibold)).lineLimit(1)
                    if let detail = work.detail, !detail.isEmpty {
                        Text(detail)
                            .font(.footnote)
                            .foregroundStyle(work.status == "failed" ? Color.red : Color.secondary)
                            .lineLimit(2)
                            .multilineTextAlignment(.leading)
                    }
                }
                Spacer(minLength: 8)
                switch work.status {
                case "running": ProgressView().controlSize(.small).tint(.secondary).accessibilityLabel("Running")
                case "failed": Image(systemName: "exclamationmark.circle.fill").foregroundStyle(.red).accessibilityLabel("Failed")
                case "stopped": Image(systemName: "stop.circle").foregroundStyle(.secondary).accessibilityLabel("Stopped")
                default: Image(systemName: "checkmark").font(.footnote.weight(.semibold)).foregroundStyle(.secondary).accessibilityLabel("Done")
                }
            }
            .padding(12)
            .frame(minHeight: 60)
            .toolsetCard()
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    static func symbol(_ kind: String) -> String {
        switch kind {
        case "workshop": "pencil.line"
        case "edit": "movieclapper"
        case "review": "play.rectangle"
        case "automation": "calendar.badge.clock"
        case "notes": "note.text"
        case "captions": "captions.bubble"
        default: "link"
        }
    }
}

/// A video a reply shows: it plays in place, and its title opens its page. A ready cut (`cut`) opens with "Review ›"
/// and has the Review page's two buttons under it, in the same places: Approve left, Request changes right.
struct AssistantVideoCard: View {
    let media: AssistantMedia
    @State private var player: AVPlayer?
    @State private var poster: UIImage?
    @State private var approving = false
    @State private var approved = false
    @State private var problem: String?
    /// One video of the chat plays at a time.
    private static weak var playing: AVPlayer?

    /// The video's shape, known from its still; wide until then.
    private var shape: CGFloat {
        guard let poster, poster.size.height > 0 else { return 16 / 9 }
        return poster.size.width / poster.size.height
    }

    var body: some View {
        VStack(spacing: 0) {
            ZStack {
                Color.black
                if let player {
                    NativePlayer(player: player)
                } else {
                    if let poster { Image(uiImage: poster).resizable().scaledToFit() }
                    Button(action: play) {
                        Image(systemName: "play.fill")
                            .font(.system(size: 28))
                            .foregroundStyle(.white)
                            .frame(width: 68, height: 68)
                            .background(.ultraThinMaterial, in: Circle())
                    }
                    .accessibilityLabel("Play \(media.title)")
                }
            }
            .aspectRatio(shape, contentMode: .fit)
            // an upright video at the full width would be taller than the screen
            .frame(maxHeight: 420)
            .frame(maxWidth: .infinity)
            .background(Color.black)
            Button {
                AppNavigator.shared.open(href: media.href)
            } label: {
                HStack(spacing: 8) {
                    Text(media.title).font(.subheadline.weight(.semibold)).lineLimit(1)
                    Spacer(minLength: 8)
                    if let duration = media.duration, duration > 0 {
                        Text(clock(duration)).font(.footnote.monospacedDigit()).foregroundStyle(.secondary)
                    }
                    if media.cut != nil { Text("Review").font(.subheadline.weight(.semibold)).foregroundStyle(Color("AccentColor")) }
                    Image(systemName: "chevron.right").font(.footnote.weight(.semibold))
                        .foregroundStyle(media.cut != nil ? AnyShapeStyle(Color("AccentColor")) : AnyShapeStyle(.tertiary))
                }
                .padding(.horizontal, 14)
                .frame(minHeight: 48)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            if let cut = media.cut {
                VStack(alignment: .leading, spacing: 6) {
                    HStack(spacing: 10) {
                        if let next = cut.next {
                            WideButton(title: approved ? "Adding \(next)" : "Add \(next)", systemImage: approved ? nil : "arrow.right", busy: approving) {
                                Task { await approve(cut) }
                            }
                            .disabled(approved)
                        }
                        WideButton(title: "Request changes", kind: .plain) {
                            let draft = AssistantModel.shared.draft
                            draft.about = "Request changes on “\(media.title)” (Review \(media.href))"
                            draft.ask = "What should change in \(ReviewAsset.draftName(cut.n))?"
                        }
                    }
                    if let problem { Text(problem).font(.footnote).foregroundStyle(.red) }
                }
                .padding(.horizontal, 12)
                .padding(.bottom, 12)
            }
        }
        .clipShape(RoundedRectangle(cornerRadius: ToolsetStyle.corner))
        .toolsetCard()
        .task(id: media.poster) {
            guard let path = media.poster else { return }
            poster = await ToolsetImages.shared.image(path, maxPixels: 900, api: AssistantModel.shared.chatAPI)
        }
        .onDisappear { player?.pause() }
        .onAppear {
            if debugArg("AssistantPlay") != nil, player == nil { play() }   // a check that it plays, without a tap
        }
    }

    /// Approve on that Review video and version, no turn of the AI.
    private func approve(_ cut: AssistantMedia.Cut) async {
        guard let api = AssistantModel.shared.chatAPI else { return }
        approving = true
        defer { approving = false }
        do {
            try await ReviewApproval.send(api, asset: cut.asset, .approved, version: cut.n)
            approved = true
            problem = nil
        } catch {
            problem = error.localizedDescription
        }
    }

    private func play() {
        guard let api = AssistantModel.shared.chatAPI else { return }
        Self.playing?.pause()
        let fresh = api.player(media.src)
        if let opening = media.opening {
            let start = CMTime(seconds: opening.start, preferredTimescale: 600)
            fresh.currentItem?.reversePlaybackEndTime = start
            fresh.currentItem?.forwardPlaybackEndTime = CMTime(seconds: opening.end, preferredTimescale: 600)
            fresh.seek(to: start, toleranceBefore: .zero, toleranceAfter: .zero)
        }
        Self.playing = fresh
        player = fresh
        fresh.play()
    }
}

/// Something the reply asks to do on his Mac: what it is in plain words, the exact command,
/// Allow and Deny. Once answered it is one quiet line.
struct AssistantApprovalCard: View {
    let approval: AssistantApproval
    /// The button he pressed, until the server's answer shows.
    @State private var pressed: Bool?

    var body: some View {
        if approval.status == "waiting" {
            AskCard(eyebrow: "The assistant asks", title: approval.summary) {
                if !approval.detail.isEmpty {
                    Text(approval.detail)
                        .font(.caption.monospaced())
                        .foregroundStyle(.secondary)
                        .textSelection(.enabled)
                        .lineLimit(12)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(10)
                        .background(Color(.tertiarySystemFill), in: RoundedRectangle(cornerRadius: 10))
                }
                WideButton(title: "Allow", busy: pressed == true) { answer(true) }
                WideButton(title: "Deny", kind: .plain, busy: pressed == false) { answer(false) }
            }
            .disabled(pressed != nil)
        } else {
            HStack(spacing: 6) {
                Image(systemName: approval.status == "allowed" ? "checkmark" : approval.status == "denied" ? "xmark" : "clock")
                    .font(.caption.weight(.semibold))
                Text(Self.word(approval.status)).fontWeight(.medium)
                Text(approval.summary).lineLimit(1).truncationMode(.tail)
            }
            .font(.footnote)
            .foregroundStyle(.secondary)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    static func word(_ status: String) -> String {
        switch status {
        case "allowed": "Allowed"
        case "denied": "Denied"
        default: "Ran out"
        }
    }

    private func answer(_ allow: Bool) {
        pressed = allow
        Task {
            await AssistantModel.shared.answer(approval: approval.id, allow: allow)
            pressed = nil
        }
    }
}

/// A question the reply asks before it deletes, publishes or sends something: Yes does it, No
/// drops it. Once answered it is one quiet line that says how it went.
struct AssistantConfirmCard: View {
    let confirm: AssistantConfirm
    @State private var pressed: Bool?
    @State private var reviewing = false
    @State private var draft = AssistantConfirm.Skill.Instructions(when: "", body: "")
    @State private var saveError: String?

    var body: some View {
        if confirm.status == "waiting" {
            AskCard(eyebrow: confirm.skill == nil ? "The assistant asks" : "Personal skill", title: confirm.question, detail: confirm.skill?.scope) {
                if let skill = confirm.skill {
                    WideButton(title: "Review skill", busy: pressed == true) {
                        draft = skill.draft
                        saveError = nil
                        reviewing = true
                    }
                } else {
                    WideButton(title: "Yes", busy: pressed == true) { answer(true) }
                }
                WideButton(title: confirm.skill == nil ? "No" : "Dismiss", kind: .plain, busy: pressed == false) { answer(false) }
            }
            .disabled(pressed != nil)
            .sheet(isPresented: $reviewing) {
                if let skill = confirm.skill {
                    NavigationStack {
                        Form {
                            Section("Personal skill · \(skill.scope)") {
                                Text(confirm.question).bold()
                                Text(skill.reason)
                            }
                            Section(skill.suggested ? "Your feedback on two approved edits" : "Your message") {
                                ForEach(skill.quotes.indices, id: \.self) { Text(skill.quotes[$0]) }
                            }
                            if let before = skill.before {
                                DisclosureGroup("Current instructions") {
                                    Text(before.when)
                                    Text(before.body)
                                }
                            }
                            Section("When to use it") {
                                TextField("When to use it", text: $draft.when, axis: .vertical)
                                if let error = draft.whenError { Text(error).foregroundStyle(.red) }
                            }
                            Section("Proposed instructions") {
                                TextField("Instructions", text: $draft.body, axis: .vertical)
                                if let error = draft.bodyError { Text(error).foregroundStyle(.red) }
                            }
                            if let saveError { Text(saveError).foregroundStyle(.red) }
                        }
                        .disabled(pressed != nil)
                        .interactiveDismissDisabled(pressed != nil)
                        .toolsetPage()
                        .navigationTitle("Review skill")
                        .navigationBarTitleDisplayMode(.inline)
                        .toolbar {
                            ToolbarItem(placement: .cancellationAction) { Button("Cancel") { reviewing = false }.disabled(pressed != nil) }
                            ToolbarItem(placement: .confirmationAction) {
                                Button("Save skill") {
                                    guard draft.whenError == nil, draft.bodyError == nil else { return }
                                    answer(true)
                                }.disabled(pressed != nil)
                            }
                        }
                    }
                }
            }
        } else if confirm.status == "failed" {
            // it went wrong: the reason, in red
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Image(systemName: "xmark").font(.caption.weight(.semibold))
                Text(confirm.result ?? "That didn't work.")
            }
            .font(.footnote)
            .foregroundStyle(.red)
            .frame(maxWidth: .infinity, alignment: .leading)
        } else {
            HStack(spacing: 6) {
                Image(systemName: confirm.status == "done" ? "checkmark" : "xmark").font(.caption.weight(.semibold))
                Text(confirm.status == "done" ? (confirm.skill == nil ? "Done" : confirm.result ?? "Saved") : "Not done").fontWeight(.medium)
                Text(confirm.question).lineLimit(1).truncationMode(.tail)
                if confirm.skill?.saved != nil {
                    Button("Undo") {
                        pressed = true
                        Task {
                            await AssistantModel.shared.undoSkillSave(confirm.id)
                            pressed = nil
                        }
                    }
                    .disabled(pressed != nil)
                }
            }
            .font(.footnote)
            .foregroundStyle(.secondary)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private func answer(_ yes: Bool) {
        pressed = yes
        saveError = nil
        Task {
            let error = await AssistantModel.shared.answer(confirm: confirm.id, yes: yes, skill: yes && confirm.skill != nil ? draft : nil)
            if reviewing {
                saveError = error
                if error == nil { reviewing = false }
            }
            pressed = nil
        }
    }
}

/// A message that has not gone yet, at the end of the feed: dimmed, its videos by name, and "Queued"
/// while it waits its turn, or "Not sent" with the reason. The cross takes it back into the message box.
struct AssistantQueuedBubble: View {
    let message: QueuedMessage
    /// On its way right now: drawn like a sent message.
    let inFlight: Bool
    let onRemove: () -> Void
    let onRetry: () -> Void

    var body: some View {
        VStack(alignment: .trailing, spacing: 2) {
            VStack(alignment: .trailing, spacing: 6) {
                if !message.images.isEmpty {
                    Label(message.images.count == 1 ? "1 picture" : "\(message.images.count) pictures", systemImage: "photo")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .padding(.leading, 48)
                }
                ForEach(message.files) { AssistantVideoChip(name: $0.name) }
                ForEach(message.videos ?? []) { AssistantVideoChip(name: $0.name) }
                if !message.text.isEmpty { UserBubble(text: message.text) }
            }
            .opacity(inFlight ? 1 : 0.6)
            if !inFlight {
                HStack(spacing: 10) {
                    if let failed = message.failed {
                        Text("Not sent: \(failed)")
                            .foregroundStyle(.red)
                            .lineLimit(2)
                            .multilineTextAlignment(.trailing)
                        Button("Try again", action: onRetry).fontWeight(.semibold)
                    } else {
                        Text("Queued").foregroundStyle(.secondary)
                    }
                    Button(action: onRemove) {
                        Image(systemName: "xmark.circle.fill")
                            .font(.system(size: 18))
                            .foregroundStyle(.secondary)
                            .frame(width: 36, height: 44)
                            .contentShape(Rectangle())
                    }
                    .accessibilityLabel("Take back")
                }
                .font(.caption)
                .buttonStyle(.plain)
                .padding(.leading, 48)
            }
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
    }
}

/// A file of his message that is a Media Library add: its name, and under it where it is until it is ready. Its
/// upload's share comes from the Upload tab's queue when this phone sends it, the rest from the library's intake.
struct AssistantAddChip: View {
    let add: AssistantMessage.Add
    @ObservedObject private var intake = IntakeWatch.shared
    @ObservedObject private var uploads = UploadEngine.shared.store

    var body: some View {
        let step = add.assetId.flatMap { intake.steps[$0] }
        VStack(alignment: .trailing, spacing: 2) {
            AssistantVideoChip(name: add.name)
            if let line = Self.line(add, step: step, upload: uploads.items.first { $0.uploadId == add.id }, sent: uploads.sentBytes) {
                Text(line).font(.caption).foregroundStyle(step?.isFailed == true ? Color.red : .secondary)
            }
        }
    }

    /// "Uploading · 40%" while it goes up (the share only on the phone that sends it), then the intake's own line;
    /// nil once it is ready.
    static func line(_ add: AssistantMessage.Add, step: Intake?, upload: UploadItem?, sent: (UploadItem) -> Int64) -> String? {
        guard add.assetId != nil else {
            guard let upload, upload.size > 0, upload.isWorking else { return "Uploading" }
            return "Uploading · \(Int(100 * Double(min(sent(upload), upload.size)) / Double(upload.size)))%"
        }
        return step?.line
    }
}

/// A video of his message, by name.
struct AssistantVideoChip: View {
    let name: String

    var body: some View {
        HStack(spacing: 6) {
            Image(systemName: "film")
            Text(name).lineLimit(1)
        }
        .font(.footnote)
        .padding(.horizontal, 10)
        .frame(height: 30)
        .background(ToolsetStyle.wash, in: RoundedRectangle(cornerRadius: 10))
        .padding(.leading, 48)
        .accessibilityElement(children: .combine)
    }
}

/// Under an edit at work: he can put the phone away, and is told when it needs him (a push, or the phone's own look).
/// Without notifications allowed it offers to turn them on; once refused, iOS's Settings is the only way back.
private struct LeaveItNote: View {
    @State private var status: UNAuthorizationStatus?

    var body: some View {
        // a stack, not a Group: a Group of nothing never runs its .task
        VStack(alignment: .leading) {
            switch status {
            case .authorized?, .provisional?, .ephemeral?:
                Text("You can leave this now. You'll get a notification when it needs you.")
            case .notDetermined?, .denied?:
                Button(action: turnOn) {
                    Text("You can leave this now. ") + Text("Turn on notifications").foregroundColor(Color("AccentColor"))
                        + Text(" to hear when it needs you.")
                }
                .buttonStyle(.plain)
            default:
                EmptyView()
            }
        }
        .font(.footnote)
        .foregroundStyle(.secondary)
        .padding(.horizontal, 4)
        .task { await look() }
    }

    private func look() async {
        status = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
    }

    private func turnOn() {
        Task {
            if status == .denied, let url = URL(string: UIApplication.openNotificationSettingsURLString) {
                await UIApplication.shared.open(url)
                return
            }
            _ = try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .badge, .sound])
            await look()
            if status == .authorized { UIApplication.shared.registerForRemoteNotifications() }
        }
    }
}

/// Reads a reply out loud in the phone's own voice, in the reply's language when the phone has a voice for it.
@MainActor
final class ReadAloud: NSObject, ObservableObject, AVSpeechSynthesizerDelegate {
    static let shared = ReadAloud()
    private let voice = AVSpeechSynthesizer()
    /// The reply being read.
    @Published private(set) var reading: String?

    override init() {
        super.init()
        voice.delegate = self
    }

    /// Starts this reply, or stops it when it is the one being read.
    func toggle(_ id: String, _ markdown: String) {
        let again = reading == id
        voice.stopSpeaking(at: .immediate)
        reading = nil
        guard !again else { return }
        // the silent switch does not mute it, and other sound ducks under it
        try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .spokenAudio, options: .duckOthers)
        try? AVAudioSession.sharedInstance().setActive(true)
        let text = Self.plain(markdown)
        let utterance = AVSpeechUtterance(string: text)
        if let language = NLLanguageRecognizer.dominantLanguage(for: text)?.rawValue {
            utterance.voice = AVSpeechSynthesisVoice(language: language)
        }
        reading = id
        voice.speak(utterance)
    }

    /// Quiet at once: the mic is about to listen.
    func stop() {
        voice.stopSpeaking(at: .immediate)
        reading = nil
    }

    /// Markdown as it is said: link words without their address, no marks.
    nonisolated static func plain(_ markdown: String) -> String {
        markdown
            .replacingOccurrences(of: #"\[([^\]]*)\]\([^)]*\)"#, with: "$1", options: .regularExpression)
            .replacingOccurrences(of: #"[*_`#>|]+"#, with: "", options: .regularExpression)
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        Task { @MainActor in
            guard !self.voice.isSpeaking else { return }
            self.reading = nil
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        }
    }
}

private struct ReadAloudButton: View {
    let id: String
    let text: String
    @ObservedObject private var aloud = ReadAloud.shared

    var body: some View {
        let on = aloud.reading == id
        Button { aloud.toggle(id, text) } label: {
            Image(systemName: on ? "stop.circle" : "speaker.wave.2")
                .font(.system(size: 15))
                .foregroundStyle(.secondary)
                .frame(width: 44, height: 32)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .padding(.leading, -12)
        .padding(.vertical, -6)
        .accessibilityLabel(on ? "Stop reading" : "Read aloud")
    }
}
