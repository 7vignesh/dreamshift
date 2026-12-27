import SwiftUI

/// Settings › Maintenance, its first blocks (SettingsTree.Care, web/settings.cases.json): the updates (on a server
/// their state and Update now when there is something to install; on a single computer the care run's line), then
/// Update settings (the one channel for the server and every paired computer, automatic updates; the version), Your
/// computers (each one's version and state), then for a server's admin Server security (ServerSecuritySections).
/// Above them, when this app is not on the server's channel, One track. Sections only: CareView puts them on top of its Form. Android's CarePage (ui/CarePage.kt) shows
/// the same blocks; the words come from ServerInfo (web/serverinfo.ts).
struct ServerUpdatesSections: View {
    @EnvironmentObject var store: Store
    /// Settings › Maintenance's care state: its updates line where the phone is not paired with a server.
    let care: CareStatus?
    @State private var update: ServerUpdate?
    @State private var version: VersionInfo?
    @State private var track: TrackReport?
    @Environment(\.openURL) private var openURL
    @State private var busy = false
    @State private var note: (ok: Bool, text: String)?
    /// Versions (GET /api/devices) and Your computers (GET /api/mac's paired computers).
    @State private var devices: [SeenDevice]?
    @State private var computers: [MacPage.Paired] = []
    /// The computer whose Update now was just asked for (its answer, with the guard's approval, can take a while).
    @State private var updatingMac: String?
    /// Update now's steps (web/updateprogress.ts): the feed, when the person asked (ms) and the server's state then.
    @State private var progress: UpdateFeed?
    @State private var askedAt: Double = 0
    @State private var before: UpdateBefore?
    @State private var startedAt = Date()
    @State private var following = false
    /// The first read of the server's state ended (or failed): until then the updates block shimmers.
    @State private var loaded = false
    private let timer = Timer.publish(every: 5, on: .main, in: .common).autoconnect()
    private typealias C = SettingsTree.Care

    var body: some View {
        Group {
            if let note {
                Section { ResultLabel(text: note.text, ok: note.ok) }
            }
            if let t = track, t.mismatch { trackSection(t) }
            if let p = progress { progressSection(p) }
            if Host.isServer, let u = update {
                updates(u)
            } else if Host.isServer, !loaded, store.pairing?.isDemo != true {
                Section { SkeletonRows(count: 2, trailing: .value) }
            } else if let c = care {
                let up = CareRules.updateLine(c.update)
                Section {
                    LabeledContent(tr(C.updates)) {
                        Text(up.text).foregroundStyle(up.warn ? Color.orange : .secondary).multilineTextAlignment(.trailing)
                    }
                }
            }
            updateSettings
            computersSection
            versionsSection
            // Server Security: an admin's block (everyone else gets 403 from GET /api/server-security).
            if Host.isServer, update?.admin == true { ServerSecuritySections() }
        }
        // Another server became current: what the blocks show is read again from it.
        .task(id: store.pairing?.id) {
            update = nil; version = nil; track = nil; note = nil; devices = nil; computers = []; progress = nil
            loaded = false
            await load()
            loaded = true
        }
        .onReceive(timer) { _ in
            // An update that runs on one of the computers: its steps, read again with the computers.
            if Host.isServer, computers.contains(where: { $0.info?.update.map { !CareRules.ended($0) } ?? false }), let api = store.api {
                Task { computers = (try? await api.mac())?.macs ?? computers }
            }
            // An update that runs (started here, on another device or by the timer): its steps, followed every 2 s.
            if !following, update?.pending == true || update?.state == "updating" || update?.state == "waiting" {
                askedAt = Date().timeIntervalSince1970 * 1000
                before = nil
                startedAt = Date()
                follow()
            }
        }
    }

