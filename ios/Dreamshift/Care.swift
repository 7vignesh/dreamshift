import Foundation

/// GET /api/care (server/routes/care.ts `careStatus`): Settings › Maintenance's one status. The web's `CareStatus` (web/care.ts).
struct CareStatus: Decodable, Equatable {
    struct Settings: Decodable, Equatable { var repair: Bool; var reports: String }
    struct Nightly: Decodable, Equatable {
        var available: Bool
        var on: Bool
        var taskId: String?
        var cron: String?
        var nextRunAt: Double?
        var lastRunAt: Double?
        var last: String?
        var why: String?
        var summary: String?
        var summaryAt: Double?
    }
    struct Update: Decodable, Equatable {
        var mode: String
        var installed: Bool?
        var auto: Bool?
        var state: String?
        var channel: String?
        var message: String?
        var version: VersionInfo?
    }
    struct Summary: Decodable, Equatable { var total: Int; var open: Int; var fixed: Int; var repairs: Int; var reported: Int; var taskdesk: Int }
    var settings: Settings
    var nightly: Nightly
    var update: Update
    var summary: Summary
    var failures: [CareFailure]
    var repo: String
    var github: String?
    var sending: Bool
}

/// One entry of the failure log (server/care.ts `Failure`).
struct CareFailure: Decodable, Equatable, Identifiable {
    struct Repair: Decodable, Equatable { var state: String; var at: Double; var why: String? }
    struct Report: Decodable, Equatable { var at: Double; var via: String; var url: String?; var status: String? }
    var id: String
    var at: Double
    var last: Double
    var count: Int
    var kind: String
    var task: String
    var title: String
    var job: String?
    var cron: String?
    var text: String
    var repair: Repair?
    var cause: String?
    var note: String?
    var fixedAt: Double?
    var report: Report?
}

/// Settings › Maintenance's words: web/care.ts, the same cases (web/care.cases.json) run by CareTests here, web/care.test.ts
/// and Android's CareTest. Change them together.
enum CareRules {
    /// tone: ok | now | warn | muted.
    struct Label: Equatable, Decodable { var text: String; var tone: String }
    struct Line: Equatable, Decodable { var text: String; var warn: Bool }

    static var reports: [(id: String, label: String, tip: String)] { [
        ("issue", tr("Issue"), tr("A GitHub issue for each problem in Dreamshift itself, masked, after a search for the same one (default)")),
        ("off", tr("Off"), tr("Nothing leaves by itself; Report a bug still works")),
    ] }

    static func kindLabel(_ k: String) -> String {
        switch k {
        case "run-failed": return tr("Run failed")
        case "gate-error": return tr("Gate failed")
        case "gate-timeout": return tr("Gate too slow")
        case "paused": return tr("Job paused")
        case "stuck": return tr("Bot stuck")
        case "turn-error": return tr("Error")
        default: return k
        }
    }

    /// The one-word state of a failure: fixed, repairing, reported, open.
    static func failureState(_ f: CareFailure) -> Label {
        if let at = f.fixedAt, at != 0 { return Label(text: f.report != nil ? tr("Fixed · reported") : tr("Fixed"), tone: "ok") }
        if f.repair?.state == "started" { return Label(text: tr("Repairing"), tone: "now") }
        if f.repair?.state == "queued" { return Label(text: tr("Repair waits"), tone: "now") }
        if f.report != nil { return Label(text: tr("Reported"), tone: "muted") }
        return Label(text: tr("Open##state"), tone: "warn")
    }

    /// The update line: up to date, behind, failed or off (a server or a single computer).
    static func updateLine(_ u: CareStatus.Update) -> Line {
        let server = u.mode == "server"
        if server && u.installed == false { return Line(text: tr("Not set up on this server (one root command, see General)"), warn: true) }
        if u.state == "failed" { return Line(text: (u.message ?? "").isEmpty ? tr("The last update failed") : tr("The last update failed: {message}", ["message": u.message!]), warn: true) }
        if server && u.auto == false { return Line(text: tr("Automatic updates are off"), warn: true) }
        if let b = u.version?.behind, b.commits > 0 {
            let gap = plural("{n} change behind", "{n} changes behind", b.commits)
            return Line(text: server ? gap : tr("{gap}; this computer updates within 5 minutes", ["gap": gap]), warn: b.stale == true)
        }
        if server, let c = u.channel, !c.isEmpty { return Line(text: tr("Up to date · automatic · {channel}", ["channel": ServerInfo.channelName(c).lowercased()]), warn: false) }
        return Line(text: tr("Up to date · automatic"), warn: false)
    }

