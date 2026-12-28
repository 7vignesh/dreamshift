import SwiftUI

// The cards (docs/cards.md): the dock between the chat and the reply box, the folded cards in the chat, the
// "Answer ready" pill and the "Up next" bar.

/// An option, step or chip with its index on the card (the index the server wants).
struct Indexed<T>: Identifiable {
    let id: Int
    let value: T
}

/// A remind option or step: its index, label and when.
struct RemindItem: Identifiable {
    let id: Int
    let label: String
    let at: String?
    var atMs: Double? = nil
}

/// One option in the dock: the first (recommended) one dark, the others quiet. With text in the reply box it reads
/// "EU + note" and the dark one says "Send".
struct DockOption: View {
    let label: String
    var description: String? = nil
    let primary: Bool
    /// A small tag on the right ("Recommended", "New chat").
    var tag: String? = nil
    var tagIcon: String? = nil
    /// The reply box has text: the option sends it along.
    var note = false
    /// The label while `note` is on; nil: "{label} + note".
    var noteLabel: String? = nil
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(alignment: .center, spacing: 8) {
                VStack(alignment: .leading, spacing: 2) {
                    // Long labels wrap; they never end in "…".
                    Text(note ? (noteLabel ?? tr("{label} + note", ["label": label])) : label).font(.subheadline.weight(.semibold)).multilineTextAlignment(.leading)
                        .lineLimit(nil).fixedSize(horizontal: false, vertical: true)
                    if let d = description, !d.isEmpty, !note {
                        Text(d).font(.caption).opacity(0.72).multilineTextAlignment(.leading)
                            .lineLimit(nil).fixedSize(horizontal: false, vertical: true)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                if note && primary {
                    Text(tr("Send")).font(.caption.weight(.semibold)).opacity(0.8)
                } else if let tag {
                    HStack(spacing: 3) {
                        if let tagIcon { Image(systemName: tagIcon).font(.caption2.weight(.bold)) }
                        Text(tag)
                    }
                    .font(.caption.weight(.medium)).opacity(0.75).fixedSize()
                }
            }
            .padding(.horizontal, 12).padding(.vertical, 10)
            .foregroundStyle(primary ? Palette.onInk : Palette.ink)
            .contentShape(Rectangle())
        }
        .buttonStyle(PressableStyle())
    }
}

/// The agent's remind options or steps: one row of small bell chips ("🔔 Fri 9:35"), not big buttons.
struct BellChips: View {
    let items: [RemindItem]
    let tap: ((Int) -> Void)?

    var body: some View {
        if !items.isEmpty {
            FlowLayout(spacing: 6) {
                ForEach(items) { item in
                    let when = RemindTime.tag(item.at, atMs: item.atMs)
                    Button { tap?(item.id) } label: {
                        ChipText(text: when.isEmpty ? item.label : when, lead: .icon("bell"))
                            .chipLook(size: .sm)
                            .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(PressableStyle())
                    .disabled(tap == nil)
                    .accessibilityLabel(tr("{label}, remind {when}", ["label": item.label, "when": when]))
                }
            }
        }
    }
}

/// The small line above a card's question that says what kind of card it is ("Approval", "Dreamshift suggests"), like
/// the web's CardTag (DecisionLook.tsx): an icon chip and short uppercase text. ↓ at its right folds the dock (dockFold).
struct CardTag: View {
    enum Tone { case plain, info, warn, lock }
    let icon: String
    let text: String
    var tone: Tone = .plain

    private var chip: (fill: Color, ink: Color) {
        switch tone {
        case .plain: (Palette.surfaceHover, Palette.inkMuted)
        case .info: (Palette.infoSoft, Palette.info)
        case .warn: (Palette.warn.opacity(0.16), Palette.warn)
        case .lock: (Palette.surfaceStrong, Palette.ink)
        }
    }

    var body: some View {
        let c = chip
        HStack(spacing: 6) {
            Image(systemName: icon).font(.caption2.weight(.bold))
                .frame(width: 18, height: 18)
                .background(c.fill, in: RoundedRectangle(cornerRadius: 4, style: .continuous))
                .foregroundStyle(c.ink)
                .accessibilityHidden(true)
            Text(text).font(.caption2.weight(.semibold)).tracking(0.5).textCase(.uppercase)
                .foregroundStyle(tone == .warn ? Palette.warn : Palette.inkFaint)
                .lineLimit(1)
            Spacer(minLength: 4)
            DockFoldButton()
        }
    }
}

/// The thin line between two rows of a card's list.
struct CardRowLine: View {
    var body: some View { Rectangle().fill(Palette.line).frame(height: 0.5) }
}

/// A question card in the dock, in the one decision look (web Dock.tsx DockAsk and DecisionLook.tsx; docs/cards.md "One
/// look for every card"): an optional tag ("Approval", "Sign-in"), the question and its context, one list of rows (the
/// card's commands, the passkey page, the server browser, then the options; the first one dark when nothing is above
/// it), remind chips, and the centred foot: "Question or instructions" (or "Write your answer") and Skip. Every text goes
/// into the chat's reply box (CardTarget, like the decision stack): "?" on an option asks about it, the foot writes to
/// the card, and a pick takes the text waiting there along as its note. A card with several questions (`more`) shows
/// them as pages (DockPages). A next-step offer is this same card: its second option is Not now, and it has no Skip.
struct DockAskCard: View {
    let event: ChatEvent
    var taskId: String? = nil
    /// Shared server: the owner of a teammate's task ("Needs Alice").
    var owner: String? = nil
    /// The reply box has text: options read "X + note".
    let note: Bool
    /// One option (by index), sent at once with the note (the reply box's text while it points at this card), if any.
    let pick: (Int, String?) -> Void
    /// Several options (a `multi` card), with the note.
    let pickMany: ([Int], String?) -> Void
    /// A question on an option (its index; the text, nil or empty: "Explain this option"): the answer shows in the card.
    var explain: ((Int, String?) -> Void)? = nil
    var remindOption: ((Int) -> Void)? = nil
    /// Runs a command of the card (`card-command`); returns what happened, or throws.
    var run: ((Int) async throws -> String)? = nil
    var runSecret: ((Int) -> Void)? = nil
    /// The exit code of each command of the card that ran (its index; web Chat.tsx `cardRuns`).
    var exits: [Int: Int] = [:]
    /// Sends the card's form (ask_user `fields`), all answers of a card with several questions (`more`, MultiAsk.text),
    /// or the text typed in the reply box for this card, as one answer.
    var answer: ((String) -> Void)? = nil
    /// Skip: the agent goes on without an answer ("(skipped)"), with the note.
    var skip: ((String?) -> Void)? = nil
    /// The reply box's target now (CardTarget.card), nil without one.
    var target: String? = nil
    /// Points the reply box at this card (and gives it the keyboard).
    var setTarget: (CardTarget) -> Void = { _ in }
    /// Takes the target away (a card key: only while it is still this card's).
    var clearTarget: (String?) -> Void = { _ in }
    /// The reply box's text now (it stays in the box: the send empties it, a failed one gives it back).
    var draft: () -> String = { "" }
    /// The form field the reply box writes now (CardTarget.field), nil without one.
    var targetField: Int? = nil
    /// The reply box's text as that field's value (CardTarget.fieldText): nil for the person's own message that waited
    /// there before the form came in.
    var fieldText: () -> String? = { nil }
    /// Points the reply box at this card without giving it the keyboard (a form's first field when the card comes in).
    var pointTarget: (CardTarget) -> Void = { _ in }
    /// Puts a text into the reply box in place of what it holds (a field's value to edit).
    var setDraft: (String) -> Void = { _ in }
    /// Sends this text as the card's pick (a card with fields: the option's reply with the values in front), with the note.
    var pickText: ((String, String?) -> Void)? = nil
    /// The person types somewhere now (the reply box has the keyboard): a form's first field then does not take it.
    var typing: Bool = false
    /// For the form fields' mics (dictation writes the text down on the server), and whether the mic is shown at all.
    var api: API? = nil
    var micShown: Bool = true
    @State private var picked: [Int] = Picks.demo
    /// The form's values (ask_user `fields`), kept as a draft of this card on this phone (CardDrafts).
    @State private var fieldValues: [String] = []
    @State private var pointedField = false
    @State private var ran: [Int: String] = [:]
    @State private var running: Set<Int> = []
    @Environment(\.dockFold) private var fold

