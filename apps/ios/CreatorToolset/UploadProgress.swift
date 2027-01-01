import ActivityKit
import BackgroundTasks
import Combine
import UIKit

/// Photos doesn't give us a size for every queued original up front. Count each file as one unit,
/// including its fractional progress, and wait for server confirmation before reporting completion.
struct UploadBatch {
    private var ids: Set<UUID> = []
    private(set) var failed = false

    mutating func status(_ items: [UploadItem], live: [UUID: Int64], now: Date = Date()) -> UploadActivity.ContentState? {
        let working = items.filter(\.isWorking)
        ids.formUnion(working.map(\.id))
        let batch = items.filter { ids.contains($0.id) }
        failed = batch.contains { $0.state == .failed }
        guard !working.isEmpty else {
            ids.removeAll()
            return nil
        }
        let done = batch.filter { $0.state == .done }.count
        var units = Double(done)
        var phase: UploadActivity.ContentState.Phase = .waiting
        for item in working {
            let sent = max(item.sent, live[item.id] ?? 0)
            if item.size > 0 { units += Double(min(item.size, max(0, sent))) / Double(item.size) }
            if let retry = item.nextAttemptAt, retry > now { continue }
            if item.state == .sending && sent < item.size { phase = .sending }
            else if item.state == .preparing && phase != .sending { phase = .preparing }
            else if phase == .waiting { phase = .finishing }
        }
        let percent = min(99, Int(100 * units / Double(working.count + done)))
        return .init(phase: phase, remaining: working.count, percent: percent)
    }
}

/// The system shows progress itself when it grants continued processing. Otherwise a WidgetKit
/// Live Activity follows the same queue. The background URL session owns the transfers either way.
@MainActor
final class UploadProgress {
    private let store: UploadStore
    private var batch = UploadBatch()
    private var last: UploadActivity.ContentState?
    private var activity = Activity<UploadActivity>.activities.first
    private var update: Task<Void, Never>?
    private var identifier: String?
    private var processing: BGTask?
    private var observations = Set<AnyCancellable>()

    init(store: UploadStore) {
        self.store = store
        store.$items.sink { [weak self] items in
            self?.refresh(items)
        }.store(in: &observations)
        store.$liveBytes.throttle(for: .seconds(1), scheduler: DispatchQueue.main, latest: true)
            .sink { [weak self] _ in
                guard let self else { return }
                self.refresh(self.store.items)
            }.store(in: &observations)
    }

    /// Called synchronously from Upload, Retry or Send, while the app can still start a Live Activity.
    func begin(userInitiated: Bool) {
        guard UIApplication.shared.applicationState == .active, let last, identifier == nil, activity == nil else { return }
        if #available(iOS 26, *), userInitiated, requestProcessing(last) { return }
        guard ActivityAuthorizationInfo().areActivitiesEnabled else { return }
        activity = try? Activity.request(attributes: UploadActivity(), content: content(last), pushType: nil)
    }

    private func content(_ state: UploadActivity.ContentState) -> ActivityContent<UploadActivity.ContentState> {
        ActivityContent(state: state, staleDate: Date(timeIntervalSinceNow: 120))
    }

    private func refresh(_ items: [UploadItem]) {
        let state = batch.status(items, live: store.liveBytes)
        guard state != last || (state == nil && activity != nil) else { return }
        last = state
        if let state {
            if #available(iOS 26, *), let task = processing as? BGContinuedProcessingTask {
                report(state, to: task)
            }
            if let activity {
                let next = content(state)
                update = Task { [update] in
                    await update?.value
                    await activity.update(next)
                }
            }
        } else {
            if let processing { processing.setTaskCompleted(success: !batch.failed) }
            else if let identifier { BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: identifier) }
            processing = nil
            identifier = nil
            if let activity {
                self.activity = nil
                update = Task { [update] in
                    await update?.value
                    await activity.end(nil, dismissalPolicy: .immediate)
                }
            }
        }
    }

    func flush() async { await update?.value }

    @available(iOS 26, *)
    private func requestProcessing(_ state: UploadActivity.ContentState) -> Bool {
        let id = "\(Bundle.main.bundleIdentifier!).uploads.\(UUID().uuidString)"
        let scheduler = BGTaskScheduler.shared
        guard scheduler.register(forTaskWithIdentifier: id, using: .main, launchHandler: { [weak self] task in
            MainActor.assumeIsolated {
                guard let self, self.identifier == id, let last = self.last,
                      let job = task as? BGContinuedProcessingTask else {
                    task.setTaskCompleted(success: false)
                    return
                }
                self.processing = job
                job.expirationHandler = { [weak self] in
                    Task { @MainActor in
                        guard let self, self.identifier == id else { return }
                        self.store.flush()
                        self.processing?.setTaskCompleted(success: false)
                        self.processing = nil
                        self.identifier = nil
                    }
                }
                job.progress.totalUnitCount = 100
                self.report(last, to: job)
            }
        }) else { return false }
        let request = BGContinuedProcessingTaskRequest(identifier: id, title: state.phase.rawValue, subtitle: state.detail)
        request.strategy = .fail
        identifier = id
        do {
            try scheduler.submit(request)
            return true
        } catch {
            identifier = nil
            return false
        }
    }

    @available(iOS 26, *)
    private func report(_ state: UploadActivity.ContentState, to job: BGContinuedProcessingTask) {
        job.progress.completedUnitCount = Int64(state.percent)
        job.updateTitle(state.phase.rawValue, subtitle: state.detail)
    }
}