    /// Update now's steps (the web's update panel, web/UpdateProgress.tsx): its steps, a progress bar, what happens now
    /// and how long it runs. "Updated" and "Up to date" go after 2 s; a failure stays until closed.
    @ViewBuilder private func progressSection(_ f: UpdateFeed) -> some View {
        let v = CareRules.updateView(f)
        let color: Color = v.tone == "failed" ? .red : v.tone == "done" ? .green : Palette.live
        Section {
            HStack {
                Text(v.title).font(.headline)
                Spacer()
                if v.tone == "busy" {
                    TimelineView(.periodic(from: .now, by: 1)) { ctx in
                        Text(clock(ctx.date.timeIntervalSince(startedAt))).font(.subheadline.monospacedDigit()).foregroundStyle(.secondary)
                    }
                }
            }
            HStack(spacing: 6) {
                ForEach(Array(v.steps.enumerated()), id: \.offset) { i, s in
                    if i > 0 { Image(systemName: "chevron.right").font(.caption2).foregroundStyle(.tertiary) }
                    Text(s.label)
                        .font(.caption.weight(s.state == "now" ? .semibold : .regular))
                        .foregroundStyle(s.state == "todo" ? Color.secondary : s.state == "now" ? color : Palette.ink)
                }
            }
            ProgressView(value: v.percent, total: 100)
                .tint(color)
                .opacity(v.moving ? 0.7 : 1)
                .accessibilityLabel(tr("Update progress"))
            VStack(alignment: .leading, spacing: 2) {
                Text(v.line)
                if let d = v.detail, !d.isEmpty { Text(d).font(.footnote).foregroundStyle(.secondary) }
            }
            if v.tone == "failed" {
                Button(tr("Try again")) { startUpdate() }.disabled(store.offline)
                Button(tr("Close")) { progress = nil }
            }
        } header: { Text(tr("Update progress")) }
    }

    private func clock(_ s: TimeInterval) -> String {
        let n = max(0, Int(s))
        return String(format: "%d:%02d", n / 60, n % 60) // i18n-ignore: a time
    }

    /// Update now: the steps show at once; the server's answer says where it stood, then it is read every 2 s.
    private func startUpdate() {
        guard let api = store.api else { return }
        askedAt = Date().timeIntervalSince1970 * 1000
        before = nil
        startedAt = Date()
        progress = UpdateFeed(where: "server", phase: "starting")
        Task {
            busy = true
            defer { busy = false }
            do {
                let s = try await api.askServerUpdate(["now": true])
                update = s
                before = CareRules.serverBefore(s)
                follow()
            } catch {
                progress = UpdateFeed(where: "server", phase: "failed", message: error.localizedDescription)
            }
        }
    }

    /// Reads the server's update state every 2 s until the update ended (or 30 minutes passed without an end).
    private func follow() {
        guard !following else { return }
        following = true
        Task { @MainActor in
            defer { following = false }
            while true {
                guard let api = store.api else { return }
                let f: UpdateFeed
                do {
                    let s = try await api.serverUpdate()
                    update = s
                    f = CareRules.serverFeed(s, askedAt: askedAt, before: before)
                } catch {
                    // The service restarts during the install: unreachable for a moment.
                    f = CareRules.serverFeed(nil, askedAt: askedAt, unreachable: ["installing", "restarting"].contains(progress?.phase ?? ""))
                }
                let over = Date().timeIntervalSince1970 * 1000 - askedAt > 30 * 60_000
                progress = over && !CareRules.ended(f) ? nil : f
                if CareRules.ended(f) || over {
                    if f.phase != "failed" {
                        try? await Task.sleep(nanoseconds: 2_000_000_000)
                        if progress == f { progress = nil }
                    }
                    await load()
                    return
                }
                try? await Task.sleep(nanoseconds: 2_000_000_000)
            }
        }
    }

    /// Your computers: each paired computer's Dreamshift version and state. They follow the server's channel by
    /// themselves (server/channelfollow.ts), so there is no channel to pick per computer; an Update button only when a
    /// newer version of its channel is out (the web's ComputerUpdateRow, Android's computer rows).
    @ViewBuilder private var computersSection: some View {
        if Host.isServer, !computers.isEmpty {
            Section {
                ForEach(computers) { m in computerRow(m) }
            } header: { Text(tr("Your computers")) }
        }
    }

