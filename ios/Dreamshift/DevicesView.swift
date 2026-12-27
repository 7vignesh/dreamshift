import CoreImage.CIFilterBuiltins
import SwiftUI

/// Settings › Environments, with the same devices in the map and the list, plus Load.
struct DevicesView: View {
    @EnvironmentObject var store: Store
    @State private var mesh: MeshPage?
    @State private var meshLoaded = false
    @State private var places: [PlaceItem]?
    @State private var placesLoaded = false
    @State private var removing: MeshDevice?
    @State private var renaming: MeshDevice?
    @State private var renameText = ""
    @State private var error: String?
    @State private var busy = false
    @State private var addingPlace = false
    @State private var placeName = ""
    @State private var placeSSH = ""
    @State private var removingPlace: PlaceItem?
    @State private var selected: String?
    @State private var fullMap = false
    @State private var addingServer = false
    /// The one-time code of Add phone / Add computer, shown in a sheet; `devicesAtJoin` ends it when a device joined.
    @State private var join: JoinCode? = UserDefaults.standard.bool(forKey: "demoJoinCode")
        ? JoinCode(kind: "desktop", code: "https://example.dreamshift.dev/join#demo-0123456789abcdef", expires: "2030-01-01T12:30:00Z") : nil
    @State private var devicesAtJoin = 0
    @State private var addingDevice = false
    /// Add computer › Scan code from the computer (AddComputerScanView).
    @State private var scanningComputer = false
    /// An invite went to a scanned computer: "Confirm on the computer" shows until it is in (or Done).
    @State private var computerSent = false
    @State private var removingServer: String?
    /// Where new tasks run: the paired computer (GET /api/mac) and the person's placement switches (useMac, macTasks).
    @State private var mac: MacPage?
    @State private var personal: PersonalSettings?
    /// Pull to refresh: the network blocks load again too.
    @State private var reloadNetwork = 0
    private typealias P = SettingsTree.Places
    private var admin: Bool { !store.multiplayer || store.me?.admin == true }

