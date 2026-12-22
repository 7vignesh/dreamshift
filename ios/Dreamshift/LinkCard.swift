import SwiftUI

/// The card of a page the agent opened or a visual it made (activity rows `page` and `widget`): the rules of
/// web/linkcard.ts (`linkCardOf`), checked by the same cases (web/linkcard.cases.json, LinkCardTests). Pure.
struct LinkCard: Equatable {
    enum Kind: String { case page, widget }
    /// A text to translate (`key` with `vars`) or one that reads the same in every language (`text`).
    enum Words: Equatable {
        case key(String, [String: String])
        case text(String)
        func shown(_ t: (String, [String: Any]) -> String = { tr($0, $1) }) -> String {
            switch self {
            case let .key(k, v): return t(k, v)
            case let .text(s): return s
            }
        }
    }
    var kind: Kind
    var title: Words
    var sub: Words
    /// What Open opens: a web page, or the task's local browser page of a visual (`/local-browser/…` or legacy `/preview/…`); nil: nothing to open yet.
    var url: String?

    /// The longest title a card shows.
    static let titleMax = 120

    private static func clean(_ s: String?) -> String {
        (s ?? "").split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
    }

    private static func cut(_ s: String) -> String {
        s.count <= titleMax ? s : String(s.prefix(titleMax - 1)).trimmingCharacters(in: .whitespaces) + "…"
    }

    private static func bad(_ s: String) -> Bool {
        s.unicodeScalars.contains { $0.value < 0x20 || $0.value == 0x7F || $0.properties.isWhitespace }
    }

    /// A web page's address (http or https) and its host, or nil.
    static func web(_ raw: String?) -> (url: String, host: String)? {
        let s = (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !s.isEmpty, !bad(s),
              let re = try? NSRegularExpression(pattern: #"^(https?)://([^/?#@]*@)?([^/?#:]+)(:\d+)?([/?#].*)?$"#, options: [.caseInsensitive]),
              let m = re.firstMatch(in: s, range: NSRange(s.startIndex..., in: s)),
              let h = Range(m.range(at: 3), in: s) else { return nil }
        let port = Range(m.range(at: 4), in: s).map { String(s[$0]) } ?? ""
        return (s, s[h].lowercased() + port)
    }

    /// The card of a `page` or `widget` activity, or nil (any other event, or a page without a web address).
    static func of(kind: String, act: String?, url: String?, label: String?, title: String?, where place: String?) -> LinkCard? {
        guard kind == "activity" else { return nil }
        switch act {
        case "page":
            guard let w = web(url) else { return nil }
            let label = cut(clean(label))
            return LinkCard(kind: .page, title: .text(label.isEmpty ? w.host : label),
                            sub: .key(place == "browser" ? "{host}, opened in the browser" : "{host}, opened in the preview", ["host": w.host]),
                            url: w.url)
        case "widget":
            let t = cut(clean(title))
            let s = (url ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let open: String? = (s.hasPrefix("/local-browser/") || s.hasPrefix("/preview/")) && !bad(s) ? s : web(s)?.url
            return LinkCard(kind: .widget, title: t.isEmpty ? .key("Visual", [:]) : .text(t), sub: .key("Visual made by the agent", [:]), url: open)
        default:
            return nil
        }
    }

    static func of(_ e: ChatEvent) -> LinkCard? {
        of(kind: e.kind, act: e.act, url: e.url, label: e.label, title: e.title, where: e.where)
    }
}

/// A page or visual card in the chat (the web's PageCard and widget card): icon, title, where it opened and when, and
/// Open. A page opens like any link in the chat (the in-app browser, or the task's preview); a visual opens its page
/// in the preview (TaskDetailView `openLink`).
struct LinkCardRow: View {
    let event: ChatEvent
    let card: LinkCard
    @Environment(\.openURL) private var openURL

    private var time: String {
        Calendar.current.isDateInToday(event.date) ? event.date.formatted(Date.FormatStyle(date: .omitted, time: .shortened).locale(L10n.shared.locale)) : event.date.formatted(.dateTime.day().month(.abbreviated).hour().minute().locale(L10n.shared.locale))
    }

    private var target: URL? { card.url.flatMap { URL(string: $0) } }

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: card.kind == .page ? "globe" : "chart.bar.doc.horizontal")
                .font(.system(size: 15, weight: .medium))
                .foregroundStyle(Palette.inkMuted)
                .frame(width: 32, height: 32)
                .background(Palette.surfaceHover, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            VStack(alignment: .leading, spacing: 2) {
                Text(card.title.shown()).font(.subheadline.weight(.medium)).foregroundStyle(Palette.ink).lineLimit(1)
                Text(card.sub.shown() + " · " + time).font(.caption).foregroundStyle(Palette.inkFaint).lineLimit(1)
            }
            Spacer(minLength: 4)
            if let target {
                Button { openURL(target) } label: {
                    Text(tr("Open")).font(.caption.weight(.semibold))
                        .padding(.horizontal, 12).frame(height: 28)
                        .overlay(Capsule().strokeBorder(Palette.line, lineWidth: 1))
                        .foregroundStyle(Palette.ink)
                        .contentShape(Capsule())
                }
                .buttonStyle(.plain)
            }
        }
        .padding(10)
        .background(Palette.surface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Palette.line, lineWidth: 1))
        .contentShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        .onTapGesture { if let target { openURL(target) } }
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(target == nil ? [] : .isButton)
    }
}