    /// One paired computer: its name and version, its state (Updating…, Offline, another channel, Update ready, Up to
    /// date), the step of an update that runs there, and Update when a newer version is out.
    @ViewBuilder private func computerRow(_ m: MacPage.Paired) -> some View {
        let feed = m.info?.update
        let running = feed.map { !CareRules.ended($0) } ?? false
        let online = m.online == true
        let ready = m.info?.available == true
        let server = update?.channel.map { ServerInfo.channelId($0) }
        let own = m.info?.channel.map { ServerInfo.channelId($0) }
        let drift = online && server != nil && own != nil && own != server
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(m.label)
                    if let v = m.version, !v.isEmpty { Text(v).font(.caption.monospaced()).foregroundStyle(.secondary) }
                }
                Spacer()
                if running {
                    Text(tr("Updating…")).font(.subheadline).foregroundStyle(Palette.live)
                } else if !online {
                    Text(tr("Offline")).font(.subheadline).foregroundStyle(.secondary)
                } else if drift {
                    Text(ServerInfo.channelName(own)).font(.subheadline).foregroundStyle(Color.orange)
                } else if ready {
                    Text(tr("Update ready")).font(.subheadline).foregroundStyle(Palette.live)
                } else if m.info?.available == false {
                    Text(tr("Up to date")).font(.subheadline).foregroundStyle(.green)
                }
                if ready, !running, m.canUpdate {
                    Button(tr("Update")) { Task { await updateComputer(m) } }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .busy(updatingMac == m.id)
                        .disabled(busy || store.offline || updatingMac != nil)
                }
            }
            if let f = feed {
                let v = CareRules.updateView(f)
                VStack(alignment: .leading, spacing: 2) {
                    Text(v.line).font(.footnote)
                    if let d = v.detail, !d.isEmpty { Text(d).font(.caption).foregroundStyle(.secondary) }
                }
                if running {
                    ProgressView(value: v.percent, total: 100)
                        .tint(v.tone == "failed" ? .red : Palette.live)
                        .opacity(v.moving ? 0.7 : 1)
                        .accessibilityLabel(tr("Update progress"))
                }
            } else if !online, let c = server {
                Text(tr("Offline: follows {channel} when it is back", ["channel": ServerInfo.channelName(c)])).font(.footnote).foregroundStyle(.secondary)
            } else if drift, let c = server {
                Text(m.canSwitchChannel ? tr("Moves to {channel}…", ["channel": ServerInfo.channelName(c)]) : tr("Too old to switch from here: update it there once"))
                    .font(.footnote).foregroundStyle(.secondary)
            }
        }
    }

    private func updateComputer(_ m: MacPage.Paired) async {
        guard let api = store.api else { return }
        updatingMac = m.id
        defer { updatingMac = nil }
        do {
            let state = try await api.updateComputer(mac: m.id)
            switch state {
            case "latest": note = (true, tr("Dreamshift on {computer} is up to date", ["computer": m.label]))
            case "package": note = (true, tr("Dreamshift on {computer} is updated by its system's package manager (sudo apt upgrade or sudo dnf upgrade)", ["computer": m.label]))
            default: note = (true, tr("Updating Dreamshift on {computer}…", ["computer": m.label]))
            }
            computers = (try? await api.mac())?.macs ?? computers
        } catch {
            note = (false, error.localizedDescription)
        }
    }

    /// Update settings › Versions: which Dreamshift version runs where, and on which channel (the web's Versions list).
    @ViewBuilder private var versionsSection: some View {
        if let list = devices, !list.isEmpty {
            let rows = CareRules.deviceRows(list)
            Section {
                ForEach(Array(rows.enumerated()), id: \.offset) { _, r in
                    LabeledContent {
                        VStack(alignment: .trailing, spacing: 2) {
                            Text(r.version).font(.footnote.monospaced())
                            if let c = r.channel {
                                Text(c).font(.caption.weight(.semibold)).foregroundStyle(r.mismatch ? Color.orange : tone(r.tone))
                            }
                        }
                    } label: {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(r.title)
                            Text(r.what).font(.caption).foregroundStyle(.secondary)
                        }
                    }
                }
            } header: { Text(tr("Versions")) } footer: {
                Text(rows.contains { $0.mismatch } ? tr("The Dreamshift version and update channel of each of your devices that talked to this server in the last 30 days") + " " + tr("Not on the server's channel: keep server, desktop app and phone on one channel (Settings › Maintenance)") : tr("The Dreamshift version and update channel of each of your devices that talked to this server in the last 30 days"))
            }
        }
    }

    private func tone(_ t: String) -> Color {
        switch t {
        case "ok": return .green
        case "now": return Palette.live
        default: return .secondary
        }
    }

    /// Update settings: the one channel (on a server it moves the server and every paired computer,
    /// server/channelfollow.ts) and automatic updates for an admin, read-only for everyone else; the version this
    /// server runs and this app's.
    @ViewBuilder private var updateSettings: some View {
        let v = version ?? update?.version
        let u = Host.isServer ? update : nil
        if u?.installed == true || v?.commit != nil {
            Section {
                if let u, u.installed {
                    if u.admin == true {
                        Picker(selection: Binding(get: { ServerInfo.channelId(u.channel) }, set: { c in
                            if c != ServerInfo.channelId(u.channel) {
                                Task { await ask(["channel": c], done: tr("Channel: {channel}. The server and all your computers follow it from the next check (never back to an older version)", ["channel": ServerInfo.channelName(c)])) }
                            }
                        })) {
                            ForEach(ServerInfo.channels, id: \.id) { c in Text(c.label).tag(c.id) }
                        } label: {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(tr("Channel"))
                                Text(tr("This server and all your computers")).font(.footnote).foregroundStyle(.secondary)
                            }
                        }
                        .disabled(busy || store.offline)
                        Toggle(tr("Update automatically"), isOn: Binding(get: { u.auto != false }, set: { on in
                            Task { await ask(["auto": on], done: on ? tr("Automatic updates on") : tr("Automatic updates paused (Update now still works)")) }
                        }))
                        .tint(Palette.live)
                        .disabled(busy || store.offline)
                    } else {
                        LabeledContent {
                            Text(ServerInfo.channelName(u.channel) + " · " + (u.auto == false ? tr("Paused") : tr("Automatic"))) // i18n-ignore: joins translated words
                        } label: {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(tr("Channel"))
                                Text(u.admins?.isEmpty == false ? tr("Set by {names} for this server and all computers", ["names": u.admins!.joined(separator: ", ")]) : tr("An admin of this server sets it for this server and all computers"))
                                    .font(.footnote).foregroundStyle(.secondary)
                            }
                        }
                    }
                }
                if let v, let c = v.commit {
                    LabeledContent(tr("Running")) {
                        HStack(spacing: 6) {
                            Text(ServerInfo.serverVersion(v.version, commit: c) ?? String(c.prefix(7))).font(.body.monospaced())
                            if let at = v.at { Text("· \(Date(timeIntervalSince1970: at / 1000), format: .dateTime.day().month())") } // i18n-ignore: a date only
                        }
                    }
                    if let app = ServerInfo.thisApp { LabeledContent(tr("This app"), value: app) }
                    // Not on a server with updates set up: the channel row above says it already.
                    if u?.installed != true {
                        LabeledContent(tr("Channel"), value: ServerInfo.channelName(update?.channel ?? v.channel))
                    }
                }
            } header: { Text(tr(C.updateSettings)) } footer: {
                Text(updateSettingsNote(u, v))
            }
        }
    }

    private func updateSettingsNote(_ u: ServerUpdate?, _ v: VersionInfo?) -> String {
        var parts: [String] = []
        if let u, u.installed, u.admin == true {
            parts.append(tr("Checks every 5 minutes and installs a new version by itself. While chats work, a restart waits: at most one every 15 minutes") + ". " + (ServerInfo.channels.first { $0.id == ServerInfo.channelId(u.channel) }?.tip ?? ""))
        }
        if let b = v?.behind, b.commits > 0, let latest = b.latest {
            parts.append(tr("Compared with the newest Dreamshift of its channel on GitHub ({latest}).", ["latest": latest]))
        }
        return parts.joined(separator: " ")
    }

    /// The updates of a server, first on the page: the state (how far it is behind when a newer version is out), that
    /// it updates itself or why it waits, and Update now only when there is something to install (ServerInfo's
    /// updateBadge and updateNowLabel, web/serverinfo.ts). The channel and automatic updates are in Update settings.
    @ViewBuilder private func updates(_ u: ServerUpdate) -> some View {
        let behind = (u.version ?? version)?.behind?.commits
        let now = ServerInfo.updateNowLabel(u, behind: behind)
        Section {
            if let l = ServerInfo.updateBadge(u, behind: behind) {
                LabeledContent(tr(C.updates)) {
                    Text(l.text).foregroundStyle(l.tone == "warn" ? Color.orange : l.tone == "now" ? Palette.live : .secondary)
                }
            }
            if u.state == "waiting" {
                Text(waitLine(u)).font(.footnote).foregroundStyle(.secondary)
            } else if u.installed && u.auto != false && u.state != "failed" {
                // Says that nobody has to update by hand (web: the Updates row of Settings › Maintenance).
                Text(tr("Updates itself")).font(.footnote).foregroundStyle(.secondary)
            }
            if u.state == "failed", let m = u.message, !m.isEmpty {
                Text(m).font(.footnote).foregroundStyle(.secondary)
            }
            if let label = now {
                Button {
                    startUpdate()
                } label: {
                    HStack {
                        Text(label)
                        Spacer()
                    }
                }
                .shimmer(busy)
                .disabled(busy || store.offline || (progress.map { !CareRules.ended($0) } ?? false))
            }
        } footer: {
            if !u.installed {
                Text(tr("Automatic updates are not set up on this server yet. Once as root on the server: sudo /opt/taskdesk-deploy/scripts/update-server.sh. After that every update goes through Dreamshift."))
            } else if u.admin != true, now != nil {
                Text(tr("Everyone of the server can update it now."))
            }
        }
    }

    /// SERVER = DESKTOP = MOBILE: this app is not on the server's channel. Switching moves the server and the desktop app
    /// to this app's channel (an admin; the desktop app follows the server); or move this app: store, beta or the team's test.
    @ViewBuilder private func trackSection(_ t: TrackReport) -> some View {
        Section {
            Label(t.warning ?? tr("This app is not on the server's channel."), systemImage: "exclamationmark.triangle")
                .foregroundStyle(Color.orange).font(.subheadline)
            ForEach(Array(t.actions.enumerated()), id: \.offset) { _, a in
                if a.kind == "switch", let c = a.channel {
                    Button(a.label) { Task { await ask(["channel": c], done: tr("Channel: {name}. The server and the desktop app follow it from the next check.", ["name": ServerInfo.channelName(c)])) } }
                        .disabled(busy || store.offline || update?.admin != true)
                } else if let u = a.url, let url = URL(string: u) {
                    Button(a.label) { openURL(url) }
                }
            }
        } header: { Text(tr("One track")) } footer: {
            Text(update?.admin == true ? tr("Server, desktop app and phone app belong on the same channel.") : tr("Server, desktop app and phone app belong on the same channel. Only an admin can switch the server and the desktop app."))
        }
    }

    private func waitLine(_ u: ServerUpdate) -> String {
        var s = u.working.map { plural("1 chat works", "{n} chats work", $0) } ?? tr("Waits for no chat working")
        if let w = u.waitUntil { s += tr(", by {time} at the latest", ["time": Date(timeIntervalSince1970: w / 1000).formatted(Date.FormatStyle(date: .omitted, time: .shortened).locale(L10n.shared.locale))]) }
        return s
    }

    private func load() async {
        guard let api = store.api, store.pairing?.isDemo != true else { return }
        if Host.isServer { update = try? await api.serverUpdate() }
        if update?.version == nil { version = try? await api.version() }
        track = try? await api.track()
        devices = try? await api.devices()
        if Host.isServer { computers = (try? await api.mac())?.macs ?? [] }
    }

    private func ask(_ body: [String: Any], done: String) async {
        guard let api = store.api else { return }
        busy = true
        defer { busy = false }
        do {
            var next = try await api.askServerUpdate(body)
            if let picked = body["channel"] as? String {
                // The server writes the channel request to disk and updates status.json asynchronously: show the picked channel right away.
                next.channel = picked
            }
            update = next
            note = (true, done)
            // The answer has no version: keep the one we have, and read it all again once the request is picked up.
            try? await Task.sleep(nanoseconds: 1_500_000_000)
            await load()
        } catch {
            note = (false, error.localizedDescription)
        }
    }
}

