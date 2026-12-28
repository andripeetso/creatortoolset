import SwiftUI

/// Media: the workspace's Media Library, searched, with this phone's uploads on top (what is on its way and what
/// failed; a tap opens Activity) and Upload, which opens the camera roll to pick clips from.
struct MediaView: View {
    @EnvironmentObject private var servers: Servers
    @ObservedObject private var access = ToolsetAccess.shared
    @State private var uploading = debugArg("MakeUpload") != nil
    @State private var activity = false

    var body: some View {
        Group {
            if !access.allows("media") {
                TabNote(text: "The Media Library is off for this account", systemImage: "photo.on.rectangle")
            } else if servers.api == nil {
                SignInAgainButton {}.padding(.horizontal, 24).frame(maxHeight: .infinity)
            } else {
                LibraryBrowse()
            }
        }
        .safeAreaInset(edge: .top, spacing: 0) {
            VStack(spacing: 0) { UploadStrip(since: nil) { activity = true } }
                .padding(.horizontal, 16)
                // only as tall as the strip: an empty one draws nothing
                .background(.bar, ignoresSafeAreaEdges: [])
        }
        .toolsetPage()
        .navigationTitle("Media")
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button("Upload") { uploading = true }.toolsetToolbarAction()
            }
        }
        .workspaceSwitcher()
        .sheet(isPresented: $activity) { ActivityView() }
        .navigationDestination(isPresented: $uploading) { UploadView() }
    }
}

/// Finals and the workspace's publishing calendar share the Publish tab.
struct PublishView: View {
    @ObservedObject private var access = ToolsetAccess.shared

    private var publisher: some View {
        PageView(path: "/scheduler/calendar").navigationTitle("Publisher")
    }

    var body: some View {
        let available = ToolsetAccess.publishing(access.me)
        Group {
            switch available {
            case .publisher:
                publisher
            case .unavailable where access.me != nil:
                TabNote(text: "Publishing is off for this account", systemImage: "paperplane").navigationTitle("Publish")
            default:
                FinalsView()
                    .toolbar {
                        if available == .both {
                            ToolbarItem(placement: .topBarTrailing) {
                                NavigationLink {
                                    publisher.toolbar(.hidden, for: .tabBar)
                                } label: {
                                    Label("Publisher", systemImage: "calendar")
                                }
                            }
                        }
                    }
            }
        }
        .workspaceSwitcher()
    }
}
