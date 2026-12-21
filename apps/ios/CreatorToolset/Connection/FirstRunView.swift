import SwiftUI

/// The account can be new, linked to a Mac, or linked to a hosted server.
struct FirstRunView: View {
    @ObservedObject private var account = Account.shared
    @ObservedObject private var servers = AccountServers.shared
    @Environment(\.colorScheme) private var scheme
    @Environment(\.dynamicTypeSize) private var size
    @State private var showSignIn = false
    @State private var signingOut = false

    enum Step {
        case welcome, looking, setup, computers

        static func next(signedIn: Bool, hasListed: Bool, hasComputers: Bool, hasProblem: Bool) -> Step {
            guard signedIn else { return .welcome }
            if hasComputers || hasProblem { return .computers }
            return hasListed ? .setup : .looking
        }
    }

    private var step: Step {
        Step.next(signedIn: account.profile != nil, hasListed: servers.hasListed,
                  hasComputers: !servers.computers.isEmpty || !servers.hosted.isEmpty, hasProblem: servers.problem != nil)
    }

    var body: some View {
        GeometryReader { frame in
            ScrollView {
                VStack(spacing: 0) {
                    Spacer(minLength: 24)
                    switch step {
                    case .welcome:
                        WelcomeHeader(title: "Creator Toolset",
                                      detail: "Connect to your Mac or server to upload footage, read scripts and review edits.")
                        SetupLink()
                        alternatives
                        SendSetupLink()
                    case .looking:
                        ProgressView("Looking for your computers…")
                        alternatives
                    case .setup:
                        MacSetup(accountName: account.profile?.title ?? "")
                        alternatives
                    case .computers:
                        Text("Your computers").font(.largeTitle.bold())
                        AccountComputersRows().padding(.vertical, 12)
                        alternatives
                    }
                    if account.profile != nil {
                        Button("Sign out") {
                            signingOut = true
                            Task {
                                await account.signOutNow()
                                signingOut = false
                            }
                        }
                        .disabled(signingOut)
                        .frame(minHeight: 48)
                    }
                    Spacer(minLength: 24)
                }
                .frame(maxWidth: 430)
                .padding(.horizontal, 24)
                .frame(maxWidth: .infinity, minHeight: frame.size.height)
            }
            .scrollBounceBehavior(.basedOnSize)
        }
        .background {
            LinearGradient(colors: [.indigo.opacity(scheme == .dark ? 0.24 : 0.10), .clear],
                           startPoint: .top, endPoint: .center)
                .ignoresSafeArea()
        }
        .tint(scheme == .dark ? Color(red: 0.75, green: 0.68, blue: 1) : Color(red: 0.35, green: 0.21, blue: 0.81))
        .toolbar(.hidden, for: .navigationBar)
        .sheet(isPresented: $showSignIn) {
            FirstRunSignIn()
                .presentationDetents(size.isAccessibilitySize ? [.large] : [.medium, .large])
                .presentationBackground(Color(.systemBackground))
                .presentationDragIndicator(.visible)
        }
        .onChange(of: account.profile != nil) { _, signedIn in
            if signedIn { showSignIn = false }
        }
        .task {
            if account.profile != nil, !servers.loading { await servers.refresh() }
        }
    }

    private var alternatives: some View {
        VStack(spacing: 0) {
            if account.profile == nil {
                Button { showSignIn = true } label: {
                    WelcomeRow(icon: "person.crop.circle", title: "Sign in", detail: "Use the account on your computer")
                }
                Divider().padding(.leading, 56)
            }
            NavigationLink { AddServerView(first: true) } label: {
                WelcomeRow(icon: "qrcode.viewfinder", title: "Other ways to connect", detail: "Scan a QR code or enter an address")
            }
        }
        .buttonStyle(.plain)
        .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 20))
        .padding(.vertical, 14)
    }
}

private struct WelcomeHeader: View {
    let title: String
    let detail: String

    var body: some View {
        VStack(spacing: 12) {
            Image("Welcome")
                .resizable().scaledToFit()
                .containerRelativeFrame(.horizontal) { width, _ in min(270, width * 0.68) }
                .shadow(color: .indigo.opacity(0.18), radius: 15, y: 9)
                .accessibilityHidden(true)
                .padding(.bottom, 14)
            Text(title).font(.largeTitle.bold()).accessibilityAddTraits(.isHeader)
            Text(detail).foregroundStyle(.primary.opacity(0.69)).padding(.horizontal, 6)
        }
        .multilineTextAlignment(.center)
        .fixedSize(horizontal: false, vertical: true)
        .padding(.bottom, 32)
    }
}

