// The plan limits of the Claude and Codex CLIs and of Antigravity on this Mac (POST /api/devices/relay/limits): each
// login is read in memory, its usage page is asked, and the percent used and the reset of each window are posted to
// the site every 5 minutes. Tokens stay in memory: never in a log line, an error, a file or the request body.
import CryptoKit
import Foundation

/// The usage pages the CLIs read themselves (undocumented). Each takes that login's own access token; it is never refreshed here.
let claudeUsageURL = "https://api.anthropic.com/api/oauth/usage"
let codexUsageURL = "https://chatgpt.com/backend-api/wham/usage"
/// Antigravity's quota summary, which its own app reads (undocumented): the daily host first, as for a Google account's
/// sign-in (oauth-personal), whose reading it has first; the other when that one gives no answer.
let antigravityQuotaURLs = ["https://daily-cloudcode-pa.googleapis.com", "https://cloudcode-pa.googleapis.com"].map { $0 + "/v1internal:retrieveUserQuotaSummary" }

/// The limits at start and then this often (seconds).
let limitsInterval = 300

/// The switch per Mac (UserDefaults). Reading the limits uses the Claude login in the keychain and the undocumented usage
/// pages, so nothing is read or called before Claude or Codex first runs for the site here (the person connected it:
/// limitsOnFirstRun); after that it stays as the person set it (Settings → This Mac, Settings → Usage).
let limitsReadingKey = "limitsReading"
func limitsReadingOn(_ defaults: UserDefaults = .standard) -> Bool { defaults.bool(forKey: limitsReadingKey) }

/// A Claude or Codex run for the site turns the reading on, once: a switch the person turned off stays off.
func limitsOnFirstRun(driver: String, _ defaults: UserDefaults = .standard) {
    guard ["claude", "codex", "antigravity"].contains(driver), defaults.object(forKey: limitsReadingKey) == nil else { return }
    defaults.set(true, forKey: limitsReadingKey)
}

/// Codex window names by seconds.
let codexLabels: [Double: String] = [18000: "Session", 604800: "Weekly", 2592000: "Monthly"]

/// A JSON number (not true or false), or nil.
func jsonNumber(_ value: Any?) -> Double? {
    guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else { return nil }
    return number.doubleValue
}

/// An ISO time (Claude's resets_at) as epoch ms, or nil.
func isoEpochMs(_ value: Any?) -> Int? {
    guard let text = value as? String else { return nil }
    let fractional = ISO8601DateFormatter()
    fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    let plain = ISO8601DateFormatter()
    plain.formatOptions = [.withInternetDateTime]
    guard let date = fractional.date(from: text) ?? plain.date(from: text) else { return nil }
    return Int(date.timeIntervalSince1970 * 1000)
}

/// "opus" -> "Opus", "claude_x" -> "Claude X": underscores become spaces, each word capitalised.
func titleWords(_ suffix: String) -> String {
    suffix.replacingOccurrences(of: "_", with: " ")
        .split(separator: " ")
        .map { $0.prefix(1).uppercased() + $0.dropFirst() }
        .joined(separator: " ")
}

/// Claude's windows: five_hour, seven_day, then each other seven_day_<model> object with a utilization (sorted by key).
func claudeWindows(_ body: [String: Any]) -> [[String: Any]] {
    let day = 7 * 86400 * 1000
    var specs: [(key: String, label: String, kind: String, windowMs: Int)] = [
        ("five_hour", "Session", "session", 5 * 3600 * 1000),
        ("seven_day", "Weekly", "weekly", day),
    ]
    for key in body.keys.sorted() where key.hasPrefix("seven_day_") && key != "seven_day_overage_included" {
        let suffix = String(key.dropFirst("seven_day_".count))
        specs.append((key, "Weekly · " + titleWords(suffix), "weekly", day))
    }
    var out: [[String: Any]] = []
    for spec in specs {
        guard let window = body[spec.key] as? [String: Any], let used = jsonNumber(window["utilization"]) else { continue }
        var row: [String: Any] = [
            "id": spec.key, "label": spec.label, "kind": spec.kind,
            "usedPercent": min(100, max(0, used)), "windowMs": spec.windowMs,
        ]
        if let reset = isoEpochMs(window["resets_at"]) { row["resetsAt"] = reset }
        out.append(row)
    }
    return out
}

