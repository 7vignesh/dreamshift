import Foundation
import SwiftUI

/// The chats of tasks, kept on the iPhone (memory and the Caches folder), so a task opens at once.
/// The copy from the Mac replaces it as soon as it comes in.
@MainActor
enum ChatCache {
    private static var memory: [String: [ChatEvent]] = [:]
    /// The chats in memory, least recently used first: at most `memoryCap` stay (the rest only on disk).
    private static var order: [String] = []
    static let memoryCap = 20
    /// `updatedAt` of the task when its chat was last loaded, so the background load skips chats that did not change.
    private static var loadedAt: [String: Double] = [:]
    /// The background load's ETag of each chat (a 304 downloads and decodes nothing) and when it last asked.
    private static var etags: [String: String] = [:]
    private static var askedAt: [String: Date] = [:]
    /// The background load asks for one chat at most this often: a chat changes with every event of its task.
    static let prefetchEvery: TimeInterval = 60
    private static let dir = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appendingPathComponent("chats", isDirectory: true)

    /// Every write and the clear go through this one queue, in order: a write queued before `clear()` never lands after it.
    private static let disk = DispatchQueue(label: "dev.taskdesk.chat-cache", qos: .utility)
    /// Counts `clear()`s: a background load of the server before stops and writes nothing (`current`).
    private(set) static var round = 0
    static func current(_ r: Int) -> Bool { r == round }

    private static func file(_ id: String) -> URL { dir.appendingPathComponent("\(id.filter { $0.isLetter || $0.isNumber || $0 == "-" }).json") }

    private static func remember(_ id: String, _ events: [ChatEvent]) {
        memory[id] = events
        order.removeAll { $0 == id }
        order.append(id)
        while order.count > memoryCap { memory[order.removeFirst()] = nil }
    }

    /// The chat as kept, read from disk on the main thread when it is not in memory. Prefer `load` where it can wait.
    static func get(_ id: String) -> [ChatEvent]? {
        if let m = memory[id] { remember(id, m); return m }
        guard let data = try? Data(contentsOf: file(id)), let list = try? JSONDecoder().decode([ChatEvent].self, from: data) else { return nil }
        remember(id, list)
        return list
    }

    /// `get` without blocking the main thread: the file is read and decoded in the background (a long chat is several
    /// MB of JSON). For a view that opens a chat: show the skeleton, then this.
    static func load(_ id: String) async -> [ChatEvent]? {
        if let m = memory[id] { remember(id, m); return m }
        let url = file(id)
        let list = await Task.detached(priority: .userInitiated) { () -> [ChatEvent]? in
            guard let data = try? Data(contentsOf: url) else { return nil }
            return try? JSONDecoder().decode([ChatEvent].self, from: data)
        }.value
        // A newer copy may have come in meanwhile (the chat's own load): it wins.
        if let m = memory[id] { return m }
        if let list { remember(id, list) }
        return list
    }

    /// The copy in memory, if there is one (no disk read; the open chat compares with it off the main thread).
    static func peek(_ id: String) -> [ChatEvent]? { memory[id] }

    /// Keeps the chat. `changed`: the caller compared already (ChatModel.load, off the main thread): true keeps it
    /// without comparing again, false only notes `updatedAt`; nil compares here.
    static func set(_ id: String, _ events: [ChatEvent], updatedAt: Double? = nil, changed: Bool? = nil) {
        if let updatedAt { loadedAt[id] = updatedAt }
        if changed == false { return }
        if changed == nil, memory[id] == events { return }
        remember(id, events)
        let url = file(id), folder = dir
        disk.async {
            guard let data = try? JSONEncoder().encode(events) else { return }
            try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            try? data.write(to: url, options: .atomic)
        }
    }

    private static var prefetching = false

    /// Another server became current (Store.connect): the chats kept here are the old server's.
    static func clear() {
        round += 1
        memory = [:]; order = []; loadedAt = [:]; etags = [:]; askedAt = [:]
        let folder = dir
        disk.async { try? FileManager.default.removeItem(at: folder) }
    }

    /// Waits for the writes queued so far (tests).
    static func flush() { disk.sync {} }

    static func onDisk(_ id: String) -> Bool { FileManager.default.fileExists(atPath: file(id).path) }