    var body: some View {
        // An error shows at the top, while the rows that cause one sit further down: scroll up to it, or the tap looks
        // like it did nothing.
        deviceList
        .navigationTitle(tr("Environments"))
        .navigationBarTitleDisplayMode(.inline)
        // Add sits in the navigation bar like every other page's add (Team, Accounts, Passwords): the system's own
        // Liquid Glass button, never a styled button inside the list.
        .toolbar { ToolbarItem(placement: .primaryAction) { addMenu } }
        .task(id: store.pairing?.id) { selected = nil; computerSent = false; meshLoaded = false; placesLoaded = false; await load() }
        .refreshable { reloadNetwork += 1; await load() }
        .confirmationDialog(removing.map { tr("Remove {name}?", ["name": $0.name]) } ?? "", isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } }), titleVisibility: .visible, presenting: removing) { d in
            Button(tr("Remove"), role: .destructive) { Task { await remove(d) } }
        } message: { _ in
            Text(tr("It can no longer reach this server until you add it again."))
        }
        .confirmationDialog(removingPlace.map { tr("Remove {name}?", ["name": $0.name]) } ?? "", isPresented: Binding(get: { removingPlace != nil }, set: { if !$0 { removingPlace = nil } }), titleVisibility: .visible, presenting: removingPlace) { p in
            Button(tr("Remove"), role: .destructive) { Task { await removePlace(p) } }
        } message: { _ in
            Text(tr("New chats no longer run there. Add it again any time."))
        }
        .sheet(isPresented: $addingPlace) { addPlaceSheet }
        .sheet(item: $join) { j in JoinCodeSheet(join: j) { join = nil } }
        .sheet(isPresented: $scanningComputer) {
            AddComputerScanView(onClose: { scanningComputer = false }, onSent: {
                scanningComputer = false
                devicesAtJoin = mesh?.devices.count ?? 0
                computerSent = true
            }, onPaste: {
                scanningComputer = false
                Task { await addDevice("desktop") }
            })
            .environmentObject(store)
        }
        // While the code shows (or a scanned computer is confirming), read the network again: a new device ends it.
        .task(id: join?.code) {
            guard join != nil else { return }
            while !Task.isCancelled, join != nil {
                try? await Task.sleep(nanoseconds: 4_000_000_000)
                await loadMesh()
                if join != nil, (mesh?.devices.count ?? 0) > devicesAtJoin { join = nil }
            }
        }
        .task(id: computerSent) {
            guard computerSent else { return }
            while !Task.isCancelled, computerSent {
                try? await Task.sleep(nanoseconds: 4_000_000_000)
                await loadMesh()
                if computerSent, (mesh?.devices.count ?? 0) > devicesAtJoin { computerSent = false }
            }
        }
        .sheet(isPresented: $addingServer) {
            NavigationStack { PairView(onClose: { addingServer = false }) }.environmentObject(store)
        }
        .fullScreenCover(isPresented: $fullMap) {
            NavigationStack {
                VStack(spacing: 0) {
                    EnvMapView(devices: devices, selected: $selected, full: true)
                    if let device = selectedDevice { deviceDetail(device).padding() }
                }
                .navigationTitle(tr("Environments"))
                .navigationBarTitleDisplayMode(.inline)
                .toolbar { ToolbarItem(placement: .cancellationAction) { Button(tr("Close")) { fullMap = false } } }
            }
        }
        .confirmationDialog(removingServerTitle, isPresented: Binding(get: { removingServer != nil }, set: { if !$0 { removingServer = nil } }), titleVisibility: .visible, presenting: removingServer) { id in
            Button(tr("Remove"), role: .destructive) {
                store.removeServer(id, tellServer: !store.offline)
                removingServer = nil
            }
        } message: { id in
            Text(removingServerMessage(id))
        }
        .alert(renaming.map { tr("Rename {name}", ["name": $0.name]) } ?? "", isPresented: Binding(get: { renaming != nil }, set: { if !$0 { renaming = nil } }), presenting: renaming) { d in
            TextField(tr("Name"), text: $renameText)
            Button(tr("Cancel"), role: .cancel) { renaming = nil }
            Button(tr("Rename")) {
                let next = renameText.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !next.isEmpty, next != d.name else { renaming = nil; return }
                Task { await rename(d, to: next) }
            }
        }
    }

    private var deviceList: some View {
        ScrollViewReader { proxy in
            List {
                if let error { Section { Text(error).foregroundStyle(.red).font(.subheadline) }.id("top-error") }
                if computerSent {
                    Section {
                        Label(tr("Sent. Confirm on the computer to finish."), systemImage: "checkmark.circle")
                            .foregroundStyle(Palette.live)
                        Button(tr("Done"), role: .cancel) { computerSent = false }
                    } header: { Text(tr("Add computer")) }
                }
                deviceGroupsContent
                if let m = mac, m.paired != nil { placementSection(m) }
                // Load: is this server big enough for its agents (the web's row under Where new tasks run, web/Load.tsx).
                if store.pairing?.isDemo != true {
                    Section {
                        NavigationLink { LoadView().environmentObject(store) } label: {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(tr("Load"))
                                Text(Host.isServer ? tr("Is this server big enough for its agents?") : tr("Is this computer big enough for its agents?"))
                                    .font(.caption).foregroundStyle(.secondary)
                            }
                        }
                    }
                }
                NetworkSections(reload: reloadNetwork, onMesh: { mesh = $0 })
            }
            .onChange(of: error) { _, e in if e != nil { withAnimation { proxy.scrollTo("top-error", anchor: .top) } } }
        }
    }

    @ViewBuilder
    private var deviceGroupsContent: some View {
        if (places != nil || placesLoaded), (mesh != nil || meshLoaded) {
            let current: [EnvDevice] = devices
            Section {
                EnvMapView(devices: current, selected: $selected, onExpand: { fullMap = true })
                    .listRowInsets(EdgeInsets())
                if let device = selectedDevice { deviceDetail(device) }
            }
            ForEach(EnvMap.groups, id: \.self) { kind in
                deviceGroupSection(kind, in: current)
            }
        } else if error == nil {
            Section { SkeletonRows(count: 3, leading: .dot, trailing: .badge) }
        }
    }

    @ViewBuilder
    private func deviceGroupSection(_ kind: EnvDevice.Kind, in current: [EnvDevice]) -> some View {
        let group: [EnvDevice] = current.filter { $0.kind == kind }
        if !group.isEmpty {
            Section(tr(groupName(kind))) {
                ForEach(group) { device in deviceRow(device) }
            }
        }
    }

    private var devices: [EnvDevice] {
        let saved = store.servers
        let servers = zip(saved, Servers.labels(saved)).map { server, label in
            EnvServer(id: server.id, name: label, host: server.host, current: server.id == store.pairing?.id)
        }
        return EnvMap.envDevices(EnvInput(places: places ?? [], devices: mesh?.devices ?? [], servers: servers,
                                          hub: store.pairing?.isDemo == true || Host.isServer ? "server" : "computer", hubName: tr("This server"),
                                          client: .init(kind: "phone", name: tr("This phone"))))
    }

    private var selectedDevice: EnvDevice? { devices.first { $0.id == selected } }

    private var addMenu: some View {
        Menu {
            if mesh?.on == true {
                Button(tr("Add phone"), systemImage: "iphone") { Task { await addDevice("phone") } }
                // The scanner first (the desktop app's "Connect from my phone" QR code); its "Get a code to paste
                // instead" makes the desktop paste code below.
                Button(tr("Add computer"), systemImage: "laptopcomputer") { scanningComputer = true }
            }
            Button(tr("Add server"), systemImage: "server.rack") { addingServer = true }
            if admin {
                Button(tr("Add SSH environment"), systemImage: "terminal") {
                    placeName = ""; placeSSH = ""; addingPlace = true
                }
            }
        } label: {
            // While a join code is made (up to 20 s) the button says so: a tap must never look like it did nothing.
            Label(tr("Add"), systemImage: addingDevice ? "hourglass" : "plus")
        }
        .accessibilityLabel(tr("Add"))
    }

    private func groupName(_ kind: EnvDevice.Kind) -> String {
        switch kind {
        case .server: "Servers"
        case .computer: "Computers"
        case .phone: "Phones"
        case .ssh: "SSH environments"
        }
    }

    /// The web's icon columns (web/Places.tsx, Android DevicesScreen.kt): a state dot, the name with under it only what
    /// is wrong (red) or the host/net name, then fixed cells: new chats start here, runs agents, free memory, running
    /// chats; a long press on a cell says it in words.
    private func deviceRow(_ device: EnvDevice) -> some View {
        let offline = device.state == .offline
        let sub: String? = if let err = device.error {
            err.isEmpty ? tr("Not reachable") : "\(tr("Not reachable")) · \(err)"
        } else if device.me {
            device.netName
        } else if device.place == nil && offline {
            tr("Offline")
        } else {
            device.ssh ?? device.host
        }
        let stateTip: String? = switch device.state {
        case .working: plural("Working · 1 chat", "Working · {n} chats", device.tasks)
        case .online: tr("Online")
        case .offline: tr("Offline")
        case .unknown: nil
        }
        let dotTone: DotTone = device.error != nil ? .bad : (device.state == .working || device.state == .online) ? .ok : offline ? .wait : .muted
        let runs = device.kind == .computer && device.place != nil && !offline && device.error == nil
        let chats = device.place != nil && device.error == nil
        let actions = deviceActions(device)
        return HStack(spacing: 6) {
            Button { selected = selected == device.id ? nil : device.id } label: {
                HStack(spacing: 8) {
                    Dot(tone: dotTone, label: stateTip).frame(width: 14, height: IconCol.side).tipOnHold(stateTip)
                    IconColWho(name: device.me ? tr("This device") : device.name, sub: sub, bad: device.error != nil)
                    HStack(spacing: 0) {
                        IconCell(symbol: device.isDefault ? "plus" : nil, tip: device.isDefault ? tr("New chats start here") : nil)
                        IconCell(symbol: runs ? "play" : nil, tip: runs ? tr("Runs agents") : nil)
                        if let mb = device.memMb {
                            NumCell(n: Int((mb / 1024).rounded()), symbol: "memorychip", tip: tr("{n} GB free", ["n": String(format: "%.1f", mb / 1024)]), width: 52, text: tr("{n} GB", ["n": Int((mb / 1024).rounded())]))
                        } else {
                            NumCell(n: nil, symbol: "memorychip", tip: "", width: 52)
                        }
                        if chats {
                            NumCell(n: device.tasks, symbol: "bubble.left", tip: plural("1 chat", "{n} chats", device.tasks), width: 34, text: "\(device.tasks)")
                        } else {
                            NumCell(n: nil, symbol: "bubble.left", tip: "", width: 34)
                        }
                    }
                }
            }.buttonStyle(.borderless)
            let canRename = device.device != nil
            if !actions.isEmpty || canRename {
                Menu {
                    if let dev = mesh?.devices.first(where: { $0.id == device.device }) {
                        Button(tr("Rename")) {
                            renameText = device.name
                            renaming = dev
                        }
                    }
                    actionButtons(device, actions)
                } label: {
                    Image(systemName: "ellipsis").frame(width: 28, height: 28)
                }.accessibilityLabel(tr("Actions"))
            } else {
                Color.clear.frame(width: 28, height: 1)
            }
        }
    }

    private func deviceDetail(_ device: EnvDevice) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            EnvDeviceLabel(device: device)
            HStack {
                if let dev = mesh?.devices.first(where: { $0.id == device.device }) {
                    Button(tr("Rename")) {
                        fullMap = false
                        renameText = device.name
                        renaming = dev
                    }
                }
                actionButtons(device, deviceActions(device))
            }.buttonStyle(.borderless)
        }.frame(maxWidth: .infinity, alignment: .leading)
    }

    private func canForget(_ id: String) -> Bool { true }
    private var removingServerTitle: String {
        guard let id = removingServer,
              let idx = store.servers.firstIndex(where: { $0.id == id }) else { return tr("Remove this server?") }
        return tr("Remove {name}?", ["name": Servers.labels(store.servers)[idx]])
    }
    private func removingServerMessage(_ id: String) -> String {
        if store.servers.count <= 1 {
            return tr("Your chats stay on the server. This phone forgets it and shows the connect screen; connect again any time.")
        }
        if id == store.pairing?.id {
            return tr("Your chats stay on the server. This phone forgets it and switches to the next server in the list.")
        }
        return tr("Your chats stay on the server. This phone forgets it; connect again any time.")
    }
    private func deviceActions(_ device: EnvDevice) -> [EnvMap.Action] {
        EnvMap.actionsFor(device, admin: admin, canForget: canForget)
    }

    @ViewBuilder private func actionButtons(_ device: EnvDevice, _ actions: [EnvMap.Action]) -> some View {
        ForEach(actions, id: \.self) { action in
            switch action {
            case .use:
                Button(tr("Use for new chats")) {
                    if let place = places?.first(where: { $0.id == device.place }) { Task { await makeDefault(place) } }
                }.disabled(device.isDefault)
            case .switchTo:
                Button(tr("Switch to")) {
                    if let id = device.server { fullMap = false; store.switchServer(id) }
                }
            case .remove:
                Button(tr("Remove"), role: .destructive) {
                    switch EnvMap.removeTarget(device, admin: admin, canForget: canForget) {
                    case .device: removing = mesh?.devices.first { $0.id == device.device }
                    case .place: removingPlace = places?.first { $0.id == device.place }
                    case .server: removingServer = device.server
                    case nil: break
                    }
                    fullMap = false
                }
            }
        }
    }

    /// USE_MAC of web/Mac.tsx: the choice, its label and what it does.
    private static let useMacChoices: [(id: String, label: String, hint: String)] = [
        ("off", "Off", "New chats always start on this server"), // i18n-ignore: translated where shown
        ("busy", "When the server is busy", "A new chat or a message to an idle chat goes to your computer while the server is busy (CPU over 80 % for 5 min, under 20 % of its memory free) and your computer has room (its CPU and memory under 80 %, fewer chats there than your limit)"), // i18n-ignore: translated where shown
        ("prefer", "Prefer my computer", "New chats and messages to idle chats go to your computer whenever it has room"), // i18n-ignore: translated where shown
    ]

    /// Where new tasks run (web/Mac.tsx `ComputerPlacement`): not for a Windows PC (as the web), and only from a server
    /// that sends the switch.
    @ViewBuilder private func placementSection(_ m: MacPage) -> some View {
        let canUse = (m.macs ?? []).isEmpty || (m.macs ?? []).contains { ($0.platform ?? "mac") != "windows" }
        let mode = personal?.useMac ?? "off"
        if canUse, personal?.useMac != nil {
            Section {
                Picker(tr(P.useComputer), selection: Binding(get: { mode }, set: { v in Task { await setPersonal("useMac", v) } })) {
                    ForEach(Self.useMacChoices, id: \.id) { c in Text(tr(c.label)).tag(c.id) }
                }
                if mode != "off" {
                    let limit = personal?.macTasks
                    Toggle(tr("No limit"), isOn: Binding(get: { limit == nil }, set: { on in Task { await setPersonal("macTasks", on ? NSNull() as Any : 3 as Any) } }))
                        .tint(Palette.live)
                    if let n = limit {
                        Stepper(value: Binding(get: { n }, set: { v in Task { await setPersonal("macTasks", v) } }), in: 1 ... 999) {
                            LabeledContent(tr(P.tasksAtOnce), value: "\(n)") // i18n-ignore
                        }
                    } else {
                        LabeledContent(tr(P.tasksAtOnce), value: tr("No limit"))
                    }
                }
            } header: { Text(tr(P.whereNewTasks)) } footer: {
                if let c = Self.useMacChoices.first(where: { $0.id == mode }) {
                    Text(tr(c.hint) + ". " + tr("Bots, scheduled chats, browser work and folders with work that is not pushed stay on this server.")) // i18n-ignore
                }
            }
        }
    }

    private func setPersonal(_ key: String, _ value: Any) async {
        guard let api = store.api else { return }
        do {
            personal = try await api.setPersonal(key, value)
            error = nil
        } catch { self.error = error.localizedDescription }
    }

    private var addPlaceSheet: some View {
        NavigationStack {
            Form {
                Section {
                    TextField(tr("Name"), text: $placeName, prompt: Text(tr("Build server"))).textInputAutocapitalization(.never).autocorrectionDisabled()
                    TextField(tr("SSH host"), text: $placeSSH, prompt: Text(tr("my-server or user@host"))).textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.URL)
                } footer: {
                    Text(tr("A machine the server reaches with SSH (key login, an alias from its ~/.ssh/config or user@host), with an AI CLI installed and signed in. Dreamshift checks it right away."))
                }
                if let error { Section { Text(error).foregroundStyle(.red).font(.subheadline) } }
            }
            .navigationTitle(tr("Add a place"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button(tr("Cancel")) { addingPlace = false } }
                ToolbarItem(placement: .confirmationAction) {
                    Button(tr("Add and check")) { Task { await addPlace() } }
                        .disabled(placeName.trimmingCharacters(in: .whitespaces).isEmpty || placeSSH.trimmingCharacters(in: .whitespaces).isEmpty)
                        .busy(busy)
                }
            }
        }
        .presentationDetents([.medium])
    }

    private func load() async {
        async let a: Void = loadMesh()
        async let b: Void = loadPlaces()
        async let c: Void = loadPlacement()
        _ = await (a, b, c)
    }

    /// Where new tasks run: only from a server with a paired computer (a single computer runs its own tasks).
    private func loadPlacement() async {
        guard Host.isServer, let api = store.api else { return }
        mac = try? await api.mac()
        if mac?.paired != nil { personal = try? await api.personalSettings() }
    }

    /// Add phone / Add computer: a one-time code (POST /api/mesh/join) in a sheet; a failure shows at the top.
    private func addDevice(_ kind: String) async {
        guard let api = store.api, !addingDevice else { return }
        addingDevice = true
        defer { addingDevice = false }
        do {
            let r = try await api.meshJoin(kind)
            devicesAtJoin = mesh?.devices.count ?? 0
            error = nil
            join = JoinCode(kind: kind, code: r.code, expires: r.expires)
        } catch { self.error = error.localizedDescription }
    }

    private func loadMesh() async {
        guard let api = store.api else { meshLoaded = true; return }
        defer { meshLoaded = true }
        do { mesh = try await api.mesh(); error = nil } catch { self.error = error.localizedDescription }
    }

    private func loadPlaces() async {
        guard let api = store.api else { return }
        defer { placesLoaded = true }
        if let p = try? await api.places() { places = p }
    }


    private func addPlace() async {
        guard let api = store.api else { return }
        busy = true
        defer { busy = false }
        do {
            let p = try await api.addPlace(name: placeName.trimmingCharacters(in: .whitespaces), ssh: placeSSH.trimmingCharacters(in: .whitespaces))
            addingPlace = false
            await loadPlaces()
            error = p.status?.ok == false ? "\(p.name): \(p.status?.error ?? tr("not reachable"))" : nil
        } catch { self.error = error.localizedDescription }
    }

    private func removePlace(_ p: PlaceItem) async {
        guard let api = store.api else { return }
        do {
            try await api.removePlace(p.id)
            places?.removeAll { $0.id == p.id }
            error = nil
        } catch { self.error = error.localizedDescription }
        removingPlace = nil
        await loadPlaces()
    }

    private func makeDefault(_ p: PlaceItem) async {
        guard let api = store.api else { return }
        do {
            try await api.defaultPlace(p.id)
            error = nil
        } catch { self.error = error.localizedDescription }
        await loadPlaces()
    }

    private func remove(_ d: MeshDevice) async {
        guard let api = store.api else { return }
        do {
            try await api.meshRemove(d.id)
            mesh?.devices.removeAll { $0.id == d.id }
            await loadMesh()
        } catch { self.error = error.localizedDescription }
        removing = nil
    }

    private func rename(_ d: MeshDevice, to name: String) async {
        guard let api = store.api else { return }
        do {
            try await api.meshRename(d.id, name: name)
            await loadMesh()
            await loadPlaces()
            error = nil
        } catch { self.error = error.localizedDescription }
        renaming = nil
    }
}

/// A QR code of a text (a join code), sharp at any size (draw it with `.interpolation(.none)`). Also the setup
/// checklist's computer code (OnboardingChecklist.swift).
enum QRImage {
    static func make(_ text: String) -> UIImage? {
        let f = CIFilter.qrCodeGenerator()
        f.message = Data(text.utf8)
        f.correctionLevel = "M"
        guard let out = f.outputImage?.transformed(by: CGAffineTransform(scaleX: 8, y: 8)), let cg = CIContext().createCGImage(out, from: out.extent) else { return nil }
        return UIImage(cgImage: cg)
    }
}
