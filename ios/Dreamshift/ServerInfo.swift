import Foundation
import UIKit

/// GET /api/server-update (server/serverupdate.ts `ServerUpdate`, with `admin`, `admins` and `version`).
struct ServerUpdate: Codable, Equatable {
    var installed: Bool
    var running: String?
    var channel: String?
    var auto: Bool?
    var state: String?
    var message: String?
    var checkedAt: Double?
    var updatedAt: Double?
    var working: Int?
    var waitUntil: Double?
    var pending: Bool?
    var admin: Bool?
    var admins: [String]?
    var version: VersionInfo?
}

/// GET /api/me `meshSwitch` (server/meshswitch.ts, admins only): `failed` with a `reason` (port443 | noip | firewall |
/// failed) while the server has no Dreamshift network, or `switched` once until the person closes it.
struct MeshSwitchFacts: Codable, Equatable {
    var state: String?
    var reason: String?
    var at: Double?
}

/// GET /api/version (server/serverversion.ts): the code this Dreamshift runs and how far it is behind its channel.
struct VersionInfo: Codable, Equatable {
    struct Behind: Codable, Equatable {
        var commits: Int
        var days: Double?
        var latest: String?
        var stale: Bool?
    }
    var mode: String?
    var channel: String?
    /// The Dreamshift version (package.json), the same name on every platform (docs/RELEASING.md, "Version names").
    var version: String?
    var commit: String?
    var at: Double?
    var behind: Behind?
}

/// GET /api/track (server/track.ts `TrackReport`): SERVER = DESKTOP = MOBILE. Whether this app's build can be on the
/// server's channel and, when not, the warning and what to do about it.
struct TrackReport: Codable, Equatable {
    struct Action: Codable, Equatable {
        var kind: String // switch | link
        var label: String
        var channel: String?
        var url: String?
    }
    var server: String
    var state: String // ok | mismatch | unknown
    var warning: String?
    var actions: [Action]
    var mismatch: Bool { state == "mismatch" }
}

/// Where this app came from, as far as iOS tells: the public beta and the team's test build carry a sandbox receipt.
/// An App Store build looks like a build installed from Xcode, so only TestFlight is named (server/track.ts `Source`).
enum TrackSource {
    static var current: String {
        Bundle.main.appStoreReceiptURL?.lastPathComponent == "sandboxReceipt" ? "testflight" : "unknown"
    }
    static var build: Int { Int(Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? "") ?? 0 }
    /// What the server's Versions list (Settings › Maintenance on the web, server/devices.ts) shows for this phone: its
    /// version, a stable id per install and the device's kind ("iPhone", "iPad").
    static var deviceQuery: String {
        let version = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? ""
        let id = UIDevice.current.identifierForVendor?.uuidString.lowercased() ?? "ios"
        let enc = { (s: String) in s.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed.subtracting(CharacterSet(charactersIn: "&=+"))) ?? "" }
        return "&version=\(enc(version))&device=\(enc(id))&name=\(enc(UIDevice.current.model))"
    }
}

/// The server's state in a few words: web/serverinfo.ts, the same cases (web/serverinfo.cases.json) run by
/// ServerInfoTests here and Android's ServerInfoTest. Change them together.
enum ServerInfo {
    struct Label: Equatable, Decodable { var text: String; var tone: String } // tone: ok | now | warn

    static func updateLabel(_ s: ServerUpdate?) -> Label? {
        guard let s else { return nil }
        if !s.installed { return Label(text: tr("Not set up"), tone: "warn") }
        if s.pending == true { return Label(text: tr("Starting…"), tone: "now") }
        switch s.state {
        case "updating": return Label(text: tr("Updating…"), tone: "now")
        case "waiting": return Label(text: tr("New version waits"), tone: "now")
        case "failed": return Label(text: tr("Last update failed"), tone: "warn")
        case "off": return Label(text: tr("Paused"), tone: "warn")
        default: return Label(text: tr("Up to date"), tone: "ok")
        }
    }

    static func behindLabel(_ commits: Int?) -> String? {
        let n = commits ?? 0
        if n <= 0 { return nil }
        return plural("{n} change behind", "{n} changes behind", n)
    }

