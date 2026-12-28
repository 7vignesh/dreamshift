import Foundation

/// One search rule for every list in Dreamshift (docs/search.md), the port of web/search.ts and its fold (kit/lib/fold.mjs): fold, terms, matches, score
/// and highlight. SearchMatchTests runs every case of web/search.cases.json, the same cases the web and Android run;
/// change the three together. Offsets are UTF-16 units, like the web's and Android's.
enum SearchMatch {
    /// The folded text as UTF-16 units and, for every unit, where its original character starts and ends (UTF-16).
    struct FoldMap {
        var text: [UInt16] = []
        var from: [Int] = []
        var to: [Int] = []
    }

    /// Letters that do not come apart under NFD, the final sigma, the apostrophes ’ and ʼ, and Lao and Thai letters also typed as two (kit/lib/fold.mjs SPECIAL).
    private static let special: [UInt32: String] = [
        0xDF: "ss", 0x1E9E: "ss", 0xE6: "ae", 0xC6: "ae", 0x153: "oe", 0x152: "oe", 0xF8: "o", 0xD8: "o", 0x142: "l", 0x141: "l",
        0x111: "d", 0x110: "d", 0xF0: "d", 0xD0: "d", 0xFE: "th", 0xDE: "th", 0x131: "i", 0x130: "i", 0x3C2: "\u{3C3}",
        0x2019: "'", 0x2BC: "'",
        0xEB3: "\u{ECD}\u{EB2}", 0xEDC: "\u{EAB}\u{E99}", 0xEDD: "\u{EAB}\u{EA1}", 0xE33: "\u{E4D}\u{E32}",
    ]

    /// Lao and Thai "am" with a tone mark: the tone before the ring (kit/lib/fold.mjs toneFirst).
    private static func toneFirst(_ s: String) -> [Unicode.Scalar] {
        var u = Array(s.unicodeScalars)
        for i in u.indices.dropLast(2) where u[i].value == 0xE4D || u[i].value == 0xECD {
            let tone = u[i + 1].value, next = u[i + 2].value
            if (0xE48...0xE4B).contains(tone) || (0xEC8...0xECB).contains(tone), next == 0xE32 || next == 0xEB2 { u.swapAt(i, i + 1) }
        }
        return u
    }

    /// The combining accents NFD splits off Latin, Greek and Cyrillic letters; only these are dropped.
    private static func isAccent(_ u: UInt32) -> Bool { u >= 0x300 && u <= 0x36F }

    /// Whitespace, the same list on every platform (kit/lib/fold.mjs isSpace).
    static func isSpace(_ u: UInt32) -> Bool {
        u == 0x20 || (0x09...0x0D).contains(u) || u == 0x85 || u == 0xA0 || u == 0x1680 || (0x2000...0x200A).contains(u)
            || u == 0x2028 || u == 0x2029 || u == 0x202F || u == 0x205F || u == 0x3000 || u == 0xFEFF
    }

    /// Quote marks that make a phrase: " and the ones a phone keyboard types (“ ” „).
    private static func isQuote(_ u: UInt16) -> Bool { u == 0x22 || u == 0x201C || u == 0x201D || u == 0x201E }

    private static func string(_ scalars: [Unicode.Scalar]) -> String {
        var v = String.UnicodeScalarView()
        v.append(contentsOf: scalars)
        return String(v)
    }

    /// One character (a code point, or a half-width katakana with its voicing mark) folded (kit/lib/fold.mjs foldChar):
    /// compatibility forms as their plain letter (NFKD/NFKC), accents off, special letters spelled out, lower case.
    private static func foldPiece(_ piece: [Unicode.Scalar]) -> String {
        let s = piece[0]
        if piece.count == 1, let sp = special[s.value] { return sp }
        if isSpace(s.value) { return " " }
        let one = string(piece)
        // Hangul compatibility jamo (what a Korean keyboard types alone) stay: NFKC would make them conjoining jamo.
        if (0x3131...0x318E).contains(s.value) { return one }
        let d = Array(one.decomposedStringWithCompatibilityMapping.unicodeScalars)
        let bare = d.filter { !isAccent($0.value) }
        // Without an accent, the composed form: a kana keeps its voicing mark, a Hangul syllable its jamo. Foundation's
        // NFKC leaves a half-width voicing mark apart (ｶﾞ → カ + U+3099), so compose once more (ガ, like the web's).
        let base = bare.count == d.count
            ? Array(one.precomposedStringWithCompatibilityMapping.precomposedStringWithCanonicalMapping.unicodeScalars) : bare
        var out = ""
        for c in base {
            if let sp = special[c.value] { out += sp } else { out += string([c]).lowercased() }
        }
        return out
    }