    private var options: [Indexed<Option>] { (event.options ?? []).enumerated().filter { !$0.element.isRemind }.map { Indexed(id: $0.offset, value: $0.element) } }
    private var reminds: [RemindItem] { (event.options ?? []).enumerated().filter { $0.element.isRemind }.map { RemindItem(id: $0.offset, label: $0.element.label, at: $0.element.at, atMs: $0.element.atMs) } }
    /// Several questions (ask_user `more`): one page each, sent together (DockPages; web Dock.tsx `paged`).
    private var paged: Bool { answer != nil && MultiAsk.paged(event) }
    private var multi: Bool { !paged && event.multi == true && options.count > 1 }
    private var commands: [CommandItem] { event.commands ?? [] }
    private var browserPage: String? { event.browser.flatMap { $0.isEmpty ? nil : $0 } }
    /// The numbered rows before the options: the commands and the passkey page (the server browser has no number).
    private var numbered: Int { commands.count + (event.approval != nil ? 1 : 0) }
    /// Rows above the options: then the first option is not the dark one.
    private var rowsAbove: Bool { numbered > 0 || browserPage != nil }
    private var hasRows: Bool { !commands.isEmpty || event.approval != nil || browserPage != nil || (!paged && !options.isEmpty) }
    /// The card wants a written answer (web/dock.ts `wantsText`): it has `input`, or nothing to tap.
    private var wantsText: Bool { !paged && event.proposal == nil && (event.input != nil || (options.isEmpty && commands.isEmpty && browserPage == nil)) }
    /// A next-step offer (ask_user `offer`; event.canDismissOffer): its Not now is the second option, so no Skip.
    private var offer: Bool { event.offer == true || event.canDismissOffer }
    /// The reply box's target key of a question card.
    static func key(_ id: String) -> String { "ask:" + id }
    private var key: String { Self.key(event.id) }
    /// The question, one line, for the reply box's chip.
    private var short: String { String((event.question ?? "").replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression).prefix(48)) }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            tag
            if !paged {
                Text(Markdown.inline(event.question ?? "")).font(.body.weight(.semibold)).foregroundStyle(Palette.ink)
                    .multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
            }
            if let c = event.context, !c.isEmpty {
                Markdown(text: c, card: true).font(.subheadline).foregroundStyle(Palette.inkMuted)
            }
            if !fields.isEmpty, answer != nil {
                CardForm(fields: fields, values: $fieldValues, at: target == key ? targetField : nil, hasOptions: !options.isEmpty,
                         point: { i in point(i, focus: false) }, send: { sendFields(fieldValues) },
                         cardId: event.id, typing: typing, micShown: micShown, api: api,
                         edit: { i, text in setField(i, text) }, dictated: { i, said in appendDictated(i, said) })
            }
            MediaList(paths: event.mediaPaths)
            if hasRows { rows }
            if paged, let answer {
                DockPages(event: event, send: answer, key: key, setTarget: setTarget, clearTarget: clearTarget)
            }
            BellChips(items: reminds, tap: remindOption)
            LinkChips(links: CardParts.extraLinks(event.plainLinks, in: [event.question, event.context]))
            if !paged { foot }
        }
        .padding(14).frame(maxWidth: .infinity, alignment: .leading)
        .raisedCard()
        .onAppear {
            if multi { Picks.demoSend { let p = picked; picked = []; if !p.isEmpty { pickMany(p, nil) } } }
            loadFields()
        }
        .onChange(of: fieldValues) { _, v in
            guard v.count == fields.count, !fields.isEmpty else { return }
            CardDrafts.save(event.id, "fields", v.contains { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty } ? v : nil)
        }
    }

    private var fields: [CardFieldItem] { event.fields ?? [] }

    /// The form's values: the draft of this card, else the agent's given values. The reply box then points at the first
    /// empty field, without taking the keyboard (a tap on the reply box writes there).
    private func loadFields() {
        guard !fields.isEmpty else { return }
        if fieldValues.count != fields.count {
            if let kept = CardDrafts.load(event.id, "fields", as: [String].self), kept.count == fields.count { fieldValues = kept } else { fieldValues = fields.map { $0.value ?? "" } }
        }
        guard !pointedField, answer != nil, target == nil else { return }
        pointedField = true
        let first = fieldValues.firstIndex(where: { $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }) ?? 0
        point(first, focus: false)
    }

    /// Points the reply box at field `i` ("Field 2 of 2 · Code"). `focus`: it gets the keyboard and the field's value to
    /// edit. Sending there keeps the value and moves on to the next empty field (else the next one); after the last one
    /// a card without options sends all values.
    private func point(_ i: Int, focus: Bool) {
        let fields = fields
        guard let f = fields[safe: i] else { return }
        let t = CardTarget(label: tr("Field {n} of {of} · {label}", ["n": i + 1, "of": fields.count, "label": f.label]), card: key, field: i) { text in
            var all = fieldValues.count == fields.count ? fieldValues : fields.map { $0.value ?? "" }
            all[i] = text
            fieldValues = all
            let empty = { (k: Int) in all[k].trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
            if let next = all.indices.first(where: { $0 > i && empty($0) }) {
                point(next, focus: true)
            } else if i + 1 < fields.count {
                point(i + 1, focus: true)
            } else if options.isEmpty {
                sendFields(all)
            }
            return .taken
        }
        if focus {
            setTarget(t)
            setDraft(fieldValues[safe: i] ?? "")
        } else {
            pointTarget(t)
        }
    }

    /// A field's text, typed into the field itself (the reply box below shows the same value when it points there).
    private func setField(_ i: Int, _ text: String) {
        var all = fieldValues.count == fields.count ? fieldValues : fields.map { $0.value ?? "" }
        guard all.indices.contains(i) else { return }
        all[i] = text
        fieldValues = all
    }

    /// Dictated words come in at the end of what is in the field. Also saved as the card's draft: the card may be gone
    /// by the time the words are ready (then the draft is what the next look at the card shows).
    private func appendDictated(_ i: Int, _ said: String) {
        var all = fieldValues.count == fields.count ? fieldValues : (CardDrafts.load(event.id, "fields", as: [String].self) ?? fields.map { $0.value ?? "" })
        guard all.indices.contains(i) else { return }
        all[i] = LiveSpeech.join(all[i].trimmingCharacters(in: .whitespacesAndNewlines), said)
        fieldValues = all
        CardDrafts.save(event.id, "fields", all)
    }

    /// Sends the form: one "label: value" line per field (CardParts.fieldsReply).
    private func sendFields(_ given: [String]) {
        // A value still in the reply box for the field it points at goes along (never the message from before the form).
        var values = given
        if target == key, let f = targetField, values.indices.contains(f), let v = fieldText() {
            values[f] = v
            fieldValues = values
            setDraft("")
        }
        guard let answer, values.contains(where: { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }) else { return }
        clearTarget(key)
        answer(CardParts.fieldsReply(fields.map(\.label), values))
    }

    /// An option's pick (`reply`: its reply, or several combined). While the reply box writes a form field, its text is
    /// that field's value (not a note); on a card with fields the values go in front of the reply.
    private func choose(_ reply: String, fallback: () -> Void) {
        guard !fields.isEmpty, let pickText else { fallback(); return }
        var all = fieldValues.count == fields.count ? fieldValues : fields.map { $0.value ?? "" }
        var note: String? = nil
        if target == key, let f = targetField, all.indices.contains(f) {
            // The person's own message that waited in the box before the form came in stays there.
            if let v = fieldText() { all[f] = v; fieldValues = all; setDraft("") }
            clearTarget(key)
        } else {
            note = takeNote()
        }
        pickText(CardParts.replyWithFields(fields.map(\.label), all, reply), note)
    }

    /// What kind of card this is: a passkey approval, a sign-in in the server browser, or a teammate's card.
    @ViewBuilder private var tag: some View {
        if event.approval != nil {
            CardTag(icon: "lock.fill", text: tr("Approval"), tone: .lock)
        } else if browserPage != nil {
            CardTag(icon: "globe", text: tr("Sign-in"), tone: .lock)
        } else if let owner {
            CardTag(icon: "person", text: tr("Needs {what}", ["what": owner]))
        } else if fold != nil {
            DockFoldButton().frame(maxWidth: .infinity, alignment: .trailing)
        }
    }

    /// The text waiting in the reply box for this card: it goes along with a pick as its note.
    private func takeNote() -> String? {
        guard target == key else { return nil }
        let n = draft().trimmingCharacters(in: .whitespacesAndNewlines)
        clearTarget(key)
        return n.isEmpty ? nil : n
    }

    /// "?" on an option: the reply box asks about it (the explain route); the answer shows under the option.
    private func askOn(_ i: Int, n: Int, label: String) {
        guard let explain else { return }
        setTarget(CardTarget(label: tr("Question on option {n} · {label}", ["n": n, "label": label]), card: key) { text in
            explain(i, text)
            return .taken
        })
    }

    /// Question or instructions (or the written answer): the reply box writes to this card; the text is its answer
    /// (a question in it leaves the card open, PastAnswer.sideQuestion).
    private func instructions() {
        guard let answer else { return }
        let label = wantsText ? tr("Your answer · {q}", ["q": short]) : tr("Question or instructions · {card}", ["card": short])
        setTarget(CardTarget(label: label, card: key) { text in
            answer(text)
            return .taken
        })
    }

    /// One list of rows: the commands, the passkey page, the server browser, then the options.
    private var rows: some View {
        VStack(alignment: .leading, spacing: 8) {
            VStack(spacing: 0) {
                ForEach(Array(commands.enumerated()), id: \.offset) { i, c in
                    if i > 0 { CardRowLine() }
                    commandRow(i, c)
                }
                if let a = event.approval {
                    if !commands.isEmpty { CardRowLine() }
                    ApprovalButton(approval: a, open: event.answered != true && event.closed == nil)
                }
                if let page = browserPage {
                    if numbered > 0 { CardRowLine() }
                    LiveBrowserButton(url: page, taskId: taskId, row: true, primary: numbered == 0)
                }
                if !paged {
                    ForEach(Array(options.enumerated()), id: \.element.id) { idx, item in
                        if idx > 0 || rowsAbove { CardRowLine() }
                        optionRow(idx, item)
                    }
                }
            }
            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Palette.line, lineWidth: 0.5))
            // A multi card's Send is there from the start (greyed out until a tick): the first tick never adds a row and
            // moves the options, so a quick second tap lands on the option it was meant for, not on "Send 1".
            if multi {
                Button {
                    let p = picked
                    picked = []
                    let opts = event.options ?? []
                    let replies = p.compactMap { opts[safe: $0] }.filter { !$0.isRemind }.map { $0.reply ?? $0.label }
                    choose(Picks.combine(replies)) { pickMany(p, takeNote()) }
                } label: {
                    CardFootLabel(picked.isEmpty ? tr("Send") : note ? tr("Send {n} + note", ["n": picked.count]) : tr("Send {n}", ["n": picked.count]), icon: "paperplane.fill")
                }
                .cardFoot(primary: !picked.isEmpty)
                .disabled(picked.isEmpty)
            }
        }
    }

    /// An option: tap sends it (or ticks it on a `multi` card); "?" points the reply box at it.
    @ViewBuilder private func optionRow(_ idx: Int, _ item: Indexed<Option>) -> some View {
        let i = item.id
        let o = item.value
        let first = idx == 0 && !rowsAbove
        let recommended = first && !o.label.localizedCaseInsensitiveContains("recommend")
        let n = numbered + idx + 1
        HStack(spacing: 4) {
            DockOption(label: o.label, description: o.description, primary: first, tag: recommended ? tr("Recommended") : nil,
                       note: note && !multi) {
                if multi { withAnimation(.snappy) { Picks.toggle(i, in: &picked) } } else { choose(o.reply ?? o.label) { pick(i, takeNote()) } }
            }
            .contextMenu {
                if let explain { Button(tr("Explain"), systemImage: "questionmark.bubble") { explain(i, nil) } }
            }
            if multi {
                Button { withAnimation(.snappy) { Picks.toggle(i, in: &picked) } } label: {
                    Checkbox(on: picked.contains(i), style: .title3, onInk: first)
                        .frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
                }
                .buttonStyle(PressableStyle())
                .accessibilityLabel(picked.contains(i) ? tr("Picked") : tr("Pick"))
            }
            if explain != nil {
                ExplainButton(onDark: first, asked: !CardQA.questions(event.qa, option: i).isEmpty) { askOn(i, n: n, label: o.label) }
            }
        }
        .background(first ? Palette.ink : (picked.contains(i) ? Palette.surfaceHover : Color.clear))
        QuestionThread(qa: event.qa, option: i)
    }

    /// Whether this phone can run the command: a secret one only in its own terminal (runSecret).
    private func canRun(_ c: CommandItem) -> Bool {
        if c.secret == true { return c.where != "mac" && runSecret != nil }
        return run != nil
    }

    /// Runs command `i` (`card-command`; a secret one in the phone's terminal).
    private func start(_ i: Int, _ c: CommandItem) {
        if c.secret == true, c.where != "mac", let runSecret { runSecret(i); return }
        guard let run, !running.contains(i) else { return }
        running.insert(i)
        ran[i] = tr("Starting…")
        Task {
            do { ran[i] = try await run(i) } catch { ran[i] = error.localizedDescription }
            // The run's own row (its exit code) follows; a tap again runs it again.
            try? await Task.sleep(for: .seconds(3))
            running.remove(i)
        }
    }

    /// A command as a row: its label (with "secret" and, after a run, its exit code), the command small under it, and a
    /// play icon; a tap runs it. Copy beside it. A command for the computer keeps its own look (On your computer).
    @ViewBuilder private func commandRow(_ i: Int, _ c: CommandItem) -> some View {
        if c.where == "mac" {
            macRow(i, c)
        } else {
            let code = exits[i]
            let primary = i == 0 && code == nil
            HStack(spacing: 4) {
                Button { start(i, c) } label: {
                    HStack(alignment: .center, spacing: 8) {
                        VStack(alignment: .leading, spacing: 2) {
                            HStack(spacing: 6) {
                                Text(c.label).font(.subheadline.weight(.semibold)).multilineTextAlignment(.leading)
                                    .fixedSize(horizontal: false, vertical: true)
                                if c.secret == true { Badge(tr("secret"), size: .sm) }
                                if let code {
                                    HStack(spacing: 3) {
                                        Image(systemName: code == 0 ? "checkmark" : "xmark").font(.caption2.weight(.bold))
                                        Text(tr("exit {code}", ["code": code]))
                                    }
                                    .font(.caption.weight(.medium))
                                    .foregroundStyle(code == 0 ? Palette.live : Palette.danger)
                                }
                            }
                            Text(c.command).font(.caption.monospaced()).lineLimit(1).truncationMode(.tail).opacity(0.72)
                            if let r = ran[i], code == nil {
                                Text(r).font(.caption).opacity(0.72)
                            } else if c.secret == true, !canRun(c) {
                                Text(tr("Run it on the web")).font(.caption).opacity(0.72)
                            }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        Image(systemName: code != nil ? "arrow.clockwise" : "play.fill").font(.footnote.weight(.semibold)).opacity(0.7)
                    }
                    .padding(.horizontal, 12).padding(.vertical, 10)
                    .foregroundStyle(primary ? Palette.onInk : Palette.ink)
                    .contentShape(Rectangle())
                }
                .buttonStyle(PressableStyle())
                .disabled(!canRun(c) || running.contains(i))
                .accessibilityIdentifier("card-cmd-run-\(i)")
                .accessibilityHint(code != nil ? tr("Runs it again in the terminal") : tr("Runs in the terminal; the agent gets the result"))
                Button { UIPasteboard.general.string = c.command } label: { Image(systemName: "doc.on.doc") }
                    .buttonStyle(IconButtonStyle(tint: primary ? Palette.onInk.opacity(0.75) : Palette.inkFaint))
                    .accessibilityLabel(tr("Copy the command"))
            }
            .background(primary ? Palette.ink : Color.clear)
        }
    }

    /// A command for the person's computer: its label and line, Copy, and Run on computer (approves it for the Mac).
    @ViewBuilder private func macRow(_ i: Int, _ c: CommandItem) -> some View {
        HStack(alignment: .center, spacing: 8) {
            VStack(alignment: .leading, spacing: 2) {
                Text(tr("On your computer · {label}", ["label": c.label])).font(.caption.weight(.semibold)).foregroundStyle(Palette.inkMuted)
                Text(c.command).font(.caption.monospaced()).lineLimit(2).foregroundStyle(Palette.ink)
                if let r = ran[i] { Text(r).font(.caption).foregroundStyle(Palette.inkFaint) }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            Button { UIPasteboard.general.string = c.command } label: {
                Image(systemName: "doc.on.doc").frame(width: 44, height: 44).contentShape(Rectangle())
            }.accessibilityLabel(tr("Copy the command"))
            if c.secret == true {
                Text(tr("Run it on the web")).font(.caption).foregroundStyle(Palette.inkFaint).multilineTextAlignment(.trailing).frame(width: 70)
            } else if let run {
                Button {
                    ran[i] = tr("Starting…")
                    Task {
                        do { ran[i] = try await run(i) } catch { ran[i] = error.localizedDescription }
                    }
                } label: {
                    Text(tr("Run on computer")).lineLimit(1).fixedSize()
                }
                .cardFoot(primary: true, small: true)
                .disabled(ran[i] != nil)
                .accessibilityIdentifier("card-cmd-run-\(i)")
            }
        }
        .padding(.horizontal, 12).padding(.vertical, 8)
    }

    /// Under the list: Question or instructions (Write your answer on a card that wants text) and Skip, side by side
    /// in the card foot grid (CardFootGrid).
    private var foot: some View {
        let answerOnly = wantsText && (event.fields ?? []).isEmpty
        return CardFootGrid {
            if answer != nil {
                Button { instructions() } label: { CardFootLabel(answerOnly ? tr("Write your answer") : tr("Question or instructions")) }
                    .cardFoot()
                    .accessibilityAddTraits(target == key ? .isSelected : [])
                    .accessibilityHint(answerOnly ? tr("Type your answer in the reply box") : tr("Type it in the reply box; an option or Skip takes it along"))
            }
            if !offer, let skip {
                Button { skip(takeNote()) } label: { CardFootLabel(tr("Skip")) }
                    .cardFoot()
                    .accessibilityHint(tr("Go on without an answer"))
            }
        }
    }
}

/// The open done card in the dock, in the one decision look (web Dock.tsx DockDone; docs/cards.md "One look for every
/// card"): the "✓ Done" tag, the summary, media, the to-dos as a checklist, the next steps as one box of rows like a
/// multi-choice card's options (a tap starts the step at once, the box on the right ticks it, "?" points the reply box at
/// it), then the centred foot: Start (the ticked steps, else the first one; ⌘↵), the first reminder when there are only
/// reminders, Archive (E) and Question or instructions (⌘I). The text typed there starts the ticked steps as their note;
/// with nothing ticked it goes out as a plain message (CardSent.message). Remind chips and links below.
struct DockDoneCard: View {
    let event: ChatEvent
    /// Archive is the owner's (and not there for an archived task).
    let canArchive: Bool
    var archiveLabel = "Archive"
    let archive: () -> Void
    let next: (Int) -> Void
    /// Several next steps together, with the text typed for them (nil: none).
    let nextMany: ([Int], String?) -> Void
    let tick: (Int, Bool) -> Void
    /// A question on a next step (its index; the text, nil or empty: "Explain this next step"): the answer shows in the card.
    var explain: ((Int, String?) -> Void)? = nil
    var remind: ((Int) -> Void)? = nil
    /// The reply box's target now (CardTarget.card), nil without one.
    var target: String? = nil
    /// Points the reply box at this card (and gives it the keyboard).
    var setTarget: (CardTarget) -> Void = { _ in }
    /// Takes the target away (a card key: only while it is still this card's).
    var clearTarget: (String?) -> Void = { _ in }
    /// The reply box holds nothing to send: ⌘↵ is the card's Start (with text, ⌘↵ sends the box).
    var boxEmpty = true
    @State private var picked: [Int] = Picks.demo

    private var steps: [Indexed<NextStep>] { (event.nextSteps ?? []).enumerated().filter { $0.element.kind != "remind" }.map { Indexed(id: $0.offset, value: $0.element) } }
    private var reminds: [RemindItem] { (event.nextSteps ?? []).enumerated().filter { $0.element.kind == "remind" }.map { RemindItem(id: $0.offset, label: $0.element.label, at: $0.element.at, atMs: $0.element.atMs) } }
    private var todos: [TodoItem] { event.todos ?? [] }
    private var openTodos: Int { todos.filter { $0.done != true }.count }
    /// With only reminders the first one is the main button, before Archive (an archived task gets no reminder; web/dock.ts
    /// doneSteps `main`). Archive is dark only when the agent suggests nothing else.
    private var remindMain: Bool { steps.isEmpty && !reminds.isEmpty }
    private var archiveMain: Bool { steps.isEmpty && reminds.isEmpty }
    /// The reply box's target key of a done card.
    static func key(_ id: String) -> String { "done:" + id }
    private var key: String { Self.key(event.id) }

    private var startLabel: String {
        let n = picked.count
        // Nothing ticked: the button names the step it starts (web Dock.tsx DockDone), not "step 1".
        return n > 1 ? tr("Start {n} steps", ["n": n]) : n == 1 ? tr("Start 1 step") : tr("Start: {step}", ["step": steps.first?.value.label ?? ""])
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            CardTag(icon: "checkmark", text: tr("Done"), tone: .info)
            Markdown(text: event.summary ?? "", card: true).font(.callout).foregroundStyle(Palette.ink)
            MediaList(paths: event.mediaPaths)
            if !todos.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    ForEach(Array(todos.enumerated()), id: \.offset) { i, t in
                        let done = t.done == true
                        Button { tick(i, !done) } label: {
                            HStack(alignment: .top, spacing: 10) {
                                Checkbox(on: done, style: .callout)
                                Text(t.text).font(.callout).multilineTextAlignment(.leading)
                                    .strikethrough(done).foregroundStyle(done ? Palette.inkMuted : Palette.ink)
                                Spacer(minLength: 0)
                            }
                            .padding(.vertical, 4)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
            if !steps.isEmpty { rows }
            BellChips(items: remindMain ? Array(reminds.dropFirst()) : reminds, tap: remind)
            LinkChips(links: CardParts.extraLinks(event.plainLinks, in: [event.summary]))
            foot
            if canArchive && openTodos > 0 {
                Text(tr("Open to-dos stay in Your to-dos.")).font(.caption).foregroundStyle(Palette.inkFaint)
                    .multilineTextAlignment(.center).frame(maxWidth: .infinity)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(14).frame(maxWidth: .infinity, alignment: .leading)
        .raisedCard()
        // The keys of a hardware keyboard (iPad): ⌘↵ starts the steps, ⌘I writes to the card. E (Archive) and 1–9 (a
        // step) are the chat's keys (TaskDetailView `key`).
        .background {
            Group {
                if !steps.isEmpty && boxEmpty {
                    Button(startLabel) { start() }.keyboardShortcut(.return, modifiers: .command)
                }
                Button(tr("Question or instructions")) { instructions() }.keyboardShortcut("i", modifiers: .command)
            }
            .opacity(0).allowsHitTesting(false).accessibilityHidden(true)
        }
        .onAppear {
            if !picked.isEmpty { Picks.demoSend { start() } }
        }
    }

    /// The next steps as one box of rows, like a multi-choice card's options; no row is dark (the foot's Start is the
    /// main action).
    private var rows: some View {
        VStack(spacing: 0) {
            ForEach(Array(steps.enumerated()), id: \.element.id) { idx, item in
                if idx > 0 { CardRowLine() }
                stepRow(idx, item)
            }
        }
        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Palette.line, lineWidth: 0.5))
    }

    /// A next step: a tap starts it at once, the box ticks it, "?" points the reply box at it.
    @ViewBuilder private func stepRow(_ idx: Int, _ item: Indexed<NextStep>) -> some View {
        let i = item.id
        let s = item.value
        // The first of two or more steps is the recommended one (the foot's Start); the web's dock-rec tag.
        let rec = idx == 0 && steps.count > 1 && !s.label.localizedCaseInsensitiveContains("recommend")
        let tags = [rec ? tr("Recommended") : nil, s.kind == "new" ? tr("New chat") : nil].compactMap { $0 }
        HStack(spacing: 4) {
            DockOption(label: s.label, description: s.description, primary: false,
                       tag: tags.isEmpty ? nil : tags.joined(separator: " · "), tagIcon: s.kind == "new" ? "plus" : nil) {
                clearTarget(key)
                next(i)
            }
            .contextMenu { if let explain { Button(tr("Explain"), systemImage: "questionmark.bubble") { explain(i, nil) } } }
            // Alternatives (report_done `one_of`): no tick box, a tap starts exactly one (web Dock.tsx DockDone).
            if event.oneOf != true {
                Button { withAnimation(.snappy) { Picks.toggle(i, in: &picked) } } label: {
                    Checkbox(on: picked.contains(i), style: .title3)
                        .frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
                }
                .buttonStyle(PressableStyle())
                .accessibilityLabel(picked.contains(i) ? tr("Picked") : tr("Pick"))
                .accessibilityIdentifier("done-pick-\(idx)")
            }
            if explain != nil {
                ExplainButton(step: true, asked: !CardQA.questions(event.qa, option: i).isEmpty) { askOn(i, n: idx + 1, label: s.label) }
            }
        }
        .background(picked.contains(i) ? Palette.surfaceHover : Color.clear)
        QuestionThread(qa: event.qa, option: i)
    }

    /// Under the steps, a line above, in the card foot grid (CardFootGrid): Start, the first reminder (only reminders),
    /// Archive, Question or instructions. The first is the card's one prominent button.
    private var foot: some View {
        CardFootGrid {
            if !steps.isEmpty {
                Button { start() } label: { CardFootLabel(startLabel, icon: "play.fill") }
                    .cardFoot(primary: true)
                    .accessibilityHint(picked.isEmpty ? tr("Starts the first, recommended step") : tr("Starts the ticked steps"))
                    .accessibilityIdentifier("done-start")
            }
            if remindMain, let first = reminds.first {
                Button { remind?(first.id) } label: {
                    CardFootLabel(RemindTime.when(first.at, atMs: first.atMs).map { tr("Remind me {when}", ["when": RemindTime.text($0)]) } ?? first.label, icon: "bell")
                }
                .cardFoot(primary: true)
                .disabled(remind == nil)
                .accessibilityLabel(tr("{label}, remind {when}", ["label": first.label, "when": RemindTime.tag(first.at, atMs: first.atMs)]))
            }
            if canArchive {
                Button(action: archive) { CardFootLabel(ArchiveWord.shown(archiveLabel), icon: "archivebox") }
                    .cardFoot(primary: archiveMain)
                    .accessibilityIdentifier("done-archive")
            }
            Button { instructions() } label: { CardFootLabel(tr("Question or instructions")) }
                .cardFoot()
                .accessibilityAddTraits(target == key ? .isSelected : [])
                .accessibilityHint(tr("Type it in the reply box; ticked steps take it along as their note"))
                .accessibilityIdentifier("done-instructions")
        }
    }

    /// Start (⌘↵): the ticked steps together, else the first (recommended) one.
    private func start() {
        clearTarget(key)
        if !picked.isEmpty {
            let p = picked
            picked = []
            nextMany(p, nil)
        } else if let first = steps.first {
            next(first.id)
        }
    }

    /// "?" on a step: the reply box asks about it (the explain route); the answer shows under the step, nothing starts.
    private func askOn(_ i: Int, n: Int, label: String) {
        guard let explain else { return }
        setTarget(CardTarget(label: tr("Question on next step {n} · {label}", ["n": n, "label": label]), card: key) { text in
            explain(i, text)
            return .taken
        })
    }

    /// Question or instructions (⌘I): with ticked steps the text starts them as their note (the ticks clear); with none
    /// it goes out as a plain message.
    private func instructions() {
        setTarget(CardTarget(label: tr("Question or instructions · {card}", ["card": tr("Done")]), card: key) { text in
            guard !picked.isEmpty else { return .message }
            let p = picked
            picked = []
            // A tick on a step this card no longer has sends nothing: then the text goes out as a message.
            let valid = p.filter { (event.nextSteps ?? []).indices.contains($0) }
            guard !valid.isEmpty else { return .message }
            nextMany(valid, text)
            return .taken
        })
    }
}

/// A Bot takeover offer as a card in the Bot's chat (server handover.ts, proposal kind "takeover"): only the person it
/// is offered to sees it and answers it (Take it over / No); the owner and the rest of the team only see the activity
/// row. The same rule as web/takeover.ts `proposalShown`; both run web/takeover.cases.json (TakeoverTests).
enum Takeover {
    /// A handover offered to `me` that waits for their answer (web/takeover.ts offeredToMe; takeover.cases.json
    /// `offered`): it heads my list with its own mark.
    static func offered(_ o: TaskItem.OwnerOffer?, status: String?, me: String?) -> Bool {
        guard let me, let o else { return false }
        return o.to == me && o.taken != true && status != "archived"
    }

    /// The replies of the card's two buttons (server routes/tasks.ts answerProposal).
    static let yes = "takeover-yes"
    static let no = "takeover-no"

    /// The replies of a teammate's held message's two buttons (server teammatemsg.ts, web/takeover.ts TEAMMATE_ALLOW).
    static let teammateAllow = "teammate-allow"
    static let teammateDecline = "teammate-decline"

    /// Whether a card with this proposal shows to `me` (nil: single-user, no person). A teammate's message held for the
    /// owner's OK (kind "teammate") shows only to the owner (`to`).
    static func shown(_ p: ChatEvent.Proposal?, me: String?) -> Bool {
        guard p?.kind == "takeover" || p?.kind == "teammate" else { return true }
        guard let me, !me.isEmpty else { return false }
        return p?.to == me
    }
}

/// "Dreamshift suggests": a merge, move, Mac, bug, Bot takeover, site warning, Server Security or budget card, in the one
/// decision look (web Dock.tsx DockProposal): the tag with the kind's icon ("Dreamshift suggests", "Dreamshift warns",
/// "Handover from …"), the question, the first paragraph of its context (Server Security: all of it), then every choice
/// as a row, the first one dark. A suggested chat (propose_split, web DockSplit) shows the new chat's title, the start of
/// its brief, and Start chat / Do it here.
struct SuggestBar: View {
    let event: ChatEvent
    let pick: (Int) -> Void
    /// The card's tickbox (Report to Dreamshift): the person's tap, sent at once.
    var setTick: ((Bool) -> Void)? = nil
    /// A handover's owner by name ("Handover from Alice").
    var fromName: String? = nil
    @State private var ticked: Bool? = nil
    /// A suggested chat shows its whole brief and why.
    @State private var whole = false

    private struct Row { let label: String; let description: String?; let index: Int }

    private var kind: String { event.proposal?.kind ?? "" }
    private var warns: Bool { ["risky-login", "hard-site", "site-blocked"].contains(kind) }
    /// A suggested chat with its title (propose_split).
    private var split: Bool { kind == "split" && !(event.proposal?.title ?? "").isEmpty }

    private var icon: String {
        switch event.proposal?.kind {
        case "merge": return "arrow.triangle.merge"
        case "split": return "arrow.triangle.branch"
        case "move": return "arrow.right.square"
        case "bug": return "ladybug"
        case "takeover": return "person.crop.circle.badge.checkmark"
        case "teammate": return "person.crop.circle"
        case "risky-login", "hard-site", "site-blocked": return "exclamationmark.triangle"
        case "security-mode": return "checkmark.shield"
        default: return "desktopcomputer"
        }
    }

    private var tagText: String {
        if kind == "takeover" { return tr("Handover from {name}", ["name": fromName ?? event.proposal?.from ?? ""]) }
        if kind == "teammate" { return tr("Message from {name}", ["name": fromName ?? event.proposal?.from ?? ""]) }
        return warns ? tr("Dreamshift warns") : tr("Dreamshift suggests")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            if split { splitBody } else { proposalBody }
        }
        .padding(14).frame(maxWidth: .infinity, alignment: .leading)
        .raisedCard()
    }

    @ViewBuilder private var proposalBody: some View {
        CardTag(icon: icon, text: tagText, tone: warns ? .warn : .info)
        Text(Markdown.inline(event.question ?? "")).font(.body.weight(.semibold)).foregroundStyle(Palette.ink)
            .multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
        // Server Security's three choices (server/securityguard.ts proposeGuardMode) say what each one does, in full; a
        // bug offer, a handover and a warning say what it means in their first paragraph.
        // A teammate's held message: all of what they sent.
        if kind == "security-mode" || kind == "teammate", let c = event.context, !c.isEmpty {
            Markdown(text: c, card: true).font(.subheadline).foregroundStyle(Palette.inkMuted)
        } else if kind == "bug" || kind == "takeover" || warns, let c = event.context, !c.isEmpty {
            Text(c.components(separatedBy: "\n\n").first ?? c).font(.subheadline).foregroundStyle(Palette.inkMuted)
                .fixedSize(horizontal: false, vertical: true)
        }
        if let cmds = event.commands, !cmds.isEmpty {
            VStack(alignment: .leading, spacing: 4) {
                ForEach(Array(cmds.enumerated()), id: \.offset) { _, c in
                    Text(c.command).font(.caption.monospaced()).foregroundStyle(Palette.ink).lineLimit(2)
                }
            }
            .padding(8)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Palette.surfaceHover, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        }
        let opts = event.options ?? []
        if !opts.isEmpty {
            rows(opts.enumerated().map { Row(label: $0.element.label, description: $0.element.description, index: $0.offset) })
        }
        if let t = event.tick {
            Toggle(isOn: Binding(get: { ticked ?? t.on }, set: { on in ticked = on; setTick?(on) })) {
                Text(t.label == "Report to Dreamshift" ? tr("Report to Dreamshift") : t.label).font(.caption).foregroundStyle(Palette.inkMuted)
            }
            .toggleStyle(.switch).controlSize(.mini).tint(Palette.ink)
            if let h = t.hint { Text(tr(h)).font(.caption2).foregroundStyle(Palette.inkFaint) }
        }
    }

    /// A suggested chat: the tag, the new chat's title as the question, its brief (3 lines, or whole with why), the two
    /// small links, then Start chat and Do it here.
    @ViewBuilder private var splitBody: some View {
        let title = event.proposal?.title ?? ""
        let brief = event.proposal?.brief ?? ""
        let opts = event.options ?? []
        let start = opts.firstIndex(where: { $0.reply == "split" }) ?? 0
        let here = opts.firstIndex(where: { $0.reply == "together" }) ?? 1
        CardTag(icon: icon, text: tr("Suggested chat"), tone: .info)
        Text(title).font(.body.weight(.semibold)).foregroundStyle(Palette.ink)
            .multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
        if whole {
            Markdown(text: brief).font(.subheadline).foregroundStyle(Palette.ink)
            if let context = event.context {
                let why = (context.components(separatedBy: "\n\nThe new chat's brief:").first ?? "").components(separatedBy: "\n\nThe new task's brief:").first ?? ""
                if !why.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    Text(why.trimmingCharacters(in: .whitespacesAndNewlines)).font(.caption).foregroundStyle(Palette.inkMuted)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        } else {
            Text(Markdown.inline(brief)).font(.subheadline).foregroundStyle(Palette.ink).lineLimit(3)
        }
        HStack(spacing: 14) {
            Button(whole ? tr("Show less") : tr("Show the whole brief and why")) { withAnimation(Motion.tap) { whole.toggle() } }
            Button(tr("Copy the brief")) { UIPasteboard.general.string = title + "\n\n" + brief }
        }
        .buttonStyle(.borderless)
        .font(.caption.weight(.semibold))
        .foregroundStyle(Palette.inkMuted)
        let choices: [Row?] = [
            opts.indices.contains(start) ? Row(label: tr("Start chat"), description: tr("Start it as a chat of its own, in the same folder"), index: start) : nil,
            opts.indices.contains(here) ? Row(label: tr("Do it here"), description: tr("Keep it in this chat: the agent does it here"), index: here) : nil,
        ]
        rows(choices.compactMap { $0 })
    }

    /// Every choice as a row, in their order, the first one dark.
    private func rows(_ items: [Row]) -> some View {
        VStack(spacing: 0) {
            ForEach(Array(items.enumerated()), id: \.offset) { k, it in
                if k > 0 { CardRowLine() }
                DockOption(label: it.label, description: it.description, primary: k == 0) { pick(it.index) }
                    .background(k == 0 ? Palette.ink : Color.clear)
            }
        }
        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Palette.line, lineWidth: 0.5))
    }

    /// What happened after a choice, for the Up next bar.
    static func result(_ event: ChatEvent, _ i: Int) -> String {
        if event.proposal?.kind == "bug" {
            switch event.options?[safe: i]?.reply {
            case "bug-github": return BugReport.githubText
            case "bug-send": return BugReport.sentText("sent")
            case "bug-never": return tr("No more bug report offers")
            default: return tr("Not now")
            }
        }
        if event.proposal?.kind == "takeover" {
            return event.options?[safe: i]?.reply == Takeover.no ? tr("Said no") : tr("Taken over")
        }
        if event.proposal?.kind == "teammate" {
            return event.options?[safe: i]?.reply == Takeover.teammateAllow ? tr("Allowed") : tr("Declined")
        }
        guard i == 0 else { return tr("Sent: {label}", ["label": event.options?[safe: i]?.label ?? ""]) }
        switch event.proposal?.kind {
        case "split": return tr("Split into its own chat")
        case "merge": return tr("Merged")
        case "move": return tr("Moved")
        default: return tr("Sent")
        }
    }
}

