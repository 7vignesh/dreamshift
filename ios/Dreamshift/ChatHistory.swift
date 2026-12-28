import SwiftUI

/// The task shown in the list can include attention needed in another tab. The open chat always reads the real task.
enum ChatHistory {
    static func tabs(_ task: TaskItem?, _ all: [TaskItem]) -> [TaskItem] {
        guard let task else { return [] }
        let main = all.first { $0.id == task.sideOf } ?? task
        return [main] + all.filter { $0.sideOf == main.id && ($0.status != "archived" || main.status == "archived") }
            .sorted { ($0.createdAt ?? 0) < ($1.createdAt ?? 0) }
    }

    /// web/sidechats.ts forLists. A missing parent (e.g. another archive page) leaves the child accessible.
    static func rollUp(_ all: [TaskItem]) -> [TaskItem] {
        let ids = Set(all.map(\.id))
        let sides = Dictionary(grouping: all.filter { $0.sideOf != nil && $0.status != "archived" }, by: { $0.sideOf ?? "" })
        func works(_ t: TaskItem) -> Bool { t.busy || (t.status == "working" && !t.needsYou) }
        return all.compactMap { main -> TaskItem? in
            if let parent = main.sideOf, ids.contains(parent) { return nil }
            guard main.status != "archived", let tabs = sides[main.id] else { return main }
            var row = main
            if tabs.contains(where: { $0.needsYou && !(works(main) && $0.asking != true && $0.pending == "done") }) {
                row.asking = true
            } else if !main.needsYou && !works(main) && tabs.contains(where: works) {
                row.busy = true
            }
            return row
        }
    }

    static func message(_ e: ChatEvent) -> Bool { e.kind == "user" && e.by == "person" && e.queued != true && !e.id.hasPrefix("local-") }
    static func checkpoint(_ t: TaskItem?, _ e: ChatEvent) -> Bool {
        message(e) && (e.uuid != nil || (t?.provider ?? "claude") != "claude")
    }

    struct Command: Decodable, Identifiable, Equatable {
        struct Run: Decodable, Equatable { let kind: String; let id: String? }
        var id: String { name }
        let name: String
        let description: String
        let aliases: [String]?
        let argumentHint: String?
        let run: Run
    }

    /// The commands for the draft; the slash and name as a Chinese or Japanese keyboard types them count too
    /// (TextIn.slashDraft).
    static func matches(_ typed: String, _ commands: [Command]) -> [Command] {
        guard let draft = TextIn.slashDraft(typed), draft.range(of: #"^/[\w:.-]*$"#, options: .regularExpression) != nil else { return [] }
        let q = draft.dropFirst().lowercased()
        if q.isEmpty { return commands }
        return commands.compactMap { cmd -> (Int, Command)? in
            if cmd.name.lowercased().hasPrefix(q) { return (0, cmd) }
            if cmd.aliases?.contains(where: { $0.lowercased().hasPrefix(q) }) == true { return (1, cmd) }
            if cmd.name.lowercased().contains(q) { return (2, cmd) }
            if q.count >= 3 && cmd.description.lowercased().contains(q) { return (3, cmd) }
            return nil
        }.sorted { $0.0 < $1.0 }.map { $0.1 }
    }

    static func local(_ typed: String, _ commands: [Command]) -> Command? {
        let draft = TextIn.slashDraft(typed.trimmingCharacters(in: .whitespacesAndNewlines)) ?? typed
        let parts = draft.trimmingCharacters(in: .whitespacesAndNewlines).split(maxSplits: 1) { $0 == " " || $0 == "\t" }
        guard let first = parts.first, first.hasPrefix("/") else { return nil }
        let name = String(first.dropFirst())
        guard let cmd = commands.first(where: { $0.name == name || $0.aliases?.contains(name) == true }),
              cmd.run.kind != "agent", cmd.name != "compact" || parts.count == 1 else { return nil }
        return cmd
    }

    struct Preview: Decodable {
        struct Files: Decodable { let canRewind: Bool; let filesChanged: [String]?; let error: String? }
        struct Conversation: Decodable { let ok: Bool; let later: Int; let error: String? }
        let files: Files
        let conversation: Conversation
    }
    struct Restored: Decodable { let text: String }
    struct Opened: Decodable { let newTaskId: String; let text: String? }
}

extension API {
    func historyAction<T: Decodable>(_ id: String, _ action: String, _ body: [String: Any] = [:]) async throws -> T {
        let data = try await send("/api/tasks/\(API.pathPart(id))/\(action)", method: "POST", body: body)
        return try JSONDecoder().decode(T.self, from: data)
    }
    func slashCommands(_ id: String) async throws -> [ChatHistory.Command] {
        let data = try await send("/api/tasks/\(API.pathPart(id))?slash=1")
        return try JSONDecoder().decode([ChatHistory.Command].self, from: data)
    }
}

struct SideTabs: View {
    let tabs: [TaskItem]
    let current: String
    let open: (String) -> Void
    let archive: ((TaskItem) -> Void)?
    let add: (() -> Void)?

