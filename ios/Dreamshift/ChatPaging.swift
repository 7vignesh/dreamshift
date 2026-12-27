import Foundation

/// The open chat in pages (ChatModel): it polls only its end (a page: its own run from `from` on, with the older open
/// cards and decision stacks the server brings along before it), older pages go in front as the person scrolls up,
/// and a polled page joins onto the older pages loaded. The phones once loaded the whole chat at the top of the page
/// and then loaded it whole at every change: a Bot's chat of 10k rows was 27 MB of JSON to download, decode and work
/// out each time. Pure; ChatPagingTests runs every case of web/chatpaging.cases.json, as the Android app's
/// ChatPagingTest does (change them together).
enum ChatPaging {
    /// What a page brings along before its own run (`from`): the open cards and stacks older than its run.
    static func carried(_ page: [ChatEvent], from: String?) -> [ChatEvent] {
        guard let from, let i = page.firstIndex(where: { $0.id == from }) else { return [] }
        return Array(page[..<i])
    }

    /// A polled page onto the rows shown (older pages loaded): the rows before the page's run stay, a card it carries
    /// takes its new state in its own place, the run is the page's. nil: start again from the page alone, when its run
    /// starts at a row the chat does not have (a gap) or a card the page before carried is gone from it (it finished,
    /// and its new state is not in the page).
    static func join(shown: [ChatEvent], page: [ChatEvent], from: String?, carried: Set<String>) -> [ChatEvent]? {
        guard let from, let cut = shown.firstIndex(where: { $0.id == from }),
              let start = page.firstIndex(where: { $0.id == from }) else { return nil }
        let pageIds = Set(page.map(\.id))
        if !carried.isSubset(of: pageIds) { return nil }
        let run = page[start...]
        let runIds = Set(run.map(\.id))
        let byId = Dictionary(page.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        let head = shown[..<cut].filter { !runIds.contains($0.id) }.map { byId[$0.id] ?? $0 }
        let headIds = Set(head.map(\.id))
        let front = page[..<start].filter { !headIds.contains($0.id) }
        return front + head + Array(run)
    }

    /// An older page in front of the rows shown (`from`: where their oldest run starts). A card shown before that run
    /// (brought along by the poll) keeps its newer state at its place in the page, or stays in front when the page
    /// does not have it (it is older still).
    static func prepend(shown: [ChatEvent], from: String?, page: [ChatEvent]) -> [ChatEvent] {
        guard !page.isEmpty else { return shown }
        let cut = from.flatMap { f in shown.firstIndex(where: { $0.id == f }) } ?? 0
        let pageIds = Set(page.map(\.id))
        let byId = Dictionary(shown.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        return shown[..<cut].filter { !pageIds.contains($0.id) } + page.map { byId[$0.id] ?? $0 } + shown[cut...].filter { !pageIds.contains($0.id) }
    }
}