/// The Archive button's word in the app's language: `TaskItem.archiveLabel` and the cards keep the English
/// ("Archive", "Back to Scheduled"); only the button shows it translated.
enum ArchiveWord {
    static func shown(_ label: String) -> String {
        switch label {
        case "Archive": return tr("Archive##verb")
        case "Back to Bots": return tr("Back to Bots")
        // "Back to Workflows": the label before the page was named Scheduled (older servers' cards).
        case "Back to Scheduled", "Back to Workflows": return tr("Back to Scheduled")
        default: return label
        }
    }
}

extension Array {
    subscript(safe i: Int) -> Element? { indices.contains(i) ? self[i] : nil }
}

/// Redraws only when what it shows changed (`.equatable()` in the chat; see EventView's `==`): `toggle` is a new
/// closure on every redraw of the chat but always does the same.
extension FoldedCard: Equatable {
    static func == (a: FoldedCard, b: FoldedCard) -> Bool {
        a.event == b.event && a.answer == b.answer && a.open == b.open && a.owner == b.owner && a.answeredBy == b.answeredBy
    }
}

/// An answered or closed card (or an older done card) in the chat: one FoldRow; a tap unfolds it.
struct FoldedCard: View {
    let event: ChatEvent
    /// How the person answered it (the next message after the card).
    var answer: PastAnswer? = nil
    let open: Bool
    var owner: String? = nil
    var answeredBy: String? = nil
    let toggle: () -> Void
    @Environment(\.chatRowAnimatesLocally) private var animateLocally