    /// What the last nightly care run did, in one line. `now` in milliseconds.
    static func nightlyLine(_ n: CareStatus.Nightly, now: Double = Date().timeIntervalSince1970 * 1000) -> String {
        if !n.available { return n.why.map { tr($0) } ?? tr("Not on this install") }
        if !n.on { return tr("Off") }
        // The words of every "how long ago" on the web (agoText in web/ago.ts): minutes, hours up to two days, then days.
        func when(_ t: Double) -> String {
            let m = Int(((now - t) / 60_000).rounded())
            if m < 1 { return tr("just now") }
            if m < 60 { return tr("{n} min ago", ["n": m]) }
            let h = Int((Double(m) / 60).rounded())
            return h < 48 ? tr("{n} h ago", ["n": h]) : tr("{n} days ago", ["n": Int((Double(m) / 1440).rounded())])
        }
        if let s = n.summary, !s.isEmpty, let at = n.summaryAt, at != 0 { return "\(when(at)): \(s)" }
        if let at = n.lastRunAt, at != 0 { return when(at) + ((n.last ?? "").isEmpty ? "" : ": \(n.last!)") }
        return tr("Not run yet; every night at 03:30")
    }
}

/// GET /api/devices (server/devices.ts `SeenDevice`): one device of the person with the Dreamshift version it runs and its
/// channel; `channels`: where a phone build can be when it is not known for sure.
struct SeenDevice: Decodable, Equatable {
    var id: String
    var kind: String // server | computer | desktop | iphone | android
    var name: String
    var version: String?
    var build: Int?
    var commit: String?
    var channel: String?
    var channels: [String]?
    var at: Double?
}

/// Update settings › Versions: one row per device (web/devices.ts `deviceRows`, the same cases in web/care.cases.json).
struct DeviceRow: Equatable, Decodable {
    var title: String
    var what: String
    var version: String
    var channel: String?
    /// ok | now | neutral | outline
    var tone: String
    /// Not on the server's channel.
    var mismatch: Bool
}

/// The update's steps (web/updateprogress.ts): what the phone shows from Update now until the new version runs.
struct UpdateFeed: Decodable, Equatable {
    var `where`: String // mac | windows | server
    var phase: String
    var percent: Double?
    var received: Double?
    var total: Double?
    var version: String?
    var message: String?
}

struct UpdateProgressView: Equatable, Decodable {
    struct Step: Equatable, Decodable { var label: String; var state: String } // done | now | todo
    var title: String
    var line: String
    var detail: String?
    var percent: Double
    var moving: Bool
    var tone: String // busy | done | failed
    var steps: [Step]
}

/// The server's own state when the person asked (POST /api/server-update's answer): its clock and its running commit.
struct UpdateBefore: Decodable, Equatable { var running: String?; var checkedAt: Double?; var updatedAt: Double? }

extension CareRules {
    // MARK: Versions (web/devices.ts)

    private static func deviceWhat(_ kind: String) -> String {
        switch kind {
        case "server": return tr("Server")
        case "computer": return tr("Computer")
        case "desktop": return tr("Desktop app")
        case "iphone": return tr("Phone app (iPhone)")
        case "android": return tr("Phone app (Android)")
        default: return kind
        }
    }

    /// The channel's word, or "Stable or Beta" for a phone build that is on both.
    static func channelLabel(_ d: SeenDevice) -> String? {
        if let c = d.channel { return ServerInfo.channelName(c) }
        if let cs = d.channels, !cs.isEmpty { return cs.map { ServerInfo.channelName($0) }.joined(separator: tr(" or ")) }
        return nil
    }

