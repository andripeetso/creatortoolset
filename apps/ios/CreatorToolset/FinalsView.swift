import AVKit
import SwiftUI
import UIKit

// MARK: The core library's Finals

struct LibrarySummary: Decodable {
    let id: String
    let name: String
}

/// A piece of the Media Library (`apps/captions/contracts/library.ts` `Piece`): versions grouped with one winner.
struct Piece: Decodable, Identifiable, Hashable {
    struct Item: Decodable, Hashable, Identifiable {
        let id: String
        let label: String?
        let winner: Bool
        let versionId: String?
        let position: Int?
        let postDescription: String?
    }

    let id: String
    let label: String
    let items: [Item]
    let coverUrl: String?
    /// An explicit choice takes precedence over the type inferred from visible versions.
    let kind: String?
    let automaticKind: String?
    let landscape: Bool?

    /// The winner, else the first version the library holds.
    var main: Item? { items.first { $0.winner && $0.versionId != nil } ?? items.first { $0.versionId != nil } }
    var cover: String? { coverUrl ?? main?.versionId.map { "/api/library/media/\($0)/thumb" } }
}

/// Progress of a server-side post description write for a final piece (`GET|POST /api/library/finals/:pieceId/describe`).
struct FinalsDescribeStatus: Decodable, Equatable {
    let status: String
    let targets: [String]
    let completed: [String]
    let error: String?
    let sessionId: String?
    let linked: Bool?
}

extension API {
    func firstLibrary() async throws -> LibrarySummary? {
        struct Answer: Decodable { let libraries: [LibrarySummary] }
        let answer: Answer = try await get("/api/library")
        return answer.libraries.first
    }

    /// The pieces in the library's Finals collection (`apps/captions/api/library/finals.ts`); none before one is sent.
    func finals() async throws -> [Piece] {
        struct Collections: Decodable {
            struct Collection: Decodable { let id: String; let name: String }
            let collections: [Collection]
        }
        struct Pieces: Decodable { let pieces: [Piece] }
        guard let library = try await firstLibrary() else { return [] }
        let all: Collections = try await get("/api/library/\(library.id)/collections")
        guard let finals = all.collections.first(where: { $0.name == "Finals" }) else { return [] }
        let answer: Pieces = try await get("/api/library/\(library.id)/pieces?collectionId=\(finals.id)")
        return answer.pieces.reversed()
    }

    func describeFinalsPiece(_ pieceId: String, versionKey: String? = nil, versionLabel: String? = nil, all: Bool = false, rewrite: Bool = false,
                             sessionId: String? = nil, versionKeys: [(key: String, label: String)]? = nil) async throws -> FinalsDescribeStatus {
        var body: [String: Any] = ["all": all, "rewrite": rewrite]
        if let versionKey { body["versionKey"] = versionKey }
        if let versionLabel { body["versionLabel"] = versionLabel }
        if let sessionId { body["sessionId"] = sessionId }
        if let versionKeys, !versionKeys.isEmpty {
            body["versionKeys"] = versionKeys.map { ["key": $0.key, "label": $0.label] }
        }
        let encoded = pieceId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? pieceId
        let data = try await send("/api/library/finals/\(encoded)/describe", method: "POST", json: body)
        return try JSONDecoder().decode(FinalsDescribeStatus.self, from: data)
    }

    func finalsDescribeStatus(_ pieceId: String) async throws -> FinalsDescribeStatus {
        let encoded = pieceId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? pieceId
        return try await get("/api/library/finals/\(encoded)/describe")
    }
}

// MARK: One list for both kinds of server

/// The Finals list the screen shows. A plug-in's server sends it in this shape (snake case, whole-number ids:
/// `Studio/FinalsStudio.swift`); the core library's Finals collection is turned into it (`init(core:)`).
struct FinalsData: Codable, Equatable {
    @Lossy var folders: [Folder]
    @Lossy var stacks: [Piece]

    struct Folder: Codable, Hashable, Identifiable {
        @FlexID var id: String
        let name: String
    }

    struct Piece: Codable, Hashable, Identifiable {
        @FlexID var id: String
        let title: String
        let kind: String?
        var landscape: Bool?
        let folderId: FlexID?
        let winnerClipId: FlexID?
        let hasCover: FlexBool?
        /// The picture picked for the piece, when the server names it.
        var coverUrl: String?
        let createdAt: String?
        let updatedAt: String?
        /// A version still being processed has no clip yet and is left out.
        @Lossy var versions: [Version]
        let posts: Posts?
    }

    struct Version: Codable, Hashable, Identifiable {
        /// The id its picture and file are asked for by (`/api/library/media/<clipId>/…`).
        @FlexID var clipId: String
        let label: String?
        let position: Int?
        let filename: String?
        let duration: Double?
        let mediaType: String?
        let captions: Bool?
        let madeAt: String?
        let name: String?
        let note: String?
        let width: Int?
        let height: Int?
        /// The piece item it is (the core library keys its post descriptions by it).
        var itemId: String?
        /// The piece item's own post description (when stored on the Finals piece directly).
        var postDescription: String?
        var id: String { clipId }
        /// What the version's own post description is filed under.
        var key: String { itemId ?? clipId }
        /// The file name (a clip without one gets its id).
        var file: String { filename ?? "clip-\(clipId).mp4" }
        var isImage: Bool { mediaType == "image" }

        /// What the version is called: the name it was given, else its letter, else its file.
        var title: String {
            let given = [name, label].compactMap { $0?.trimmingCharacters(in: .whitespaces) }.first { !$0.isEmpty }
            return withoutMediaExtension(given ?? file)
        }

        /// "Captions · 0:38 · his note": what tells two versions apart.
        var facts: String {
            [captions == true ? "Captions" : captions == false ? "No captions" : nil,
             duration.flatMap { $0 > 0 ? clock($0) : nil },
             note.flatMap { $0.isEmpty ? nil : $0 }].compactMap { $0 }.joined(separator: " · ")
        }
    }

    struct Posts: Codable, Hashable {
        let published: Int?
        let trial: Int?
        let firstPostedAt: String?
        let maxViews: Int?
    }
}

extension FinalsData {
    /// Only what can be shown: a final sent a moment ago has no version with a clip yet.
    var showable: FinalsData {
        var copy = self
        copy.stacks.removeAll { $0.versions.isEmpty }
        return copy
    }

    /// The core library's Finals collection: no folders, and the versions the library holds.
    init(core pieces: [ToolsetFinalsPiece]) {
        folders = []
        stacks = pieces.map { piece in
            Piece(id: piece.id, title: piece.label, kind: piece.kind ?? piece.automaticKind,
                  landscape: piece.landscape, folderId: nil,
                  winnerClipId: piece.main?.versionId.map(FlexID.init(wrappedValue:)), hasCover: nil,
                  coverUrl: piece.coverUrl, createdAt: nil, updatedAt: nil,
                  versions: piece.items.compactMap { item in
                      item.versionId.map {
                          Version(clipId: $0, label: item.label, position: item.position, filename: nil, duration: nil,
                                  mediaType: nil, captions: nil, madeAt: nil, name: nil, note: nil, width: nil,
                                  height: nil, itemId: item.id, postDescription: item.postDescription)
                      }
                  },
                  posts: nil)
        }
    }
}

