import AVFoundation
import Photos
import SwiftUI

/// Filming with the script on screen: the camera fills the screen, the script scrolls at the top by the lens, recording starts the scroll and
/// stopping pauses it, and every take goes to Photos.
struct PrompterRecorder: View {
    let docs: [WorkshopDoc]
    @Binding var size: Double
    @Binding var speed: Double
    @Binding var marginX: Double
    @Environment(\.dismiss) private var dismiss
    @StateObject private var camera = PrompterCamera()
    @State private var playing = false
    @State private var sizing = false
    @State private var orientationToken = UUID()

    var body: some View {
        GeometryReader { geo in
            let landscape = geo.size.width > geo.size.height
            let outer = landscape ? AnyLayout(HStackLayout(spacing: 0)) : AnyLayout(VStackLayout(spacing: 0))
            ZStack(alignment: .top) {
                Color.black
                CameraPreview(session: camera.session) { camera.attachPreview($0) }
                outer {
                    topBar(landscape: landscape)
                    VStack(spacing: 0) {
                        // by the lens, so the eyes stay near the camera while reading
                        ScriptText(docs: docs, size: CGFloat(size), playing: playing, speed: CGFloat(speed),
                                   marginX: CGFloat(marginX), onCamera: true) {
                            playing = false
                        }
                        .frame(height: geo.size.height * (landscape ? 0.55 : 0.38))
                        .background(LinearGradient(colors: [.black.opacity(0.7), .black.opacity(0.3)], startPoint: .top, endPoint: .bottom))
                        Spacer()
                        if let message = camera.message {
                            Text(message)
                                .font(.footnote.weight(.semibold))
                                .foregroundStyle(.white)
                                .padding(.horizontal, 12)
                                .padding(.vertical, 6)
                                .background(.black.opacity(0.6), in: Capsule())
                                .padding(.bottom, 12)
                        }
                    }
                    bottomBar(landscape: landscape)
                }
                .padding(geo.safeAreaInsets)
            }
            .ignoresSafeArea()
        }
        .preferredColorScheme(.dark)
        .statusBarHidden()
        .task { await camera.setUp() }
        .onAppear { Orientation.enter(orientationToken, keepAwake: true) }
        .onDisappear {
            camera.tearDown()
            Orientation.leave(orientationToken)
        }
        .onChange(of: camera.recording) { _, on in playing = on }
    }

    private func topBar(landscape: Bool) -> some View {
        let layout = landscape ? AnyLayout(VStackLayout(spacing: 4)) : AnyLayout(HStackLayout(spacing: 4))
        return layout {
            Button { dismiss() } label: { Image(systemName: "xmark").font(.title3.weight(.semibold)).frame(width: 44, height: 44) }
                .accessibilityLabel("Close")
                .disabled(camera.recording)
            Spacer()
            Button("Aa") { sizing = true }
                .font(.headline)
                .frame(width: 44, height: 44)
                .accessibilityLabel("Prompter settings")
                .popover(isPresented: $sizing) {
                    ScriptSettingsControl(size: $size, speed: $speed, marginX: $marginX)
                        .presentationCompactAdaptation(.popover)
                }
            Button { camera.flip() } label: { Image(systemName: "arrow.triangle.2.circlepath.camera").font(.title3).frame(width: 44, height: 44) }
                .accessibilityLabel("Switch camera")
                .disabled(camera.recording)
        }
        .foregroundStyle(.white)
        .padding(.horizontal, landscape ? 4 : 10)
        .padding(.vertical, landscape ? 10 : 4)
        .background(.black.opacity(0.7))
    }

    private func bottomBar(landscape: Bool) -> some View {
        let layout = landscape ? AnyLayout(VStackLayout()) : AnyLayout(HStackLayout())
        return layout {
            RoundControl(label: playing ? "Pause scrolling" : "Scroll the script") { playing.toggle() } content: {
                Image(systemName: playing ? "pause.fill" : "play.fill")
            }
            Spacer()
            Button { camera.toggleRecording() } label: { RecordMark(recording: camera.recording) }
                .buttonStyle(.plain)
                .accessibilityLabel(camera.recording ? "Stop recording" : "Record")
                .disabled(!camera.ready)
            Spacer()
            SpeedControl(speed: $speed)
        }
        .foregroundStyle(.white)
        .padding(.horizontal, landscape ? 16 : 40)
        .padding(.vertical, landscape ? 16 : 0)
        .padding(.bottom, landscape ? 0 : 24)
    }
}

/// The camera, the microphone and one movie output; each take is written to a file, then saved to Photos.
@MainActor
final class PrompterCamera: NSObject, ObservableObject, AVCaptureFileOutputRecordingDelegate {
    let session = AVCaptureSession()
    @Published private(set) var recording = false
    @Published private(set) var ready = false
    @Published private(set) var message: String?
    private let output = AVCaptureMovieFileOutput()
    private var video: AVCaptureDeviceInput?
    private weak var previewLayer: AVCaptureVideoPreviewLayer?
    private var rotation: AVCaptureDevice.RotationCoordinator?
    private var previewObservation: NSKeyValueObservation?
    private var front = true
    private var takes = 0
    private let queue = DispatchQueue(label: "prompter.camera")