/// Settings › Maintenance › Server security, after Update settings (docs/server-security.md; the web's block and
/// Android's `securityBlock` in ServerPage.kt): the status, the three choices, the no-guarantee line, and while it is
/// on the last scan, the findings that need action, the updates that wait, the last actions, its settings and the
/// bot's chat. GET /api/server-security, admins only: a 403 (not an admin) or a 404 (a server without it) leaves the
/// block out. A change is the person's own click: POST /api/server-security/settings answers with the new state.
/// Read again every minute while the page is open. Words from ServerGuard (ServerInfo.swift).
struct ServerSecuritySections: View {
    @EnvironmentObject var store: Store
    @State private var security: ServerSecurity?
    /// 403 (not an admin) or 404 (no Server Security on this server): the block is not shown.
    @State private var hidden = false
    @State private var failed: String?
    @State private var busy = false
    @State private var note: (ok: Bool, text: String)?
    @State private var editReboot = false
    @State private var rebootWindow = ""
    private let timer = Timer.publish(every: 60, on: .main, in: .common).autoconnect()

    var body: some View {
        Group {
            if !hidden && store.pairing?.isDemo != true {
                if let g = security?.guardInfo {
                    if g.installed { guardSections(g) } else {
                        Section { Text(tr("Comes with the next server update")).foregroundStyle(.secondary) } header: { Text(tr(ServerGuard.title)) }
                    }
                } else {
                    Section {
                        if let failed { Text(failed).foregroundStyle(.secondary) } else { SkeletonRows(count: 2, trailing: .value) }
                    } header: { Text(tr(ServerGuard.title)) }
                }
            }
        }
        // Another server became current: read it again from that one.
        .task(id: store.pairing?.id) {
            security = nil; hidden = false; failed = nil; note = nil
            await load()
        }
        .onReceive(timer) { _ in
            if !hidden, !busy { Task { await load() } }
        }
    }

