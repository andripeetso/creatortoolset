import SwiftUI

/// Projects: every Workshop project of the workspace, grouped as the computer's Content Workshop lists them (Ideas &
/// writing, Ready & in production, Published, then Shelved folded), with a type filter and search. A project opens its
/// page; the edits and Review videos of no project are last, under Other edits.
struct ProjectsView: View {
    @ObservedObject private var nav = AppNavigator.shared
    @ObservedObject private var model = WorkshopModel.shared
    @ObservedObject private var chats = ChatsModel.shared
    @ObservedObject private var access = ToolsetAccess.shared
    @AppStorage("projects.shelved.open") private var shelvedOpen = false
    /// The type filter: "" All, else a kind ("reel", "carousel").
    @AppStorage("projects.kind") private var kind = ""
    @State private var query = ""
    /// `-newEdit YES` opens New edit at launch (simulator screenshots).
    @State private var newEdit = UserDefaults.standard.bool(forKey: "newEdit")
    @State private var askDismissAll = false
    @State private var deleting: ChatRow?
    @State private var stopped: ChatRow?

    static let kinds = [("All", ""), ("Reel", "reel"), ("Carousel", "carousel")]

    var body: some View {
        if access.me != nil, !access.uses(.projects) {
            TabNote(text: "Projects are off for this account", systemImage: "folder").navigationTitle("Projects")
        } else {
            Group {
                if nav.showingReviews && access.allows("review") {
                    ReviewListView()
                } else {
                    list
                }
            }
            .navigationBarTitleDisplayMode(.inline)
            .safeAreaInset(edge: .top, spacing: 0) {
                if access.allows("review") {
                    Picker("Projects and Review", selection: $nav.showingReviews) {
                        Text("Projects").tag(false)
                        Text("Review").tag(true)
                    }
                    .pickerStyle(.segmented)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 8)
                    .background(.bar)
                }
            }
        }
    }

    private var list: some View {
        let words = query.trimmingCharacters(in: .whitespaces).lowercased()
        let edits = ProjectEdits(rows: chats.rows, sessions: model.sessions)
        let sessions = model.sessions.filter { $0.shows(kind: kind.isEmpty ? nil : kind, words: words) }
        let reviews = chats.rows.filter { !$0.route.isAssistant && $0.shelf == .active && $0.status == .review }
        // a review sits under To review, not twice on one screen
        let reviewIDs = Set(reviews.map(\.id))
        let others = edits.others
            .filter { row in (words.isEmpty || row.title.lowercased().contains(words)) && !reviewIDs.contains(row.id) }
        let toReview = reviews.filter { words.isEmpty || $0.title.lowercased().contains(words) }
        return List {
            header
            // every video that waits for his review, first, whatever project it is of (it stays on its project too)
            if !toReview.isEmpty {
                Section {
                    EditRows(rows: toReview, deleting: $deleting, stopped: $stopped)
                } header: {
                    ToolHeading(title: "To review", count: toReview.count)
                }
            }
            if !model.sessions.isEmpty {
                Picker("Type", selection: $kind) {
                    ForEach(Self.kinds, id: \.1) { Text($0.0).tag($0.1) }
                }
                .pickerStyle(.segmented)
                .listRowSeparator(.hidden)
                .listRowBackground(Color.clear)
            }
            ForEach(WorkshopSession.grouped(sessions), id: \.group) { part in
                if part.group == .shelved {
                    ShelfHeader(title: part.group.title, count: part.sessions.count, open: $shelvedOpen)
                    if shelvedOpen || !words.isEmpty { ForEach(part.sessions) { card($0, edits: edits) } }
                } else {
                    Section {
                        ForEach(part.sessions) { card($0, edits: edits) }
                    } header: {
                        ToolHeading(title: part.group.title, count: part.sessions.count)
                    }
                }
            }
            if !others.isEmpty {
                Section {
                    EditRows(rows: others, searching: !words.isEmpty, deleting: $deleting, stopped: $stopped)
                } header: {
                    ToolHeading(title: "Other edits", count: others.count)
                }
            }
        }
        .listStyle(.plain)
        .toolsetPage()
        .overlay {
            if model.loading && model.sessions.isEmpty {
                ProgressView()
            } else if sessions.isEmpty, others.isEmpty, toReview.isEmpty, model.error == nil, !model.needsSignIn {
                ToolIntro(symbol: "folder", title: words.isEmpty && kind.isEmpty ? "No projects yet" : "No matching projects")
            }
        }
        .searchable(text: $query, prompt: "Search")
        .toolbar {
            if access.allows("editor") {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("New edit") { newEdit = true }.toolsetToolbarAction()
                }
            }
            // everything that waits for his review, in one go
            if reviews.count > 1 {
                ToolbarItem(placement: .topBarTrailing) {
                    Menu {
                        Button("Dismiss all \(reviews.count) reviews", systemImage: "checkmark") { askDismissAll = true }
                    } label: {
                        Image(systemName: "ellipsis")
                    }
                    .confirmationDialog("Dismiss all \(reviews.count) reviews?", isPresented: $askDismissAll, titleVisibility: .visible) {
                        Button("Dismiss all") { Task { await chats.dismiss(reviews) } }
                    }
                }
            }
        }
        .editDialogs(deleting: $deleting, stopped: $stopped)
        .sheet(isPresented: $newEdit) { NewEditView() }
        .task { if access.allows("workshop") { await model.load() } }
        .refreshable {
            async let edits: Void = chats.load()
            if access.allows("workshop") { await model.load(force: true) }
            await edits
        }
    }

    /// What is off, when something is.
    @ViewBuilder private var header: some View {
        if model.needsSignIn {
            SignInAgainButton { await model.load(force: true) }.listRowSeparator(.hidden)
        } else if let error = model.error {
            Problem(text: error).listRowSeparator(.hidden)
        }
        if let notice = chats.notice { QuietNotice(text: notice).listRowSeparator(.hidden) }
        if chats.couldNotRead > 0 { QuietNotice(text: "Some things could not be read. Update the app.").listRowSeparator(.hidden) }
    }

    /// A project's card, with the badge of its edit that waits on the person, when one does.
    private func card(_ session: WorkshopSession, edits: ProjectEdits) -> some View {
        let waits = edits.waiting(for: session)
        return Button { AppNavigator.shared.open(.session(session.id)) } label: { ProjectCard(session: session, waits: waits) }
            .buttonStyle(.plain)
            .listRowInsets(EdgeInsets(top: 5, leading: 16, bottom: 5, trailing: 16))
            .listRowSeparator(.hidden)
            .listRowBackground(Color.clear)
    }
}

