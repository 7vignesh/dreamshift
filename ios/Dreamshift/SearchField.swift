import SwiftUI

/// The one search field of the iPhone and iPad app (docs/search.md), like the web's web/ui/SearchField.tsx: a magnifier,
/// the field, a clear button while it has text. An inline Dreamshift field, not `.searchable`: no system search
/// controller, so nothing dims or blurs the page and no Liquid Glass capsule can stay behind (#2712). Pin it at the
/// top of a page with `.pinnedSearch($query, prompt: tr("Search to-dos"))`; the matching is SearchMatch.swift.
struct SearchField: View {
    @Binding var text: String
    /// "Search <things>": "Search to-dos", "Search 214 services".
    let prompt: String
    let onSearch: (() -> Void)?
    /// A field inside a scrolling list (the connector catalog) leaves the screen while the person scrolls its results:
    /// there it keeps its text when it disappears (a tab switch still clears it).
    let keepsText: Bool
    /// The list under the field updates and it takes a while (ListStatus `sync`): the small sync mark at the field's
    /// end, where Clear sits once there is text. Quiet, and it never moves the page's title or buttons.
    var syncing = false
    @FocusState private var focused: Bool
    @ObservedObject private var reset = SearchReset.shared

    init(text: Binding<String>, prompt: String, keepsText: Bool = false, syncing: Bool = false, onSearch: (() -> Void)? = nil) {
        _text = text
        self.prompt = prompt
        self.keepsText = keepsText
        self.syncing = syncing
        self.onSearch = onSearch
    }

    var body: some View {
        HStack(spacing: 6) {
            Image(systemName: "magnifyingglass")
                .font(.subheadline.weight(.medium))
                .foregroundStyle(Palette.inkFaint)
                .accessibilityHidden(true)
            TextField(prompt, text: $text)
                .textFieldStyle(.plain)
                .font(.body)
                .foregroundStyle(Palette.ink)
                .focused($focused)
                .submitLabel(.search)
                .onSubmit { focused = false; onSearch?() }
                .autocorrectionDisabled()
                .textInputAutocapitalization(.never)
                // A hardware keyboard (iPad): Esc clears the text, a second Esc leaves the field, as on the web.
                .onKeyPress(.escape) {
                    if text.isEmpty { focused = false } else { text = "" }
                    return .handled
                }
            if !text.isEmpty {
                Button {
                    text = ""
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .font(.body)
                        .foregroundStyle(Palette.inkFaint)
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(tr("Clear search"))
            } else if syncing {
                SyncMark().transition(.opacity)
            }
        }
        .animation(.easeOut(duration: 0.2), value: syncing)
        .padding(.leading, 10)
        .padding(.trailing, text.isEmpty ? 10 : 3)
        .frame(minHeight: 44)
        .background(Palette.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Palette.line, lineWidth: 0.5))
        .contentShape(Rectangle())
        .onTapGesture { focused = true }
        // A tab switch or a Duo posture change leaves no search behind.
        .onChange(of: reset.token) { _, _ in
            focused = false
            if !text.isEmpty { text = "" }
        }
        .onDisappear {
            focused = false
            if !keepsText { text = "" }
        }
    }
}

extension View {
    /// The title of a main tab's page (Chats, Bots, To-dos): bold and at the top left, at the top of the list and while
    /// it scrolls (`.inlineLarge`), never the big title that turns into a centred one on scroll. A page reached from
    /// a tile (Later, Scheduled, Archived) keeps the small centred title next to its back button.
    @ViewBuilder func mainTabTitle(inline: Bool = false) -> some View {
        if inline { navigationBarTitleDisplayMode(.inline) } else { toolbarTitleDisplayMode(.inlineLarge) }
    }

    /// The page's search field, pinned at the top on the page's background: rows never go under a blur or a dimming,
    /// and a drag on the list puts the keyboard away.
    func pinnedSearch(_ text: Binding<String>, prompt: String, shows: Bool = true, syncing: Bool = false, onSearch: (() -> Void)? = nil) -> some View {
        safeAreaInset(edge: .top, spacing: 0) {
            if shows {
                SearchField(text: text, prompt: prompt, syncing: syncing, onSearch: onSearch)
                    .padding(.horizontal, 16)
                    .padding(.top, 4)
                    .padding(.bottom, 8)
                    .frame(maxWidth: .infinity)
                    // Only behind the field itself, not up under the navigation bar: a background that reached into
                    // the top safe area covered the page's title (Chats and To-dos showed an empty band instead).
                    .background(Palette.bg, ignoresSafeAreaEdges: [])
            }
        }
        .scrollDismissesKeyboard(.immediately)
    }
}

/// What a searched list shows when nothing matches (web SearchEmpty): "No <things> match “<q>”." and Clear search.
/// `things` is the page's noun, translated (tr("to-dos")). Works as a List row (clear background, no separator).
struct SearchEmptyView: View {
    let query: String
    let things: String
    let onClear: () -> Void

    var body: some View {
        VStack(spacing: 10) {
            Text(tr("No {things} match “{q}”.", ["things": things, "q": query.trimmingCharacters(in: .whitespacesAndNewlines)]))
                .font(.subheadline)
                .foregroundStyle(Palette.inkMuted)
                .multilineTextAlignment(.center)
            Button(tr("Clear search"), action: onClear)
                .buttonStyle(.bordered)
                .controlSize(.small)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 24)
        .listRowBackground(Color.clear)
        .listRowSeparator(.hidden)
    }
}

extension SearchMatch {
    /// `text` with the terms of `q` marked (the web's `<mark class="search-hit">`): a row's title in a searched list.
    static func highlighted(_ text: String, _ q: String) -> AttributedString {
        var a = AttributedString(text)
        for r in highlight(text, q) {
            let lo = String.Index(utf16Offset: r.lowerBound, in: text)
            let hi = String.Index(utf16Offset: r.upperBound, in: text)
            guard let ar = Range<AttributedString.Index>(lo..<hi, in: a) else { continue }
            a[ar].backgroundColor = Palette.warn.opacity(0.22)
        }
        return a
    }
}

extension Text {
    /// A row title with the matched terms marked: `Text(issue.text, highlighting: query)`.
    init(_ text: String, highlighting query: String) {
        if query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            self.init(verbatim: text)
        } else {
            self.init(SearchMatch.highlighted(text, query))
        }
    }
}