    @ViewBuilder private func guardSections(_ g: ServerSecurity.Guard) -> some View {
        let s = g.settings
        let can = !busy && !store.offline
        Section {
            if let note { ResultLabel(text: note.text, ok: note.ok) }
            LabeledContent(tr("Status")) {
                Text(ServerGuard.status(g)).foregroundStyle(.secondary).multilineTextAlignment(.trailing)
            }
            Picker(tr("Who takes care of it"), selection: Binding(get: { s.mode }, set: { m in
                guard m != s.mode, let label = ServerGuard.modes.first(where: { $0.id == m })?.label else { return }
                change(["mode": m], done: tr("Server security: {choice}", ["choice": tr(label)]))
            })) {
                ForEach(ServerGuard.modes, id: \.id) { c in Text(tr(c.label)).tag(c.id) }
            }
            .pickerStyle(.inline)
            .labelsHidden()
            .disabled(!can)
        } header: { Text(tr(ServerGuard.title)) } footer: {
            Text(tr(ServerGuard.noGuarantee))
        }
        if s.mode != "off" {
            scanSection(g)
            let actions = ServerGuard.lastActions(g)
            if !actions.isEmpty { actionsSection(actions) }
            settingsSection(g, can: can)
        }
    }

    /// The last scan, its errors, the findings that need action and the updates that wait for the safety delay.
    @ViewBuilder private func scanSection(_ g: ServerSecurity.Guard) -> some View {
        Section {
            Text(ServerGuard.scanLine(g.scan)).foregroundStyle(g.scan?.stale == true ? Color.orange : Palette.ink)
            ForEach(Array((g.scan?.errors ?? []).enumerated()), id: \.offset) { _, e in
                Text(e).font(.subheadline).foregroundStyle(Palette.danger)
            }
            ForEach(ServerGuard.actFindings(g.scan)) { f in
                twoLines(ServerGuard.findingTitle(f), [ServerGuard.findingWhere(f), f.why].filter { !$0.isEmpty }.joined(separator: " · "))
            }
            if let line = ServerGuard.waitingLine(g.updates) {
                Text(line)
                ForEach(Array(ServerGuard.waitingRows(g.updates).enumerated()), id: \.offset) { _, r in
                    Text(r).font(.subheadline).foregroundStyle(.secondary)
                }
            }
        } header: { Text(tr("Last scan")) }
    }

