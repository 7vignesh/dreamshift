import Foundation

/// The chat list's status while it updates (web/liststatus.cases.json, the same cases as Android's ListStatus.kt): the
/// list on screen stays, and the status says only what matters. An update that is quick, or a list that is recent,
/// shows nothing; a slow update shows a small sync mark at the end of the search field (`sync`); a slow update of an old list says
/// from when the list is (`stale`, StaleNote); then offline and errors. No list yet: the shadow rows say it.
enum ListStatus {
    enum Show: String { case none, sync, stale, offline, error }

    /// An update shows its mark only when it takes longer than this.
    static let syncAfterMs: Double = 800
    /// A list older than this says its time during a slow update.
    static let staleAfterMs: Double = 600_000

    /// `listAgeMs`: how old the list on screen is (nil: none yet).
    static func show(updating: Bool, updatingForMs: Double, listAgeMs: Double?, offline: Bool, error: Bool) -> Show {
        if updating {
            guard let age = listAgeMs, updatingForMs >= syncAfterMs else { return .none }
            return age > staleAfterMs ? .stale : .sync
        }
        if offline { return .offline }
        if error { return .error }
        return .none
    }
}
