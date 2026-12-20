import SwiftUI

/// An agent's Settings page for its chat (`ui` open_local_browser with url "#/settings/<section>", server/tools.ts). The
/// desktop app and the web open it beside the chat; here it opens over the chat as that Settings page, once, when the
/// chat is open (TaskDetailView). The server keeps the newest one on the task (`settingsAsk`), so an ask for another
/// chat waits there until the person opens that chat; this phone keeps per task the time of the one it opened last
/// (`seen`), and asks from before it kept track (`since`) count as opened, so old chats do not all open Settings.
/// The pure parts (`page`, `opens`) run the cases of web/settingsask.cases.json (SettingsAskTests; the web and Android
/// run the same).
enum SettingsAsk {
    /// The task's ask (server Task.settingsAsk). `person`: on a shared server, the owner it is for.
    struct Ask: Codable, Equatable {
        var url: String
        var at: Double
        var person: String?

        private enum CodingKeys: String, CodingKey { case url, at, person }
        init(url: String, at: Double, person: String? = nil) { self.url = url; self.at = at; self.person = person }
        /// Lenient: a bad ask must never fail the whole task list.
        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            url = (try? c.decodeIfPresent(String.self, forKey: .url)) ?? ""
            at = (try? c.decodeIfPresent(Double.self, forKey: .at)) ?? 0
            person = try? c.decodeIfPresent(String.self, forKey: .person)
        }
    }

    /// Old section ids (web/route.ts RENAMED): the id they have now.
    private static let renamed = ["iphone": "phone", "github": "connector-github", "home-ip": "residential-ip", "browser-sites": "residential-ip"] // i18n-ignore
    /// The web's pages inside a section and its old ids: the section whose page the phone opens for them.
    private static let within: [String: String] = [ // i18n-ignore
        "features": "app", "reports": "care",
        "phone": "places", "add-phone": "places", "network": "places", "load": "places",
        "logins": "connectors", "folders": "connectors", "providers": "accounts", "import": "mac",
        "whatsapp": "chats", "telegram": "chats", "slack": "chats", "discord": "chats", "email": "chats",
        "residential-ip": "browser", "browser-signout": "browser",
    ]

    /// The Settings page for an address: a section id of SettingsTree (or the profile); nil: Settings' main page.
    static func page(_ url: String) -> String? {
        guard url.hasPrefix("#/settings") else { return nil }
        let rest = url.dropFirst("#/settings".count)
        guard rest.isEmpty || rest.hasPrefix("/") else { return nil }
        let parts = rest.split(separator: "/", omittingEmptySubsequences: false).dropFirst().map(String.init)
        // Each part a plain word (web/route.ts `word`): letters, digits, "_" and "-".
        let word = { (p: String) in p.unicodeScalars.allSatisfy { ($0.isASCII && CharacterSet.alphanumerics.contains($0)) || $0 == "_" || $0 == "-" } }
        guard parts.allSatisfy({ $0.isEmpty || word($0) }) else { return nil }
        let raw = parts.first ?? ""
        let id = renamed[raw] ?? raw
        let to = within[id] ?? id
        if to == SettingsTree.profileId { return to }
        return SettingsTree.sections.contains { $0.id == to } ? to : nil
    }

    /// Whether this phone opens the ask now: one for this person, newer than the one it opened last and than `since`.
    static func opens(_ ask: Ask?, me: String?, seen: Double?, since: Double) -> Bool {
        guard let ask, !ask.url.isEmpty else { return false }
        if let person = ask.person, person != me { return false }
        return ask.at > max(seen ?? 0, since)
    }

    private static let sinceKey = "settingsAskSince"
    private static func key(_ task: String) -> String { "settingsAskSeen." + task }

    /// When this phone first kept track of asks (set once).
    static var since: Double {
        let d = UserDefaults.standard
        if d.object(forKey: sinceKey) != nil { return d.double(forKey: sinceKey) }
        let now = Date().timeIntervalSince1970 * 1000
        d.set(now, forKey: sinceKey)
        return now
    }

    static func seen(_ task: String) -> Double? {
        let d = UserDefaults.standard
        return d.object(forKey: key(task)) == nil ? nil : d.double(forKey: key(task))
    }

    /// The task's ask was opened: its time counts as seen (never back to an older one).
    static func mark(_ task: String, at: Double) {
        guard at > (seen(task) ?? 0) else { return }
        UserDefaults.standard.set(at, forKey: key(task))
    }
}

/// What the open chat watches: its task's ask and who this phone is (an ask names its owner on a shared server).
struct SettingsAskKey: Equatable {
    let task: String
    let ask: SettingsAsk.Ask?
    let me: String?
}

/// The page an agent opened, over the chat (a sheet): Settings on that page with Done, or Settings' main page.
struct SettingsAskPage: Identifiable, Equatable {
    /// nil: Settings' main page.
    let page: String?
    let at: Double
    var id: String { "\(page ?? "")|\(at)" }
}

struct SettingsAskSheet: View {
    let page: String?
    @EnvironmentObject var store: Store
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        if let page {
            NavigationStack {
                SettingsView.destination(page)
                    .toolbar { ToolbarItem(placement: .confirmationAction) { Button(tr("Done")) { dismiss() } } }
            }
            .overlay(alignment: .bottom) { SettingsFlash() }
        } else {
            SettingsView()
        }
    }
}
