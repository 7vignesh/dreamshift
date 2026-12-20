import SwiftUI

/// `GET /api/setup-items` (server/routes/setup.ts `checklist`): the setup checklist and the setup session's task.
struct SetupItemsPage: Decodable, Equatable {
    var items: [SetupItemRow]
    var open: Int
    var setupTask: String?
}

/// One item of the checklist. `phone`: why only a computer can do it (server/setupitems.ts); the phone then offers a
/// computer join code instead.
struct SetupItemRow: Decodable, Equatable, Identifiable {
    var id: String
    var title: String
    var about: String?
    var optional: Bool?
    var recommended: Bool?
    var phone: String?
    /// todo | running | done | skipped | declined | na
    var state: String
    var detail: String?
    /// Cua Driver's next try by itself after a failed install on Windows (with `detail` saying why).
    var retryAt: Double?

    var isOpen: Bool { state == "todo" || state == "running" }

    /// A failed Cua Driver install on Windows (server/setupitems.ts `serverCuaState`): why, and when it tries again by itself.
    static func cuaFailedLine(_ detail: String, _ retryAt: Double, now: Date = Date()) -> String {
        retryAt > now.timeIntervalSince1970 * 1000
            ? tr(detail) + " " + tr("Dreamshift tries again on its own: {when}.", ["when": RemindTime.text(retryAt)])
            : tr(detail)
    }
}

extension API {
    func setupItems() async throws -> SetupItemsPage {
        try JSONDecoder().decode(SetupItemsPage.self, from: await send("/api/setup-items"))
    }

    /// done | skip | decline | unskip; the checklist as it is then.
    func setupItem(_ id: String, _ action: String) async throws -> SetupItemsPage {
        let safe = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id
        return try JSONDecoder().decode(SetupItemsPage.self, from: await send("/api/setup-items/\(safe)", method: "POST", body: ["action": action]))
    }
}

/// The setup session's chat (TaskDetailView): the open items of the checklist, nil when this chat is not the setup
/// session (or the server has no checklist for the phone).
enum SetupChecklist {
    /// How far the setup is, for the top bar's Setup button (a ring and "3/13", like the web's SetupButton).
    @MainActor static func progress(_ api: API?, taskId: String) async -> SetupProgress? {
        guard let api, !api.pairing.isDemo, let page = try? await api.setupItems(), page.setupTask == taskId else { return nil }
        return page.progress
    }
}

/// Done of all items, counted as the web does (web/setupItems.ts `progress`): not-applicable and turned-down items left out.
struct SetupProgress: Equatable {
    var done: Int
    var total: Int
    var open: Int
}

extension SetupItemsPage {
    var progress: SetupProgress {
        let counted = items.filter { $0.state != "na" && $0.state != "declined" }
        return SetupProgress(done: counted.filter { $0.state == "done" }.count, total: counted.count, open: counted.filter(\.isOpen).count)
    }
}

/// The setup's progress as a small ring (the setup chat's top bar button; web `SetupRing`).
struct SetupRing: View {
    let done: Int
    let total: Int
    var size: CGFloat = 16