/// The core library's piece, under a name the Finals list can use beside its own `Piece`.
typealias ToolsetFinalsPiece = Piece

/// An id the server sends as a whole number or as text.
@propertyWrapper
struct FlexID: Codable, Hashable {
    var wrappedValue: String

    init(wrappedValue: String) { self.wrappedValue = wrappedValue }

    init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if let text = try? c.decode(String.self) { wrappedValue = text } else { wrappedValue = String(try c.decode(Int.self)) }
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        try c.encode(wrappedValue)
    }
}

/// "V1A-2.mp4" reads "V1A-2"; a name that isn't a media file stays as it is.
func withoutMediaExtension(_ name: String) -> String {
    let ext = (name as NSString).pathExtension.lowercased()
    return SaveToPhotos.videos.contains(ext) || SaveToPhotos.photos.contains(ext) ? (name as NSString).deletingPathExtension : name
}

/// Some servers send flags as 0/1.
struct FlexBool: Codable, Hashable {
    let value: Bool
    init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if let flag = try? c.decode(Bool.self) { value = flag } else { value = ((try? c.decode(Int.self)) ?? 0) != 0 }
    }
    func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        try c.encode(value)
    }
}

extension FinalsData.Piece {
    enum Kind: String, CaseIterable, Identifiable {
        case reel, youtube, carousel, story, ad, other
        var id: String { rawValue }
        var label: String { self == .youtube ? "YouTube" : rawValue.capitalized }
        var plural: String { self == .youtube ? label : self == .story ? "Stories" : label + "s" }
    }

    var type: Kind? { kind.flatMap(Kind.init(rawValue:)) ?? (kind == nil && wideVideo == true ? .youtube : nil) }

    /// The core library supplies the rotated shape. A plug-in may supply only the version dimensions.
    private var wideVideo: Bool? {
        if let landscape { return landscape }
        guard let video = winningVersion, !video.isImage,
              let width = video.width, let height = video.height, width > 0, height > 0 else { return nil }
        return width > height
    }

    var wideCover: Bool { type != .carousel && (wideVideo ?? (type == .youtube)) }

    private var winningVersion: FinalsData.Version? {
        versions.first { $0.clipId == winnerClipId?.wrappedValue } ?? versions.last
    }
    var folder: String? { folderId?.wrappedValue }

    /// A carousel starts with its first slide; else the chosen version, else the newest.
    var cover: FinalsData.Version? {
        if type == .carousel { return slides.first }
        return winningVersion
    }

    var slides: [FinalsData.Version] {
        versions.sorted {
            ($0.position ?? .max, slideNumber($0.file)) < ($1.position ?? .max, slideNumber($1.file))
        }
    }

    var coverPath: String? { coverUrl ?? cover.map { "/api/library/media/\($0.clipId)/thumb" } }

    /// When it happened: first posted, else its newest export (the web's `dateOf`); `.distantPast` when the server
    /// sends no dates.
    var when: (date: Date, posted: Bool) {
        if let posted = posts?.firstPostedAt.flatMap(parseCatalogDate) { return (posted, true) }
        let made = versions.compactMap { $0.madeAt }.max().flatMap(parseCatalogDate)
        return (made ?? createdAt.flatMap(parseCatalogDate) ?? .distantPast, false)
    }

    var postedLine: String {
        let (date, posted) = when
        guard date != .distantPast else { return "" }
        let day = date.formatted(.dateTime.day().month(.abbreviated))
        if posted {
            let views = posts?.maxViews.map { $0 > 0 ? " · \($0.formatted(.number.notation(.compactName))) views" : "" } ?? ""
            return "Posted \(day)\(views)"
        }
        return (posts?.trial ?? 0) > 0 ? "Trial · \(day)" : "Not posted · \(day)"
    }

    /// "Reel · 0:38", "Carousel · 7 slides".
    var summary: String {
        let name = (type ?? .reel).label
        if type == .carousel { return "\(name) · \(versions.count) \(versions.count == 1 ? "slide" : "slides")" }
        if let d = cover?.duration, d > 0 { return "\(name) · \(clock(d))" }
        return name
    }
}

private func slideNumber(_ filename: String) -> Int {
    Int(filename.split(whereSeparator: { !$0.isNumber }).first ?? "") ?? .max
}

/// "2026-09-20" (that local day), "2026-09-20 18:04:00" (UTC) or ISO 8601.
func parseCatalogDate(_ text: String) -> Date? {
    if text.count == 10 { return CatalogDates.day.date(from: text)?.addingTimeInterval(12 * 3600) }
    if let d = CatalogDates.isoFraction.date(from: text) ?? CatalogDates.iso.date(from: text) { return d }
    for f in CatalogDates.plain { if let d = f.date(from: text) { return d } }
    return nil
}

private enum CatalogDates {
    static let day: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.dateFormat = "yyyy-MM-dd"
        return f
    }()
    static let iso = ISO8601DateFormatter()
    static let isoFraction: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()
    static let plain: [DateFormatter] = ["yyyy-MM-dd HH:mm:ss", "yyyy-MM-dd'T'HH:mm:ss", "yyyy-MM-dd'T'HH:mm:ss.SSSSSS"].map {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = TimeZone(identifier: "UTC")
        f.dateFormat = $0
        return f
    }
}

/// Which Workshop session each final was made for, and the words that go with it (`GET /api/library/workshop`: the
/// pieces by their id).
struct FinalsLinks: Codable, Equatable {
    var pieces: [String: Link] = [:]

    struct Link: Codable, Hashable {
        let sessionId: String
        /// The session's post description ("" when it has none).
        let description: String?
        /// A version's own post description, by its key (`FinalsData.Version.key`).
        let versions: [String: Words]?
        /// Version keys currently being written on the server.
        let describing: [String]?

        init(sessionId: String, description: String?, versions: [String: Words]?, describing: [String]? = nil) {
            self.sessionId = sessionId
            self.description = description
            self.versions = versions
            self.describing = describing
        }

        struct Words: Codable, Hashable { let text: String }
    }

    func link(of piece: String) -> Link? { pieces[piece] }
}

/// That version's own post description (stored on the piece item or on the linked session), without falling back to the
/// session's main description.
func ownPostDescription(for version: String?, own: String? = nil, link: FinalsLinks.Link?) -> String? {
    let linked = version.flatMap { link?.versions?[$0]?.text }
    return [own, linked]
        .compactMap { $0.map(scriptText) }
        .first { !$0.isEmpty }
}

/// The post description to copy with a version: that version's own when one was written for it, else the session's.
func postDescription(for version: String?, own: String? = nil, link: FinalsLinks.Link?, docs: [WorkshopDoc]) -> String? {
    let specific = ownPostDescription(for: version, own: own, link: link)
    return [specific, link?.description, docs.compactMap { $0.caption?.text }.first]
        .compactMap { $0.map(scriptText) }
        .first { !$0.isEmpty }
}

/// An AI Editor edit, as far as Finals needs it (`GET /api/editor`): a cut it sends to Finals lands in a piece named
/// after the edit, and the edit knows the session it is the video of.
struct FinalsEdit: Codable, Hashable {
    let name: String
    let session: String?
}