    /// `fold` with the way back to the original (kit/lib/fold.mjs foldMap).
    static func foldMap(_ s: String, collapseSpaces: Bool = false) -> FoldMap {
        var m = FoldMap()
        var i = 0
        var scalars = toneFirst(s).makeIterator()
        var next = scalars.next()
        while let sc = next {
            var cp = sc.value
            var end = i + sc.utf16.count
            next = scalars.next()
            // Unicode Hangul composition (L + V, then LV + T), retaining the original jamo span.
            if (0x1100...0x1112).contains(cp), let v = next, (0x1161...0x1175).contains(v.value) {
                cp = 0xAC00 + ((cp - 0x1100) * 21 + v.value - 0x1161) * 28
                end += v.utf16.count
                next = scalars.next()
            }
            if (0xAC00...0xD7A3).contains(cp), (cp - 0xAC00) % 28 == 0,
               let t = next, (0x11A8...0x11C2).contains(t.value) {
                cp += t.value - 0x11A7
                end += t.utf16.count
                next = scalars.next()
            }
            // A half-width katakana and its half-width voicing mark (ｶﾞ, ﾊﾟ) are one letter (ガ, パ).
            var piece = [Unicode.Scalar(cp)!]
            if (0xFF66...0xFF9D).contains(cp), let mark = next, mark.value == 0xFF9E || mark.value == 0xFF9F {
                piece.append(mark)
                end += mark.utf16.count
                next = scalars.next()
            }
            let out = foldPiece(piece)
            if out.isEmpty {
                // A lone accent: it belongs to the letter before it.
                if let last = m.from.last {
                    var k = m.from.count - 1
                    while k >= 0 && m.from[k] == last {
                        m.to[k] = end
                        k -= 1
                    }
                }
            } else if collapseSpaces && out == " " && m.text.last == 0x20 {
                m.to[m.to.count - 1] = end
            } else {
                for u in out.utf16 {
                    m.text.append(u)
                    m.from.append(i)
                    m.to.append(end)
                }
            }
            i = end
        }
        return m
    }

    /// Case- and accent-insensitive form (kit/lib/fold.mjs fold).
    static func fold(_ s: String) -> String { String(decoding: foldMap(s).text, as: UTF16.self) }

    private static func units(_ s: String) -> [UInt16] { foldMap(s).text }

    /// The query's terms as folded UTF-16 units: split on spaces, a quoted phrase is one term.
    private static func termUnits(_ q: String) -> [[UInt16]] {
        let f = units(q)
        var out: [[UInt16]] = []
        var i = 0
        while i < f.count {
            let c = f[i]
            if c == 0x20 {
                i += 1
                continue
            }
            if isQuote(c) {
                var j = i + 1
                while j < f.count && !isQuote(f[j]) { j += 1 }
                let words = f[(i + 1)..<j].split(separator: 0x20).map { Array($0) }
                let phrase = Array(words.joined(separator: [0x20]))
                if !phrase.isEmpty { out.append(phrase) }
                i = j + 1
                continue
            }
            var j = i
            while j < f.count && f[j] != 0x20 && !isQuote(f[j]) { j += 1 }
            out.append(Array(f[i..<j]))
            i = j
        }
        return out
    }

    /// The query's terms, folded: split on whitespace; a "quoted phrase" (also “…” or „…“) is one term.
    static func terms(_ q: String) -> [String] { termUnits(q).map { String(decoding: $0, as: UTF16.self) } }