    /// The Updates row's badge (web/serverinfo.ts updateBadge): the update state, and when the server says it is up to
    /// date (or paused) but a newer version of its channel is out, how far it is behind instead.
    static func updateBadge(_ s: ServerUpdate?, behind commits: Int?) -> Label? {
        guard let s, let u = updateLabel(s) else { return nil }
        // "Up to date" and "Paused", by the state (the label is translated).
        let quiet = s.installed && s.pending != true && !["updating", "waiting", "failed"].contains(s.state ?? "")
        if quiet, let b = behindLabel(commits) { return Label(text: b, tone: "now") }
        return u
    }

    /// Update now only when it has something to do (web/serverinfo.ts updateNowLabel): a new version waits for working
    /// chats, the last update failed, or a newer version of the channel is out. Its label; nil: no button (up to date,
    /// not set up, or an update already runs).
    static func updateNowLabel(_ s: ServerUpdate?, behind commits: Int?) -> String? {
        guard let s, s.installed, s.pending != true, s.state != "updating" else { return nil }
        if s.state == "waiting" { return tr("Update now, chats resume") }
        if s.state == "failed" { return tr("Try again") }
        return (commits ?? 0) > 0 ? tr("Update now") : nil
    }

    static func summary(offline: Bool, update: ServerUpdate?, behind: VersionInfo.Behind?) -> String {
        if offline { return tr("Offline") }
        // Working or failed (not up to date, not set up, not paused): by the state, since the label is translated.
        if let s = update, let u = updateLabel(s), s.installed, s.pending == true || ["updating", "waiting", "failed"].contains(s.state ?? "") { return u.text }
        if behind?.stale == true { return behindLabel(behind?.commits) ?? tr("Connected") }
        return tr("Connected")
    }

    /// An app's version as every app shows it (web/serverinfo.ts appVersionLabel): the Dreamshift version, the same on
    /// every platform, and the build that counts up: "0.3.3 (build 2120)".
    static func appVersion(_ version: String?, build: String?) -> String? {
        guard let version, !version.isEmpty else { return nil }
        guard let build, !build.isEmpty else { return version }
        return tr("{version} (build {build})", ["version": version, "build": build])
    }

    /// The server's version (web/serverinfo.ts serverVersionLabel): the Dreamshift version and the commit it runs.
    static func serverVersion(_ version: String?, commit: String?) -> String? {
        let c = commit.map { String($0.prefix(7)) } ?? ""
        guard let version, !version.isEmpty else { return c.isEmpty ? nil : c }
        return c.isEmpty ? version : "\(version) · \(c)"
    }

    /// The one command that sets the Dreamshift network up on a server (web/serverinfo.ts MESH_COMMAND).
    static let meshCommand = "sudo /opt/taskdesk-deploy/scripts/server/mesh.sh"
    struct MeshNotice: Equatable, Decodable { var title: String; var text: String; var command: String? }

    /// The admins' notice at the top of the list about the server's automatic switch to the Dreamshift network
    /// (web/serverinfo.ts meshNotice): why it is still missing, with the command, or once that it switched.
    /// A shared server's one-time notice (GET /api/me `sharedChats`, web/serverinfo.ts sharedChatsNotice): teammates
    /// read your chats, and what they send waits for your OK. In the network notice's place, closed once everywhere.
    static func sharedChatsNotice(_ on: Bool?) -> MeshNotice? {
        guard on == true else { return nil }
        return MeshNotice(title: tr("Chats are shared on this server"), text: tr("Your teammates can read your chats and write in them. What they send waits for your OK: it reaches your agent only once you allow it."), command: nil)
    }