    func setUp() async {
        guard !ready else { return }
        guard await AVCaptureDevice.requestAccess(for: .video) else {
            message = "Camera access is off: Settings → Creator Toolset → Camera"
            return
        }
        let mic = await AVCaptureDevice.requestAccess(for: .audio)
        guard !Task.isCancelled else { return }
        session.beginConfiguration()
        session.sessionPreset = .high
        useCamera(front: front)
        if mic, let device = AVCaptureDevice.default(for: .audio), let input = try? AVCaptureDeviceInput(device: device), session.canAddInput(input) {
            session.addInput(input)
        }
        if session.canAddOutput(output) { session.addOutput(output) }
        session.commitConfiguration()
        updateRotationCoordinator()
        if !mic { message = "Microphone access is off: takes will have no sound" }
        let session = self.session
        queue.async { session.startRunning() }
        ready = true
    }

    func attachPreview(_ layer: AVCaptureVideoPreviewLayer) {
        previewLayer = layer
        updateRotationCoordinator()
    }

    func tearDown() {
        previewObservation?.invalidate()
        previewObservation = nil
        rotation = nil
        if output.isRecording { output.stopRecording() }
        let session = self.session
        queue.async { session.stopRunning() }
    }

    func flip() {
        guard !output.isRecording else { return }
        front.toggle()
        session.beginConfiguration()
        useCamera(front: front)
        session.commitConfiguration()
        updateRotationCoordinator()
    }

    private func useCamera(front: Bool) {
        if let video { session.removeInput(video) }
        let device = AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: front ? .front : .back)
        guard let device, let input = try? AVCaptureDeviceInput(device: device), session.canAddInput(input) else {
            message = "No camera"
            return
        }
        session.addInput(input)
        video = input
    }

    private func updateRotationCoordinator() {
        previewObservation?.invalidate()
        previewObservation = nil
        guard let device = video?.device else {
            rotation = nil
            return
        }
        let coordinator = AVCaptureDevice.RotationCoordinator(device: device, previewLayer: previewLayer)
        rotation = coordinator
        applyPreviewRotation(coordinator.videoRotationAngleForHorizonLevelPreview)
        previewObservation = coordinator.observe(\.videoRotationAngleForHorizonLevelPreview, options: [.new]) { [weak self] _, change in
            guard let angle = change.newValue else { return }
            Task { @MainActor in self?.applyPreviewRotation(angle) }
        }
    }

    private func applyPreviewRotation(_ angle: CGFloat) {
        guard let connection = previewLayer?.connection, connection.isVideoRotationAngleSupported(angle) else { return }
        connection.videoRotationAngle = angle
    }

    func toggleRecording() {
        if output.isRecording {
            output.stopRecording()
            return
        }
        // upright as filmed, never mirrored so text in the room reads the right way round
        if let c = output.connection(with: .video) {
            let angle = rotation?.videoRotationAngleForHorizonLevelCapture ?? 90
            if c.isVideoRotationAngleSupported(angle) { c.videoRotationAngle = angle }
            if c.isVideoMirroringSupported {
                c.automaticallyAdjustsVideoMirroring = false
                c.isVideoMirrored = false
            }
        }
        let dir = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0].appendingPathComponent("Takes", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        output.startRecording(to: dir.appendingPathComponent("take-\(UUID().uuidString).mov"), recordingDelegate: self)
        recording = true
        message = nil
    }

    nonisolated func fileOutput(_ output: AVCaptureFileOutput, didFinishRecordingTo url: URL, from connections: [AVCaptureConnection], error: Error?) {
        // a take cut short (a call, the app left) still has its file when AVFoundation says it finished
        let ok = error == nil || (error as NSError?)?.userInfo[AVErrorRecordingSuccessfullyFinishedKey] as? Bool == true
        let failure = error?.localizedDescription
        Task { @MainActor in await self.finished(url, ok: ok, failure: failure) }
    }

    private func finished(_ url: URL, ok: Bool, failure: String?) async {
        recording = false
        guard ok else {
            message = "The take didn't record: \(failure ?? "unknown error")"
            try? FileManager.default.removeItem(at: url)
            return
        }
        let access = await PHPhotoLibrary.requestAuthorization(for: .addOnly)
        guard access == .authorized || access == .limited else {
            message = "Photos access is off, so the take stays in the app: Settings → Creator Toolset → Photos"
            return
        }
        do {
            try await PHPhotoLibrary.shared().performChanges {
                PHAssetCreationRequest.creationRequestForAssetFromVideo(atFileURL: url)
            }
            // only once Photos has it: a failed save keeps the file
            try? FileManager.default.removeItem(at: url)
            takes += 1
            message = "Take \(takes) saved to Photos"
        } catch {
            message = "Couldn't save to Photos: \(error.localizedDescription)"
        }
    }
}

/// The camera's live picture, filling the screen.
private struct CameraPreview: UIViewRepresentable {
    let session: AVCaptureSession
    let onAttach: (AVCaptureVideoPreviewLayer) -> Void

    final class PreviewView: UIView {
        override class var layerClass: AnyClass { AVCaptureVideoPreviewLayer.self }
        var preview: AVCaptureVideoPreviewLayer { layer as! AVCaptureVideoPreviewLayer }
        var onAttach: ((AVCaptureVideoPreviewLayer) -> Void)?

        override func didMoveToWindow() {
            super.didMoveToWindow()
            if window != nil { onAttach?(preview) }
        }
    }

    func makeUIView(context: Context) -> PreviewView {
        let view = PreviewView()
        view.preview.session = session
        view.preview.videoGravity = .resizeAspectFill
        view.onAttach = onAttach
        return view
    }

    func updateUIView(_ view: PreviewView, context: Context) {
        view.onAttach = onAttach
    }
}