    /// Root's last answers (done or refused), newest first.
    @ViewBuilder private func actionsSection(_ list: [ServerSecurity.Action]) -> some View {
        Section {
            ForEach(list) { a in
                twoLines(a.message, ServerGuard.actionState(a) + " · " + ServerGuard.ago(a.at))
            }
        } header: { Text(tr("Last actions")) }
    }

    @ViewBuilder private func settingsSection(_ g: ServerSecurity.Guard, can: Bool) -> some View {
        let s = g.settings
        Section {
            Picker(tr("Safety delay for updates"), selection: Binding(get: { s.delayDays }, set: { d in
                guard d != s.delayDays else { return }
                change(["delayDays": d], done: tr("Safety delay: {delay}", ["delay": ServerGuard.delayLabel(d)]))
            })) {
                ForEach(ServerGuard.delays, id: \.self) { d in Text(ServerGuard.delayLabel(d)).tag(d) }
            }
            .disabled(!can)
            Toggle(tr("Act at once on known exploited vulnerabilities the internet reaches"), isOn: Binding(get: { s.emergency }, set: { on in
                change(["emergency": on], done: on ? tr("Emergency actions on") : tr("Emergency actions off"))
            }))
            .tint(Palette.live)
            .disabled(!can)
            Button {
                rebootWindow = s.rebootWindow
                editReboot = true
            } label: {
                LabeledContent(tr("Reboot window"), value: s.rebootWindow)
            }
            .disabled(!can)
            .alert(tr("Reboot window"), isPresented: $editReboot) {
                TextField("HH:MM-HH:MM", text: $rebootWindow) // i18n-ignore
                Button(tr("Save")) { change(["rebootWindow": rebootWindow], done: tr("Reboot window")) }
                Button(tr("Cancel"), role: .cancel) {}
            }
            if ServerGuard.paused(s) {
                Button {
                    change(["pauseHours": 0], done: tr("Server security resumed"))
                } label: {
                    LabeledContent(tr("Resume"), value: ServerGuard.status(g))
                }
                .disabled(!can)
            } else {
                Button(tr("Pause for 24 hours")) { change(["pauseHours": 24], done: tr("Pause for 24 hours")) }
                    .disabled(!can)
                Button(tr("Pause for 7 days")) { change(["pauseHours": 168], done: tr("Pause for 7 days")) }
                    .disabled(!can)
            }
            if let id = g.bot?.taskId {
                Button {
                    Push.shared.openTask = id
                } label: {
                    HStack {
                        Text(tr("Open the Server Security bot"))
                        Spacer()
                        Image(systemName: "chevron.right").font(.caption).foregroundStyle(.tertiary)
                    }
                }
            }
        } header: { Text(tr("Server security settings")) } footer: {
            Text(tr("Updates that are not Ubuntu security fixes wait the safety delay. Reboots happen only in the reboot window, server time. A pause stops reboots and actions."))
        }
    }

    /// A line with a small second line under it (a finding, an action).
    private func twoLines(_ title: String, _ sub: String) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(title)
            if !sub.isEmpty { Text(sub).font(.footnote).foregroundStyle(.secondary) }
        }
        .accessibilityElement(children: .combine)
    }

    private func load() async {
        guard let api = store.api, store.pairing?.isDemo != true, Host.isServer else { hidden = true; return }
        do {
            let next = try await api.serverSecurity()
            security = next
            failed = nil
            // A server from before Server Security answers without `guard`: nothing to show.
            hidden = next.guardInfo == nil
        } catch let APIError.http(code, _) where code == 403 || code == 404 {
            hidden = true
        } catch {
            if security == nil { failed = error.localizedDescription }
        }
    }

    /// The person's own choice: the answer is the new state.
    private func change(_ body: [String: Any], done: String) {
        guard let api = store.api else { return }
        Task {
            busy = true
            defer { busy = false }
            do {
                security = try await api.setServerSecurity(body)
                note = (true, done)
            } catch {
                note = (false, error.localizedDescription)
            }
        }
    }
}
