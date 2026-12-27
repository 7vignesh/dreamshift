import Foundation

/// Typed text as the app reads it (web/textin.ts, the same rule and cases: web/textin.cases.json, TextInTests). A
/// Chinese, Japanese or Korean keyboard types full-width signs, its own list comma and full stop (、。) and the long
/// vowel mark ー on the minus key. What the person wrote is kept and shown as typed; only a copy is made plain where the
/// app understands text (a command, a number, a trigger).
enum TextIn {
    /// The ASCII form for parsing only: NFKC, then 、 as ",", 。 as "." and ー between two ASCII signs as "-".
    static func plain(_ s: String) -> String {
        s.precomposedStringWithCompatibilityMapping
            .replacingOccurrences(of: "、", with: ",")
            .replacingOccurrences(of: "。", with: ".")
            .replacingOccurrences(of: "(?<=[!-~])ー(?=[!-~])", with: "-", options: .regularExpression)
    }

    /// A number typed in a field ("80", "８０", "１２．５"); nil when it is no plain decimal number.
    static func parseNumber(_ s: String) -> Double? {
        let t = plain(s).trimmingCharacters(in: .whitespacesAndNewlines)
        guard t.range(of: "^[+-]?([0-9]+(\\.[0-9]*)?|\\.[0-9]+)$", options: .regularExpression) != nil else { return nil }
        return Double(t)
    }
}