    static func meshNotice(_ s: MeshSwitchFacts?) -> MeshNotice? {
        if s?.state == "switched" {
            return MeshNotice(title: tr("This server now uses the Dreamshift network"), text: tr("Pair your phone and other computers again: Settings › Environments › Add"), command: nil)
        }
        guard let s, s.state == "failed" else { return nil }
        let reason: String
        switch s.reason {
        case "port443": reason = tr("Port 443 is already used by another program")
        case "noip": reason = tr("The server has no public IPv4 address")
        case "firewall": reason = tr("Port 443 is blocked from outside by a firewall in front of the server")
        default: reason = tr("The server could not set up the Dreamshift network")
        }
        return MeshNotice(
            title: tr("No Dreamshift network on this server"),
            text: tr("{reason}. Run this command on the server, then pair your phone and other computers again: Settings › Environments › Add", ["reason": reason]),
            command: meshCommand
        )
    }

    /// This app's own: CFBundleShortVersionString (package.json's version, testflight.yml) and CFBundleVersion.
    static var thisApp: String? {
        let info = Bundle.main.infoDictionary
        return appVersion(info?["CFBundleShortVersionString"] as? String, build: info?["CFBundleVersion"] as? String)
    }

    /// Canonical channel id (`stable` | `beta` | `edge`); `trunk` is edge's old name.
    static func channelId(_ c: String?) -> String {
        switch c {
        case "beta": return "beta"
        case "edge", "trunk": return "edge"
        default: return "stable"
        }
    }

    /// Whether the signed-in person can switch this server's update channel from the app.
    static func canSwitchChannel(_ u: ServerUpdate?) -> Bool {
        u?.admin == true && u?.installed == true
    }

    /// The channel's name, as the web's channelName (web/care.ts); `trunk` is edge's old name.
    static func channelName(_ c: String?) -> String {
        switch channelId(c) {
        case "beta": return "Beta"
        case "edge": return "Edge"
        default: return "Stable"
        }
    }

    /// The channels with their help, as the web's CHANNEL_CHOICES (web/care.ts).
    static var channels: [(id: String, label: String, tip: String)] { [
        ("stable", "Stable", tr("Releases only, the safest choice")), // i18n-ignore: the channel names stay English, as on the web
        ("beta", "Beta", tr("Tested builds a few days before stable")), // i18n-ignore
        ("edge", "Edge", tr("Every change as it is merged, for the people who build Dreamshift")), // i18n-ignore
    ] }
}

/// GET /api/server-security (server/routes/update.ts, admins only: everyone else gets 403): the hardening's
/// `installed` and Server Security's `guard` (server/securityguard.ts `guardOverview`, docs/server-security.md).
/// POST /api/server-security/settings answers the same. Only what the phone shows is decoded; the rest is left out.
struct ServerSecurity: Decodable, Equatable {
    var installed: Bool?
    var guardInfo: Guard?

    private enum CodingKeys: String, CodingKey {
        case installed
        case guardInfo = "guard"
    }

    struct Guard: Decodable, Equatable {
        /// The root side is there (the broker, the scan's timer); false: it comes with the next server update.
        var installed: Bool
        var settings: Settings
        var scan: Scan?
        var updates: Updates?
        var actions: [Action]?
        var bot: Bot?
    }

    /// `<data>/security/settings.json` as the service reads it: mode off | basic | full.
    struct Settings: Decodable, Equatable {
        var mode: String
        var delayDays: Int
        var rebootWindow: String
        var emergency: Bool
        /// ms; 0: not paused.
        var pausedUntil: Double
        var chosenAt: Double?
        var chosenBy: String?
    }

    /// The last scan in short: act and watch findings only (at most 50).
    struct Scan: Decodable, Equatable {
        struct Counts: Decodable, Equatable { var act: Int; var watch: Int; var info: Int?; var kev: Int?; var exposed: Int? }
        struct HostInfo: Decodable, Equatable { var kernel: String?; var newestKernel: String?; var rebootRequired: Bool?; var aptSecurity: Int?; var aptOther: Int? }
        struct Port: Decodable, Equatable { var proto: String; var port: Int; var exposure: String; var what: String? }
        var at: Double
        var ok: Bool
        var errors: [String]
        var counts: Counts
        var host: HostInfo?
        var ports: [Port]?
        var stale: Bool
        var findings: [Finding]
    }

