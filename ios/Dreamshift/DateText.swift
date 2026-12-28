import Foundation

/// Every day and date the app writes, in the app's language (L10n.shared.locale): the day and month ("24 Dec", German
/// "24. Dez.", French "24 déc.", Spanish "24 dic"), the short weekday, and the rule for a time that may lie weeks back
/// or ahead. One place instead of a format per screen. Tested (DateTextTests); Android's DateText.kt keeps the same rules.
enum DateText {
    /// Formatters by locale, zone and template: making one per row on every redraw is slow.
    private static var formatters: [String: DateFormatter] = [:]
    private static let lock = NSLock()

    private static func string(_ d: Date, template: String, locale: Locale) -> String {
        // The zone the day rules count in (Calendar.current: TodoRules, stamp), so a time and its day never disagree.
        let zone = Calendar.current.timeZone
        let key = "\(locale.identifier)|\(zone.identifier)|\(template)"
        lock.lock(); defer { lock.unlock() }
        let f = formatters[key] ?? {
            let f = DateFormatter()
            f.locale = locale
            f.timeZone = zone
            f.setLocalizedDateFormatFromTemplate(template)
            formatters[key] = f
            return f
        }()
        return f.string(from: d)
    }

    /// The day and month ("24 Dec"; German writes the day with a dot, "24. Dez."), with the year when `year`.
    static func day(_ d: Date, year: Bool = false, locale: Locale = L10n.shared.locale) -> String {
        string(d, template: year ? "dMMMyyyy" : "dMMM", locale: locale)
    }

    /// The short weekday ("Tue", "Di.", "mar.", "mar").
    static func weekday(_ d: Date, locale: Locale = L10n.shared.locale) -> String {
        string(d, template: "EEE", locale: locale)
    }

    /// The time on the 24-hour clock ("09:30"), as every language the app speaks writes it.
    static func time(_ d: Date) -> String {
        string(d, template: "HHmm", locale: Locale(identifier: "en_GB"))
    }

    /// "09:30" today, "Tue 09:30" within six days before or after, else the day and time ("24 Dec 09:30", "3 Jan 2027
    /// 09:30" in another year). For a time weeks away (a Bot's next or last run, an old list), where "Tue 09:30" would
    /// read as this week's.
    static func stamp(_ d: Date, now: Date = Date(), locale: Locale = L10n.shared.locale) -> String {
        let cal = Calendar.current
        let days = abs(cal.dateComponents([.day], from: cal.startOfDay(for: now), to: cal.startOfDay(for: d)).day ?? 0)
        if days == 0 { return time(d) }
        if days < 7 { return "\(weekday(d, locale: locale)) \(time(d))" }
        return "\(day(d, year: cal.component(.year, from: d) != cal.component(.year, from: now), locale: locale)) \(time(d))"
    }
}