    private func runToggle() {
        if animateLocally { withAnimation(.snappy) { toggle() } } else { toggle() }
    }

    /// The question as one plain line, for its accessibility hint: every line `unmarkedLine`, line breaks as spaces.
    static func plainLine(_ md: String) -> String {
        md.split(separator: "\n", omittingEmptySubsequences: false)
            .map { String($0).unmarkedLine }
            .filter { !$0.isEmpty }
            .joined(separator: " ")
    }

    var body: some View {
        if event.kind == "done" { doneLine } else { askCard }
    }

    /// A past done card: folded to its row (the summary's first line, the picked step(s) with the note or the open
    /// to-dos); a tap shows the whole card.
    @ViewBuilder private var doneLine: some View {
        if open {
            VStack(alignment: .leading, spacing: 8) {
                Button(action: runToggle) {
                    HStack {
                        Spacer()
                        Image(systemName: "chevron.down").font(.caption2.weight(.semibold)).foregroundStyle(Palette.inkFaint)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain).accessibilityLabel(tr("Fold the card"))
                DoneCard(event: event)
                if let note = answer?.note, !note.isEmpty {
                    Text(note).font(.subheadline).foregroundStyle(Palette.inkMuted)
                        .padding(.leading, 10).overlay(alignment: .leading) { Rectangle().fill(Palette.line).frame(width: 2) }
                }
            }
        } else {
            foldRow
        }
    }

    /// A past question card: folded to its row (the question, what was picked with the note, or that the answer is the
    /// message below); a tap shows the whole card with its options (web: AskCard in Chat.tsx).
    @ViewBuilder private var askCard: some View {
        if open {
            AskCard(event: event, owner: owner, answeredBy: answeredBy, answer: answer, fold: runToggle)
        } else {
            foldRow
        }
    }

    /// The card folded: one row (FoldRow) with what came of it (CardFold.line, the same rule as the web's foldLine).
    private var foldRow: some View {
        let l = CardFold.line(event, answer: answer.map { (picked: $0.picked, note: $0.note) })
        let by = event.kind == "ask" && event.closed == nil ? answeredBy.map { tr("Answered by {name}", ["name": $0]) } : nil
        return FoldRow(icon: .fold(l.icon), title: l.title, answer: l.shownAnswer, badge: by, hint: tr("Shows the card"), open: runToggle)
    }
}

/// A passkey approval as a row of its card's list (web Dock.tsx, the approval row): "Approve with passkey · <label>",
/// under it the site, until when the request is valid and how the card closes (or that it expired). A tap opens the page
/// of another site in Safari's in-app view (SFSafariViewController: Safari's own passkeys, iCloud Keychain, for that
/// site's origin). The sheet closes by itself once the card is no longer open (Dreamshift saw the approval, or the
/// person tapped Approved on another device).
struct ApprovalButton: View {
    let approval: ApprovalInfo
    let open: Bool
    @State private var showing = false