/// Which Workshop session each final was made for. The server's link comes first. A piece nobody linked belongs to
/// the session an edit of its name was made for, else to the session of the same name: the rule the server's AI
/// Editor matches an edit to its session by.
struct FinalsSessions {
    private var byPiece: [String: WorkshopSession] = [:]
    /// Pieces whose session was found by the same title alone. Good enough to show its post description; not to
    /// change the session (Mark published, Send to team).
    private var byTitleOnly: Set<String> = []

    init(pieces: [FinalsData.Piece], sessions: [WorkshopSession], links: FinalsLinks, edits: [FinalsEdit]) {
        let byId = Dictionary(sessions.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        let byName = Dictionary(sessions.map { (Self.nameKey($0.title), $0) }, uniquingKeysWith: { first, _ in first })
        var byEdit: [String: WorkshopSession] = [:]
        for edit in edits {
            if let id = edit.session, let session = byId[id] { byEdit[Self.nameKey(edit.name)] = session }
        }
        for piece in pieces {
            if let link = links.link(of: piece.id) {
                byPiece[piece.id] = byId[link.sessionId]
            } else {
                let key = Self.nameKey(piece.title)
                guard !key.isEmpty else { continue }
                if let session = byEdit[key] {
                    byPiece[piece.id] = session
                } else if let session = byName[key] {
                    byPiece[piece.id] = session
                    byTitleOnly.insert(piece.id)
                }
            }
        }
    }

    func session(of piece: FinalsData.Piece) -> WorkshopSession? { byPiece[piece.id] }

    /// Whether the piece's session is known for sure (the server's link, or its edit's session).
    func sure(of piece: FinalsData.Piece) -> Bool { byPiece[piece.id] != nil && !byTitleOnly.contains(piece.id) }

    /// Letters and digits only, lower case (the server's `nameKey`).
    static func nameKey(_ name: String) -> String {
        String(name.lowercased().filter { $0.isASCII && ($0.isLetter || $0.isNumber) })
    }
}

/// A session that is ready to post, with the final made for it when there is one.
struct ReadyToPost: Identifiable, Hashable {
    let session: WorkshopSession
    let piece: FinalsData.Piece?
    var id: String { session.id }

    /// "Reel · 0:38", "Carousel · 7 slides"; only the kind while there is no final.
    var line: String { piece?.summary ?? session.kindLabel ?? "" }

    /// Every session with that status, in the server's order, each with its newest final.
    static func list(sessions: [WorkshopSession], catalog: FinalsCatalog?, made: FinalsSessions) -> [ReadyToPost] {
        let ready = sessions.filter(\.toPost)
        guard !ready.isEmpty else { return [] }
        var latest: [String: FinalsData.Piece] = [:]
        for month in catalog?.months ?? [] {
            for piece in month.pieces {
                guard let session = made.session(of: piece), session.toPost, latest[session.id] == nil else { continue }
                latest[session.id] = piece
            }
        }
        return ready.map { ReadyToPost(session: $0, piece: latest[$0.id]) }
    }
}

/// The date order, sections and counts change only when the library changes.
struct FinalsCatalog {
    struct Month {
        let title: String
        var pieces: [FinalsData.Piece]
    }

    let data: FinalsData
    private(set) var months: [Month] = []
    private(set) var counts: [FinalsData.Piece.Kind: Int] = [:]

    init(_ data: FinalsData) {
        self.data = data
        let dated = data.stacks.enumerated().map { (piece: $0.element, date: $0.element.when.date, at: $0.offset) }
        // Keep the server order on a tie, including pieces without a date.
        for item in dated.sorted(by: { $0.date != $1.date ? $0.date > $1.date : $0.at < $1.at }) {
            if let kind = item.piece.type { counts[kind, default: 0] += 1 }
            let title = item.date == .distantPast ? "" : item.date.formatted(.dateTime.month(.wide).year())
            if months.last?.title != title { months.append(Month(title: title, pieces: [])) }
            months[months.count - 1].pieces.append(item.piece)
        }
    }

    func matching(query: String, kind: FinalsData.Piece.Kind?, folder: String?) -> [Month] {
        let words = query.trimmingCharacters(in: .whitespaces).lowercased()
        if words.isEmpty, kind == nil, folder == nil { return months }
        return months.compactMap { month in
            let pieces = month.pieces.filter { piece in
                if let kind, piece.type != kind { return false }
                if let folder, piece.folder != folder { return false }
                if words.isEmpty || piece.title.lowercased().contains(words) { return true }
                return piece.versions.contains { ($0.name ?? $0.file).lowercased().contains(words) }
            }
            return pieces.isEmpty ? nil : Month(title: month.title, pieces: pieces)
        }
    }
}

@MainActor
final class FinalsModel: ObservableObject {
    @Published private(set) var catalog: FinalsCatalog?
    var data: FinalsData? { catalog?.data }
    private var request = 0
    @Published private(set) var links = FinalsLinks()
    @Published private(set) var edits: [FinalsEdit] = []
    @Published private(set) var error: String?
    @Published private(set) var needsSignIn = false
    @Published private(set) var loading = false
    private var checkedAt: Date?
    /// The server, account and kind of list shown.
    private var key: String?
    /// The server and workspace this screen was opened in: its lists, pictures, players and buttons all ask there.
    private(set) var api: API?

    /// The plug-in's list (its stacks and the library's Finals in one) when the server has it and the account has
    /// it on; else the core library's Finals collection.
    static func usesStudio(_ plugins: ServerPlugins, _ access: ToolsetAccess) -> Bool {
        plugins.studio && access.allows("finals-catalog")
    }

