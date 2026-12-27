import SwiftUI

/// Rows with icon columns, the web's "less text" lists (web/Logins.tsx, Secrets.tsx, TaskPages.tsx Scheduled, Mac.tsx,
/// Places.tsx, PasswordVaults.tsx, Passwords.tsx): the name on the left (with the account's email, or a red line only
/// when something is wrong), on the right fixed-width columns of icons and small numbers, so every row lines up. The
/// words the web puts in a tooltip come up on a long press (a small popover) and are what VoiceOver reads.
/// Android has the same pieces in ui/IconCells.kt.
enum IconCol {
    /// One column's width and height.
    static let side: CGFloat = 26
    /// A number with its icon (CPU, memory, chats, a vault's counts).
    static let num: CGFloat = 42

    /// How long ago, short ("2 hr. ago"): a last run.
    static func ago(_ ms: Double) -> String {
        let f = RelativeDateTimeFormatter()
        f.locale = L10n.shared.locale
        f.unitsStyle = .short
        return f.localizedString(for: Date(timeIntervalSince1970: ms / 1000), relativeTo: Date())
    }
    /// How long since, as a span ("3 hours"): connected for.
    static func span(_ ms: Double) -> String {
        let f = DateComponentsFormatter()
        var cal = Calendar.current
        cal.locale = L10n.shared.locale
        f.calendar = cal
        f.unitsStyle = .full
        f.maximumUnitCount = 1
        f.allowedUnits = [.day, .hour, .minute]
        return f.string(from: max(60, Date().timeIntervalSince1970 - ms / 1000)) ?? ""
    }
}

enum IconTone { case plain, ok, bad, warn, faint, on }

extension IconTone {
    var color: Color {
        switch self {
        case .plain: return Palette.inkMuted
        case .ok: return Palette.live
        case .bad: return Palette.danger
        case .warn: return .orange
        case .faint: return Palette.inkFaint.opacity(0.7)
        case .on: return Palette.ink
        }
    }
}

/// A level's sign (Fills at once, Asks you, Never for agents), the same on every list: a bolt, a fingerprint, an eye
/// struck through. Its menu or the long press spells it out.
enum LevelIcon {
    static func of(_ level: String?) -> String {
        switch level {
        case "approval", "request", "item": return "touchid"
        case "never": return "eye.slash"
        default: return "bolt"
        }
    }
}

/// Shows its words in a small popover on a long press (the web's tooltip), without taking the row's tap.
private struct TipOnHold: ViewModifier {
    let tip: String?
    @State private var shown = false
    func body(content: Content) -> some View {
        if let tip, !tip.isEmpty {
            content
                .contentShape(Rectangle())
                .simultaneousGesture(LongPressGesture(minimumDuration: 0.35).onEnded { _ in
                    Haptics.light()
                    shown = true
                })
                .popover(isPresented: $shown) {
                    Text(tip).font(.footnote).multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
                        .padding(.horizontal, 12).padding(.vertical, 8).frame(maxWidth: 280, alignment: .leading)
                        .presentationCompactAdaptation(.popover)
                }
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(tip)
        } else {
            content.accessibilityHidden(true)
        }
    }
}

extension View {
    /// The web's tooltip on a phone: a long press shows `tip` in a small popover; VoiceOver reads it.
    func tipOnHold(_ tip: String?) -> some View { modifier(TipOnHold(tip: tip)) }
}

/// One fixed-width icon column. Empty (`symbol` nil) it keeps its room, so the columns of all rows line up.
struct IconCell: View {
    var symbol: String?
    var tip: String? = nil
    var tone: IconTone = .plain
    var width: CGFloat = IconCol.side

    var body: some View {
        Group {
            if let symbol { Image(systemName: symbol).font(.system(size: 14, weight: .regular)).foregroundStyle(tone.color) } else { Color.clear }
        }
        .frame(width: width, height: IconCol.side)
        .tipOnHold(symbol == nil ? nil : tip)
    }
}

/// A count with its icon, right-aligned in its column; 0 or nil keeps the room and shows nothing.
struct NumCell: View {
    var n: Int?
    var symbol: String
    var tip: String
    var width: CGFloat = IconCol.num
    /// Text instead of the bare number ("41 GB", "12%").
    var text: String? = nil

    var body: some View {
        Group {
            if let n, n > 0 || text != nil {
                HStack(spacing: 2) {
                    Text(text ?? "\(n)").font(.caption.monospacedDigit()).foregroundStyle(Palette.inkMuted).lineLimit(1)
                    Image(systemName: symbol).font(.system(size: 11)).foregroundStyle(Palette.inkFaint)
                }
            } else { Color.clear }
        }
        .frame(width: width, height: IconCol.side, alignment: .trailing)
        .tipOnHold(n == nil || (n == 0 && text == nil) ? nil : tip)
    }
}

