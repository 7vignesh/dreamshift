import Foundation

/// The text of a CSV file picked for the to-do import (TodoSettings), the rule of web/csvtext.ts with the cases of
/// web/csvtext.cases.json (CsvTextTests; Android's CsvText.kt runs them too). A byte order mark decides first (UTF-8,
/// or UTF-16 as Excel's "Unicode Text" writes it). Without one, valid UTF-8 is UTF-8 and anything else is
/// Windows-1252: Excel on Windows saves "CSV (Comma delimited)" in the system's code page. Excel on a Japanese, Chinese
/// or Korean Windows saves in that region's code page instead: when the person's languages ask for one of them, it is
/// tried before Windows-1252 (.claude/rules/todos-issues.md).
enum CsvText {
    /// A language's code page (Windows' own) and the letters its text has.
    private struct Regional {
        var lang: String
        var encoding: CFStringEncodings
        var letters: String
    }

    private static let regionals = [
        Regional(lang: "^ja(-|$)", encoding: .dosJapanese, letters: "[\\p{Han}\\p{Hiragana}\\p{Katakana}]"),
        Regional(lang: "^ko(-|$)", encoding: .dosKorean, letters: "\\p{Hangul}"),
        Regional(lang: "^zh-(hant|tw|hk|mo)(-|$)", encoding: .dosChineseTrad, letters: "\\p{Han}"),
        Regional(lang: "^zh(-|$)", encoding: .GB_18030_2000, letters: "\\p{Han}"),
    ]

    /// A CJK letter: the scripts, and the long vowel mark ー inside katakana words (as web/csvtext.ts).
    private static let cjkLetter = try! NSRegularExpression(pattern: "^[\\p{Han}\\p{Hiragana}\\p{Katakana}\\p{Hangul}\\u30fc]$")

    private static func has(_ pattern: String, _ s: String, options: NSRegularExpression.Options = []) -> Bool {
        guard let re = try? NSRegularExpression(pattern: pattern, options: options) else { return false }
        return re.firstMatch(in: s, range: NSRange(s.startIndex..., in: s)) != nil
    }

    /// Whether the CJK letters stand in words: at least half of them next to another one. A Windows-1252 file often
    /// decodes without an error in these code pages too, but then each accented letter turns into one CJK letter
    /// between Latin ones ("Äpfel" as "훡fel").
    private static func inWords(_ text: String) -> Bool {
        let marks = text.unicodeScalars.map { s -> Bool in
            let one = String(s)
            return cjkLetter.firstMatch(in: one, range: NSRange(one.startIndex..., in: one)) != nil
        }
        var letters = 0
        var joined = 0
        for (i, isLetter) in marks.enumerated() where isLetter {
            letters += 1
            if (i > 0 && marks[i - 1]) || (i + 1 < marks.count && marks[i + 1]) { joined += 1 }
        }
        return letters > 0 && joined * 2 >= letters
    }

    /// GB18030 reads nearly any byte pair as a hanzi. Chinese text is mostly in its GB2312 block (both bytes 0xA1 and
    /// up); a Latin text's accented letters are followed by ASCII.
    private static func mostlyGb2312(_ b: [UInt8]) -> Bool {
        var pairs = 0
        var gb = 0
        var i = 0
        while i < b.count {
            if b[i] >= 0x80 {
                pairs += 1
                if b[i] >= 0xA1, i + 1 < b.count, b[i + 1] >= 0xA1 { gb += 1 }
                i += 1
            }
            i += 1
        }
        return pairs > 0 && gb * 5 >= pairs * 4
    }

    private static func regional(_ data: Data, _ languages: [String]) -> String? {
        var tried = Set<String>()
        for l in languages {
            guard let r = regionals.first(where: { has($0.lang, l, options: .caseInsensitive) }), tried.insert(r.lang).inserted else { continue }
            let encoding = String.Encoding(rawValue: CFStringConvertEncodingToNSStringEncoding(CFStringEncoding(r.encoding.rawValue)))
            guard let text = String(data: data, encoding: encoding), !text.contains("\u{FFFD}"),
                  has(r.letters, text), inWords(text) else { continue }
            if r.encoding == .GB_18030_2000, !mostlyGb2312([UInt8](data)) { continue }
            return text
        }
        return nil
    }

    static func decode(_ data: Data, languages: [String] = Locale.preferredLanguages) -> String {
        let b = [UInt8](data)
        if b.starts(with: [0xFF, 0xFE]) { return String(data: data.dropFirst(2), encoding: .utf16LittleEndian) ?? "" }
        if b.starts(with: [0xFE, 0xFF]) { return String(data: data.dropFirst(2), encoding: .utf16BigEndian) ?? "" }
        let body = b.starts(with: [0xEF, 0xBB, 0xBF]) ? data.dropFirst(3) : data
        if let s = String(data: body, encoding: .utf8) { return s }
        if let s = regional(data, languages) { return s }
        // Latin-1 only if Foundation refuses one of Windows-1252's five unused bytes.
        return String(data: data, encoding: .windowsCP1252) ?? String(data: data, encoding: .isoLatin1) ?? ""
    }
}
