import Foundation

/// A Linear (or similar) issue key at the start or end of a task title ("LIN-39: rebase …", "Fix login (LIN-12)"):
/// the task list shows it as a badge next to the folder, not in the title. Same rules as web/issuekey.ts.
enum IssueKey {
    private static let key = "[A-Z][A-Z0-9]{1,6}-\\d{1,6}"
    private static let lead = try! NSRegularExpression(pattern: "^\\s*(?:\\[(\(key))\\]\\s*[:–—-]?|(\(key))\\s*[:–—-]?)\\s+(?=\\S)")
    private static let trail = try! NSRegularExpression(pattern: "\\s*(?:\\((\(key))\\)|\\[(\(key))\\])\\s*$")

    static func split(_ title: String) -> (title: String, key: String?) {
        let ns = title as NSString
        let all = NSRange(location: 0, length: ns.length)
        if let m = lead.firstMatch(in: title, range: all) {
            let r = m.range(at: 1).location != NSNotFound ? m.range(at: 1) : m.range(at: 2)
            return (ns.substring(from: m.range.upperBound), ns.substring(with: r))
        }
        if let m = trail.firstMatch(in: title, range: all), m.range.location > 0 {
            let r = m.range(at: 1).location != NSNotFound ? m.range(at: 1) : m.range(at: 2)
            return (ns.substring(to: m.range.location), ns.substring(with: r))
        }
        return (title, nil)
    }
}
