import SwiftUI

/// The network blocks at the end of Settings › Environments (DevicesView), in the spec's blocks (SettingsTree.Places,
/// web/settings.cases.json): Dreamshift network (a one-time code to add a phone, a QR code its app scans, or a computer,
/// text to paste into the desktop app; server/mesh.ts, docs/mesh.md; only the person makes a code, agents get 403; the
/// code shows in a sheet, JoinCodeSheet), Connection (the Dreamshift this phone is paired with: its address, how the app reaches it, and
/// Your servers: switch, add, remove; Servers.swift; Disconnect) and Shared links (local ports of the server shared only
/// on its network). In the demo only Leave the demo. Sections only: DevicesView's List holds them. Android's
/// `networkBlocks` (ui/ServerPage.kt) is the same.
struct NetworkSections: View {
    @EnvironmentObject var store: Store
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    /// Goes up when the page is pulled to refresh: the blocks load again.
    var reload = 0
    /// The Dreamshift network as loaded here (a new device after a code): My devices above shows it too.
    var onMesh: (MeshPage) -> Void = { _ in }
    @State private var advanced = false
    @State private var confirmDisconnect = false
    /// The Dreamshift network (GET /api/mesh): on or off, and the devices (a new one ends the code below).
    @State private var mesh: MeshPage?
    @State private var error: String?
    /// Shared links (GET /api/mesh/shares): local ports of the server shared on its network; nil: not loaded.
    @State private var shares: [MeshShareItem]?
    private typealias N = SettingsTree.Places

    // The page's modifiers sit on one section (the Dreamshift network's, there whenever the blocks are): on a Group they
    // would run once per section.
    var body: some View {
        if store.pairing?.isDemo == true {
            Section {
                Text(tr("The demo: sample chats, nothing runs."))
                Button(tr("Leave the demo"), role: .destructive) { store.unpair(); dismiss() }
            } header: { Text(tr("Demo")) } footer: {
                Text(tr("To use your own Dreamshift, leave the demo and connect to it: open Settings › Environments › Add › Add phone in Dreamshift on your computer and scan the code."))
            }
        } else {
            if let error { Section { Text(error).foregroundStyle(.red).font(.subheadline) } }
            Section {
                DisclosureGroup(tr("Advanced"), isExpanded: $advanced) {
                    sharesRows
                }
            }
            .task(id: store.pairing?.id) {
                mesh = nil; shares = nil; error = nil
                await load()
            }
            .onChange(of: reload) { _, _ in Task { await load() } }
            Section {
                Button(tr("Disconnect"), role: .destructive) { confirmDisconnect = true }
            }
            .confirmationDialog(Host.isServer ? tr("Disconnect from the server?") : tr("Disconnect from Dreamshift?"), isPresented: $confirmDisconnect, titleVisibility: .visible) {
                Button(tr("Disconnect"), role: .destructive) {
                    let wasLast = store.servers.count <= 1
                    // Signed out for real: this phone also leaves the server's network (Store.signOut).
                    Task {
                        await store.signOut()
                        if wasLast { dismiss() }
                    }
                }
            } message: {
                Text(Host.isServer
                     ? tr("Your chats stay on the server. Connect this {device} again, or to another server, any time.", ["device": Device.name])
                     : tr("Your chats stay in Dreamshift. Connect this {device} again, or to another server, any time.", ["device": Device.name]))
            }
        }
    }

    @ViewBuilder private var sharesRows: some View {
        Text(tr(N.sharedLinks)).font(.subheadline.weight(.semibold))
        if let shares {
            if shares.isEmpty { Text(tr("No shared links open.")).foregroundStyle(.secondary) }
            ForEach(shares) { s in
                VStack(alignment: .leading, spacing: 6) {
                    Text(s.label)
                    Text(s.people.isEmpty ? tr("Port {port} · Only you", ["port": s.port]) : tr("Port {port} · {people}", ["port": s.port, "people": s.people.joined(separator: ", ")]))
                        .font(.caption).foregroundStyle(.secondary)
                    // Each its own capsule (CapsuleButton): three plain words side by side read as one line of text.
                    HStack(spacing: 8) {
                        CapsuleButton(tr("Open")) { if let url = URL(string: s.link) { openURL(url) } }
                        CapsuleButton(tr("Copy link")) { UIPasteboard.general.string = s.link }
                        CapsuleButton(tr("Stop"), danger: true) { Task { await stopShare(s) } }
                    }
                    .buttonStyle(.borderless)
                }
            }
        } else if error == nil {
            SkeletonRows(count: 2)
        }
    }