    /// One package at one version in one place (the host, an image, the running kernel) with all its CVEs.
    struct Finding: Decodable, Equatable, Identifiable {
        var id: String
        var kind: String
        var target: String
        var image: String?
        /// Every name the image runs under, the scanned one first; older servers send only `image`.
        var images: [String]? = nil
        var pkg: String
        var installed: String?
        var fixed: [String]?
        var severity: String
        var cves: [String]?
        var cveCount: Int?
        var kev: [String]?
        var exposed: Bool?
        var why: String
        var level: String // act | watch | info
        /// Why an ignore entry covers it.
        var ignored: String?
    }

    /// The updates that wait for the safety delay (`now`: how many may go in now).
    struct Updates: Decodable, Equatable {
        struct Waiting: Decodable, Equatable { var pkg: String; var from: String; var to: String; var until: Double }
        var at: Double
        var on: Bool
        var days: Int?
        var now: Int
        var waiting: [Waiting]
    }

    /// One request root's broker answered (done or refused), newest first.
    struct Action: Decodable, Equatable, Identifiable {
        var id: String
        var at: Double
        var ok: Bool
        var action: String?
        var by: String?
        var reason: String?
        var message: String
    }

    struct Bot: Decodable, Equatable { var taskId: String }
}

// Tolerant reads (a server of another version may leave a field out): a missing field takes the safe default, as
// server/securityguard.ts reads an odd settings file as off. In extensions, so the memberwise inits stay (tests).
extension ServerSecurity.Settings {
    private enum K: String, CodingKey { case mode, delayDays, rebootWindow, emergency, pausedUntil, chosenAt, chosenBy }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: K.self)
        self.init(
            mode: try c.decodeIfPresent(String.self, forKey: .mode) ?? "off",
            delayDays: try c.decodeIfPresent(Int.self, forKey: .delayDays) ?? 3,
            rebootWindow: try c.decodeIfPresent(String.self, forKey: .rebootWindow) ?? "04:00-06:00",
            emergency: try c.decodeIfPresent(Bool.self, forKey: .emergency) ?? true,
            pausedUntil: try c.decodeIfPresent(Double.self, forKey: .pausedUntil) ?? 0,
            chosenAt: try c.decodeIfPresent(Double.self, forKey: .chosenAt),
            chosenBy: try c.decodeIfPresent(String.self, forKey: .chosenBy)
        )
    }
}

extension ServerSecurity.Scan {
    private enum K: String, CodingKey { case at, ok, errors, counts, host, ports, stale, findings }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: K.self)
        self.init(
            at: try c.decodeIfPresent(Double.self, forKey: .at) ?? 0,
            ok: try c.decodeIfPresent(Bool.self, forKey: .ok) ?? true,
            errors: try c.decodeIfPresent([String].self, forKey: .errors) ?? [],
            counts: try c.decodeIfPresent(Counts.self, forKey: .counts) ?? Counts(act: 0, watch: 0),
            host: try c.decodeIfPresent(HostInfo.self, forKey: .host),
            ports: try c.decodeIfPresent([Port].self, forKey: .ports),
            stale: try c.decodeIfPresent(Bool.self, forKey: .stale) ?? false,
            findings: try c.decodeIfPresent([ServerSecurity.Finding].self, forKey: .findings) ?? []
        )
    }
}

extension ServerSecurity.Finding {
    private enum K: String, CodingKey { case id, kind, target, image, images, pkg, installed, fixed, severity, cves, cveCount, kev, exposed, why, level, ignored }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: K.self)
        self.init(
            id: try c.decode(String.self, forKey: .id),
            kind: try c.decodeIfPresent(String.self, forKey: .kind) ?? "host",
            target: try c.decodeIfPresent(String.self, forKey: .target) ?? "",
            image: try c.decodeIfPresent(String.self, forKey: .image),
            images: try c.decodeIfPresent([String].self, forKey: .images),
            pkg: try c.decodeIfPresent(String.self, forKey: .pkg) ?? "",
            installed: try c.decodeIfPresent(String.self, forKey: .installed),
            fixed: try c.decodeIfPresent([String].self, forKey: .fixed),
            severity: try c.decodeIfPresent(String.self, forKey: .severity) ?? "",
            cves: try c.decodeIfPresent([String].self, forKey: .cves),
            cveCount: try c.decodeIfPresent(Int.self, forKey: .cveCount),
            kev: try c.decodeIfPresent([String].self, forKey: .kev),
            exposed: try c.decodeIfPresent(Bool.self, forKey: .exposed),
            why: try c.decodeIfPresent(String.self, forKey: .why) ?? "",
            level: try c.decodeIfPresent(String.self, forKey: .level) ?? "info",
            ignored: try c.decodeIfPresent(String.self, forKey: .ignored)
        )
    }
}