    var body: some View {
        let part = total > 0 ? min(1, CGFloat(done) / CGFloat(total)) : 0
        ZStack {
            Circle().stroke(Palette.line, lineWidth: 2.5)
            Circle().trim(from: 0, to: part)
                .stroke(Palette.live, style: StrokeStyle(lineWidth: 2.5, lineCap: .round))
                .rotationEffect(.degrees(-90))
        }
        .frame(width: size - 2, height: size - 2)
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

/// The checklist as a sheet of the setup session's chat (docs/phone-setup.md "The tour and the checklist"): per item
/// I did it, Later and No (and Back to the list for one put off or turned down); an item only a computer can do says
/// why and shows a computer join code for the desktop app.
@MainActor
struct SetupChecklistSheet: View {
    let api: API
    @Environment(\.dismiss) private var dismiss
    @State private var page: SetupItemsPage?
    @State private var busy: String?
    @State private var error: String?
    /// The computer join code (POST /api/mesh/join, kind desktop) and the item it was asked for.
    @State private var code: MeshJoin?
    @State private var codeFor: String?
    @State private var making = false
    @State private var copied = false

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    if let error { Text(error).font(.footnote).foregroundStyle(Palette.danger) }
                    if let page {
                        ForEach(page.items.filter { $0.state != "na" }) { item in itemCard(item) }
                    } else if error == nil {
                        SkeletonRows(count: 4, meta: false, leading: .check, trailing: .chevron)
                    }
                }
                .padding(16)
            }
            .background(Palette.bg)
            .navigationTitle(tr("Setup"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button(tr("Done")) { dismiss() } } }
            .refreshable { await load() }
        }
        // The setup agent ticks items while the sheet is open: look again every 5 s, as Android does.
        .task {
            while !Task.isCancelled {
                await load()
                try? await Task.sleep(for: .seconds(5))
            }
        }
    }

    private func itemCard(_ item: SetupItemRow) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .top, spacing: 10) {
                icon(item.state).frame(width: 22, height: 22)
                VStack(alignment: .leading, spacing: 3) {
                    Text(tr(item.title)).font(.subheadline.weight(.semibold))
                        .foregroundStyle(item.state == "skipped" || item.state == "declined" ? Palette.inkFaint : Palette.ink)
                    if let about = item.about, !about.isEmpty { Text(tr(about)).font(.footnote).foregroundStyle(Palette.inkMuted) }
                    if let d = item.detail, !d.isEmpty, item.state != "todo" { Text(d).font(.caption).foregroundStyle(Palette.inkFaint) }
                    if let d = item.detail, !d.isEmpty, item.state == "todo", let at = item.retryAt { Text(SetupItemRow.cuaFailedLine(d, at)).font(.caption).foregroundStyle(Palette.inkMuted) }
                }
                Spacer(minLength: 0)
            }
            if item.isOpen, let why = item.phone, !why.isEmpty {
                Notice(tone: .warn) {
                    VStack(alignment: .leading, spacing: 8) {
                        Text(tr(why))
                        if codeFor == item.id, let code {
                            computerCode(code)
                        } else {
                            Button(making ? tr("Making a code…") : tr("Show a computer code")) { Task { await makeCode(for: item.id) } }
                                .font(.footnote.weight(.semibold)).disabled(making)
                        }
                    }
                }
            }
            if item.isOpen {
                HStack(spacing: 8) {
                    action(tr("I did it"), item, "done", primary: true)
                    action(tr("Later"), item, "skip")
                    action(tr("No"), item, "decline")
                }
            } else if item.state == "skipped" || item.state == "declined" {
                // Later and No are not final: as on the web and Android, the item goes back on the list.
                action(tr("Back to the list"), item, "unskip")
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .raisedCard()
    }

    private func computerCode(_ j: MeshJoin) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            if let img = QRImage.make(j.code) {
                Image(uiImage: img).interpolation(.none).resizable().scaledToFit().frame(maxWidth: 200).frame(maxWidth: .infinity)
            }
            Text(j.code).font(.caption.monospaced()).textSelection(.enabled).lineLimit(3)
            Button {
                UIPasteboard.general.setItems([[UIPasteboard.typeAutomatic: j.code]], options: [.expirationDate: Date().addingTimeInterval(1800)])
                copied = true
            } label: { Label(copied ? tr("Copied") : tr("Copy the code"), systemImage: copied ? "checkmark" : "doc.on.doc") }
                .font(.footnote.weight(.semibold))
            Text(tr("Valid 30 minutes")).font(.caption)
        }
    }

    private func action(_ title: String, _ item: SetupItemRow, _ act: String, primary: Bool = false) -> some View {
        Button { Task { await run(item.id, act) } } label: {
            CapsuleLabel(title, primary: primary, small: true)
        }
        .buttonStyle(PressableStyle())
        .disabled(busy != nil)
    }

    @ViewBuilder private func icon(_ state: String) -> some View {
        switch state {
        case "done": StatusMark(.done, size: .inline)
        case "running": StatusMark(.working, size: .inline)
        case "skipped", "declined": StatusMark(.canceled, size: .inline)
        default: StatusMark(.todo, size: .inline)
        }
    }

    private func load() async {
        do {
            page = try await api.setupItems()
            error = nil
        } catch { self.error = error.localizedDescription }
    }

    private func run(_ id: String, _ act: String) async {
        guard busy == nil else { return }
        busy = id
        defer { busy = nil }
        do {
            page = try await api.setupItem(id, act)
            error = nil
        } catch { self.error = error.localizedDescription }
    }

    private func makeCode(for id: String) async {
        making = true
        defer { making = false }
        do {
            code = try await api.meshJoin("desktop")
            codeFor = id
            copied = false
            error = nil
        } catch { self.error = error.localizedDescription }
    }
}
