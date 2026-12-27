import SwiftUI
import UIKit

/// The chat holds still while the person reads (web/chatscroll.ts has the why): only a chat scrolled to the very
/// bottom follows what comes in; scrolled up even a little, nothing moves, and a pill counts the messages that came in
/// meanwhile. Every case of web/chatscroll.cases.json runs in ChatScrollTests (the web and Android run the same):
/// change them together. Pure, tested.
enum ChatScroll {
    /// The system's scroll to the top (a tap on the status bar, or on the selected tab) is off in the chat: it threw the
    /// chat up to its oldest loaded row, far from the card waiting at the end. The ↓ button goes to the end instead.
    static let scrollsToTop = false

    /// The ↓ button at the right above the reply box: while the chat is scrolled up and no "N new messages" pill
    /// shows (the pill goes to the same place). The web and Android show it the same way (web/chatscroll.ts).
    static func showsJumpDown(atEnd: Bool, newCount: Int) -> Bool {
        !atEnd && newCount == 0
    }

    /// How far from the bottom still counts as at the bottom: rounding only, not a real scroll.
    static let bottomSlack: CGFloat = 4

    static func atBottom(scrollHeight: CGFloat, scrollTop: CGFloat, clientHeight: CGFloat) -> Bool {
        scrollHeight - scrollTop - clientHeight <= bottomSlack
    }

    /// A row the pill counts: what the agent writes, a card, a done report, an error (not tools, status rows or the
    /// person's own messages). The phone listener leaves rewound rows out already.
    static func isNewMessage(_ kind: String) -> Bool {
        kind == "assistant" || kind == "ask" || kind == "done" || kind == "error"
    }

    /// How many messages came in after the first `seen` rows (the count when the person left the bottom; nil: at it).
    static func newSince(_ kinds: [String], seen: Int?) -> Int {
        guard let seen else { return 0 }
        return kinds.dropFirst(max(0, seen)).filter(isNewMessage).count
    }

    static func pillText(_ n: Int) -> String {
        plural("1 new message", "{n} new messages", n)
    }

    /// The person reads the open card at the chat's end: its top is in the upper half of the visible chat, or already
    /// scrolled past (`cardTop` and `sightLine` in the scroll view: the card's top, the top of the reply box). Everything
    /// new comes in above the card, so the chat then keeps the card where it is (the bottom holds still); reading the
    /// messages above a card that only peeks in at the bottom, the top holds still as everywhere else.
    static func readingCard(cardTop: CGFloat, sightLine: CGFloat) -> Bool {
        cardTop < sightLine / 2
    }

    /// Whether the chat reached or left its very bottom (nil: no change). Only a scroll towards older messages leaves
    /// it: a new row makes the content taller for a moment before the chat follows, and counting that as leaving made
    /// the chat stop following and show the pill while the person was at the newest message.
    ///
    /// `byPerson`: the person's finger moves the chat (dragging or its fling). Only the person leaves the bottom: right
    /// after opening, the chat settled a little above its exact end while the rows were still laid out (a scroll by
    /// the app, not the person), counted as scrolled up, and every new message showed the pill instead of following.
    static func bottomChange(wasAt: Bool, isAt: Bool, oldY: CGFloat, newY: CGFloat, byPerson: Bool = true) -> Bool? {
        if isAt { return wasAt ? nil : true }
        return byPerson && newY < oldY - 0.5 ? false : nil
    }

    /// How far the chat scrolls to hold the card the person reads still: as far as the same card moved in the content
    /// (something above it changed). Nil: nothing to do (another card, at the bottom, not reading the card, no move).
    static func cardShift(old: (id: String, y: CGFloat)?, new: (id: String, y: CGFloat)?, reading: Bool, atEnd: Bool) -> CGFloat? {
        guard reading, !atEnd, let old, let new, old.id == new.id else { return nil }
        let d = new.y - old.y
        return abs(d) < 0.5 ? nil : d
    }

    /// A card that just opened while the chat follows the bottom: the scroll position that shows it from its top when
    /// it is taller than the chat (nil: it fits, the bottom stays).
    static func cardTop(offsetTop: CGFloat, height: CGFloat, clientHeight: CGFloat, gap: CGFloat = 12) -> CGFloat? {
        height + gap <= clientHeight ? nil : max(0, offsetTop - gap)
    }
}


/// Where the chat's scroll position sits when sizes change. At the bottom it stays at the bottom (new rows, the
/// keyboard); scrolled up, the top stays, so the text in view never moves (iOS 18: a scroll anchor per role, and the
/// exact bottom from the scroll geometry). iOS 17 keeps the plain bottom anchor; there TaskDetailView reads the bottom
/// from the end row's place.
///
/// Reading the open card at the chat's end (`readingCard`), the card holds still too: everything new (the agent's
/// messages, tool steps, the Working line) comes in above the card, and with the top held it pushed the card's text
/// away under the person's eyes. SwiftUI's bottom anchor for size changes did not hold it (tested in ChatHoldTests),
/// so the chat scrolls by exactly as much as the card moved down in the content (`card`, its place in the content,
/// changes only when something above it changes, never by scrolling). iOS 17's bottom anchor already holds the card.
struct ChatFollow: ViewModifier {
    /// The coordinate space of the chat's content (its VStack).
    static let content = "chatContent"