extension ServerSecurity.Updates {
    private enum K: String, CodingKey { case at, on, days, now, waiting }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: K.self)
        self.init(
            at: try c.decodeIfPresent(Double.self, forKey: .at) ?? 0,
            on: try c.decodeIfPresent(Bool.self, forKey: .on) ?? false,
            days: try c.decodeIfPresent(Int.self, forKey: .days),
            now: try c.decodeIfPresent(Int.self, forKey: .now) ?? 0,
            waiting: try c.decodeIfPresent([Waiting].self, forKey: .waiting) ?? []
        )
    }
}

extension ServerSecurity.Action {
    private enum K: String, CodingKey { case id, at, ok, action, by, reason, message }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: K.self)
        self.init(
            id: try c.decode(String.self, forKey: .id),
            at: try c.decodeIfPresent(Double.self, forKey: .at) ?? 0,
            ok: try c.decodeIfPresent(Bool.self, forKey: .ok) ?? false,
            action: try c.decodeIfPresent(String.self, forKey: .action),
            by: try c.decodeIfPresent(String.self, forKey: .by),
            reason: try c.decodeIfPresent(String.self, forKey: .reason),
            message: try c.decodeIfPresent(String.self, forKey: .message) ?? ""
        )
    }
}

/// The words of Settings › Maintenance › Server security (docs/server-security.md), the web's block and Android's
/// SecurityRules (SecurityRules.kt, the same keys): the status line, the three choices, the last scan, what waits for
/// the safety delay and the last actions. Pure (ServerGuardTests); ServerSecuritySections (ServerView.swift) shows them.
enum ServerGuard {
    static let title = "Server security" // i18n-ignore: tr() where shown
    static let noGuarantee = "No guarantee: Server Security lowers the risk, it does not make a server secure. You stay responsible for your server." // i18n-ignore: tr() where shown

    /// The three choices of the setup, recommended first (server/securityguard.ts `MODE_CHOICES`).
    struct Mode: Equatable { var id: String; var label: String }
    static let modes: [Mode] = [
        Mode(id: "full", label: "Dreamshift takes care of it (recommended)"), // i18n-ignore: tr() where shown
        Mode(id: "basic", label: "Base layer only"), // i18n-ignore: tr() where shown
        Mode(id: "off", label: "I'll take care of it myself"), // i18n-ignore: tr() where shown
    ]
    static let delays = [1, 3, 7]

    static var nowMs: Double { Date().timeIntervalSince1970 * 1000 }

    static func paused(_ s: ServerSecurity.Settings, now: Double = nowMs) -> Bool { s.pausedUntil > now }

    /// "Off", "Base layer only", "Dreamshift takes care of it", or "Paused until <time>" while paused (not when off).
    static func status(_ g: ServerSecurity.Guard, now: Double = nowMs, time: (Double) -> String = ServerGuard.dateTime) -> String {
        let s = g.settings
        if s.mode != "off", paused(s, now: now) { return tr("Paused until {time}", ["time": time(s.pausedUntil)]) }
        switch s.mode {
        case "full": return tr("Dreamshift takes care of it")
        case "basic": return tr("Base layer only")
        default: return tr("Off")
        }
    }