/**
 * Antigravity's windows, from its quota summary: each group's weekly and 5-hour share ("Gemini · Weekly", "Claude & GPT ·
 * 5-hour"). A window it turned off (the 5-hour while the weekly is used up) or with no share is left out, and an untouched
 * one has no reset (it says one a whole window away).
 */
func antigravityWindows(_ body: [String: Any]) -> [[String: Any]] {
    let groups = (body["groups"] as? [[String: Any]] ?? []) + [["buckets": body["buckets"] ?? []]]
    var out: [[String: Any]] = []
    for group in groups {
        for bucket in group["buckets"] as? [[String: Any]] ?? [] {
            guard bucket["disabled"] as? Bool != true, let id = bucket["bucketId"] as? String, let left = jsonNumber(bucket["remainingFraction"]) else { continue }
            let named = (group["displayName"] as? String)?.replacingOccurrences(of: #"\s+models$"#, with: "", options: [.regularExpression, .caseInsensitive])
            let family = id.hasPrefix("3p-") ? "Claude & GPT" : id.hasPrefix("gemini-") && !id.hasPrefix("gemini-argon-") && !id.hasPrefix("gemini-carbon-") ? "Gemini" : named ?? "Antigravity"
            let window = bucket["window"] as? String
            let spec: (name: String, kind: String, ms: Int?) = window == "weekly" ? ("Weekly", "weekly", 7 * 86400 * 1000)
                : window == "5h" ? ("5-hour", "session", 5 * 3600 * 1000) : (bucket["displayName"] as? String ?? "Quota", "other", nil)
            var row: [String: Any] = ["id": id, "label": "\(family) · \(spec.name)", "kind": spec.kind, "usedPercent": min(100, max(0, (1 - left) * 100))]
            if let ms = spec.ms { row["windowMs"] = ms }
            if left < 1, let reset = isoEpochMs(bucket["resetTime"]) { row["resetsAt"] = reset }
            out.append(row)
        }
    }
    return out
}

/// Codex's label for a window of `seconds`: Session, Weekly, Monthly, else "<hours>-hour", else "Limit".
func codexLabel(seconds: Double?) -> String {
    if let s = seconds, let known = codexLabels[s] { return known }
    if let s = seconds, s != 0 { return "\(Int((s / 3600).rounded(.toNearestOrEven)))-hour" }
    return "Limit"
}

/// Codex's kind for a window of `seconds`: monthly from 30 days, weekly from 7 days, else session.
func codexKind(seconds: Double?) -> String {
    guard let s = seconds else { return "session" }
    if s >= 2592000 { return "monthly" }
    if s >= 604800 { return "weekly" }
    return "session"
}

/// Codex's primary and secondary windows from rate_limit (reset_at in seconds, limit_window_seconds in seconds).
func codexWindows(_ body: [String: Any]) -> [[String: Any]] {
    let limit = (body["rate_limit"] as? [String: Any]) ?? [:]
    var out: [[String: Any]] = []
    for (id, key) in [("primary", "primary_window"), ("secondary", "secondary_window")] {
        guard let window = limit[key] as? [String: Any], let used = jsonNumber(window["used_percent"]) else { continue }
        let seconds = jsonNumber(window["limit_window_seconds"])
        var row: [String: Any] = [
            "id": id, "label": codexLabel(seconds: seconds), "kind": codexKind(seconds: seconds),
            "usedPercent": min(100, max(0, used)),
        ]
        if let reset = jsonNumber(window["reset_at"]) { row["resetsAt"] = Int(reset * 1000) }
        if let s = seconds { row["windowMs"] = Int(s * 1000) }
        out.append(row)
    }
    return out
}

/// The plan Codex's usage page names ("plus", "pro", "free"…: its plan_type, codex-rs RateLimitStatusPayload), as it
/// says it, 40 characters at most; nil when it names none. The site decides what it means (contracts/plans.ts codexPlan).
func codexPlan(_ body: [String: Any]) -> String? {
    guard let plan = body["plan_type"] as? String, !plan.isEmpty else { return nil }
    return String(plan.prefix(40))
}

/// The keychain item for a config folder: "Claude Code-credentials-" + the first 8 hex digits of SHA-256 of the path.
func claudeKeychainService(home: String) -> String {
    let hex = SHA256.hash(data: Data(home.utf8)).map { String(format: "%02x", $0) }.joined()
    return "Claude Code-credentials-" + String(hex.prefix(8))
}

/// The folder a run names in CLAUDE_CONFIG_DIR. Claude Code names its keychain login after that variable whenever it is
/// set, even to ~/.claude, so the default folder runs without it (and finds the login `claude` made in Terminal) unless
/// a login was made for it with the variable. "" = no variable. Only whether that item exists is asked (no `-w`): the
/// login itself is read only with the plan-limits opt-in.
func claudeConfigDir(home: String, defaultHome: String = realPath(FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".claude").path),
                     hasLogin: (String) -> Bool = { runResult("/usr/bin/security", ["find-generic-password", "-s", $0], seconds: 5)?.status == 0 }) -> String {
    home == defaultHome && !hasLogin(claudeKeychainService(home: home)) ? "" : home
}

