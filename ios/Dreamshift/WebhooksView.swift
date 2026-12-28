import SwiftUI

/// Settings › Webhooks, as the web's (web/Webhooks.tsx): incoming webhooks that start a task from CI, Sentry or any service that posts JSON.
/// The new URL is shown once (only a hash of the token stays on the server), the list with replies on or off and Revoke,
/// and the form for a new one. The same calls as the web (server/routes/webhooks.ts); made on the phone, the URL uses
/// the server's public name, never the phone's own address (`viaPhoneListener`).

struct WebhookItem: Decodable, Equatable, Identifiable {
    var id: String
    var name: String
    var prefix: String
    var cwd: String?
    var allowReply: Bool
    var useCount: Int
}
private struct WebhookList: Decodable { var webhooks: [WebhookItem]; var basePublic: Bool? }
private struct WebhookCreated: Decodable { var webhook: WebhookItem; var url: String; var `public`: Bool? }
private struct WebhookOne: Decodable { var webhook: WebhookItem }

extension API {
    func webhooks() async throws -> (items: [WebhookItem], basePublic: Bool?) {
        let r = try JSONDecoder().decode(WebhookList.self, from: await send("/api/webhooks", timeout: 20))
        return (r.webhooks, r.basePublic)
    }
    func createWebhook(name: String, cwd: String?, allowReply: Bool) async throws -> (webhook: WebhookItem, url: String, isPublic: Bool?) {
        var b: [String: Any] = ["name": name, "allowReply": allowReply]
        if let cwd { b["cwd"] = cwd }
        let r = try JSONDecoder().decode(WebhookCreated.self, from: await send("/api/webhooks", method: "POST", body: b, timeout: 20))
        return (r.webhook, r.url, r.public)
    }
    func updateWebhook(_ id: String, allowReply: Bool) async throws -> WebhookItem {
        try JSONDecoder().decode(WebhookOne.self, from: await send("/api/webhooks/\(id)", method: "PATCH", body: ["allowReply": allowReply], timeout: 20)).webhook
    }
    func revokeWebhook(_ id: String) async throws { _ = try await send("/api/webhooks/\(id)", method: "DELETE", timeout: 20) }
}

struct WebhooksView: View {
    @EnvironmentObject var store: Store
    @State private var items: [WebhookItem] = []
    @State private var loading = true
    @State private var loadError: String?
    @State private var privateBase = false
    @State private var created: (name: String, url: String)?
    @State private var adding = false
    @State private var name = ""
    @State private var cwd = ""
    @State private var allowReply = false
    @State private var busy = false
    @State private var error: String?
    @State private var working: String?
    private typealias W = SettingsTree.Webhooks