    /// "Checked 12 min ago · 2 need action · 14 to watch", with "Scan is late" when the last scan is older than 3 h;
    /// "Not checked yet" before the first scan.
    static func scanLine(_ scan: ServerSecurity.Scan?, now: Double = nowMs) -> String {
        guard let scan else { return tr("Not checked yet") }
        var parts = [checked(scan.at, now: now)]
        let act = scan.counts.act, watch = scan.counts.watch
        if act == 0 && watch == 0 { parts.append(tr("nothing needs action")) }
        if act > 0 { parts.append(plural("1 needs action", "{n} need action", act)) }
        if watch > 0 { parts.append(tr("{n} to watch", ["n": watch])) }
        if scan.stale { parts.append(tr("Scan is late")) }
        return parts.joined(separator: " · ")
    }

    private static func checked(_ at: Double, now: Double) -> String {
        let m = max(0, Int((now - at) / 60_000))
        if m < 1 { return tr("Checked just now") }
        if m < 60 { return tr("Checked {n} min ago", ["n": m]) }
        if m < 48 * 60 { return tr("Checked {n} h ago", ["n": m / 60]) }
        return tr("Checked {n} days ago", ["n": m / 1440])
    }

    /// The findings that need action, at most 10, in the server's order.
    static func actFindings(_ scan: ServerSecurity.Scan?) -> [ServerSecurity.Finding] {
        Array((scan?.findings ?? []).filter { $0.level == "act" }.prefix(10))
    }

    /// "openssl · Critical · known exploited".
    static func findingTitle(_ f: ServerSecurity.Finding) -> String {
        [f.pkg.isEmpty ? nil : f.pkg, severity(f.severity), (f.kev ?? []).isEmpty ? nil : tr("known exploited")]
            .compactMap { $0 }.joined(separator: " · ")
    }

    /// Where it is: the target, and every name of the image that says more.
    static func findingWhere(_ f: ServerSecurity.Finding) -> String {
        let names = (f.images ?? f.image.map { [$0] } ?? []).filter { !$0.isEmpty && $0 != f.target }.joined(separator: ", ")
        return [f.target.isEmpty ? nil : f.target, names.isEmpty ? nil : names].compactMap { $0 }.joined(separator: " · ")
    }

    static func severity(_ s: String) -> String? {
        switch s.uppercased() {
        case "CRITICAL": return tr("Critical")
        case "HIGH": return tr("High")
        case "MEDIUM": return tr("Medium")
        case "LOW": return tr("Low")
        case "": return nil
        default: return tr("Unknown severity")
        }
    }

    /// "3 updates wait for the safety delay"; nil when none waits.
    static func waitingLine(_ u: ServerSecurity.Updates?) -> String? {
        let n = u?.waiting.count ?? 0
        if n == 0 { return nil }
        return plural("1 update waits for the safety delay", "{n} updates wait for the safety delay", n)
    }

    /// The first few waiting updates: "openssl until 18.12.26".
    static func waitingRows(_ u: ServerSecurity.Updates?, max: Int = 3, day: (Double) -> String = ServerGuard.date) -> [String] {
        (u?.waiting ?? []).prefix(max).map { tr("{pkg} until {date}", ["pkg": $0.pkg, "date": day($0.until)]) }
    }

    /// The last 5 actions, newest first as the server sends them.
    static func lastActions(_ g: ServerSecurity.Guard) -> [ServerSecurity.Action] { Array((g.actions ?? []).prefix(5)) }

    static func actionState(_ a: ServerSecurity.Action) -> String { a.ok ? tr("Done") : tr("Refused") }

    static func delayLabel(_ days: Int) -> String { plural("1 day", "{n} days", days) }

    /// "5 minutes ago" in the app's language.
    static func ago(_ ms: Double) -> String {
        let f = RelativeDateTimeFormatter()
        f.locale = L10n.shared.locale
        return f.localizedString(for: Date(timeIntervalSince1970: ms / 1000), relativeTo: Date())
    }

    static func dateTime(_ ms: Double) -> String {
        Date(timeIntervalSince1970: ms / 1000).formatted(Date.FormatStyle(date: .numeric, time: .shortened).locale(L10n.shared.locale))
    }

    static func date(_ ms: Double) -> String {
        Date(timeIntervalSince1970: ms / 1000).formatted(Date.FormatStyle(date: .numeric, time: .omitted).locale(L10n.shared.locale))
    }
}