/// A project as a card: its icon, its title, its kind, its stage and when it was last worked on; the badge of
/// an edit of it that waits on the person.
struct ProjectCard: View {
    let session: WorkshopSession
    var waits: RowStatus?
    @Environment(\.dynamicTypeSize) private var size

    var body: some View {
        ToolRow {
            if !size.isAccessibilitySize { ToolIcon(symbol: session.kindSymbol) }
            VStack(alignment: .leading, spacing: 3) {
                Text(session.title).font(.body.weight(.semibold)).lineLimit(size.isAccessibilitySize ? nil : 2)
                let line = [session.kindLabel, session.status == .unknown ? nil : session.status.label,
                            session.updatedAt.map { shortAgo(Date(timeIntervalSince1970: $0 / 1000)) }]
                    .compactMap { $0 }.joined(separator: " · ")
                if !line.isEmpty { Text(line).font(.footnote).foregroundStyle(ToolsetStyle.subtle).lineLimit(size.isAccessibilitySize ? nil : 2) }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if let waits {
                RowBadge(status: waits)
            } else if session.toFilm {
                Image(systemName: "record.circle").foregroundStyle(.red).accessibilityLabel("Ready to film")
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .toolsetCard()
        .opacity(session.status == .shelved ? 0.6 : 1)
    }
}

/// A project's page: its script (read big, and filmed with it on screen), its edits and Review videos, and its finals.
struct ProjectView: View {
    let session: WorkshopSession
    @ObservedObject private var chats = ChatsModel.shared
    @ObservedObject private var workshop = WorkshopModel.shared
    @ObservedObject private var plugins = ServerPlugins.shared
    @ObservedObject private var access = ToolsetAccess.shared
    @StateObject private var finals = FinalsModel()
    @State private var deleting: ChatRow?
    @State private var stopped: ChatRow?

    private var studio: Bool { FinalsModel.usesStudio(plugins, access) }

    var body: some View {
        let edits = chats.rows.filter { ChatList.belongs($0, to: session) }
        let all = finals.data?.stacks ?? []
        let made = FinalsSessions(pieces: all, sessions: workshop.sessions, links: finals.links, edits: finals.edits)
        let pieces = all.filter { made.session(of: $0)?.id == session.id }
        List {
            Section {
                NavigationLink { ScriptReaderView(session: session) } label: {
                    HStack(spacing: 14) {
                        ToolIcon(symbol: "doc.text")
                        VStack(alignment: .leading, spacing: 4) {
                            Text("Script").font(.headline)
                            Text("Read or film with the prompter").font(.footnote).foregroundStyle(ToolsetStyle.subtle)
                        }
                    }
                    .padding(.vertical, 9)
                }
                .listRowBackground(ToolsetStyle.surface.clipShape(RoundedRectangle(cornerRadius: ToolsetStyle.corner)).padding(.horizontal, 16))
                .listRowInsets(EdgeInsets(top: 6, leading: 30, bottom: 6, trailing: 30))
                .listRowSeparator(.hidden)
            } header: {
                Text([session.kindLabel, session.status == .unknown ? nil : session.status.label].compactMap { $0 }.joined(separator: " · "))
                    .font(.subheadline.weight(.semibold)).foregroundStyle(ToolsetStyle.subtle)
            }
            if !edits.isEmpty {
                Section("Edits") {
                    EditRows(rows: edits, deleting: $deleting, stopped: $stopped)
                }
            }
            if !pieces.isEmpty {
                Section("Finals") {
                    // fixed widths in a row: a grid that sizes itself inside a list row never settles
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(alignment: .top, spacing: 8) {
                            ForEach(pieces) { piece in
                                NavigationLink {
                                    FinalDetailView(piece: piece, link: finals.links.link(of: piece.id), made: session,
                                                    sure: made.sure(of: piece), api: finals.api)
                                } label: {
                                    FinalCell(piece: piece, api: finals.api).frame(width: 120)
                                }
                                .buttonStyle(.plain)
                            }
                        }
                        .padding(.horizontal, 16)
                    }
                    .listRowBackground(Color.clear)
                    .listRowInsets(EdgeInsets(top: 4, leading: 0, bottom: 4, trailing: 0))
                    .listRowSeparator(.hidden)
                }
            }
        }
        // plain, as on Projects: the edits' cards stand out from it
        .listStyle(.plain)
        .toolsetPage()
        .navigationTitle(session.title)
        .navigationBarTitleDisplayMode(.inline)
        .editDialogs(deleting: $deleting, stopped: $stopped)
        .task(id: studio) { if access.allows("finals") { await finals.load(studio: studio) } }
        .refreshable {
            async let edits: Void = chats.load()
            if access.allows("finals") { await finals.load(studio: studio, force: true) }
            await edits
        }
    }
}

/// Why a tab is empty, in one line: the account can't use what it holds.
struct TabNote: View {
    let text: String
    let systemImage: String

    var body: some View {
        ToolIntro(symbol: systemImage, title: text)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .toolsetPage()
    }
}

/// The workspace's complete Review list, including older cuts and videos with no approval status.
private struct ReviewListView: View {
    @ObservedObject private var chats = ChatsModel.shared
    @State private var query = ""
    @State private var status: ReviewStatus?

    var body: some View {
        let videos = chats.reviewVideos(for: API.current)
        let rows = ChatList.reviewRows(videos ?? [], status: status, query: query)
        List {
            if chats.link != .ok {
                SignInAgainButton { await chats.load() }
            } else if chats.offline || chats.couldNotRead > 0 {
                HStack {
                    Problem(text: chats.offline ? "Couldn’t refresh Review" : "Some items couldn’t be read")
                    Button("Retry") { Task { await chats.load() } }
                }
            }
            if !rows.isEmpty {
                Section {
                    ForEach(rows) { row in
                        Button { AppNavigator.shared.open(row.route) } label: { WorkCard(row: row) }
                            .buttonStyle(.plain)
                            .listRowInsets(EdgeInsets(top: 5, leading: 16, bottom: 5, trailing: 16))
                            .listRowSeparator(.hidden)
                            .listRowBackground(Color.clear)
                    }
                } header: {
                    ToolHeading(title: status?.label ?? "All videos", count: rows.count)
                }
            } else if chats.link == .ok && !chats.offline && chats.couldNotRead == 0 {
                if videos == nil {
                    ProgressView().frame(maxWidth: .infinity)
                } else if videos?.isEmpty == true {
                    ToolIntro(symbol: "eye", title: "No videos in Review", detail: "Videos sent to Review in this workspace will appear here.")
                } else {
                    VStack {
                        ToolIntro(symbol: "magnifyingglass", title: "No matching videos")
                        Button("Show all videos") { status = nil; query = "" }
                    }
                    .frame(maxWidth: .infinity)
                }
            }
        }
        .listStyle(.plain)
        .toolsetPage()
        .searchable(text: $query, prompt: "Search videos")
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Menu {
                    Picker("Status", selection: $status) {
                        Text("All videos").tag(nil as ReviewStatus?)
                        ForEach(ReviewStatus.allCases) { item in
                            Text(item.label).tag(Optional(item))
                        }
                    }
                } label: {
                    Label("Filter by status", systemImage: status == nil ? "line.3.horizontal.decrease.circle" : "line.3.horizontal.decrease.circle.fill")
                }
            }
        }
        .refreshable { await chats.load() }
    }
}