    /// Shows the saved list at once; asks again when it's a minute old, on pull, or when the kind of list changed.
    func load(studio: Bool, force: Bool = false) async {
        if api == nil { api = API.current }   // signed in on this screen
        guard let api else {
            needsSignIn = true
            return
        }
        let key = "\(api.cacheKey)\(studio ? "-studio" : "")"
        #if DEBUG
        if PhoneDemo.on { return catalog = PhoneDemo.finals.map(FinalsCatalog.init) }
        #endif
        if key == self.key, !force, let checkedAt, Date().timeIntervalSince(checkedAt) < 60 { return }
        request += 1
        let current = request
        defer { if request == current, loading { loading = false } }
        if key != self.key {
            self.key = nil
            checkedAt = nil
            catalog = nil
            links = FinalsLinks()
            edits = []
            loading = true
            error = nil
            needsSignIn = false
            let cached = await Task.detached(priority: .userInitiated) {
                (DiskCache.read("finals-", for: api, suffix: studio ? "-studio" : "", as: FinalsData.self).map(FinalsCatalog.init),
                 DiskCache.read("finals-links-", for: api, suffix: studio ? "-studio" : "", as: FinalsLinks.self) ?? FinalsLinks(),
                 DiskCache.read("finals-edits-", for: api, suffix: studio ? "-studio" : "", as: [FinalsEdit].self) ?? [])
            }.value
            guard request == current, !Task.isCancelled else { return }
            self.key = key
            (catalog, links, edits) = cached
        }
        if loading != (data == nil) { loading = data == nil }
        // a server without the Workshop link or the AI Editor, an account without them: the finals show all the same
        async let linked: FinalsLinks? = try? await api.get("/api/library/workshop")
        async let edited: Lossy<FinalsEdit>? = try? await api.get("/api/editor")
        do {
            let answer = studio ? try await api.studioFinals() : FinalsData(core: try await api.finals())
            guard request == current, !Task.isCancelled else { return }
            let previous = data
            let updated = await Task.detached(priority: .userInitiated) { () -> FinalsCatalog? in
                let fresh = answer.showable
                return fresh == previous ? nil : FinalsCatalog(fresh)
            }.value
            guard request == current, !Task.isCancelled else { return }
            if let updated {
                catalog = updated
                DiskCache.writeLater("finals-\(key)", updated.data)
            }
            if loading { loading = false }
            if error != nil { error = nil }
            if needsSignIn { needsSignIn = false }
        } catch {
            guard request == current, !Task.isCancelled else { return }
            needsSignIn = error.needsToolsetSignIn
            self.error = needsSignIn ? nil : error.localizedDescription
            checkedAt = nil
        }
        if let fresh = await linked, request == current, !Task.isCancelled, fresh != links {
            links = fresh
            DiskCache.writeLater("finals-links-\(key)", fresh)
        }
        if let fresh = await edited?.wrappedValue, request == current, !Task.isCancelled, fresh != edits {
            edits = fresh
            DiskCache.writeLater("finals-edits-\(key)", fresh)
        }
        if request == current, !Task.isCancelled, error == nil, !needsSignIn { checkedAt = Date() }
    }
}

// MARK: The screen

/// Finals on the phone: what is ready to post on top, then every finished piece by month. Viewing, playing, saving and
/// posting; sorting pieces into folders stays on the computer.
struct FinalsView: View {
    @StateObject private var model = FinalsModel()
    @ObservedObject private var workshop = WorkshopModel.shared
    @ObservedObject private var plugins = ServerPlugins.shared
    @ObservedObject private var access = ToolsetAccess.shared
    @State private var kind: FinalsData.Piece.Kind?
    @State private var folder: String?
    @State private var query = ""
    @State private var opened: FinalsData.Piece?
    @State private var openedSession: WorkshopSession?
    @State private var tool: String?
    @State private var launched = false
    private let columns = [GridItem(.adaptive(minimum: 102), spacing: 10, alignment: .top)]

    private var studio: Bool { FinalsModel.usesStudio(plugins, access) }

    var body: some View {
        let months = model.catalog?.matching(query: query, kind: kind, folder: folder) ?? []
        let ready = query.isEmpty ? readyToPost : []
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                if model.needsSignIn {
                    SignInAgainButton { await reload() }.padding(.horizontal)
                } else if let error = model.error {
                    Problem(text: error).padding(.horizontal)
                }
                if !ready.isEmpty { readyRow(ready) }
                if !pieces.isEmpty { filters.padding(.horizontal) }
            }

            if model.loading {
                ProgressView().padding(.top, 60)
            } else if months.isEmpty, model.data != nil, !pieces.isEmpty || ready.isEmpty {
                ToolIntro(symbol: "paperplane", title: pieces.isEmpty ? "Nothing to publish yet" : "No matching finals")
                    .padding(.top, 40)
            }
            LazyVGrid(columns: columns, spacing: 10, pinnedViews: [.sectionHeaders]) {
                ForEach(months, id: \.title) { month in
                    Section {
                        ForEach(month.pieces) { piece in
                            NavigationLink(value: piece) { FinalCell(piece: piece, api: model.api) }
                                .buttonStyle(.plain)
                        }
                    } header: {
                        if !month.title.isEmpty {
                            Text(month.title)
                                .font(.headline)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(.vertical, 8)
                                .background(ToolsetStyle.canvas)
                        }
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.bottom, 20)
        }
        .toolsetPage()
        .navigationTitle("Publish")
        .searchable(text: $query, prompt: "Search Finals")
        .refreshable { await reload() }
        // again when the server turns out to have the plug-in's list (or no longer has it)
        .task(id: studio) {
            async let sessions: Void = workshop.load()
            await model.load(studio: studio)
            await sessions
            openAtLaunch()
        }
        .navigationDestination(for: FinalsData.Piece.self) { detail($0) }
        .navigationDestination(for: WorkshopSession.self) { FinalDetailView(piece: nil, link: nil, made: $0, sure: true, api: model.api) }
        .navigationDestination(item: $opened) { detail($0) }
        .navigationDestination(item: $openedSession) { FinalDetailView(piece: nil, link: nil, made: $0, sure: true, api: model.api) }
        .navigationDestination(item: $tool) { name in
            if name == "captions" { CaptionStudioView() } else { StorySplitterView() }
        }
    }

    private var readyToPost: [ReadyToPost] {
        let made = FinalsSessions(pieces: pieces, sessions: workshop.sessions, links: model.links, edits: model.edits)
        return ReadyToPost.list(sessions: workshop.sessions, catalog: model.catalog, made: made)
    }

    private func detail(_ piece: FinalsData.Piece) -> some View {
        let made = FinalsSessions(pieces: [piece], sessions: workshop.sessions, links: model.links, edits: model.edits)
        return FinalDetailView(piece: piece, link: model.links.link(of: piece.id), made: made.session(of: piece),
                        sure: made.sure(of: piece), api: model.api) {
            await model.load(studio: studio, force: true)
        }
    }

    /// A debug build opens a screen without taps: `-Open <piece id>`, `-OpenSession <session id>`, and the tools whose
    /// tiles live in More, `-OpenTool stories|captions`.
    private func openAtLaunch() {
        guard !launched else { return }
        launched = true
        if let id = debugArg("Open"), let piece = pieces.first(where: { $0.id == id }) { opened = piece }
        if let id = debugArg("OpenSession"), let session = workshop.sessions.first(where: { $0.id == id }) { openedSession = session }
        if let name = debugArg("OpenTool") { tool = name }
    }

    /// Pull to refresh: the finals and the sessions, both asked again now.
    private func reload() async {
        async let sessions: Void = workshop.load(force: true)
        await model.load(studio: studio, force: true)
        await sessions
    }

    // MARK: Ready to post

    private func readyRow(_ ready: [ReadyToPost]) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            ToolHeading(title: "Ready to post", count: ready.count).padding(.horizontal)
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(alignment: .top, spacing: 10) {
                    ForEach(ready) { item in
                        Group {
                            if let piece = item.piece {
                                NavigationLink(value: piece) { ReadyCard(item: item, api: model.api) }
                            } else {
                                NavigationLink(value: item.session) { ReadyCard(item: item, api: model.api) }
                            }
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal)
            }
        }
    }

    // MARK: Filters

    private var pieces: [FinalsData.Piece] { model.data?.stacks ?? [] }

    private var filters: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let counts = model.catalog?.counts, !counts.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        chip("All \(pieces.count)", on: kind == nil) { kind = nil }
                        ForEach(FinalsData.Piece.Kind.allCases) { k in
                            let n = counts[k] ?? 0
                            if n > 0 { chip("\(k.plural) \(n)", on: kind == k) { kind = kind == k ? nil : k } }
                        }
                    }
                }
            }
            if let folders = model.data?.folders, !folders.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(folders) { f in
                            chip(f.name, icon: "folder", on: folder == f.id) { folder = folder == f.id ? nil : f.id }
                        }
                    }
                }
            }
        }
    }

    private func chip(_ title: String, icon: String? = nil, on: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Label {
                Text(title)
            } icon: {
                if let icon { Image(systemName: icon) }
            }
            .toolsetFilter(selected: on)
        }
        .buttonStyle(.plain)
    }
}