    /// Where `n` is in `h` from `start` on, or nil.
    private static func index(of n: [UInt16], in h: [UInt16], from start: Int = 0) -> Int? {
        if n.isEmpty || n.count > h.count { return nil }
        var i = max(0, start)
        while i + n.count <= h.count {
            var k = 0
            while k < n.count && h[i + k] == n[k] { k += 1 }
            if k == n.count { return i }
            i += 1
        }
        return nil
    }

    private static func has(_ h: [UInt16], _ n: [UInt16]) -> Bool { index(of: n, in: h) != nil }

    /// A letter or digit (one UTF-16 unit; half of a surrogate pair is neither).
    private static func isWordUnit(_ u: UInt16) -> Bool {
        guard let s = Unicode.Scalar(u) else { return false }
        switch s.properties.generalCategory {
        case .uppercaseLetter, .lowercaseLetter, .titlecaseLetter, .modifierLetter, .otherLetter, .decimalNumber: return true
        default: return false
        }
    }

    /// Whether `term` occurs in `text` where a word starts.
    private static func startsWord(_ text: [UInt16], _ term: [UInt16]) -> Bool {
        var at = index(of: term, in: text)
        while let i = at {
            if i == 0 || !isWordUnit(text[i - 1]) { return true }
            at = index(of: term, in: text, from: i + 1)
        }
        return false
    }

    /// Whether every term of `q` is in at least one of the fields, in any order. An empty query matches everything.
    static func matches(_ fields: [String?], _ q: String) -> Bool {
        let t = termUnits(q)
        if t.isEmpty { return true }
        let fs = fields.map { foldMap($0 ?? "", collapseSpaces: true).text }
        return t.allSatisfy { w in fs.contains { has($0, w) } }
    }

    static func matches(_ field: String, _ q: String) -> Bool { matches([field], q) }

    /// How well a row matches, lower is better; nil when it does not (web/search.ts score): 0 the first field is the
    /// query, 1 it starts with it, 2 every term starts a word of the first field, 3 every term is in the first field,
    /// 4 every term starts a word of some field, 5 found anywhere. An empty query scores 0.
    static func score(_ fields: [String?], _ q: String) -> Int? {
        let t = termUnits(q)
        if t.isEmpty { return 0 }
        let fs = fields.map { foldMap($0 ?? "", collapseSpaces: true).text }
        if !t.allSatisfy({ w in fs.contains { has($0, w) } }) { return nil }
        let first = fs.first ?? []
        let whole = Array(t.joined(separator: [0x20]))
        let flat = Array(first.split(separator: 0x20).map { Array($0) }.joined(separator: [0x20]))
        if flat == whole { return 0 }
        if flat.count >= whole.count && Array(flat[0..<whole.count]) == whole { return 1 }
        if t.allSatisfy({ startsWord(first, $0) }) { return 2 }
        if t.allSatisfy({ has(first, $0) }) { return 3 }
        if t.allSatisfy({ w in fs.contains { startsWord($0, w) } }) { return 4 }
        return 5
    }

    static func score(_ field: String, _ q: String) -> Int? { score([field], q) }

    /// Where the terms of `q` are in `text`: merged ranges of UTF-16 offsets in the original text, in order.
    static func highlight(_ text: String, _ q: String) -> [Range<Int>] {
        let t = termUnits(q)
        if t.isEmpty || text.isEmpty { return [] }
        let m = foldMap(text, collapseSpaces: true)
        var found: [Range<Int>] = []
        for w in t {
            var at = index(of: w, in: m.text)
            while let i = at {
                found.append(m.from[i]..<m.to[i + w.count - 1])
                at = index(of: w, in: m.text, from: i + w.count)
            }
        }
        found.sort { $0.lowerBound != $1.lowerBound ? $0.lowerBound < $1.lowerBound : $0.upperBound < $1.upperBound }
        var out: [Range<Int>] = []
        for r in found {
            if let last = out.last, r.lowerBound <= last.upperBound {
                out[out.count - 1] = last.lowerBound..<max(last.upperBound, r.upperBound)
            } else {
                out.append(r)
            }
        }
        return out
    }