/// A generic password's JSON value from the login keychain, read through `security ... -w` into memory only. nil on any failure.
private func keychainJSON(service: String) -> [String: Any]? {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: "/usr/bin/security")
    process.arguments = ["find-generic-password", "-s", service, "-w"]
    let out = Pipe()
    process.standardOutput = out
    process.standardError = FileHandle.nullDevice
    process.standardInput = FileHandle.nullDevice
    do { try process.run() } catch { return nil }
    let deadline = Date().addingTimeInterval(5)
    while process.isRunning && Date() < deadline { Thread.sleep(forTimeInterval: 0.02) }
    if process.isRunning {
        process.terminate()
        return nil
    }
    guard process.terminationStatus == 0 else { return nil }
    let data = out.fileHandleForReading.readDataToEndOfFile()
    return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
}

/// Claude Code's access token for one config folder: the keychain item named for the folder's path, and for the
/// default folder the unsuffixed item when that one has no login. nil when there is no login or no token.
func claudeLogin(home: String) -> String? {
    func oauth(_ item: [String: Any]?) -> [String: Any]? { item?["claudeAiOauth"] as? [String: Any] }
    var login = oauth(keychainJSON(service: claudeKeychainService(home: home)))
    if login == nil, home == FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".claude").path {
        login = oauth(keychainJSON(service: "Claude Code-credentials"))
    }
    guard let token = login?["accessToken"] as? String, !token.isEmpty else { return nil }
    return token
}

/// Codex's ChatGPT login in one folder (auth.json's tokens): the access token and the account id when there is one.
func codexLogin(home: String) -> (token: String, accountId: String?)? {
    let url = URL(fileURLWithPath: home).appendingPathComponent("auth.json")
    guard let data = try? Data(contentsOf: url),
          let root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
          let tokens = root["tokens"] as? [String: Any],
          let token = tokens["access_token"] as? String, !token.isEmpty else { return nil }
    let account = (tokens["account_id"] as? String).flatMap { $0.isEmpty ? nil : $0 }
    return (token, account)
}

/// A usage page's answer: 401 or 403 = signed out (the CLI signs in again; never refreshed here), 200 with a JSON object = ok,
/// anything else = an error: "HTTP <code>", or "no answer" when no reply came.
func readingState(status: Int, body: [String: Any]?) -> (state: String, error: String?) {
    if status == 401 || status == 403 { return ("signed_out", nil) }
    if status == 200, body != nil { return ("ok", nil) }
    return ("error", status == 0 ? "no answer" : "HTTP \(status)")
}