    var body: some View {
        // Drawn again every 30 s, so a request that runs out shows as expired without a server round.
        TimelineView(.periodic(from: .now, by: 30)) { ctx in row(gone: approval.gone(now: ctx.date)) }
            .sheet(isPresented: $showing) {
                if let url = URL(string: approval.url) { SafariView(url: url).ignoresSafeArea() }
            }
            .onChange(of: open) { _, now in if !now { showing = false } }
            .onChange(of: approval.expired) { _, now in if now != nil { showing = false } }
    }

    private func isToday(_ ms: Double) -> Bool {
        Calendar.current.isDateInToday(Date(timeIntervalSince1970: ms / 1000))
    }

    /// "09:00" today, else with its day ("tomorrow 09:00", "Wed 17 Dec 09:00"): a request may stay valid for days, and
    /// "Valid until 09:00" for tomorrow morning read as already over (web/approval.ts clock). In the app's language.
    private func clock(_ ms: Double) -> String {
        let d = Date(timeIntervalSince1970: ms / 1000)
        guard Calendar.current.isDateInToday(d) else { return RemindTime.text(ms) }
        return d.formatted(Date.FormatStyle(date: .omitted, time: .shortened).locale(L10n.shared.locale))
    }

    /// The line under the row: the site · valid until · how the card closes, or that the request expired.
    private func hint(gone: Bool) -> String {
        if gone {
            let at = approval.expires ?? approval.expired ?? 0
            return isToday(at)
                ? tr("The request on {host} expired at {time}. Pick New request below for a fresh one.", ["host": approval.host, "time": clock(at)])
                : tr("The request on {host} expired ({when}). Pick New request below for a fresh one.", ["host": approval.host, "when": clock(at)])
        }
        let until = approval.expires.map { at in
            " · " + (isToday(at) ? tr("valid until {time}", ["time": clock(at)]) : tr("valid until {when}", ["when": clock(at)]))
        } ?? ""
        return approval.host + until + " · " + (approval.check != nil ? tr("this card closes by itself once you approved") : tr("tap Approved below when you are done"))
    }