/// One session that is ready to post: its final's picture (its kind’s symbol while there is none), the title, and
/// what it is.
private struct ReadyCard: View {
    let item: ReadyToPost
    let api: API?

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Color.clear
                .aspectRatio(1.45, contentMode: .fit)
                .overlay { picture }
                .clipShape(RoundedRectangle(cornerRadius: ToolsetStyle.thumbnail))
            Text(item.session.title).font(.subheadline.weight(.semibold)).lineLimit(2)
            if !item.line.isEmpty {
                Text(item.line).font(.caption).foregroundStyle(.secondary).lineLimit(1)
            }
        }
        .frame(width: 154, alignment: .leading)
        .padding(10)
        .toolsetCard()
    }

    @ViewBuilder private var picture: some View {
        if let path = item.piece?.coverPath {
            ToolsetImage(path: path, maxPixels: 480, api: api)
        } else {
            ZStack {
                ToolsetStyle.action
                Circle().fill(.white.opacity(0.10)).offset(x: 54, y: 34)
                Circle().fill(.white.opacity(0.08)).offset(x: -54, y: -44)
                Image(systemName: item.session.kindSymbol)
                    .font(.system(size: 35, weight: .medium))
                    .foregroundStyle(.white)
                    .accessibilityHidden(true)
            }
        }
    }
}

struct FinalCell: View {
    let piece: FinalsData.Piece
    let api: API?

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            Color.clear
                .aspectRatio(piece.wideCover ? 16 / 9 : 4 / 5, contentMode: .fit)
                .overlay { ToolsetImage(path: piece.coverPath, maxPixels: 360, contentMode: piece.wideCover ? .fit : .fill, api: api) }
                .overlay(alignment: .bottomLeading) {
                    HStack(spacing: 4) {
                        if piece.versions.count > 1 {
                            Label("\(piece.versions.count)", systemImage: "square.stack").labelStyle(.titleAndIcon)
                        }
                        Spacer(minLength: 0)
                        if let d = piece.cover?.duration, d > 0 { Text(clock(d)) }
                    }
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(.white)
                    .padding(5)
                    .shadow(radius: 2)
                }
                .overlay(alignment: .topLeading) {
                    if let type = piece.type, type != .reel {
                        Text(type.label)
                            .font(.caption2.weight(.semibold))
                            .padding(.horizontal, 5).padding(.vertical, 2)
                            .background(.black.opacity(0.6), in: RoundedRectangle(cornerRadius: 4))
                            .foregroundStyle(.white)
                            .padding(5)
                    }
                }
                .clipShape(RoundedRectangle(cornerRadius: ToolsetStyle.thumbnail))
            Text(piece.title).font(.caption.weight(.semibold)).lineLimit(2)
            if !piece.postedLine.isEmpty {
                Text(piece.postedLine).font(.caption2).foregroundStyle(piece.when.posted ? .green : .secondary).lineLimit(1)
            }
        }
        .padding(.bottom, 6)
    }
}

/// One thing the detail screen plays and saves: a version of a final, or a file that came back through a session's
/// share link.
struct FinalItem: Identifiable, Hashable {
    let id: String
    let name: String
    let filename: String
    let isImage: Bool
    /// The picture of a photo or a slide.
    let picture: String
    let play: String
    let download: String
    /// A version of a final: its clip, and what its own post description is filed under; nil for a file from a
    /// share link.
    let clip: String?
    let key: String?
    let facts: String
    let postDescription: String?
    let isWinner: Bool

    init(_ v: FinalsData.Version, isWinner: Bool = false) {
        id = "v\(v.clipId)"
        name = v.title
        filename = v.file
        isImage = v.isImage
        picture = "/api/library/media/\(v.clipId)/thumb"
        play = "/api/library/media/\(v.clipId)/play"
        download = "/api/library/media/\(v.clipId)/source"
        clip = v.clipId
        key = v.key
        facts = v.facts
        postDescription = v.postDescription
        self.isWinner = isWinner
    }

    init(_ file: WorkshopFile) {
        id = file.id
        name = withoutMediaExtension(file.delivery.name)
        filename = file.delivery.name
        isImage = !file.isVideo
        picture = file.path
        play = file.path
        download = file.path
        clip = nil
        key = nil
        facts = ""
        postDescription = nil
        isWinner = false
    }
}

/// Short, distinct names for a piece's versions: drops the repeated piece title prefix and generic `clip-<id>`
/// fallback names so multi-version rows stay scannable on a phone screen.
func shortVersionTitles(for items: [FinalItem], pieceTitle: String) -> [String] {
    let separators = CharacterSet(charactersIn: "_- :./")
    let trimmedPiece = pieceTitle.trimmingCharacters(in: .whitespacesAndNewlines)
    let pieceKey = FinalsSessions.nameKey(trimmedPiece)

    func stripPrefix(_ text: String) -> String {
        let raw = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmedPiece.isEmpty,
           raw.count > trimmedPiece.count,
           raw.lowercased().hasPrefix(trimmedPiece.lowercased()) {
            let rest = String(raw.dropFirst(trimmedPiece.count)).trimmingCharacters(in: separators)
            if !rest.isEmpty { return rest }
        }
        if !pieceKey.isEmpty {
            for sep in ["_", "-", " "] {
                if let range = raw.range(of: sep) {
                    let head = String(raw[..<range.lowerBound])
                    let tail = String(raw[range.upperBound...]).trimmingCharacters(in: separators)
                    if !tail.isEmpty, FinalsSessions.nameKey(head) == pieceKey { return tail }
                }
            }
        }
        return raw
    }

    var base: [String] = items.map { item in
        let raw = item.name.trimmingCharacters(in: .whitespacesAndNewlines)
        if let clip = item.clip, raw == "clip-\(clip)" { return "" }
        return stripPrefix(raw)
    }

    let nonEmpty = base.filter { !$0.isEmpty }
    if nonEmpty.count == items.count, nonEmpty.count > 1 {
        var common = nonEmpty[0]
        for name in nonEmpty.dropFirst() {
            common = String(zip(common, name).prefix(while: { $0.lowercased() == $1.lowercased() }).map(\.0))
            if common.isEmpty { break }
        }
        if let cut = common.lastIndex(where: { $0 == "_" || $0 == "-" || $0 == " " }) {
            let prefixLen = common.distance(from: common.startIndex, to: common.index(after: cut))
            if prefixLen >= 4 {
                let stripped = base.map { String($0.dropFirst(prefixLen)).trimmingCharacters(in: separators) }
                if stripped.allSatisfy({ !$0.isEmpty }) { base = stripped }
            }
        }
    }

    var names = base.enumerated().map { idx, name in name.isEmpty ? "Version \(idx + 1)" : name }
    var counts: [String: Int] = [:]
    for name in names { counts[name.lowercased(), default: 0] += 1 }
    var seen: [String: Int] = [:]
    for i in names.indices {
        let key = names[i].lowercased()
        if (counts[key] ?? 0) > 1 {
            seen[key, default: 0] += 1
            names[i] = "\(names[i]) (\(seen[key]!))"
        }
    }
    return names
}