    /// Loads the chats of the newest tasks in the background, one after the other, so opening them needs no wait.
    /// Not a task at work (its chat changes with every step: the open chat's own poll loads it), each chat at most every
    /// `prefetchEvery`, and with its ETag, so an unchanged chat is a 304 without a body. Only each chat's end
    /// (`ChatModel.tail`): a Bot's whole chat was 100 MB of JSON.
    static func prefetch(_ tasks: [TaskItem], api: API) {
        guard !prefetching else { return }
        let now = Date()
        let todo = tasks.filter { t in
            t.status != "archived" && t.status != "working" && !t.busy && loadedAt[t.id] != t.updatedAt
                && now.timeIntervalSince(askedAt[t.id] ?? .distantPast) >= prefetchEvery
        }
        .sorted { $0.updatedAt > $1.updatedAt }.prefix(12)
        guard !todo.isEmpty else { return }
        prefetching = true
        let r0 = round
        Task {
            defer { prefetching = false }
            for t in todo {
                // A server switch or Disconnect (clear) ends it: nothing of the server before is written again.
                guard current(r0) else { return }
                askedAt[t.id] = Date()
                // A chat the app has neither in memory nor on disk asks without an ETag.
                let have = memory[t.id] != nil || FileManager.default.fileExists(atPath: file(t.id).path)
                guard let r = try? await api.events(t.id, etag: have ? etags[t.id] : nil, limit: ChatModel.tail) else { return } // offline: stop, the next poll tries again
                guard current(r0) else { return }
                if let e = r.etag { etags[t.id] = e }
                if let list = r.events { set(t.id, list, updatedAt: t.updatedAt) } else { loadedAt[t.id] = t.updatedAt }
            }
        }
    }
}

/// The loading look of a chat: grey shapes of messages (right user bubbles, tool step, left agent paragraphs) with shimmer.
struct ChatSkeleton: View {
    var body: some View {
        VStack(alignment: .leading, spacing: 20) {
            bubble(width: 230, height: 40)
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 8) {
                    RoundedRectangle(cornerRadius: 4, style: .continuous).fill(Palette.surfaceStrong).frame(width: 8, height: 8)
                    RoundedRectangle(cornerRadius: 4, style: .continuous).fill(Palette.surfaceStrong).frame(width: 150, height: 11)
                }
                lines([1, 0.9, 0.55])
            }
            bubble(width: 150, height: 40)
            lines([0.95, 0.8, 0.85, 0.4])
            bubble(width: 190, height: 40)
            lines([0.9, 0.6])
        }
        .shimmer()
        .accessibilityLabel(Text(tr("Loading the chat")))
    }

    private func bubble(width: CGFloat, height: CGFloat) -> some View {
        HStack {
            Spacer(minLength: 48)
            RoundedRectangle(cornerRadius: 18, style: .continuous).fill(Palette.surfaceStrong).frame(width: width, height: height)
        }
    }

    private func lines(_ widths: [CGFloat]) -> some View {
        VStack(alignment: .leading, spacing: 9) {
            ForEach(Array(widths.enumerated()), id: \.offset) { _, w in
                GeometryReader { g in
                    RoundedRectangle(cornerRadius: 5, style: .continuous).fill(Palette.surfaceStrong).frame(width: g.size.width * w)
                }
                .frame(height: 13)
            }
        }
    }
}

/// A chat that did not load (#1322): what goes into the error log of a bug report.
enum ChatLoad {
    static func logLine(taskId: String, loaded: Bool, error: Error) -> String {
        let what = error is DecodingError ? "did not decode" : "did not load"
        return "Chat \(taskId) \(what)\(loaded ? "" : " (first load)"): \(error)"
    }
}

/// In place of the placeholders when the chat's first load failed (#1322): the reason and Try again. The poll keeps
/// trying by itself too; the first answer that comes replaces this with the chat.
struct ChatLoadFailed: View {
    let message: String
    let retry: () -> Void

    var body: some View {
        VStack(spacing: 10) {
            Text(tr("The chat did not load")).font(.subheadline.weight(.semibold)).foregroundStyle(Palette.ink)
            Text(message).font(.footnote).foregroundStyle(Palette.inkMuted).multilineTextAlignment(.center)
            Button(tr("Try again"), action: retry).buttonStyle(.bordered)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 40)
        .accessibilityElement(children: .combine)
    }
}