    private func load() async {
        guard store.pairing?.isDemo != true else { return }
        async let a: Void = loadMesh()
        async let b: Void = loadShares()
        _ = await (a, b)
    }

    private func loadMesh() async {
        guard let api = store.api else { return }
        do {
            let m = try await api.mesh()
            mesh = m
            onMesh(m)
        } catch {
            // DevicesView loads the same network and shows its error at the top: not a second time here.
        }
    }

    private func loadShares() async {
        guard let api = store.api else { return }
        if let r = try? await api.meshShares() { shares = r } else if shares == nil { shares = [] }
    }

    private func stopShare(_ s: MeshShareItem) async {
        guard let api = store.api else { return }
        do {
            try await api.stopMeshShare(s.id)
            shares?.removeAll { $0.id == s.id }
            error = nil
        } catch { self.error = error.localizedDescription }
        await loadShares()
    }


}

/// A one-time join code for a new device (POST /api/mesh/join), shown in a sheet from Environments' Add menu. It is
/// the page's own state, not a row at the bottom of the list: rows below the fold are not built, so a tap there did
/// nothing. The sheet closes by itself once a new device joined (`closeWhenJoined`).
struct JoinCode: Identifiable {
    let kind: String
    let code: String
    let expires: Date?
    var id: String { code }

    /// Reads the server's answer; `expires` comes with or without fractions of a second.
    init(kind: String, code: String, expires: String) {
        self.kind = kind
        self.code = code
        let f = ISO8601DateFormatter(); f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        self.expires = f.date(from: expires) ?? ISO8601DateFormatter().date(from: expires)
    }

    /// Under the code: how long it holds, keep it private, and where it goes on a computer.
    var footer: String {
        var parts: [String] = []
        if let e = expires {
            let time: String = e.formatted(Date.FormatStyle(date: .omitted, time: .shortened).locale(L10n.shared.locale))
            parts.append(tr("Valid once, until {time}.", ["time": time]))
        } else {
            parts.append(tr("Valid once."))
        }
        parts.append(tr("Keep it private: whoever uses it acts as you."))
        if kind != "phone" { parts.append(tr("On the computer: the desktop app's start page, or its menu File › Server › Add Server…")) }
        return parts.joined(separator: " ")
    }
}

struct JoinCodeSheet: View {
    let join: JoinCode
    let onDone: () -> Void
    @State private var copied = false

    var body: some View {
        NavigationStack {
            List {
                Section {
                    if join.kind == "phone" {
                        if let img = QRImage.make(join.code) {
                            Image(uiImage: img).interpolation(.none).resizable().scaledToFit().frame(maxWidth: 240).frame(maxWidth: .infinity)
                        }
                    } else {
                        Text(join.code).font(.caption.monospaced()).textSelection(.enabled).lineLimit(4)
                        Button(copied ? tr("Copied") : tr("Copy the code"), systemImage: copied ? "checkmark" : "doc.on.doc") {
                            UIPasteboard.general.setItems([[UIPasteboard.typeAutomatic: join.code]], options: [.expirationDate: join.expires ?? Date().addingTimeInterval(1800), .localOnly: false])
                            copied = true
                        }
                        ShareLink(item: join.code) { Label(tr("Send it to the computer"), systemImage: "square.and.arrow.up") }
                    }
                } header: {
                    Text(join.kind == "phone" ? tr("Scan it with the other phone's Dreamshift app") : tr("Paste it into the desktop app on the computer"))
                } footer: {
                    Text(join.footer)
                }
            }
            .navigationTitle(join.kind == "phone" ? tr("Add phone") : tr("Add computer"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button(tr("Done"), action: onDone) } }
        }
        .presentationDetents([.medium, .large])
    }
}