/// One final, opened from the grid or from Ready to post: the player (or a carousel's slides), its versions, Save to
/// Photos, and for a piece made for a Workshop session the words to post with it, the Story Splitter, the team link and
/// Mark published. A session that is ready to post without a final shows the files its share link brought back in the
/// same place.
struct FinalDetailView: View {
    let piece: FinalsData.Piece?
    let link: FinalsLinks.Link?
    /// The Workshop session it was made for; without a final, the session that was opened.
    let made: WorkshopSession?
    /// The session is known for sure, not guessed from the title: only then can it be changed from here.
    let sure: Bool
    /// The Finals screen's server and workspace: every picture, player and button of this one asks there.
    let api: API?
    var onRefresh: (() async -> Void)? = nil
    @ObservedObject private var access = ToolsetAccess.shared
    @ObservedObject private var plugins = ServerPlugins.shared
    @ObservedObject private var workshop = WorkshopModel.shared
    @Environment(\.dismiss) private var dismiss
    @State private var livePiece: FinalsData.Piece?
    @State private var liveLink: FinalsLinks.Link?
    @State private var liveSessionId: String?
    @State private var files: [WorkshopFile] = []
    @State private var docs: [WorkshopDoc] = []
    @State private var loaded = false
    @State private var selectedId: String?
    @State private var player: AVPlayer?
    @State private var saving = false
    @State private var savingId: String?
    @State private var saveProgress: String?
    @State private var preparing = false
    @State private var linking = false
    @State private var publishing = false
    @State private var askPublish = false
    @State private var describeStatus: FinalsDescribeStatus?
    @State private var describeTask: Task<Void, Never>?
    @State private var note: String?
    @State private var error: String?
    @State private var splitFile: URL?
    @State private var showSplitter = false
    @State private var teamLink: URL?

    private var effectivePiece: FinalsData.Piece? { livePiece ?? piece }
    private var effectiveLink: FinalsLinks.Link? { liveLink ?? link }
    private var admin: Bool { access.me?.role == "admin" }
    private var sessionId: String? { liveSessionId ?? effectiveLink?.sessionId ?? made?.id }
    /// The session as it is now (its status changes while this screen is open).
    private var session: WorkshopSession? { workshop.sessions.first { $0.id == sessionId } ?? made }
    private var title: String { effectivePiece?.title ?? session?.title ?? "" }

    private var items: [FinalItem] {
        guard let effectivePiece else { return files.map(FinalItem.init) }
        let winnerId = effectivePiece.winnerClipId?.wrappedValue
        let list = effectivePiece.type == .carousel ? effectivePiece.slides : effectivePiece.versions
        return list.map { FinalItem($0, isWinner: $0.clipId == winnerId) }
    }
    private var versionTitles: [String] { shortVersionTitles(for: items, pieceTitle: title) }
    private func shortTitle(for item: FinalItem) -> String {
        guard let idx = items.firstIndex(where: { $0.id == item.id }), versionTitles.indices.contains(idx) else { return item.name }
        return versionTitles[idx]
    }
    /// A carousel: its slides are swiped through and saved together.
    private var paged: Bool {
        if let effectivePiece { return effectivePiece.type == .carousel }
        return items.count > 1 && items.allSatisfy(\.isImage)
    }
    /// What shows first: the chosen version of a final, else the first video, else the first file.
    private var current: FinalItem? {
        if let selectedId, let item = items.first(where: { $0.id == selectedId }) { return item }
        if let cover = effectivePiece?.cover, let item = items.first(where: { $0.clip == cover.clipId }) { return item }
        return items.first { !$0.isImage } ?? items.first
    }
    /// The plug-in's list lets only admins download a final; the core library lets whoever sees it; a file from a
    /// share link is anyone's who has the link.
    private var canSave: Bool {
        current != nil && (effectivePiece == nil || admin || !FinalsModel.usesStudio(plugins, access))
    }
    private var canDescribe: Bool {
        effectivePiece != nil && access.allows("workshop")
    }
    private var canSplit: Bool { canSave && !paged && current?.isImage == false }
    private var canPublish: Bool {
        guard sure, let status = session?.status else { return false }
        return ![WorkshopStatus.published, .shelved, .unknown].contains(status)
    }
    private var currentOwnDescription: String? {
        ownPostDescription(for: paged ? nil : current?.key, own: paged ? nil : current?.postDescription, link: effectiveLink)
    }
    private var description: String? {
        postDescription(for: paged ? nil : current?.key, own: paged ? nil : current?.postDescription, link: effectiveLink, docs: docs)
    }
    private var allHaveOwnDescription: Bool {
        !paged && items.count > 1 && items.allSatisfy {
            ownPostDescription(for: $0.key, own: $0.postDescription, link: effectiveLink) != nil
        }
    }
    private var activeDescribeTargets: [String] {
        if describeStatus?.status == "running" { return describeStatus?.targets ?? [] }
        return effectiveLink?.describing ?? []
    }
    private var describing: Bool {
        describeStatus?.status == "running" || !(effectiveLink?.describing ?? []).isEmpty
    }
    private var describeProgressText: String {
        if let st = describeStatus, st.status == "running", st.targets.count > 1 {
            return "Writing \(min(st.completed.count + 1, st.targets.count))/\(st.targets.count)…"
        }
        return "Writing…"
    }
    private var pinned: String? { docs.compactMap { $0.pinned?.text }.map(scriptText).first { !$0.isEmpty } }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                media
                VStack(alignment: .leading, spacing: 4) {
                    Text(title).font(.title3.weight(.semibold))
                    if session?.toPost == true {
                        Text("Ready to post").font(.footnote.weight(.semibold)).foregroundStyle(.orange)
                    }
                    if !subtitle.isEmpty { Text(subtitle).font(.subheadline).foregroundStyle(.secondary) }
                }
                .padding(.horizontal)