    @ViewBuilder private func row(gone: Bool) -> some View {
        let primary = !gone
        let label = approval.label.flatMap { $0.isEmpty ? nil : $0 }
        Button { showing = true } label: {
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Image(systemName: "lock.fill").font(.caption.weight(.bold))
                    Text(tr("Approve with passkey") + (label.map { " · " + $0 } ?? "")).font(.subheadline.weight(.semibold))
                        .multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
                }
                Text(hint(gone: gone)).font(.caption.weight(gone ? .medium : .regular))
                    .foregroundStyle(gone ? Palette.warn : primary ? Palette.onInk.opacity(0.72) : Palette.inkMuted)
                    .multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 12).padding(.vertical, 10)
            .foregroundStyle(primary ? Palette.onInk : Palette.ink)
            .background(primary ? Palette.ink : Color.clear)
            .contentShape(Rectangle())
        }
        .buttonStyle(PressableStyle())
        .disabled(!open || gone || URL(string: approval.url) == nil)
        .accessibilityHint(tr("Opens {host} in a small window on this device", ["host": approval.host]))
    }
}

/// What a person's message after a card means for it (web/dock.ts `readAnswer`): the option(s) it picked and the note
/// after them, or a written answer (no picks).
struct PastAnswer: Hashable {
    let eventId: String
    let text: String
    let picked: [Int]
    let note: String

    static func read(eventId: String, options: [Option], text: String) -> PastAnswer {
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let replies = options.map { $0.isRemind ? "" : ($0.reply ?? $0.label).trimmingCharacters(in: .whitespacesAndNewlines) }
        let several = "I pick several of the options:\n"
        if t.hasPrefix(several) {
            let parts = t.dropFirst(several.count).components(separatedBy: "\n\n")
            let picked = (parts.first ?? "").split(separator: "\n").compactMap { l -> Int? in
                let r = l.hasPrefix("- ") ? String(l.dropFirst(2)) : String(l)
                return replies.firstIndex { !$0.isEmpty && $0 == r.trimmingCharacters(in: .whitespaces) }
            }
            if !picked.isEmpty {
                return PastAnswer(eventId: eventId, text: text, picked: picked, note: parts.dropFirst().joined(separator: "\n\n").trimmingCharacters(in: .whitespacesAndNewlines))
            }
        }
        // The longest reply first: "Send" must not win over "Send and archive".
        for i in replies.indices.filter({ !replies[$0].isEmpty }).sorted(by: { replies[$0].count > replies[$1].count }) {
            let r = replies[i]
            if t == r { return PastAnswer(eventId: eventId, text: text, picked: [i], note: "") }
            if t.hasPrefix(r + "\n\n") {
                return PastAnswer(eventId: eventId, text: text, picked: [i], note: String(t.dropFirst(r.count)).trimmingCharacters(in: .whitespacesAndNewlines))
            }
        }
        return PastAnswer(eventId: eventId, text: text, picked: [], note: "")
    }

    /// A question mark outside code and links: the text asks something (web/dock.ts `asksSomething`).
    static func asksSomething(_ text: String) -> Bool {
        text.replacingOccurrences(of: "```[\\s\\S]*?```|`[^`]*`|https?://\\S+", with: "", options: .regularExpression).contains("?")
    }

    /// A side question while a choice card is open (web/dock.ts `sideQuestion`): the message asks something (a "?"
    /// outside code and links), picks none of the card's options, and the card has options to click. It answers no
    /// card: the card stays open for the pick after it.
    static func sideQuestion(card: ChatEvent, text: String) -> Bool {
        let options = card.options ?? []
        let wantsText = card.input != nil || (options.allSatisfy(\.isRemind) && (card.commands ?? []).isEmpty && (card.browser ?? "").isEmpty)
        if card.proposal != nil || wantsText { return false }
        if !asksSomething(text) { return false }
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        // The answers of a card with several questions repeat the questions (and their "?"): an answer.
        if MultiAsk.isPagedAnswer(card, t) { return false }
        // A pick (also "option + note" with a "?" in the note) is an answer.
        let replies = options.filter { !$0.isRemind }.map { ($0.reply ?? $0.label).trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        if replies.contains(where: { t == $0 || t.hasPrefix($0 + "\n") }) { return false }
        return read(eventId: "", options: options, text: t).picked.isEmpty
    }
}

/// Above the reply box while the open card is scrolled out of sight: what waits; a tap scrolls to the card's top.
struct DockLine: View {
    let text: String
    /// "chevron.down": the line back to the card further down; "chevron.up": the folded open card, which opens here.
    var icon: String = "chevron.down"
    let open: () -> Void

    var body: some View {
        Button(action: open) {
            HStack(spacing: 8) {
                Dot(tone: .accent)
                Text(text).font(.subheadline.weight(.medium)).foregroundStyle(Palette.ink).lineLimit(1)
                Spacer(minLength: 4)
                Image(systemName: icon).font(.caption.weight(.semibold)).foregroundStyle(Palette.inkMuted)
            }
            .padding(.horizontal, 14).frame(height: 44)
            .background(Palette.surface, in: RoundedRectangle(cornerRadius: 14))
            .overlay(RoundedRectangle(cornerRadius: 14).strokeBorder(Palette.line))
        }
        .buttonStyle(PressableStyle())
    }
}

/// The "?" next to an option or a next step: a question on it (CardQA.swift; on a question card the reply box points at
/// the option, on a done card a small field opens); the answer shows under it in the card. A long-press on the option
/// still asks for the plain explanation at once.
struct ExplainButton: View {
    var onDark = false
    /// Next to a done card's next step (else an option): the words of its label.
    var step = false
    /// It has questions already: the icon is filled.
    var asked = false
    let action: () -> Void
    var body: some View {
        Button(action: action) {
            Image(systemName: asked ? "questionmark.bubble.fill" : "questionmark")
        }
        .buttonStyle(IconButtonStyle(tint: onDark ? Palette.onInk.opacity(0.75) : Palette.inkFaint))
        .accessibilityLabel(step ? tr("Ask about this next step") : tr("Ask about this option"))
    }
}

/// The open card folds to one line once the person sends something while it stays open (an Explain, a question): their
/// message and the agent's answer show right above it. The rules of web/dock.ts `sentAfterCard` and `cardFolded`, the
/// cases of web/cardfold.cases.json (CardFoldTests).
enum CardFold {
    /// The person's messages after the open card (not the agent's, Dreamshift's, or a voice message in which nothing was
    /// said; the phone's events leave out rewound ones).
    static func sentAfter(_ events: [ChatEvent], card: String) -> Int {
        guard let at = events.firstIndex(where: { $0.id == card }) else { return 0 }
        // A question on a card (`cardQ`, CardQA.swift) shows inside the card with its answer: it folds nothing.
        return events[(at + 1)...].filter { e in
            e.kind == "user" && (e.by == "person" || e.by == "coordinator") && e.voice?.state != "empty" && e.cardQ == nil
        }.count
    }

    /// `fold`: a card folded at once by a tap on this phone; `opened`: the card the person opened again and how many
    /// messages were after it then.
    static func folded(card: String, sent: Int, fold: String?, opened: (id: String, n: Int)?) -> Bool {
        if let o = opened, o.id == card, o.n == sent, fold != card { return false }
        return sent > 0 || fold == card
    }