/// A call to a usage page, a GET or (with `body`) a POST: the HTTP status (0 = no answer) and its JSON object. Errors
/// never carry the headers or the body.
private func usageGET(_ urlString: String, headers: [String: String], body: Data? = nil) -> (status: Int, body: [String: Any]?) {
    guard let url = URL(string: urlString) else { return (0, nil) }
    var request = URLRequest(url: url, timeoutInterval: 15)
    for (name, value) in headers { request.setValue(value, forHTTPHeaderField: name) }
    if let body {
        request.httpMethod = "POST"
        request.httpBody = body
    }
    final class Slot {
        var status = 0
        var body: [String: Any]?
    }
    let slot = Slot()
    let done = DispatchSemaphore(value: 0)
    URLSession.shared.dataTask(with: request) { data, response, error in
        if error == nil, let http = response as? HTTPURLResponse {
            slot.status = http.statusCode
            slot.body = data.flatMap { (try? JSONSerialization.jsonObject(with: $0)) as? [String: Any] }
        }
        done.signal()
    }.resume()
    _ = done.wait(timeout: .now() + 20)
    return (slot.status, slot.body)
}

/// One folder's reading: its state, an error when there is one, its windows and the plan it names (only when ok).
typealias LimitReading = (state: String, error: String?, windows: [[String: Any]], plan: String?)

private func finish(_ reply: (status: Int, body: [String: Any]?), windows: ([String: Any]) -> [[String: Any]],
                    plan: ([String: Any]) -> String? = { _ in nil }) -> LimitReading {
    let reading = readingState(status: reply.status, body: reply.body)
    guard reading.state == "ok", let body = reply.body else { return (reading.state, reading.error, [], nil) }
    return (reading.state, nil, windows(body), plan(body))
}

private func claudeReading(home: String) -> LimitReading {
    guard let token = claudeLogin(home: home) else { return ("no_login", nil, [], nil) }
    let reply = usageGET(claudeUsageURL, headers: [
        "Authorization": "Bearer " + token, "anthropic-beta": "oauth-2025-04-20", "User-Agent": "creator-toolset",
    ])
    return finish(reply, windows: claudeWindows)
}

private func codexReading(home: String) -> LimitReading {
    guard let login = codexLogin(home: home) else { return ("no_login", nil, [], nil) }
    var headers = ["Authorization": "Bearer " + login.token, "User-Agent": "creator-toolset"]
    if let account = login.accountId { headers["ChatGPT-Account-Id"] = account }
    return finish(usageGET(codexUsageURL, headers: headers), windows: codexWindows, plan: codexPlan)
}

/// Antigravity's reading: an access token from its sign-in's refresh token (Google's token page; nothing is written back),
/// then its quota summary. No sign-in = no_login; a refresh Google turns down = signed out (the app signs in again).
private func antigravityReading(root: URL) -> LimitReading {
    let file = root.appendingPathComponent("profile/antigravity-acp/acp_token.json")
    guard let data = try? Data(contentsOf: file), let login = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
          let refresh = login["refresh_token"] as? String, let client = login["client_id"] as? String, let secret = login["client_secret"] as? String
    else { return ("no_login", nil, [], nil) }
    var form = URLComponents()
    form.queryItems = [("grant_type", "refresh_token"), ("refresh_token", refresh), ("client_id", client), ("client_secret", secret)].map { URLQueryItem(name: $0.0, value: $0.1) }
    // a "+" in a value is a space to a form reader; URLComponents leaves it as it is
    let encoded = Data((form.percentEncodedQuery ?? "").replacingOccurrences(of: "+", with: "%2B").utf8)
    let granted = usageGET(login["token_uri"] as? String ?? "https://oauth2.googleapis.com/token", headers: ["Content-Type": "application/x-www-form-urlencoded"], body: encoded)
    guard let token = granted.body?["access_token"] as? String else {
        if granted.status == 400 || granted.status == 401 { return ("signed_out", nil, [], nil) }   // invalid_grant: the sign-in is gone
        let failed = readingState(status: granted.status, body: nil)
        return (failed.state, failed.error, [], nil)
    }
    let ask = try? JSONSerialization.data(withJSONObject: (login["project_id"] as? String).map { ["project": $0] } ?? [:])
    let headers = ["Authorization": "Bearer " + token, "Content-Type": "application/json",
                   "User-Agent": "antigravity/hub/2.24.0 (aidev_client; os_type=darwin; arch=arm64; cl=963137146)"]
    var reply = usageGET(antigravityQuotaURLs[0], headers: headers, body: ask)
    if reply.status != 200 { reply = usageGET(antigravityQuotaURLs[1], headers: headers, body: ask) }
    return finish(reply, windows: antigravityWindows)
}

