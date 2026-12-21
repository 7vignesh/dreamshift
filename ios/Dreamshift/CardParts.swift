import Foundation

/// Card parts: how a card's markdown turns into controls (web/cardparts.ts): a paragraph or list item that is only one
/// link is a link row with Open, a numbered list is steps, a quote that starts with [!WARNING] (NOTE, TIP, IMPORTANT,
/// CAUTION) is a callout, any other quote a text with Copy, a table key facts; `fields` is a small form.
/// The same rules as the web and Android: all three run the cases of web/cardparts.cases.json.
enum CardParts {
    struct LinkLine: Equatable { var url: String; var label: String }

    private static let urlRule = "https?://(?:[^\\s<>`()\\[\\]]|\\([^\\s<>`()\\[\\]]*\\)){1,1999}(?:\\([^\\s<>`()\\[\\]]*\\)|[^\\s<>`()\\[\\].,;:!?'\"])"
    private static let bare = try! NSRegularExpression(pattern: "^(" + urlRule + ")$")
    private static let angle = try! NSRegularExpression(pattern: "^<(https?://[^\\s<>`]{1,2000})>$")
    private static let mdLink = try! NSRegularExpression(pattern: "^\\[([^\\]\\n`]{1,160})\\]\\((https?://(?:[^\\s<>`()]|\\([^\\s<>`()]*\\)){1,2000})\\)$")
    private static let alert = try! NSRegularExpression(pattern: "^\\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\\][ \\t]*(?:\\n|$)", options: [.caseInsensitive])

    private static func groups(_ re: NSRegularExpression, _ s: String) -> [String]? {
        let ns = s as NSString
        guard let m = re.firstMatch(in: s, range: NSRange(location: 0, length: ns.length)) else { return nil }
        return (0..<m.numberOfRanges).map { m.range(at: $0).location == NSNotFound ? "" : ns.substring(with: m.range(at: $0)) }
    }

    /// The link row of one paragraph or list item's markdown (only one link, nothing else), or nil.
    static func linkLine(_ src: String) -> LinkLine? {
        let s = src.trimmingCharacters(in: .whitespacesAndNewlines)
        if let g = groups(bare, s) ?? groups(angle, s) { return LinkLine(url: g[1], label: "") }
        if let g = groups(mdLink, s) {
            let label = g[1].trimmingCharacters(in: .whitespaces)
            return LinkLine(url: g[2], label: label == g[2] ? "" : label)
        }
        return nil
    }

    /// Host and path under a link row's label, without "www." and the query.
    static func linkPlace(_ url: String) -> String {
        guard let u = URL(string: url), let host = u.host else { return url }
        var path = u.path
        if path == "/" { path = "" } else if path.hasSuffix("/") { path.removeLast() }
        return (host.hasPrefix("www.") ? String(host.dropFirst(4)) : host) + path
    }

    /// Second-level labels that are part of a country's suffix (co.uk, com.au, ac.jp), not a site's name; the same
    /// list as the web and Android. A short name alone is not enough: web.de, gmx.de and x.ai are sites.
    static let suffixSecond: Set<String> = ["ac", "co", "com", "edu", "gob", "gov", "ltd", "mil", "ne", "net", "nhs", "or", "org", "plc", "sch"]

    /// The site's own name: "stripe" for dashboard.stripe.com, "bbc" for www.bbc.co.uk, "gmx" for mail.gmx.de.
    static func siteOf(_ url: String) -> String {
        guard let h = URL(string: url)?.host else { return "" }
        let host = h.hasPrefix("www.") ? String(h.dropFirst(4)) : h
        let parts = host.split(separator: ".").map(String.init)
        guard parts.count >= 2, Int(parts[parts.count - 1]) == nil else { return host }
        let i = parts.count >= 3 && suffixSecond.contains(parts[parts.count - 2]) && parts[parts.count - 1].count == 2 ? parts.count - 3 : parts.count - 2
        return parts[i]
    }

    /// The label a link row shows: the link's own, else the site's name ("Stripe").
    static func rowLabel(_ line: LinkLine) -> String {
        if !line.label.isEmpty { return line.label }
        let site = siteOf(line.url)
        guard let f = site.first, f.isLetter, !site.contains(".") else { return site.isEmpty ? linkPlace(line.url) : site }
        return f.uppercased() + site.dropFirst()
    }