/// The name column: the name on one line and, under it, only the account's email or what is wrong (red).
struct IconColWho: View {
    var name: String
    var sub: String? = nil
    var bad = false
    var mono = false

    var body: some View {
        VStack(alignment: .leading, spacing: 1) {
            Text(name).font(mono ? .subheadline.monospaced() : .subheadline.weight(.medium)).foregroundStyle(Palette.ink).lineLimit(1).truncationMode(.tail)
            if let sub, !sub.isEmpty {
                Text(sub).font(.caption).foregroundStyle(bad ? Palette.danger : Palette.inkMuted).lineLimit(bad ? 2 : 1)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// A connector's or key's level as a button: its icon and a small chevron; the menu names each level and says what it
/// means (web `logins-level` with its dropdown). Levels it cannot have stay in the menu, off, with the reason.
struct LevelMenu: View {
    struct Choice: Identifiable { var id: String; var label: String; var tip: String; var can: Bool }
    var now: String
    var choices: [Choice]
    var busy = false
    var extra: (label: String, symbol: String, action: () -> Void)? = nil
    var pick: (String) -> Void

    var body: some View {
        Menu {
            ForEach(choices) { c in
                Toggle(isOn: Binding(get: { c.id == now }, set: { on in if on, c.id != now { pick(c.id) } })) {
                    Label { Text(c.label); Text(c.tip) } icon: { Image(systemName: LevelIcon.of(c.id)) }
                }
                .disabled(!c.can || busy)
            }
            if let extra { Button(extra.label, systemImage: extra.symbol, action: extra.action) }
        } label: {
            HStack(spacing: 1) {
                Image(systemName: LevelIcon.of(now)).font(.system(size: 14))
                Image(systemName: "chevron.down").font(.system(size: 8, weight: .semibold)).opacity(0.6)
            }
            .foregroundStyle(now == "never" ? Palette.inkFaint : Palette.inkMuted)
            .frame(width: 36, height: IconCol.side)
            .contentShape(Rectangle())
        }
        .buttonStyle(.borderless)
        .accessibilityLabel(tr("Level: {level}", ["level": choices.first { $0.id == now }?.label ?? ""]))
    }
}

/// A computer's platform as an icon (web `PLATFORM_ICON`): a Mac, a Windows PC, a Linux computer.
enum PlatformIcon {
    static func of(_ platform: String?) -> String {
        switch platform {
        case "windows": return "pc"
        case "linux": return "desktopcomputer"
        default: return "applelogo"
        }
    }
}

extension PlaceItem {
    /// The place's kind icon, as Settings › Environments draws it (EnvDeviceLabel; web Places.tsx placeIcon): SSH a
    /// terminal, a linked computer (or this computer when Dreamshift is no server) a laptop, a server the rack; Auto
    /// the sparkles.
    var symbol: String {
        if isAuto { return "sparkles" }
        if let ssh, !ssh.isEmpty { return "terminal" }
        if mac == true || (id == "mac" && !Host.isServer) { return "laptopcomputer" }
        return "server.rack"
    }
}

/// A place to run on (web Places.tsx): its name, under it only what is wrong (not reachable, red); on the right its
/// free memory and its chats as small numbers (Auto: a sparkle, it picks per chat), their words on a long press.
struct PlaceRowLabel: View {
    let place: PlaceItem
    var body: some View {
        let s = place.status
        HStack(spacing: 6) {
            // Its kind, red while it is not reachable.
            Image(systemName: place.symbol).foregroundStyle(s?.ok == false && !place.isAuto ? Palette.danger : Palette.inkMuted)
                .frame(width: 24).accessibilityHidden(true)
            IconColWho(name: place.name, sub: s?.ok == false ? (s?.error ?? tr("Not reachable")) : nil, bad: true)
            if place.isAuto {
                IconCell(symbol: "sparkles", tip: tr("Picks per chat"), width: 52)
            } else if let mb = s?.memAvailableMb, s?.ok == true {
                NumCell(n: Int((mb / 1024).rounded()), symbol: "memorychip", tip: tr("{n} GB free", ["n": String(format: "%.1f", mb / 1024)]), width: 52, text: tr("{n} GB", ["n": Int((mb / 1024).rounded())]))
            } else {
                NumCell(n: nil, symbol: "memorychip", tip: "", width: 52)
            }
            if !place.isAuto, s?.ok == true, let n = place.tasks {
                NumCell(n: n, symbol: "bubble.left", tip: plural("1 chat", "{n} chats", n), width: 34, text: "\(n)")
            } else {
                NumCell(n: nil, symbol: "bubble.left", tip: "", width: 34)
            }
        }
    }
}