                if items.count > 1, !paged { versionList.padding(.horizontal) }
                if effectivePiece == nil, loaded, items.isEmpty, error == nil {
                    Text("No files yet").font(.subheadline).foregroundStyle(.secondary).padding(.horizontal)
                }
                if description != nil || canDescribe { descriptionCard.padding(.horizontal) }
                buttons.padding(.horizontal)
                if let error { Problem(text: error).padding(.horizontal) }
                if let note { Text(note).font(.footnote).foregroundStyle(.secondary).padding(.horizontal) }
            }
            .padding(.bottom, 24)
        }
        .toolsetPage()
        .navigationTitle(title)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.hidden, for: .tabBar)
        .task { await load() }
        .onDisappear {
            player?.pause()
            describeTask?.cancel()
            describeTask = nil
        }
        .navigationDestination(isPresented: $showSplitter) { StorySplitterView(file: splitFile) }
        .sheet(isPresented: Binding(get: { teamLink != nil }, set: { if !$0 { teamLink = nil } })) {
            if let teamLink { ShareSheet(items: [teamLink]).presentationDetents([.medium, .large]) }
        }
        // it is the session that gets published: the question names it, not the final
        .confirmationDialog("Mark “\(session?.title ?? title)” as published?", isPresented: $askPublish, titleVisibility: .visible) {
            Button("Mark published") { Task { await markPublished() } }
            Button("Cancel", role: .cancel) {}
        }
    }

    private var subtitle: String {
        if let effectivePiece {
            return [effectivePiece.type?.label, effectivePiece.postedLine.isEmpty ? nil : effectivePiece.postedLine].compactMap { $0 }.joined(separator: " · ")
        }
        return [session?.kindLabel, session?.projectName].compactMap { $0 }.joined(separator: " · ")
    }

    /// Low enough that every button under it shows without scrolling; the player goes full screen on a tap.
    private static let mediaHeight: CGFloat = 340

    @ViewBuilder private var media: some View {
        if paged {
            TabView {
                ForEach(items) { slide in
                    ToolsetImage(path: slide.picture, maxPixels: 1200, contentMode: .fit, api: api)
                        .aspectRatio(4 / 5, contentMode: .fit)
                }
            }
            .tabViewStyle(.page)
            .frame(maxWidth: .infinity)
            .frame(height: Self.mediaHeight)
        } else if let current, current.isImage {
            ToolsetImage(path: current.picture, maxPixels: 1200, contentMode: .fit, api: api)
                .aspectRatio(4 / 5, contentMode: .fit)
                .frame(maxWidth: .infinity)
                .frame(height: Self.mediaHeight)
        } else if let player {
            NativePlayer(player: player)
                .frame(maxWidth: .infinity)
                .frame(height: Self.mediaHeight)
                .background(Color.black)
        }
    }

    /// Separated list of versions with thumbnails, clean short titles, and one-tap per-version download.
    private var versionList: some View {
        let titles = versionTitles
        return VStack(alignment: .leading, spacing: 8) {
            Text("Versions (\(items.count))")
                .font(.footnote.weight(.semibold))
                .foregroundStyle(.secondary)
            ForEach(Array(items.enumerated()), id: \.element.id) { idx, item in
                let isSelected = item.id == current?.id
                let label = titles.indices.contains(idx) ? titles[idx] : item.name
                let hasOwnDesc = ownPostDescription(for: item.key, own: item.postDescription, link: effectiveLink) != nil
                let writingItem = describing && item.key.map { activeDescribeTargets.contains($0) } == true
                HStack(spacing: 10) {
                    Button { select(item) } label: {
                        HStack(spacing: 10) {
                            ToolsetImage(path: item.picture, maxPixels: 160, api: api)
                                .frame(width: 38, height: 48)
                                .clipShape(RoundedRectangle(cornerRadius: 6))
                            VStack(alignment: .leading, spacing: 2) {
                                HStack(spacing: 5) {
                                    Text(label)
                                        .font(.subheadline.weight(.semibold))
                                        .lineLimit(1)
                                    if item.isWinner {
                                        Image(systemName: "star.fill")
                                            .font(.caption2)
                                            .foregroundStyle(.orange)
                                    }
                                }
                                if !item.facts.isEmpty {
                                    Text(item.facts)
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                        .lineLimit(1)
                                }
                                if writingItem {
                                    Text("Writing description…")
                                        .font(.caption2)
                                        .foregroundStyle(.secondary)
                                } else if hasOwnDesc {
                                    Text("Description ready")
                                        .font(.caption2)
                                        .foregroundStyle(.secondary)
                                }
                            }
                            Spacer(minLength: 4)
                            if isSelected {
                                Image(systemName: "checkmark.circle.fill")
                                    .font(.subheadline)
                                    .foregroundStyle(Color("AccentColor"))
                            }
                        }
                        .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)

                    if canSave {
                        Button {
                            Task { await saveSingle(item, title: label) }
                        } label: {
                            Group {
                                if savingId == item.id {
                                    ProgressView().controlSize(.small)
                                } else {
                                    Image(systemName: "arrow.down.circle")
                                        .font(.title3)
                                        .foregroundStyle(Color("AccentColor"))
                                }
                            }
                            .frame(width: 44, height: 44)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .disabled(saving || savingId != nil)
                        .accessibilityLabel("Save \(label) to Photos")
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(
                    RoundedRectangle(cornerRadius: 12)
                        .fill(isSelected ? Color("AccentColor").opacity(0.12) : Color(.secondarySystemBackground))
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 12)
                        .stroke(isSelected ? Color("AccentColor").opacity(0.45) : Color.clear, lineWidth: 1)
                )
            }
        }
    }

    private var descriptionCard: some View {
        let writingAll = describing && activeDescribeTargets.count > 1
        let writingCurrent = describing && !writingAll
        return VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                Text("Post description")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(.secondary)
                if !paged, currentOwnDescription == nil, description != nil {
                    Text("· Main")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                Spacer()
            }
            if let description {
                Text(description)
                    .font(.subheadline)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
            } else if describing {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text(describeProgressText).font(.subheadline).foregroundStyle(.secondary)
                }
            } else {
                Text("No post description yet.")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }
            if let description {
                CopyButton(title: "Copy description", systemImage: "doc.on.doc", text: description)
            }
            if canDescribe {
                HStack(spacing: 8) {
                    WideButton(
                        title: writingCurrent ? describeProgressText : (currentOwnDescription != nil ? "Rewrite" : "Write description"),
                        systemImage: "pencil.line",
                        kind: description == nil ? .main : .plain,
                        busy: describing
                    ) {
                        Task { await requestDescribe(all: false, rewrite: currentOwnDescription != nil) }
                    }
                    if items.count > 1, !paged {
                        WideButton(
                            title: writingAll ? describeProgressText : (allHaveOwnDescription ? "Rewrite all" : "Write all"),
                            systemImage: "text.badge.plus",
                            kind: .plain,
                            busy: describing
                        ) {
                            Task { await requestDescribe(all: true, rewrite: allHaveOwnDescription) }
                        }
                    }
                }
            }
        }
        .padding(12)
        .toolsetCard(radius: 16)
    }

    private var buttons: some View {
        VStack(spacing: 10) {
            if canSave {
                if paged {
                    WideButton(title: saveProgress ?? "Save all \(items.count) slides to Photos",
                               systemImage: "square.and.arrow.down", busy: saving) {
                        Task { await save(items) }
                    }
                } else if items.count > 1, let current {
                    let currentName = shortTitle(for: current)
                    WideButton(title: saveProgress ?? "Save \(currentName) to Photos",
                               systemImage: "square.and.arrow.down", busy: saving && savingId == nil) {
                        Task { await save([current], label: currentName) }
                    }
                    WideButton(title: "Save all \(items.count) versions to Photos",
                               systemImage: "square.and.arrow.down.on.square", kind: .plain, busy: saving && savingId == nil) {
                        Task { await save(items) }
                    }
                } else {
                    WideButton(title: "Save to Photos",
                               systemImage: "square.and.arrow.down", busy: saving) {
                        Task { await save([current].compactMap { $0 }) }
                    }
                }
            }
            if let pinned {
                CopyButton(title: "Pinned comment", systemImage: "pin", text: pinned)
            }
            if canSplit || (sessionId != nil && sure) {
                HStack(spacing: 10) {
                    if canSplit, let current {
                        WideButton(title: "Split into stories", systemImage: "scissors", kind: .plain, busy: preparing) {
                            Task { await openSplitter(current) }
                        }
                    }
                    if let sessionId, sure {
                        WideButton(title: "Send to team", systemImage: "person.2", kind: .plain, busy: linking) {
                            Task { await sendToTeam(sessionId) }
                        }
                    }
                }
            }
            if canPublish {
                WideButton(title: "Mark published", systemImage: "checkmark.circle", kind: .plain, busy: publishing) { askPublish = true }
            }
        }
    }

    // MARK: Actions

    /// The session's words (its documents) and, without a final, the files its share links brought back.
    private func load() async {
        if player == nil, !paged, let current { select(current) }
        if let api, let pieceId = effectivePiece?.id {
            if let st = try? await api.finalsDescribeStatus(pieceId) {
                describeStatus = st
                if let sid = st.sessionId { liveSessionId = sid }
                if st.status == "running" { startDescribePoll(pieceId) }
            }
        }
        guard let sessionId, let api else {
            loaded = true
            return
        }
        // without the documents the copy buttons simply aren't there
        docs = (try? await api.sessionDocs(sessionId)) ?? []
        if effectivePiece == nil {
            do {
                let shares = try await api.sessionShares(sessionId)
                files = shares.flatMap { share in (share.deliveries ?? []).map { WorkshopFile(token: share.token, delivery: $0) } }
                if selectedId == nil, !paged, let current { select(current) }
            } catch {
                self.error = error.localizedDescription
            }
        }
        loaded = true
    }

    private func refreshDescriptions() async {
        guard let api else { return }
        if let pieceId = effectivePiece?.id {
            if let freshLinks: FinalsLinks = try? await api.get("/api/library/workshop"),
               let updated = freshLinks.link(of: pieceId) {
                liveLink = updated
                liveSessionId = updated.sessionId
            }
            if !FinalsModel.usesStudio(plugins, access),
               let core = try? await api.finals(),
               let updatedPiece = FinalsData(core: core).showable.stacks.first(where: { $0.id == pieceId }) {
                livePiece = updatedPiece
            }
        }
        if let sid = sessionId {
            docs = (try? await api.sessionDocs(sid)) ?? docs
        }
    }

    private func requestDescribe(all: Bool, rewrite: Bool) async {
        guard let api, let pieceId = effectivePiece?.id else { return }
        error = nil
        do {
            let status = try await api.describeFinalsPiece(
                pieceId,
                versionKey: all || paged ? nil : current?.key,
                versionLabel: all || paged ? nil : current.map { shortTitle(for: $0) },
                all: all,
                rewrite: rewrite,
                sessionId: sessionId,
                versionKeys: all ? items.compactMap { it in it.key.map { (key: $0, label: shortTitle(for: it)) } } : nil
            )
            describeStatus = status
            if let sid = status.sessionId { liveSessionId = sid }
            if status.status == "running" {
                startDescribePoll(pieceId)
            } else if status.status == "error" {
                error = status.error ?? "Description failed"
            } else {
                await refreshDescriptions()
                await onRefresh?()
                flash(all ? "Descriptions written" : "Description written")
            }
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func startDescribePoll(_ pieceId: String) {
        describeTask?.cancel()
        describeTask = Task {
            guard let api else { return }
            var lastCompleted = describeStatus?.completed.count ?? 0
            for _ in 0..<120 {
                try? await Task.sleep(for: .seconds(1.5))
                if Task.isCancelled { return }
                guard let st = try? await api.finalsDescribeStatus(pieceId) else { continue }
                if Task.isCancelled { return }
                describeStatus = st
                if let sid = st.sessionId { liveSessionId = sid }
                if st.completed.count > lastCompleted {
                    lastCompleted = st.completed.count
                    await refreshDescriptions()
                }
                if st.status == "done" {
                    await refreshDescriptions()
                    await onRefresh?()
                    flash(st.targets.count > 1 ? "Descriptions written" : "Description written")
                    return
                }
                if st.status == "error" {
                    error = st.error ?? "Description failed"
                    await refreshDescriptions()
                    return
                }
                if st.status == "idle" {
                    await refreshDescriptions()
                    await onRefresh?()
                    return
                }
            }
        }
    }

    private func select(_ item: FinalItem) {
        selectedId = item.id
        player?.pause()
        player = item.isImage ? nil : api?.player(item.play)
    }

    private func saveSingle(_ item: FinalItem, title: String) async {
        guard let api else { return }
        savingId = item.id
        error = nil
        defer { savingId = nil }
        do {
            try await api.saveToPhotos(item.download, filename: item.filename)
            flash("Saved \(title) to Photos")
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func save(_ picked: [FinalItem], label: String? = nil) async {
        guard let api, !picked.isEmpty else { return }
        saving = true
        error = nil
        defer {
            saving = false
            saveProgress = nil
        }
        do {
            for (idx, item) in picked.enumerated() {
                if picked.count > 1 { saveProgress = "Saving \(idx + 1)/\(picked.count)…" }
                try await api.saveToPhotos(item.download, filename: item.filename)
            }
            if picked.count == 1 {
                flash(label.map { "Saved \($0) to Photos" } ?? "Saved to Photos")
            } else {
                flash("Saved \(picked.count) to Photos")
            }
        } catch {
            self.error = error.localizedDescription
        }
    }

    /// The video downloads (as Save to Photos does) and opens in Story Splitter.
    private func openSplitter(_ item: FinalItem) async {
        guard let api else { return }
        preparing = true
        error = nil
        defer { preparing = false }
        do {
            splitFile = try await api.download(item.download, filename: item.filename,
                                               into: StorySplitterModel.folder.appendingPathComponent("source", isDirectory: true))
            showSplitter = true
        } catch {
            self.error = error.localizedDescription
        }
    }

    /// The session's team link (the one it has, or a new one), handed to the iPhone's share sheet.
    private func sendToTeam(_ id: String) async {
        guard let api else { return }
        linking = true
        error = nil
        defer { linking = false }
        do {
            teamLink = api.server.appendingPathComponent("ws/\(try await api.teamShare(id).token)")
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func markPublished() async {
        guard let api, let sessionId else { return }
        publishing = true
        error = nil
        defer { publishing = false }
        do {
            try await api.setStatus(sessionId, .published)
            await workshop.load(force: true)
            dismiss()
        } catch {
            self.error = error.localizedDescription
        }
    }

    /// A short line that goes away automatically.
    private func flash(_ message: String) {
        note = message
        Task {
            try? await Task.sleep(for: .seconds(2))
            if note == message { note = nil }
        }
    }
}

/// Copies a text and says so on the button for a moment.
private struct CopyButton: View {
    let title: String
    let systemImage: String
    let text: String
    @State private var copied = false

    var body: some View {
        WideButton(title: copied ? "Copied" : title, systemImage: copied ? "checkmark" : systemImage, kind: .plain) {
            UIPasteboard.general.string = text
            copied = true
            Task {
                try? await Task.sleep(for: .seconds(1.5))
                copied = false
            }
        }
    }
}