    var body: some View {
        Form {
            if privateBase {
                Section {
                    Text(tr("This address is reachable only on your private network (the Dreamshift network), so CI or Sentry on the internet cannot reach it. Put a reverse proxy with a public name in front of Dreamshift and add that name to TASKDESK_PUBLIC_HOSTS; the URLs then use it.")).foregroundStyle(.orange)
                }
            }
            if let created {
                Section {
                    Text(created.name).font(.subheadline.weight(.medium))
                    Text(created.url).font(.caption.monospaced()).textSelection(.enabled)
                    Button(tr("Copy URL")) { copy(created.url, tr("Webhook URL copied")) }
                    Button(tr("Copy curl")) { copy("curl -X POST '\(created.url)' -H 'Content-Type: application/json' -d '{\"title\":\"CI failed\",\"text\":\"Build #42 failed on main\"}'", tr("curl example copied")) } // i18n-ignore: a command
                    Button(tr("Done")) { self.created = nil }
                } header: { Text(tr(W.newURL)) } footer: {
                    Text(tr("This secret URL is shown once. Copy it now — Dreamshift stores only a hash of the token."))
                }
            }
            Section {
                if loading && items.isEmpty {
                    SkeletonRows(count: 2, trailing: .badge)
                } else if let loadError {
                    HStack {
                        Text(loadError).foregroundStyle(.red)
                        Spacer()
                        Button(tr("Try again")) { Task { await load() } }
                    }
                } else if items.isEmpty {
                    LabeledContent(tr("No incoming webhooks yet")) { Text(tr("Off")).foregroundStyle(.secondary) }
                }
                ForEach(items) { item in
                    VStack(alignment: .leading, spacing: 4) {
                        Text(item.name)
                        Text("\(item.prefix)…" + (item.cwd.map { " · \($0)" } ?? "") + " · " + (plural("1 use", "{n} uses", item.useCount))).font(.caption.monospaced()).foregroundStyle(.secondary)
                        HStack {
                            Button(item.allowReply ? tr("Replies: on") : tr("Replies: off")) { Task { await toggle(item) } }
                                .buttonStyle(.bordered).controlSize(.small).disabled(working != nil)
                            Spacer()
                            Button(working == item.id + ":revoke" ? tr("Revoking…") : tr("Revoke"), role: .destructive) { Task { await revoke(item) } }
                                .buttonStyle(.bordered).controlSize(.small).disabled(working != nil)
                        }
                    }
                }
                if !adding {
                    Button(tr(W.newWebhook)) { adding = true }
                }
            } header: { Text(tr(W.active)) } footer: {
                Text(tr("Start a chat from CI, Sentry or any service that posts JSON. A webhook runs with your full agent rights and is as powerful as you are: payloads from public sources (issue titles, alert text) can carry instructions. Off by default; reachable only where you expose Dreamshift (a reverse proxy with a public name)."))
            }
            if adding {
                Section {
                    VStack(alignment: .leading, spacing: 2) {
                        TextField(tr("GitHub CI, Sentry alerts…"), text: $name).accessibilityLabel(tr(W.name))
                        Text(tr(W.name) + " · " + tr("Shown on chats started by this webhook")).font(.caption).foregroundStyle(.secondary)
                    }
                    VStack(alignment: .leading, spacing: 2) {
                        TextField(tr("~/code/app (optional)"), text: $cwd).textInputAutocapitalization(.never).autocorrectionDisabled().font(.body.monospaced())
                            .accessibilityLabel(tr(W.folder))
                        Text(tr(W.folder) + " · " + tr("Optional folder when the payload does not pass one")).font(.caption).foregroundStyle(.secondary)
                    }
                    VStack(alignment: .leading, spacing: 2) {
                        Toggle(tr(W.allowReply), isOn: $allowReply).tint(Palette.live)
                        Text(tr("Off by default so an external payload cannot inject messages into unrelated active chats.")).font(.caption).foregroundStyle(.secondary)
                    }
                    HStack {
                        Text(tr(W.token))
                        Spacer()
                        Button(busy ? tr("Creating…") : tr("Create webhook")) { Task { await create() } }
                            .disabled(busy || name.trimmingCharacters(in: .whitespaces).isEmpty)
                    }
                    if let error { Text(error).foregroundStyle(.red) }
                    Button(tr("Cancel")) { adding = false }
                } header: { Text(tr(W.create)) } footer: {
                    Text(tr("POST JSON with text (required), plus optional title, cwd, taskId, and source. Limited to 10 requests per minute per valid token and 64 KiB per payload; text is marked as untrusted input for the agent."))
                }
            }
        }
        .navigationTitle(tr(SettingsTree.entry("webhooks").key))
        .navigationBarTitleDisplayMode(.inline)
        .task { await load() }
        .refreshable { await load() }
    }

    private func copy(_ text: String, _ done: String) {
        UIPasteboard.general.string = text
        store.show(done, undo: nil, reopen: nil)
    }

    private func load() async {
        guard let api = store.api else { return }
        loading = true
        defer { loading = false }
        do {
            let r = try await api.webhooks()
            items = r.items
            privateBase = r.basePublic == false
            loadError = nil
        } catch {
            loadError = error.localizedDescription
        }
    }

    private func create() async {
        let n = name.trimmingCharacters(in: .whitespaces)
        guard let api = store.api, !n.isEmpty, !busy else { return }
        busy = true
        error = nil
        defer { busy = false }
        do {
            let c = cwd.trimmingCharacters(in: .whitespaces)
            let r = try await api.createWebhook(name: n, cwd: c.isEmpty ? nil : c, allowReply: allowReply)
            items.insert(r.webhook, at: 0)
            created = (r.webhook.name, r.url)
            adding = false
            if r.isPublic == false { privateBase = true }
            name = ""
            cwd = ""
            allowReply = false
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func toggle(_ item: WebhookItem) async {
        guard let api = store.api, working == nil else { return }
        working = item.id
        defer { working = nil }
        do {
            let w = try await api.updateWebhook(item.id, allowReply: !item.allowReply)
            items = items.map { $0.id == item.id ? w : $0 }
            store.show(w.allowReply ? tr("Replies enabled for “{name}”", ["name": item.name]) : tr("Replies disabled for “{name}”", ["name": item.name]), undo: nil, reopen: nil)
        } catch {
            store.show(error.localizedDescription, undo: nil, reopen: nil, icon: "exclamationmark.circle")
        }
    }

    private func revoke(_ item: WebhookItem) async {
        guard let api = store.api, working == nil else { return }
        working = item.id + ":revoke"
        defer { working = nil }
        do {
            try await api.revokeWebhook(item.id)
            items.removeAll { $0.id == item.id }
            store.show(tr("Webhook “{name}” revoked", ["name": item.name]), undo: nil, reopen: nil)
        } catch {
            store.show(error.localizedDescription, undo: nil, reopen: nil, icon: "exclamationmark.circle")
        }
    }
}