/// The identities for the limits post: each Claude and Codex folder from homeReport, and Antigravity once it is signed
/// in here, with its label and reading.
/// With the opt-in off this returns none, and no keychain item or usage page is touched.
func limitsReport(home: URL, now: Date = Date(), enabled: Bool = limitsReadingOn(), antigravity: URL = antigravityRoot) -> [[String: Any]] {
    _ = now   // the pass's time is stamped by limitsForever (`at`)
    guard enabled else { return [] }
    var out: [[String: Any]] = []
    for row in homeReport(home: home) {
        guard let driver = row["driver"] as? String, let path = row["home"] as? String else { continue }
        let name = URL(fileURLWithPath: path).lastPathComponent
        let isDefault = path == home.appendingPathComponent("." + driver).path
        let prefix = ".claude-"
        let label = isDefault ? "default" : (name.hasPrefix(prefix) ? String(name.dropFirst(prefix.count)) : name)
        let reading = driver == "claude" ? claudeReading(home: path) : codexReading(home: path)
        var identity: [String: Any] = [
            "driver": driver, "home": path, "isDefault": isDefault, "label": label,
            "state": reading.state, "windows": reading.windows,
        ]
        if let error = reading.error { identity["error"] = error }
        if let plan = reading.plan { identity["plan"] = plan }
        out.append(identity)
    }
    if antigravitySignedIn(root: antigravity) {
        let reading = antigravityReading(root: antigravity)
        var identity: [String: Any] = [
            "driver": "antigravity", "home": antigravity.path, "isDefault": true, "label": "default",
            "state": reading.state, "windows": reading.windows,
        ]
        if let error = reading.error { identity["error"] = error }
        out.append(identity)
    }
    return out
}

/// The limits now and then every 5 minutes, until `stopped` says so. A failed pass is logged
/// (no tokens) and the loop goes on. A site without the route answers 404, which is ignored.
/// With the opt-in off each pass posts an empty list, so readings sent before the switch-off leave the site too.
func limitsForever(api: DeviceAPI, home: URL, stopped: () -> Bool, enabled: () -> Bool = { limitsReadingOn() }) {
    while !stopped() {
        do {
            let now = Date()
            let reply = try api.call("POST", "/api/devices/relay/limits",
                                     ["at": Int(now.timeIntervalSince1970 * 1000), "identities": limitsReport(home: home, now: now, enabled: enabled())], tries: 2)
            if !(200..<300).contains(reply.status) && reply.status != 404 {
                AppLog.write("relay limits: HTTP \(reply.status)")
            }
        } catch {
            AppLog.write("relay limits: \(error.localizedDescription)")
        }
        // switched on or off meanwhile: the next pass goes now, so a Turn on shows a reading at once
        let was = enabled()
        for _ in 0..<limitsInterval where !stopped() && enabled() == was {
            Thread.sleep(forTimeInterval: 1)
        }
    }
}