    /// What a card folded in the chat shows (web/dock.ts `foldLine`, docs/cards.md "Folded cards"): its kind's icon, the
    /// question (or the done card's first line) and, on the right, what came of it. The cases of web/cardfold.cases.json
    /// "line" (CardFoldTests). `answer`: how the person answered it (the picked options and the note).
    static func line(_ card: ChatEvent, answer: (picked: [Int], note: String)? = nil) -> FoldLine {
        func withNote(_ labels: [String], _ note: String?) -> String {
            let n = (note ?? "").replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression).trimmingCharacters(in: .whitespacesAndNewlines)
            return [labels.joined(separator: " · "), n].filter { !$0.isEmpty }.joined(separator: " · ")
        }
        if card.kind == "done" {
            let steps = card.nextSteps ?? []
            let many = card.chosenMany ?? []
            let idx = !many.isEmpty ? many : (card.chosen.map { [$0] } ?? [])
            let picked = idx.compactMap { steps[safe: $0]?.label }.filter { !$0.isEmpty }
            let base = FoldLine(icon: .done, title: firstLine(card.summary ?? ""))
            if !picked.isEmpty { return base.with(answer: withNote(picked, answer?.note)) }
            let open = (card.todos ?? []).filter { $0.done != true }.count
            if open == 1 { return base.with(key: "1 to-do open") }
            if open > 1 { return base.with(key: "{n} to-dos open", n: open) }
            return base
        }
        let kind = card.proposal?.kind
        let icon: FoldLine.Icon = card.approval != nil ? .approval : kind.map { ["risky-login", "hard-site", "site-blocked"].contains($0) } == true ? .warn : card.proposal != nil ? .suggest : .question
        let base = FoldLine(icon: icon, title: firstLine(card.question ?? ""))
        if !(card.closed ?? "").isEmpty { return base.with(key: "No longer needed") }
        if card.approval?.done != nil { return base.with(key: "Approved") }
        if card.byOrchestrator == true { return base.with(key: "Answered by Dreamshift") }
        // Its watch saw the step work and answered it (server/cardwatch.ts, #5735).
        if card.watch?.done != nil { return base.with(key: "Done by itself") }
        // A proposal keeps the option the person picked (#5734).
        if card.proposal != nil, let c = card.chosen, let label = card.options?[safe: c]?.label, !label.isEmpty { return base.with(answer: label) }
        guard let answer else { return base }
        let opts = card.options ?? []
        let labels = answer.picked.compactMap { opts[safe: $0]?.label }.filter { !$0.isEmpty }
        if !labels.isEmpty { return base.with(answer: withNote(labels, answer.note)) }
        return base.with(key: "You replied below")
    }

    /// The first line with text, without Markdown marks (web/dock.ts `firstLine`): `#`/`>` only where they start a
    /// heading or a quote.
    static func firstLine(_ t: String) -> String {
        t.components(separatedBy: "\n").lazy.map(\.unmarkedLine).first { !$0.isEmpty } ?? ""
    }
}

/// One folded card's line (web/dock.ts `FoldLine`): `answer` is the person's own text, shown as is; `answerKey` a status
/// to translate (`n` fills "{n}").
struct FoldLine: Equatable, Decodable {
    enum Icon: String, Decodable { case question, done, suggest, warn, approval }
    var icon: Icon
    var title: String
    var answer: String? = nil
    var answerKey: String? = nil
    var n: Int? = nil

    func with(answer: String) -> FoldLine { var l = self; l.answer = answer; return l }
    func with(key: String, n: Int? = nil) -> FoldLine { var l = self; l.answerKey = key; l.n = n; return l }

    /// The right side in the app's language.
    var shownAnswer: String {
        if let answer { return answer }
        switch answerKey {
        case "You replied below": return tr("You replied below")
        case "No longer needed": return tr("No longer needed")
        case "Approved": return tr("Approved")
        case "Answered by Dreamshift": return tr("Answered by Dreamshift")
        case "Done by itself": return tr("Done by itself")
        case "1 to-do open": return tr("1 to-do open")
        case "{n} to-dos open": return tr("{n} to-dos open", ["n": n ?? 0])
        default: return answerKey ?? ""
        }
    }
}

/// Every folded card in the chat is this one row (web DecisionLook.tsx `FoldRow`, docs/cards.md "Folded cards"): the
/// kind's icon in a soft square, the question or title on one line and, on the right, what came of it (muted, at most
/// about half the width; the title gets the room first). A tap anywhere shows the whole card.
struct FoldRow: View {
    enum Glyph: Equatable { case fold(FoldLine.Icon), symbol(String) }
    let icon: Glyph
    let title: String
    var answer: String = ""
    /// The answer in the accent colour ("Show card" on the open card folded at the end of the chat).
    var accent = false
    /// A small badge before the answer ("Answered by Alice").
    var badge: String? = nil
    var hint: String = tr("Shows the whole card")
    let open: () -> Void

    private var symbol: String {
        switch icon {
        case .symbol(let s): return s
        case .fold(let i):
            switch i {
            case .question: return "questionmark"
            case .done: return "checkmark"
            case .suggest: return "sparkles"
            case .warn: return "exclamationmark.triangle"
            case .approval: return "lock.fill"
            }
        }
    }

    private var chip: (fill: Color, ink: Color) {
        switch icon {
        case .fold(.done): (Palette.live.opacity(0.12), Palette.live)
        case .fold(.warn): (Palette.warn.opacity(0.16), Palette.warn)
        case .fold(.suggest): (Palette.infoSoft, Palette.info)
        default: (Palette.surfaceHover, Palette.inkMuted)
        }
    }

    var body: some View {
        let c = chip
        Button(action: open) {
            HStack(spacing: 8) {
                Image(systemName: symbol).font(.caption2.weight(.bold))
                    .frame(width: 18, height: 18)
                    .background(c.fill, in: RoundedRectangle(cornerRadius: 5, style: .continuous))
                    .foregroundStyle(c.ink)
                    .accessibilityHidden(true)
                FoldTitleAnswer().callAsFunction {
                    Text(title).font(.subheadline.weight(.medium)).foregroundStyle(Palette.ink)
                        .lineLimit(1).truncationMode(.tail)
                    if !answer.isEmpty || badge != nil {
                        HStack(spacing: 6) {
                            if let badge {
                                Text(badge).font(.caption2.weight(.medium)).foregroundStyle(Palette.inkMuted).lineLimit(1)
                                    .padding(.horizontal, 6).padding(.vertical, 2)
                                    .background(Palette.surfaceHover, in: Capsule())
                                    .fixedSize()
                            }
                            if !answer.isEmpty {
                                Text(answer).font(.footnote.weight(accent ? .medium : .regular))
                                    .foregroundStyle(accent ? (PartColor.of("action") ?? Palette.ink) : Palette.inkFaint)
                                    .lineLimit(1).truncationMode(.tail)
                            }
                        }
                    }
                }
                Image(systemName: "chevron.right").font(.caption2.weight(.semibold)).foregroundStyle(Palette.inkFaint)
                    .accessibilityHidden(true)
            }
            .padding(.horizontal, 12).padding(.vertical, 9)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Palette.surface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Palette.line, lineWidth: 1))
            .contentShape(Rectangle())
        }
        .buttonStyle(PressableStyle())
        .accessibilityElement(children: .ignore)
        .accessibilityLabel([title, badge ?? "", answer].filter { !$0.isEmpty }.joined(separator: ", "))
        .accessibilityAddTraits(.isButton)
        .accessibilityHint(hint)
    }
}

/// The title and the answer of a fold row on one line: the answer takes what it needs up to half the width (more when
/// the title is short), the title the rest; each ends with "…" when it does not fit.
private struct FoldTitleAnswer: Layout {
    private let gap: CGFloat = 8

    private func widths(_ total: CGFloat?, _ subviews: Subviews) -> [CGFloat] {
        let ideal = subviews.map { $0.sizeThatFits(.unspecified).width }
        guard subviews.count > 1 else { return [min(ideal.first ?? 0, total ?? .infinity)] }
        guard let total else { return ideal }
        let room = max(0, total - gap)
        let answer = min(ideal[1], max(room - ideal[0], room / 2))
        return [room - answer, answer]
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let ws = widths(proposal.width, subviews)
        let h = subviews.indices.map { subviews[$0].sizeThatFits(ProposedViewSize(width: ws[$0], height: nil)).height }.max() ?? 0
        let w = proposal.width ?? (ws.reduce(0, +) + (subviews.count > 1 ? gap : 0))
        return CGSize(width: w, height: h)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let ws = widths(bounds.width, subviews)
        guard let first = subviews.first else { return }
        first.place(at: CGPoint(x: bounds.minX, y: bounds.midY), anchor: .leading, proposal: ProposedViewSize(width: ws[0], height: bounds.height))
        if subviews.count > 1 {
            subviews[1].place(at: CGPoint(x: bounds.maxX, y: bounds.midY), anchor: .trailing, proposal: ProposedViewSize(width: ws[1], height: bounds.height))
        }
    }
}

/// The open card folded to one line at the end of the chat (web Dock.tsx `FoldedOpenCard`): the person sent something
/// while it stays open, so their message and the agent's answer show right above it. The card's fold icon and title, and
/// "Show card"; a tap shows the card whole again. A decision stack shows its list icon and title.
struct FoldedOpenCard: View {
    var card: ChatEvent? = nil
    var stackTitle: String? = nil
    let open: () -> Void

    var body: some View {
        if let card {
            let l = CardFold.line(card)
            FoldRow(icon: .fold(l.icon), title: l.title, answer: tr("Show card"), accent: true, open: open)
        } else {
            FoldRow(icon: .symbol("list.bullet"), title: tr("Decisions") + " · " + (stackTitle ?? ""), answer: tr("Show card"), accent: true, open: open)
        }
    }
}

/// The open done card (web/dock.ts `movesOn`): a person's message after it moves the work on, unless it is a question
/// only ("wait"), an Explain, one the agent only answered, or a voice message in which nothing was said (the service
/// gives it to nobody). The phone's events leave out rewound ones.
enum DockRules {
    static func movesOn(_ e: ChatEvent) -> Bool {
        e.kind == "user" && (e.handover == true || (e.by != "system" && e.by != "orchestrator")) && e.explain != true && e.asks != true && e.mode != "wait" && e.voice?.state != "empty"
    }

    /// A person's message below an open card closes it (web/dock.ts `closesCard`): any message, also a question the
    /// agent only answers or a voice message still on its way; not an Explain, not Dreamshift's or an agent's messages,
    /// not a voice message in which nothing was said.
    static func closesCard(_ e: ChatEvent) -> Bool {
        e.kind == "user" && e.explain != true && e.by == "person" && e.voice?.state != "empty"
    }