    var body: some View {
        if tabs.count > 1 {
            ScrollViewReader { proxy in
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(tabs) { t in
                            HStack(spacing: 6) {
                                Button { open(t.id) } label: {
                                    let mark = t.needsYou ? "● " : (t.busy || t.status == "working" ? "… " : "")
                                    Text(mark + t.title).lineLimit(1).frame(maxWidth: 170)
                                }
                                if let archive, t.sideOf != nil, t.status != "archived" {
                                    Button { archive(t) } label: { Image(systemName: "xmark").frame(width: 32, height: 36) }
                                        .accessibilityLabel(tr("Archive this side chat"))
                                }
                            }
                            .font(.subheadline).padding(.horizontal, 12).frame(minHeight: 40)
                            .foregroundStyle(t.id == current ? Palette.ink : Palette.inkMuted)
                            .background(t.id == current ? Palette.surfaceStrong : Palette.surface, in: Capsule())
                            .id(t.id)
                        }
                        if let add { Button(tr("New side chat"), systemImage: "plus", action: add).labelStyle(.iconOnly) }
                    }.padding(.horizontal, 12).padding(.vertical, 4)
                }
                .onAppear { proxy.scrollTo(current, anchor: .center) }
            }
        }
    }
}

struct ChatCommandMenu: View {
    let items: [ChatHistory.Command]
    let pick: (ChatHistory.Command) -> Void
    var body: some View {
        if !items.isEmpty {
            ScrollView {
                LazyVStack(alignment: .leading) {
                    ForEach(items) { command in
                        Button { pick(command) } label: {
                            VStack(alignment: .leading) {
                                Text("/" + command.name + (command.argumentHint.map { " " + $0 } ?? ""))
                                Text(command.run.kind == "agent" ? command.description : tr(command.description))
                                    .font(.caption).foregroundStyle(Palette.inkMuted)
                            }.frame(maxWidth: .infinity, alignment: .leading).padding(.vertical, 4)
                        }
                    }
                }
            }.frame(maxHeight: 164)
        }
    }
}

/// Show the server's actual preview for the selected message before any destructive operation.
/// The details of a message are a pushed page over the list, so Back and the swipe from the left edge lead back to it.
struct RewindSheet: View {
    let api: API
    let id: String
    let messages: [ChatEvent]
    let restored: (String?) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var selectedId: String?
    @State private var busy = false

