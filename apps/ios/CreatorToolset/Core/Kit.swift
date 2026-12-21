import SwiftUI

// The pieces every chat screen is made of: the list row and its one badge, the message box,
// the bubbles, the folded steps, the card that asks for an answer. One look for the whole app.

// MARK: Time

/// "<1m", "5m", "3h", "2d": how long ago, short enough for a row's edge.
func shortAgo(_ date: Date, now: Date = Date()) -> String {
    let s = max(0, now.timeIntervalSince(date))
    if s < 60 { return "<1m" }
    if s < 3600 { return "\(Int(s / 60))m" }
    if s < 86_400 { return "\(Int(s / 3600))h" }
    return "\(Int(s / 86_400))d"
}

/// "58s", "4m 12s", "1h 03m": how long something has been running.
func runningFor(_ seconds: TimeInterval) -> String {
    let s = Int(max(0, seconds))
    if s < 60 { return "\(s)s" }
    if s < 3600 { return "\(s / 60)m \(String(format: "%02d", s % 60))s" }
    return "\(s / 3600)h \(String(format: "%02d", s / 60 % 60))m"
}

/// The server's times are milliseconds since 1970.
func date(ms: Double) -> Date { Date(timeIntervalSince1970: ms / 1000) }

// MARK: Rows

/// What a row says at its right edge: one thing, and a word only when it needs the person.
enum RowStatus: Hashable {
    /// Something waits for the person's go.
    case yourGo
    /// The assistant asks to be allowed something.
    case approval
    /// A video waits for the person's review.
    case review
    case failed
    /// Finished since they last looked.
    case done
    case working(since: Date?)
    case time(Date)
    case none

    /// Counted on the tab's badge and sorted to the top.
    var waitsOnYou: Bool {
        switch self {
        case .yourGo, .approval, .review, .failed: true
        default: false
        }
    }
}

struct RowBadge: View {
    let status: RowStatus

    var body: some View {
        switch status {
        case .yourGo: label("Your go", "arrow.right.circle", .orange)
        case .approval: label("Approval", "exclamationmark.shield", .orange)
        case .review: label("Review", "eye", Color("AccentColor"))
        case .failed: label("Failed", "exclamationmark.circle", .red)
        case .done: label("Done", "checkmark.circle", .green)
        case .working(let since):
            TimelineView(.periodic(from: .now, by: 1)) { context in
                label(since.map { runningFor(context.date.timeIntervalSince($0)) } ?? "Working", "circle.dashed", Color("AccentColor"))
            }
        case .time(let date):
            Text(shortAgo(date)).font(.footnote.monospacedDigit()).foregroundStyle(.secondary)
        case .none:
            EmptyView()
        }
    }

    private func label(_ text: String, _ symbol: String, _ color: Color) -> some View {
        HStack(spacing: 4) {
            Image(systemName: symbol).font(.caption.weight(.semibold))
            Text(text).font(.caption.weight(.semibold)).monospacedDigit()
        }
        .foregroundStyle(color)
        .padding(.horizontal, 8)
        .padding(.vertical, 5)
        .background(color.opacity(0.11), in: Capsule())
        .lineLimit(1)
        .fixedSize()
    }
}

/// One row of a chat list: a title, one line under it, the badge.
struct ChatListRow<Leading: View>: View {
    let title: String
    let detail: String
    var detailIsError = false
    let status: RowStatus
    /// Working and finished rows step back, so the ones that wait stand out.
    var quiet = false
    /// Show the workspace beside the conversation when several share this list.
    var workspace: WorkspaceEntry? = nil
    @ViewBuilder var leading: () -> Leading
    @Environment(\.dynamicTypeSize) private var size