    /// The question card a person's message below it answers (web/dock.ts `answeredBelow`): the newest question card
    /// (not a proposal) above their last message. It leaves the dock at once, before Dreamshift marks it answered, and
    /// shows right above that message; an older open card (one that waits for the computer) stays open. The cases of
    /// web/dock.cases.json "open" and web/chatrows.cases.json.
    static func answeredBelow(_ events: [ChatEvent]) -> Set<String> {
        guard let last = events.lastIndex(where: closesCard),
              let card = events[..<last].last(where: { $0.kind == "ask" && $0.proposal == nil }) else { return [] }
        return [card.id]
    }

    /// Open bug-report offer cards (`proposal.kind == "bug"`) superseded by a later `done` card or by a person's direct
    /// message while no plain question card consumed that message (web/dock.ts `supersededBugOffers`).
    static func supersededBugOffers(_ events: [ChatEvent]) -> Set<String> {
        var out: Set<String> = []
        var waitingPlain: [ChatEvent] = []
        var openBugs: [String] = []
        for e in events {
            if e.kind == "ask" {
                let plainTakesReply =
                    e.proposal == nil &&
                    e.closed == nil &&
                    e.byOrchestrator != true &&
                    e.watch?.done == nil &&
                    e.approval?.done == nil &&
                    e.deciding != true &&
                    !(e.answered == true && !(e.commands ?? []).isEmpty && (e.options ?? []).isEmpty)
                if plainTakesReply {
                    waitingPlain.append(e)
                } else if e.proposal?.kind == "bug", e.answered != true, e.closed == nil, e.deciding != true {
                    openBugs.append(e.id)
                }
            } else if e.kind == "activity", e.act == "remind" {
                waitingPlain.removeAll { $0.answered == true }
            } else if e.kind == "done" {
                out.formUnion(openBugs)
                openBugs.removeAll()
                waitingPlain.removeAll()
            } else if e.kind == "user", e.by != "system", e.by != "orchestrator", e.explain != true, e.voice?.state != "empty" {
                if !waitingPlain.isEmpty {
                    let body = Attachments.split(e.text ?? "").body
                    waitingPlain = waitingPlain.filter { e.asks == true && PastAnswer.sideQuestion(card: $0, text: body) }
                } else if !openBugs.isEmpty {
                    out.formUnion(openBugs)
                    openBugs.removeAll()
                }
            }
        }
        return out
    }
}

/// A card's small form (ask_user `fields`), in the decision look (web Dock.tsx CardFields): one row per field with its
/// label and value, typed in the chat's reply box ("Field 2 of 2 · Code", CardTarget). The field the box writes is
/// framed and says so; a filled one has ✓. A tap on a row moves the reply box there with its value to edit. A card
/// without options gets Send under the fields. The message says "label: value" per line (CardParts.fieldsReply).
struct CardForm: View {
    let fields: [CardFieldItem]
    /// The card's values (DockAskCard's state), read through the binding: a field's text binding must read what it just
    /// wrote. A copy handed down at the last build was older than the text field after quick keys, and SwiftUI put that
    /// older text back into the field before the card built again ("ACME-71" became "ACME-"). Written only through `edit`.
    @Binding var values: [String]
    /// The field the reply box writes now, nil when it points elsewhere.
    let at: Int?
    let hasOptions: Bool
    let point: (Int) -> Void
    let send: () -> Void
    /// The card's id: the field's mic records into its own box ("card:<id>:<field>").
    var cardId: String = ""
    /// The person types elsewhere (the reply box): the first field then does not take the keyboard when the card comes in.
    var typing: Bool = false
    var micShown: Bool = true
    var api: API? = nil
    /// A field's text, typed into the field.
    var edit: (Int, String) -> Void = { _, _ in }
    /// Dictated words for a field.
    var dictated: (Int, String) -> Void = { _, _ in }
    @FocusState private var focusedField: Int?
    @State private var focusedOnce = false

    private var ready: Bool { values.contains { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty } }

    var body: some View {
        VStack(spacing: 0) {
            ForEach(Array(fields.enumerated()), id: \.offset) { i, f in
                if i > 0 { CardRowLine() }
                row(i, f)
            }
            if !hasOptions {
                CardRowLine()
                DockOption(label: tr("Send"), primary: ready) { send() }
                    .background(ready ? Palette.ink : Color.clear)
                    .disabled(!ready)
                    .accessibilityIdentifier("card-fields-send")
            }
        }
        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Palette.line, lineWidth: 0.5))
        .accessibilityElement(children: .contain)
        .accessibilityLabel(tr("Form"))
        .onAppear {
            // The first empty field takes the keyboard when the card comes in, but never while the person types elsewhere.
            guard !focusedOnce else { return }
            focusedOnce = true
            if let first = CardParts.autofocusField(values, typing: typing) { DispatchQueue.main.async { focusedField = first } }
        }
        .onChange(of: focusedField) { _, now in if let now { point(now) } }
    }

    /// ↵ in a one-line field: on to the next field, or send the form, or close the keyboard.
    private func advance(_ i: Int) {
        switch CardParts.afterField(i, values: values, hasOptions: hasOptions) {
        case .field(let n): focusedField = n
        case .send: focusedField = nil; send()
        case .done: focusedField = nil
        }
    }

    private func row(_ i: Int, _ f: CardFieldItem) -> some View {
        let raw = values[safe: i] ?? ""
        let v = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let on = at == i
        let long = f.kind == "long"
        // The font never changes while the field has the keyboard: a new font on a focused field makes SwiftUI set the
        // field's text again, and keys typed in that moment were lost ("ACME-71" became "AE-71" when the first key
        // turned the weight bold). A filled field turns bold once the keyboard leaves it; a code field is always monospaced.
        let bold = !v.isEmpty && focusedField != i
        let valueFont: Font = f.kind == "code" ? .subheadline.weight(bold ? .semibold : .regular).monospaced() : .subheadline.weight(bold ? .semibold : .regular)
        let hint = f.placeholder?.isEmpty == false ? f.placeholder! : tr("Field {n} of {of}", ["n": i + 1, "of": fields.count])
        let text = Binding<String>(get: { values[safe: i] ?? "" }, set: { edit(i, $0) })
        return HStack(alignment: .center, spacing: 8) {
            VStack(alignment: .leading, spacing: 2) {
                Text(f.label).font(.caption).foregroundStyle(Palette.inkMuted)
                    .multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
                TextField(hint, text: text, axis: long ? .vertical : .horizontal)
                    .font(valueFont).foregroundStyle(Palette.ink)
                    .lineLimit(long ? 1...5 : 1...1)
                    .focused($focusedField, equals: i)
                    .submitLabel(long ? .return : (i + 1 < fields.count ? .next : .done))
                    .onSubmit { if !long { advance(i) } }
                    .accessibilityIdentifier("card-field-input-\(i)")
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if !v.isEmpty {
                Image(systemName: "checkmark").font(.footnote.weight(.bold)).foregroundStyle(Palette.live)
            }
            if micShown, !cardId.isEmpty {
                CardFieldMic(box: "card:\(cardId):\(i)", api: api, current: { values[safe: i] ?? "" }, put: { dictated(i, $0) })
            }
        }
        .padding(.horizontal, 12).padding(.vertical, 10)
        .background(on ? Palette.surfaceHover : Color.clear)
        .overlay(alignment: .leading) { if on { Rectangle().fill(Palette.ink).frame(width: 2) } }
        .contentShape(Rectangle())
        .onTapGesture { focusedField = i }
        .accessibilityIdentifier("card-field-\(i)")
        .accessibilityElement(children: .contain)
        .accessibilityAddTraits(on ? .isSelected : [])
    }
}

/// The small mic at the right of a form field: tap to record, tap again to stop; the words come in at the end of the
/// field (DictationJobs, the same path as the reply box's mic). One microphone: while another box records, it waits.
private struct CardFieldMic: View {
    let box: String
    let api: API?
    let current: () -> String
    let put: (String) -> Void
    @ObservedObject private var voice: VoiceNote
    @ObservedObject private var dictation: Dictation
    @ObservedObject private var jobs = DictationJobs.shared

    init(box: String, api: API?, current: @escaping () -> String, put: @escaping (String) -> Void) {
        self.box = box; self.api = api; self.current = current; self.put = put
        let b = VoiceRecorder.shared.box(box)
        _voice = ObservedObject(wrappedValue: b.voice)
        _dictation = ObservedObject(wrappedValue: b.dictation)
    }

    private var recording: Bool { voice.phase != .idle }
    private var working: Bool { dictation.busy || jobs.working(box) }

    var body: some View {
        Button {
            if recording {
                Haptics.light()
                VoiceRecorder.shared.stopToBox(box, before: current(), api: api, keep: put)
            } else {
                guard !working else { return }
                guard VoiceRecorder.shared.mayStart(box) else { Haptics.warning(); return }
                Haptics.medium()
                UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
                dictation.prefix = current()
                withAnimation(.spring(response: 0.22, dampingFraction: 0.7)) { voice.begin(); voice.phase = .locked }
                Task { await dictation.start(); if case .failed = dictation.state { voice.reset() } }
            }
        } label: {
            Image(systemName: recording ? "stop.fill" : (working ? "hourglass" : "mic.fill"))
                .font(.system(size: 14, weight: .semibold))
                .foregroundStyle(recording ? Palette.danger : Palette.inkMuted)
                .frame(width: 32, height: 32)
                .background(recording ? Palette.danger.opacity(0.14) : Palette.surfaceHover, in: Circle())
                .contentShape(Rectangle().inset(by: -6))
        }
        .buttonStyle(.plain)
        .disabled(working && !recording)
        .accessibilityLabel(recording ? tr("Stop recording") : tr("Dictate"))
        .onAppear { Dictation.prewarm(); DictationJobs.shared.show(box, put: put); VoiceRecorder.shared.show(box) }
        .onDisappear {
            DictationJobs.shared.hide(box)
            VoiceRecorder.shared.hide(box)
            // A recording must not be lost when the card goes: its words go into the field's saved draft (`put`).
            if recording { VoiceRecorder.shared.stopToBox(box, before: current(), api: api, keep: put) }
        }
    }
}