    var body: some View {
        NavigationStack {
            Group {
                if messages.count == 1, let only = messages.first {
                    RewindDetails(api: api, id: id, target: only, busy: $busy, restored: finish)
                } else {
                    List {
                        if messages.isEmpty { Text(tr("No message to rewind to yet.")) }
                        ForEach(messages) { message in
                            Button { selectedId = message.id } label: { Text(message.text ?? "").lineLimit(3) }
                        }
                    }
                    .navigationDestination(item: $selectedId) { eventId in
                        if let target = messages.first(where: { $0.id == eventId }) {
                            RewindDetails(api: api, id: id, target: target, busy: $busy, restored: finish)
                        }
                    }
                }
            }
            .navigationTitle(tr("Rewind"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button(tr("Cancel")) { dismiss() }.disabled(busy) } }
        }.interactiveDismissDisabled(busy)
    }

    private func finish(_ text: String?) {
        restored(text)
        dismiss()
    }
}

/// One message's rewind preview and its restore buttons.
private struct RewindDetails: View {
    let api: API
    let id: String
    let target: ChatEvent
    @Binding var busy: Bool
    let restored: (String?) -> Void
    @State private var preview: ChatHistory.Preview?
    @State private var failure: String?

    var body: some View {
        List {
            Text(target.text ?? "").lineLimit(3)
            if let failure { Text(failure).foregroundStyle(Palette.danger) }
            if let preview { details(preview) }
            else if failure == nil { SkeletonRows(count: 2) }
        }
        .navigationTitle(tr("Rewind"))
        .navigationBarTitleDisplayMode(.inline)
        .navigationBarBackButtonHidden(busy)
        .task(id: target.id) {
            do { preview = try await api.historyAction(id, "rewind-preview", ["eventId": target.id]) }
            catch { failure = error.localizedDescription }
        }
    }

    @ViewBuilder private func details(_ p: ChatHistory.Preview) -> some View {
        Section {
            Text(tr("Chat entries to remove: {n}", ["n": p.conversation.later]))
            if let message = p.conversation.error { Text(message) }
            if let message = p.files.error { Text(message) }
            let paths = p.files.filesChanged ?? []
            if paths.isEmpty && p.files.canRewind { Text(tr("No file changes since then")) }
            ForEach(paths, id: \.self) { Text($0).font(.caption) }
        }
        Section {
            Button(tr("Restore code and conversation"), role: .destructive) { restore(code: true, conversation: true) }
                .disabled(!p.files.canRewind || !p.conversation.ok)
            Button(tr("Restore conversation only"), role: .destructive) { restore(code: false, conversation: true) }
                .disabled(!p.conversation.ok)
            Button(tr("Restore code only"), role: .destructive) { restore(code: true, conversation: false) }
                .disabled(!p.files.canRewind)
        } header: { Text(tr("A running turn stops. Restoring code overwrites file changes.")) }
        .disabled(busy)
    }

    private func restore(code: Bool, conversation: Bool) {
        guard !busy else { return }
        busy = true
        failure = nil
        Task {
            do {
                let result: ChatHistory.Restored = try await api.historyAction(id, "rewind", ["eventId": target.id, "code": code, "conversation": conversation])
                busy = false
                restored(conversation ? result.text : nil)
            } catch { failure = error.localizedDescription; busy = false }
        }
    }
}

extension Store {
    func deleteChat(_ id: String) async -> Bool {
        let current = pairing
        guard await run(id, "delete"), current == pairing else { return false }
        drop(id)
        Drafts.set(id, "")
        QuoteDrafts.set(id, nil)
        return true
    }
}

struct ChatDelete: ViewModifier {
    @Binding var task: TaskItem?
    let store: Store
    let removed: (String) -> Void
    func body(content: Content) -> some View {
        content.alert(task?.bot == nil ? tr("Delete this chat for good?") : tr("Delete this Bot for good?"),
                      isPresented: Binding(get: { task != nil }, set: { if !$0 { task = nil } }), presenting: task) { t in
            Button(tr("Cancel"), role: .cancel) {}
            Button(tr("Delete"), role: .destructive) {
                Task { if await store.deleteChat(t.id) { removed(t.id) } }
            }
        } message: { t in Text(t.title) }
    }
}

struct ChatRewindTarget: Identifiable {
    let id = UUID()
    let messages: [ChatEvent]
}