    struct CardPlace: Equatable {
        var id: String
        var y: CGFloat
    }

    let atEnd: Bool
    var readingCard = false
    var card: CardPlace?
    let changed: (Bool) -> Void

    func body(content: Content) -> some View {
        if #available(iOS 18, *) {
            content.modifier(Follow18(atEnd: atEnd, readingCard: readingCard, card: card, changed: changed))
        } else {
            content.defaultScrollAnchor(.bottom)
        }
    }

    @available(iOS 18, *)
    private struct Follow18: ViewModifier {
        let atEnd: Bool
        let readingCard: Bool
        let card: CardPlace?
        let changed: (Bool) -> Void
        @State private var position = ScrollPosition()
        /// The scroll offset, kept out of view state (it changes every scroll frame).
        @State private var offset = Offset()
        final class Offset { var y: CGFloat = 0; var byPerson = false }
        struct Bottom: Equatable { var at: Bool; var y: CGFloat }

        func body(content: Content) -> some View {
            content
                .scrollPosition($position)
                .defaultScrollAnchor(.bottom, for: .initialOffset)
                .defaultScrollAnchor(.bottom, for: .alignment)
                .defaultScrollAnchor(atEnd ? .bottom : .top, for: .sizeChanges)
                .onScrollGeometryChange(for: Bottom.self, of: { g in
                    Bottom(at: ChatScroll.atBottom(scrollHeight: g.contentSize.height + g.contentInsets.top + g.contentInsets.bottom,
                                                   scrollTop: g.contentOffset.y + g.contentInsets.top,
                                                   clientHeight: g.containerSize.height),
                           y: g.contentOffset.y)
                }, action: { old, new in
                    if let v = ChatScroll.bottomChange(wasAt: old.at, isAt: new.at, oldY: old.y, newY: new.y, byPerson: offset.byPerson) { changed(v) }
                })
                // The person's finger on the chat (dragging, or the fling after it); a scroll by the app is `.animating`.
                .onScrollPhaseChange { _, phase in
                    offset.byPerson = phase == .tracking || phase == .interacting || phase == .decelerating
                }
                // ScrollPosition counts from the content's top; contentOffset from the top inset (negative at the very top).
                .onScrollGeometryChange(for: CGFloat.self, of: { $0.contentOffset.y + $0.contentInsets.top }, action: { _, y in offset.y = y })
                .onChange(of: card) { old, new in
                    guard let shift = ChatScroll.cardShift(old: old.map { ($0.id, $0.y) }, new: new.map { ($0.id, $0.y) }, reading: readingCard, atEnd: atEnd) else { return }
                    offset.y += shift
                    position.scrollTo(y: offset.y)
                }
        }
    }
}

/// "2 new messages" in the middle above the reply box while the chat is scrolled up; a tap goes to the newest.
struct NewMessagesPill: View {
    let text: String
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Label(text, systemImage: "arrow.down")
                .font(.footnote.weight(.semibold))
                .padding(.horizontal, 14).padding(.vertical, 8)
                .foregroundStyle(Palette.bg)
                .background(Capsule().fill(Palette.ink.opacity(0.92)))
                .shadow(color: .black.opacity(0.18), radius: 8, y: 3)
        }
        .buttonStyle(.plain)
        .accessibilityHint(tr("Goes to the newest message"))
    }
}

/// Turns the system's scroll to the top off for the plain chat's ScrollView (ChatScroll.scrollsToTop): a probe in the
/// content finds the UIScrollView around it once it is in a window.
struct NoScrollToTop: UIViewRepresentable {
    final class Probe: UIView {
        override func didMoveToWindow() {
            super.didMoveToWindow()
            var v: UIView? = superview
            while let s = v {
                if let scroll = s as? UIScrollView { scroll.scrollsToTop = ChatScroll.scrollsToTop; return }
                v = s.superview
            }
        }
    }
    func makeUIView(context: Context) -> Probe {
        let p = Probe()
        p.isUserInteractionEnabled = false
        p.isAccessibilityElement = false
        return p
    }
    func updateUIView(_ view: Probe, context: Context) {}
}

/// The small round ↓ at the right above the reply box while the chat is scrolled up (ChatScroll.showsJumpDown): a tap
/// goes to the chat's end, where the open card waits.
struct JumpDownButton: View {
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: "arrow.down")
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(Palette.ink)
                .frame(width: 40, height: 40)
                // The shadow on the shape, not on the view with content (.claude/rules/mobile-smooth.md).
                .background(Circle().fill(Palette.surface).shadow(color: .black.opacity(0.16), radius: 8, y: 3))
                .overlay(Circle().strokeBorder(Palette.line))
        }
        .buttonStyle(PressableStyle())
        .accessibilityLabel(tr("Go to the newest message"))
        .accessibilityIdentifier("chat-jump-down")
    }
}