    /// The service "0.3.3 · 1ea5f97", an app "0.3.3 (build 195)", an old phone "build 195".
    static func versionLabel(_ d: SeenDevice) -> String {
        if d.kind == "server" || d.kind == "computer" { return ServerInfo.serverVersion(d.version, commit: d.commit) ?? tr("Unknown") }
        if let v = ServerInfo.appVersion(d.version, build: d.build.map(String.init)) { return v }
        if let b = d.build { return tr("build {build}", ["build": String(b)]) }
        return tr("Unknown")
    }

    private static func tone(_ c: String?) -> String {
        switch c {
        case "stable": return "ok"
        case "beta": return "now"
        case "edge", "trunk": return "neutral"
        default: return "outline"
        }
    }

    /// The rows: the server (or this computer) first, then the devices. `mismatch`: not on the server's channel.
    static func deviceRows(_ list: [SeenDevice]) -> [DeviceRow] {
        let hubIndex = list.firstIndex { $0.kind == "server" } ?? list.firstIndex { $0.id == "self" }
        let track = hubIndex.map { list[$0].channel } ?? nil
        return list.enumerated().map { i, d in
            let on = d.channel.map { [$0] } ?? (d.channels ?? [])
            let single = d.channel ?? ((d.channels?.count == 1) ? d.channels![0] : nil)
            return DeviceRow(
                title: d.name,
                what: deviceWhat(d.kind),
                version: versionLabel(d),
                channel: channelLabel(d),
                tone: tone(single),
                mismatch: i != hubIndex && track != nil && !on.isEmpty && !on.contains(track!)
            )
        }
    }

    // MARK: The update's steps (web/updateprogress.ts)

    private static let endedPhases: Set<String> = ["ready", "latest", "failed"]
    static func ended(_ f: UpdateFeed?) -> Bool { f.map { endedPhases.contains($0.phase) } ?? false }

    private static let steps: [String: [(label: String, phases: [String])]] = [
        "mac": [("Download", ["starting", "downloading"]), ("Install", ["installing"]), ("Build", ["building", "app"]), ("Restart", ["restarting"]), ("Finish", ["finishing"])],
        "windows": [("Check", ["starting"]), ("Download", ["downloading"]), ("Restart", ["restarting"])],
        "server": [("Start", ["starting", "waiting"]), ("Install", ["downloading", "installing", "building"]), ("Restart", ["restarting"])],
    ]

    private static func line(_ phase: String) -> String {
        switch phase {
        case "starting": return tr("Looking for the newest version…")
        case "waiting": return tr("Waiting for a moment without a working chat…")
        case "downloading": return tr("Downloading the new version…")
        case "installing": return tr("Installing packages…")
        case "building": return tr("Building the new version…")
        case "restarting": return tr("Restarting into the new version…")
        case "app": return tr("Building the desktop app again…")
        case "finishing": return tr("Setting up connectors and tools…")
        case "ready": return tr("The new version is installed")
        case "latest": return tr("Dreamshift is up to date")
        default: return tr("The update stopped")
        }
    }

    private static func stepLabel(_ s: String) -> String {
        switch s {
        case "Download": return tr("Download")
        case "Install": return tr("Install")
        case "Build": return tr("Build")
        case "Restart": return tr("Restart")
        case "Finish": return tr("Finish")
        case "Check": return tr("Check")
        default: return tr("Start")
        }
    }

    static func mb(_ n: Double) -> String {
        let v = n / (1024 * 1024)
        return v < 10 ? String(format: "%.1f MB", v) : "\(Int(v.rounded())) MB" // i18n-ignore: a size
    }

    private static func clamp(_ n: Double) -> Double { max(0, min(100, n)) }

    /// The percent of the current phase: given, or from the bytes.
    static func phasePercent(_ f: UpdateFeed) -> Double? {
        if let p = f.percent, p.isFinite { return clamp(p) }
        if let t = f.total, t > 0, let r = f.received { return clamp(r / t * 100) }
        return nil
    }