    /// The rows that match, in their own order (chats, to-dos, the archive).
    static func filter<T>(_ items: [T], _ q: String, fields: (T) -> [String?]) -> [T] {
        if termUnits(q).isEmpty { return items }
        return items.filter { matches(fields($0), q) }
    }

    /// The rows that match, best first; equal scores keep their order (pickers).
    static func rank<T>(_ items: [T], _ q: String, fields: (T) -> [String?]) -> [T] {
        if termUnits(q).isEmpty { return items }
        var scored: [(item: T, score: Int, at: Int)] = []
        for (i, it) in items.enumerated() {
            if let s = score(fields(it), q) { scored.append((it, s, i)) }
        }
        return scored.sorted { $0.score != $1.score ? $0.score < $1.score : $0.at < $1.at }.map { $0.item }
    }

    // MARK: Pull requests

    /// A search that names one pull request (web/prs.ts `prQuery`): "123", "#123", "repo#123", "owner/repo#123" or the
    /// PR's link. The chat lists find a chat by the PRs its chat names (`TaskItem.prs`, "owner/repo#123" in lower case)
    /// as well as by its words, like the web's sidebar search. The `pr` cases of web/search.cases.json.
    struct PrQuery: Equatable { var num: Int; var repo: String?; var name: String? }

    private static let prURL = try! NSRegularExpression(pattern: #"https?://github\.com/([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]+)/pull/([0-9]+)"#, options: [.caseInsensitive])
    private static let prRef = try! NSRegularExpression(pattern: #"^(?:(?:([A-Za-z0-9_.-]+)/)?([A-Za-z0-9_.-]+))?#([0-9]{1,7})$"#)
    private static let prNum = try! NSRegularExpression(pattern: #"^([0-9]{1,7})$"#)

    static func prQuery(_ q: String) -> PrQuery? {
        let s = q.trimmingCharacters(in: .whitespacesAndNewlines)
        let ns = s as NSString
        let all = NSRange(location: 0, length: ns.length)
        func group(_ m: NSTextCheckingResult, _ i: Int) -> String? {
            let r = m.range(at: i)
            return r.location == NSNotFound ? nil : ns.substring(with: r)
        }
        if let m = prURL.firstMatch(in: s, range: all) {
            guard let num = Int(group(m, 3) ?? "") else { return nil }
            return PrQuery(num: num, repo: "\(group(m, 1) ?? "")/\(group(m, 2) ?? "")".lowercased(), name: nil)
        }
        if let m = prRef.firstMatch(in: s, range: all), let num = Int(group(m, 3) ?? "") {
            let owner = group(m, 1).flatMap { $0.isEmpty ? nil : $0 }, name = group(m, 2).flatMap { $0.isEmpty ? nil : $0 }
            if let owner, let name { return PrQuery(num: num, repo: "\(owner)/\(name)".lowercased(), name: nil) }
            return PrQuery(num: num, repo: nil, name: name?.lowercased())
        }
        if let m = prNum.firstMatch(in: s, range: all), let num = Int(group(m, 1) ?? "") { return PrQuery(num: num, repo: nil, name: nil) }
        return nil
    }

    /// Whether one of the chat's PRs is the one searched for (web/prs.ts `hasPr`).
    static func hasPr(_ prs: [String]?, _ q: PrQuery) -> Bool {
        (prs ?? []).contains { p in
            guard let at = p.lastIndex(of: "#"), Int(p[p.index(after: at)...]) == q.num else { return false }
            let repo = String(p[..<at])
            if let r = q.repo { return repo == r }
            if let n = q.name { return repo.hasSuffix("/" + n) }
            return true
        }
    }

    /// A chat found by the search text: by its words (`fields`) or, for a text that names a PR, by its PRs.
    static func chatHit(_ fields: [String?], prs: [String]?, _ q: String) -> Bool {
        if matches(fields, q) { return true }
        guard let pr = prQuery(q) else { return false }
        return hasPr(prs, pr)
    }
}