private struct WelcomeRow: View {
    let icon: String
    let title: String
    let detail: String
    var primary = false
    @Environment(\.dynamicTypeSize) private var size

    var body: some View {
        HStack(spacing: 12) {
            if !size.isAccessibilitySize {
                Image(systemName: icon)
                    .font(.title2)
                    .foregroundStyle(primary ? AnyShapeStyle(.white) : AnyShapeStyle(.tint))
                    .frame(width: 26)
            }
            VStack(alignment: .leading, spacing: 4) {
                Text(title).font(.headline)
                Text(detail).font(.footnote)
                    .foregroundStyle(primary ? Color.white : Color.primary.opacity(0.68))
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            Image(systemName: primary ? "arrow.up.right" : "chevron.right")
                .font(.subheadline.bold())
                .foregroundStyle(primary ? Color.white : Color.primary.opacity(0.4))
        }
        .foregroundStyle(primary ? Color.white : Color.primary)
        .padding(.horizontal, 18)
        .padding(.vertical, 17)
        .multilineTextAlignment(.leading)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }
}

private struct SetupLink: View {
    var body: some View {
        Link(destination: Account.setupURL) {
            WelcomeRow(icon: "safari", title: "Create a free account", detail: "Set up at creatortoolset.com", primary: true)
                .background(LinearGradient(colors: [Color(red: 0.42, green: 0.23, blue: 0.87),
                                                    Color(red: 0.31, green: 0.29, blue: 0.84)],
                                           startPoint: .leading, endPoint: .trailing),
                            in: RoundedRectangle(cornerRadius: 20))
        }
        .buttonStyle(.plain)
    }
}

private struct SendSetupLink: View {
    var body: some View {
        SwiftUI.ShareLink(item: Account.setupURL) {
            Label("Send setup link to Mac", systemImage: "square.and.arrow.up")
                .font(.subheadline.weight(.semibold))
                .frame(minHeight: 48)
        }
    }
}

private struct FirstRunSignIn: View {
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        ScrollView {
            VStack(spacing: 12) {
                ZStack(alignment: .trailing) {
                    Text("Sign in").font(.title.bold())
                        .accessibilityAddTraits(.isHeader)
                        .frame(maxWidth: .infinity)
                        .padding(.horizontal, 44)
                    Button { dismiss() } label: {
                        Image(systemName: "xmark.circle.fill")
                            .font(.title)
                            .symbolRenderingMode(.hierarchical)
                            .foregroundStyle(Color(.secondaryLabel))
                            .frame(width: 44, height: 44)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Close")
                }
                Text("Choose the same sign-in you used on your Mac or server.")
                    .foregroundStyle(.primary.opacity(0.69))
                    .multilineTextAlignment(.center)
                AccountSignInButtons().padding(.top, 12)
            }
            .padding(24)
        }
        .scrollBounceBehavior(.basedOnSize)
    }
}

private struct MacSetup: View {
    let accountName: String
    @ObservedObject private var servers = AccountServers.shared

    var body: some View {
        WelcomeHeader(title: "Connect your Mac",
                      detail: "You’re signed in as \(accountName). Open Creator Toolset on your Mac, sign in with the same account and leave the app running.")
        Link(destination: Account.setupURL) {
            Label("Get the Mac app", systemImage: "arrow.up.right")
                .font(.headline)
                .frame(maxWidth: .infinity, minHeight: 44)
        }
        .buttonStyle(.borderedProminent)
        .tint(Color(red: 0.36, green: 0.24, blue: 0.84))
        SendSetupLink()
        HStack(spacing: 10) {
            ProgressView()
            Text("Looking for your Mac…").font(.subheadline.weight(.medium))
        }
        .padding(.top, 12)
        .task {
            while !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(10)) } catch { return }
                guard !Task.isCancelled, Account.shared.profile != nil else { return }
                if !servers.loading { await servers.afterSignIn() }
            }
        }
        Text("If it doesn’t appear, turn on Reach from anywhere in Settings → Computers on your Mac.")
            .font(.footnote)
            .foregroundStyle(.primary.opacity(0.68))
            .multilineTextAlignment(.center)
            .padding(.vertical, 8)
    }
}