    static func updateView(_ f: UpdateFeed) -> UpdateProgressView {
        let list = steps[f.where] ?? steps["server"]!
        let server = f.where == "server"
        let version = f.version.map { " \($0)" } ?? ""
        if endedPhases.contains(f.phase) {
            let done = f.phase != "failed"
            let title: String = f.phase == "latest" ? tr("Up to date") : done ? tr("Updated{version}", ["version": version]) : tr("Update failed")
            let text: String = f.phase == "latest" ? (server ? tr("Dreamshift is up to date on this server") : tr("Dreamshift is up to date on this computer")) : done ? (f.where == "windows" ? tr("Restarting into the new version…") : tr("The new version loads in a moment")) : line("failed")
            return UpdateProgressView(title: title, line: text, detail: f.message, percent: 100, moving: false, tone: done ? "done" : "failed", steps: list.map { .init(label: stepLabel($0.label), state: done ? "done" : "todo") })
        }
        let at = max(0, list.firstIndex { $0.phases.contains(f.phase) } ?? 0)
        let own = phasePercent(f)
        // Each step is an equal share of the bar; a step without its own percent shows a third of its share, moving.
        let percent = clamp((Double(at) + (own ?? 33) / 100) / Double(list.count) * 100)
        var detail = f.message
        if f.phase == "downloading", let t = f.total, t > 0 { detail = tr("{received} of {total}", ["received": mb(f.received ?? 0), "total": mb(t)]) }
        else if f.phase == "downloading", let o = own { detail = "\(Int(o.rounded())) %" } // i18n-ignore: a number
        return UpdateProgressView(
            title: server ? tr("Updating this server{version}", ["version": version]) : tr("Updating this computer{version}", ["version": version]),
            line: line(f.phase), detail: detail, percent: percent, moving: own == nil, tone: "busy",
            steps: list.enumerated().map { i, s in .init(label: stepLabel(s.label), state: i < at ? "done" : i == at ? "now" : "todo") }
        )
    }

    /// The server's own state in the answer to Update now, or nil when it has none of it (an older server).
    static func serverBefore(_ s: ServerUpdate?) -> UpdateBefore? {
        guard let s, s.running != nil || s.checkedAt != nil || s.updatedAt != nil else { return nil }
        return UpdateBefore(running: s.running, checkedAt: s.checkedAt, updatedAt: s.updatedAt)
    }

    /// A server's update state (GET /api/server-update) since the person asked at `askedAt` (ms), as a feed. With
    /// `before`, a result counts as new when the server's own times moved past it or another commit runs, never this
    /// phone's clock against the server's.
    static func serverFeed(_ s: ServerUpdate?, askedAt: Double, unreachable: Bool = false, before: UpdateBefore? = nil) -> UpdateFeed {
        let base = UpdateFeed(where: "server", phase: "starting")
        // The service restarts during an install: the phone cannot reach it for a moment.
        if unreachable { return UpdateFeed(where: "server", phase: "restarting") }
        guard let s, s.pending != true else { return base }
        func fresh(_ t: Double?, _ was: Double?) -> Bool {
            guard let t, t != 0 else { return false }
            return before != nil ? t > (was ?? 0) : t >= askedAt - 2000
        }
        if let was = before?.running, let now = s.running, now != was, s.state == "updated" || s.state == "current" { return UpdateFeed(where: "server", phase: "ready", message: s.message) }
        if s.state == "waiting" {
            var parts: [String] = []
            if let w = s.working, w != 0 { parts.append(plural("{n} chat working", "{n} chats working", w)) }
            if let u = s.waitUntil, u != 0 {
                parts.append(tr("by {time} at the latest", ["time": Date(timeIntervalSince1970: u / 1000).formatted(Date.FormatStyle(date: .omitted, time: .shortened).locale(L10n.shared.locale))]))
            }
            return UpdateFeed(where: "server", phase: "waiting", message: parts.isEmpty ? s.message : parts.joined(separator: " · "))
        }
        if s.state == "updating" { return UpdateFeed(where: "server", phase: "installing", message: s.message) }
        if s.state == "failed" && fresh(s.checkedAt, before?.checkedAt) { return UpdateFeed(where: "server", phase: "failed", message: s.message) }
        if s.state == "updated" && fresh(s.updatedAt, before?.updatedAt) { return UpdateFeed(where: "server", phase: "ready", message: s.message) }
        if (s.state == "current" || s.state == "updated") && fresh(s.checkedAt, before?.checkedAt) { return UpdateFeed(where: "server", phase: "latest") }
        return base
    }
}