    var body: some View {
        ToolRow {
            if !size.isAccessibilitySize {
                if let workspace {
                    WorkspaceMark(entry: workspace, size: 40)
                } else {
                    ToolIcon(symbol: "bubble.left.and.text.bubble.right")
                }
            }
            VStack(alignment: .leading, spacing: 5) {
                HStack(spacing: 5) {
                    leading()
                    Text(title)
                        .font(.body.weight(quiet ? .regular : .semibold))
                        .lineLimit(size.isAccessibilitySize ? nil : 2)
                }
                if workspace != nil || !detail.isEmpty {
                    HStack(spacing: 5) {
                        if let workspace {
                            Text(workspace.name).font(.footnote.weight(.medium)).foregroundStyle(.secondary).lineLimit(1)
                                .layoutPriority(1)
                        }
                        if !detail.isEmpty {
                            Text(workspace == nil ? detail : "· \(detail)")
                                .font(.footnote)
                                .foregroundStyle(detailIsError ? Color.red : Color.secondary)
                                .lineLimit(1)
                        }
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            RowBadge(status: status)
        }
        .padding(.vertical, 4)
        .opacity(quiet ? 0.6 : 1)
        .contentShape(Rectangle())
    }
}

extension ChatListRow where Leading == EmptyView {
    init(title: String, detail: String, detailIsError: Bool = false, status: RowStatus, quiet: Bool = false,
         workspace: WorkspaceEntry? = nil) {
        self.init(title: title, detail: detail, detailIsError: detailIsError, status: status, quiet: quiet, workspace: workspace) { EmptyView() }
    }
}

/// A line that says something is off, in amber, and nothing when all is well
/// ("MacBook is asleep", "No connection").
struct QuietNotice: View {
    let text: String
    /// The next step, its button opening the page it names (a speech refusal's Settings page).
    var fix: VoiceInput.Fix?

    var body: some View {
        HStack(spacing: 7) {
            Circle().fill(.orange).frame(width: 7, height: 7)
            Text(text).font(.footnote).foregroundStyle(.secondary)
            if let fix {
                Button(fix.label) { AppNavigator.shared.open(href: fix.href) }.font(.footnote)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

// MARK: Messages

/// What the person wrote: a bubble at the right.
struct UserBubble: View {
    let text: String

    var body: some View {
        Text(text)
            .font(.callout)   // the size of the replies around it (Markdown.swift)
            .lineSpacing(3)
            .textSelection(.enabled)
            .padding(.horizontal, 14)
            .padding(.vertical, 9)
            .background(Color("AccentColor").opacity(0.12), in: RoundedRectangle(cornerRadius: 20))
            .frame(maxWidth: .infinity, alignment: .trailing)
            .padding(.leading, 48)
    }
}

/// What was done to get an answer, folded into one line ("Worked for 14s · 3 steps");
/// a tap shows the steps.
struct StepsFold: View {
    let title: String
    let steps: [String]
    @State private var open = false

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Button {
                open.toggle()
            } label: {
                HStack(spacing: 5) {
                    if !steps.isEmpty {
                        Image(systemName: "chevron.right")
                            .font(.caption2.weight(.semibold))
                            .rotationEffect(.degrees(open ? 90 : 0))
                    }
                    Text(title).font(.footnote)
                }
                .foregroundStyle(.secondary)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(steps.isEmpty)
            if open {
                ForEach(Array(steps.enumerated()), id: \.offset) { _, step in
                    Text(step)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.leading, 14)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// "Working 12s  Stop": sits above the message box while an answer is being made.
struct WorkingCapsule: View {
    var label = "Working"
    let since: Date?
    var onStop: (() -> Void)?

    var body: some View {
        HStack(spacing: 8) {
            ProgressView().controlSize(.mini)
            TimelineView(.periodic(from: .now, by: 1)) { context in
                Text(since.map { "\(label) \(runningFor(context.date.timeIntervalSince($0)))" } ?? label)
                    .font(.footnote.monospacedDigit())
            }
            if let onStop {
                Button("Stop", action: onStop)
                    .font(.footnote.weight(.semibold))
                    .buttonStyle(.plain)
            }
        }
        .padding(.horizontal, 14)
        .frame(height: 36)
        .chatSurface(cornerRadius: 18)
    }
}

/// A card that asks the person for an answer: a small heading, what it is about, its buttons.
struct AskCard<Actions: View>: View {
    let eyebrow: String
    let title: String
    var detail: String?
    @ViewBuilder var actions: () -> Actions

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(eyebrow.uppercased())
                .font(.caption2.weight(.bold))
                .kerning(0.8)
                .foregroundStyle(.orange)
            Text(title).font(.headline)
            if let detail, !detail.isEmpty {
                Text(detail).font(.subheadline).foregroundStyle(.secondary)
            }
            actions()
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .toolsetCard()
    }
}

/// A full-width button of a card or a sheet: the main one filled, the others quiet.
struct WideButton: View {
    enum Kind { case main, plain, danger }

    let title: String
    var systemImage: String?
    var kind: Kind = .main
    var busy = false
    let action: () -> Void
    @Environment(\.dynamicTypeSize) private var size

    var body: some View {
        Button(action: action) {
            HStack(spacing: 7) {
                if busy {
                    ProgressView().controlSize(.small)
                } else if let systemImage {
                    Image(systemName: systemImage)
                }
                Text(title)
            }
            .font(.subheadline.weight(.semibold))
            .lineLimit(size.isAccessibilitySize ? nil : 2)
            .minimumScaleFactor(size.isAccessibilitySize ? 1 : 0.85)
            .multilineTextAlignment(.center)
            .padding(.vertical, 8)
            .allowsTightening(true)
            .padding(.horizontal, 12)
            .frame(maxWidth: .infinity, minHeight: 44)
            .foregroundStyle(kind == .main ? Color.white : kind == .danger ? Color.red : Color.primary)
            .background(kind == .main ? AnyShapeStyle(ToolsetStyle.action) : AnyShapeStyle(Color(.tertiarySystemFill)),
                        in: RoundedRectangle(cornerRadius: 14))
        }
        .buttonStyle(.plain)
        .disabled(busy)
    }
}

/// The iPhone's own share sheet.
struct ShareSheet: UIViewControllerRepresentable {
    let items: [Any]

    func makeUIViewController(context: Context) -> UIActivityViewController {
        UIActivityViewController(activityItems: items, applicationActivities: nil)
    }

    func updateUIViewController(_ controller: UIActivityViewController, context: Context) {}
}

// MARK: The message box

/// The message box: a pill with what goes in front (attach, a time), the text, and one round
/// button that sends, or stops the answer being written while the box is empty.
struct ChatComposer<Leading: View>: View {
    @Binding var text: String
    var placeholder = "Message"
    /// An answer is being written.
    var working = false
    var sending = false
    /// Something besides text is ready to go (a picture, a file).
    var hasAttachment = false
    /// Opens with the keyboard up.
    var autofocus = false
    /// What goes with the message (pictures, files), drawn inside the box above the text.
    var attachments: AnyView?
    /// Talk instead of type: the mic's state and its button. Nil: no mic.
    var mic: ComposerMic?
    let onSend: () -> Void
    var onStop: (() -> Void)?
    @ViewBuilder var leading: () -> Leading
    @FocusState private var focused: Bool
    /// A new text field after Send: one that held dictated or half-typed words kept showing them though the box
    /// was empty (owner, 2026-11-12: the sent message stayed in the box for a while).
    @State private var field = 0

    private var empty: Bool { text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !hasAttachment }
    private var stops: Bool { working && empty && onStop != nil }
    private var buttons: ComposerButtons { .init(empty: empty, working: working, stops: stops, mic: mic?.phase) }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if let attachments {
                attachments.padding(.top, 10).padding(.trailing, 12)
            }
            row
        }
        .padding(.leading, 14)
        .padding(.trailing, 2)
        .padding(.vertical, 3)
        .toolsetCard(radius: 25)
        .shadow(color: ToolsetStyle.violet.opacity(0.09), radius: 12, y: 4)
        .padding(.horizontal, 12)
        .padding(.bottom, 8)
        .onAppear { if autofocus { focused = true } }
    }

    private var row: some View {
        HStack(alignment: .bottom, spacing: 6) {
            leading()
            switch mic?.phase {
            case .recording(let since)?:
                TimelineView(.periodic(from: since, by: 1)) { now in
                    HStack(spacing: 7) {
                        Circle().fill(.red).frame(width: 8, height: 8)
                        Text(VoiceInput.clock(Int(now.date.timeIntervalSince(since)))).monospacedDigit()
                    }
                }
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .accessibilityLabel("Recording")
            case .writing?:
                Text(mic?.status ?? "Writing it down…")
                    .foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            default:
                TextField(placeholder, text: $text, axis: .vertical)
                    .lineLimit(1...6)
                    .focused($focused)
                    .padding(.vertical, 11)
                    .id(field)
            }
            if buttons.micBeside, let mic {
                Button(action: mic.toggle) {
                    Image(systemName: "mic")
                        .font(.system(size: 19, weight: .medium))
                        .foregroundStyle(.secondary)
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Speak your message")
            }
            round
        }
    }

    private var round: some View {
        let kind = buttons.round
        return Button {
            switch kind {
            case .send: send()
            case .stopReply: onStop?()
            case .mic, .stopRecording, .writing: mic?.toggle()
            }
        } label: {
            Group {
                if kind == .writing {
                    ProgressView().tint(.white)
                } else {
                    Image(systemName: kind.symbol).font(.system(size: 15, weight: .bold))
                }
            }
            .foregroundStyle(.white)
            .frame(width: 32, height: 32)
            .background(kind.red ? Color.red : kind == .writing || (kind == .send && empty) ? Color(.systemGray3) : ToolsetStyle.violet, in: Circle())
            .frame(width: 44, height: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled((kind == .send && (sending || empty)) || (kind == .stopReply && sending))
        .accessibilityLabel(kind.label)
    }
}

/// The message box's mic, as its screen keeps it (`VoiceInput`).
struct ComposerMic {
    var phase: VoiceInput.Phase
    /// While the words are written down: what the wait is for.
    var status: String?
    /// Record, stop, or (while the words are written down) stop writing them down.
    let toggle: () -> Void
}

/// What the message box's buttons are. The round one sends; while a reply is being written and the box is empty it
/// stops the reply. With a mic: with nothing in the box and no reply being written the round button is the mic,
/// otherwise the mic stands beside it; while recording the round button is the recording's own red stop (the reply's
/// Stop stays on its working line), and while the words are being written down it waits.
struct ComposerButtons: Equatable {
    enum Round: Equatable {
        case send, stopReply, mic, stopRecording, writing

        var symbol: String {
            switch self {
            case .send: "arrow.up"
            case .stopReply, .stopRecording: "stop.fill"
            case .mic, .writing: "mic.fill"
            }
        }

        var red: Bool { self == .stopReply || self == .stopRecording }

        var label: String {
            switch self {
            case .send: "Send"
            case .stopReply: "Stop"
            case .mic: "Speak your message"
            case .stopRecording: "Stop recording"
            case .writing: "Stop"
            }
        }
    }

    var round: Round
    var micBeside: Bool

    init(empty: Bool, working: Bool, stops: Bool, mic: VoiceInput.Phase?) {
        let plain: Round = stops ? .stopReply : .send
        switch mic {
        case nil: (round, micBeside) = (plain, false)
        case .recording?: (round, micBeside) = (.stopRecording, false)
        case .writing?: (round, micBeside) = (.writing, false)
        case .idle?: (round, micBeside) = empty && !working ? (.mic, false) : (plain, true)
        }
    }
}

extension ChatComposer {
    fileprivate func send() {
        onSend()
        guard text.isEmpty else { return }
        let typing = focused
        field += 1
        if typing { DispatchQueue.main.async { focused = true } }
    }
}

extension ChatComposer where Leading == EmptyView {
    init(text: Binding<String>, placeholder: String = "Message", working: Bool = false, sending: Bool = false,
         hasAttachment: Bool = false, autofocus: Bool = false, onSend: @escaping () -> Void, onStop: (() -> Void)? = nil) {
        self.init(text: text, placeholder: placeholder, working: working, sending: sending, hasAttachment: hasAttachment,
                  autofocus: autofocus, onSend: onSend, onStop: onStop) { EmptyView() }
    }
}

/// A round button in front of the text in the message box (attach, a time): 44 points to tap.
struct ComposerButton: View {
    let systemImage: String
    let label: String
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: systemImage)
                .font(.system(size: 19, weight: .medium))
                .foregroundStyle(.secondary)
                .frame(width: 36, height: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
    }
}

// MARK: Surfaces

extension View {
    /// The floating surface of the message box and the working line: glass where the iPhone has it.
    @ViewBuilder func chatSurface(cornerRadius: CGFloat) -> some View {
        if #available(iOS 26.0, *) {
            glassEffect(.regular, in: .rect(cornerRadius: cornerRadius))
        } else {
            background(.regularMaterial, in: RoundedRectangle(cornerRadius: cornerRadius))
                .overlay(RoundedRectangle(cornerRadius: cornerRadius).strokeBorder(Color(.separator).opacity(0.5)))
        }
    }
}