    enum Callout: String { case note, tip, important, warning, caution }

    /// A quote's callout kind (its first line is "[!WARNING]" etc.) and the text after it, or nil.
    static func calloutOf(_ text: String) -> (kind: Callout, rest: String)? {
        let t = String(text.drop { $0 == " " || $0 == "\n" || $0 == "\t" })
        guard let g = groups(alert, t), let kind = Callout(rawValue: g[1].lowercased()) else { return nil }
        return (kind, String(t.dropFirst(g[0].count)).trimmingCharacters(in: .whitespacesAndNewlines))
    }

    /// The message a card's form sends: one "label: value" line per field (several lines indented below the label).
    static func fieldsReply(_ labels: [String], _ values: [String]) -> String {
        labels.enumerated().map { i, label in
            let v = (i < values.count ? values[i] : "").trimmingCharacters(in: .whitespacesAndNewlines)
            if v.isEmpty { return "\(label): (left empty)" }
            if v.contains("\n") { return "\(label):\n" + v.split(separator: "\n", omittingEmptySubsequences: false).map { "  \($0)" }.joined(separator: "\n") }
            return "\(label): \(v)"
        }.joined(separator: "\n")
    }

    /// The first field without a value (the one that takes the focus when the card comes in), nil when all have one.
    static func firstEmptyField(_ values: [String]) -> Int? {
        values.firstIndex { $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    }

    /// Where ↵ in field `i` goes (web Dock.tsx `onEnter`): the next empty field after it, else the next one; after the
    /// last one a card without options sends the form (`send`), one with options leaves the keyboard (`done`).
    enum AfterField: Equatable { case field(Int), send, done }
    static func afterField(_ i: Int, values: [String], hasOptions: Bool) -> AfterField {
        if let next = values.indices.first(where: { $0 > i && values[$0].trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }) { return .field(next) }
        if i + 1 < values.count { return .field(i + 1) }
        return hasOptions ? .done : .send
    }

    /// The first empty field takes the keyboard when the card comes in, but never while the person types elsewhere.
    static func autofocusField(_ values: [String], typing: Bool) -> Int? {
        typing ? nil : firstEmptyField(values)
    }

    /// An option's reply with the form's filled values in front (web/cardparts.ts `replyWithFields`): a pick on a card
    /// with fields sends what was typed in them too.
    static func replyWithFields(_ labels: [String], _ values: [String], _ reply: String) -> String {
        let filled = labels.indices.filter { i in !(i < values.count ? values[i] : "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        guard !filled.isEmpty else { return reply }
        return fieldsReply(filled.map { labels[$0] }, filled.map { values[$0] }) + "\n" + reply
    }

    private static let quotePrefix = try! NSRegularExpression(pattern: "^(?:>\\s*)+")
    private static let listPrefix = try! NSRegularExpression(pattern: "^(?:[-*+•]|\\d{1,3}[.)])\\s+")

    private static func trimSlash(_ url: String) -> String {
        url.hasSuffix("/") ? String(url.dropLast()) : url
    }

    /// URLs already shown as link rows in a card's markdown (trailing slash stripped), so LinkChips does not repeat them.
    static func linkRowUrls(_ texts: [String?]) -> Set<String> {
        var out: Set<String> = []
        for t in texts {
            guard let t, !t.isEmpty else { continue }
            var fence = false
            for raw in t.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n") {
                let s = raw.trimmingCharacters(in: .whitespaces)
                if s.hasPrefix("```") || s.hasPrefix("~~~") { fence.toggle(); continue }
                if fence { continue }
                var line = quotePrefix.stringByReplacingMatches(in: s, range: NSRange(s.startIndex..., in: s), withTemplate: "")
                line = listPrefix.stringByReplacingMatches(in: line, range: NSRange(line.startIndex..., in: line), withTemplate: "")
                if let row = linkLine(line) { out.insert(trimSlash(row.url)) }
            }
        }
        return out
    }

    /// Links not already shown as link rows in the card's own text.
    static func extraLinks(_ links: [LinkItem], in texts: [String?]) -> [LinkItem] {
        guard !links.isEmpty else { return links }
        let shown = linkRowUrls(texts)
        return shown.isEmpty ? links : links.filter { !shown.contains(trimSlash($0.url)) }
    }
}
